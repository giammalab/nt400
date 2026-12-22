import { CcsidConverter } from './converter';
import { CcsidError, getConverter } from './registry';

/**
 * IBM i object names (libraries, programs, data queues, output queues...):
 * a single place to check and encode them.
 *
 * Length. A name is at most 10 characters. Long names exist only for objects
 * created by SQL (schemas, tables, views, indexes, procedures...), which also
 * have a 10-character system name: generated (first 5 characters + 5 digits,
 * e.g. BOAT_00001) or chosen with FOR SYSTEM NAME. Programs, data queues and
 * output queues created with CL never exceed 10 characters. IBM i does not
 * truncate: a longer name does not identify a different object, it is an error
 * (as in JT400, QSYSObjectPathName.checkObjectName). Truncating silently could
 * hit another object: deleting 'ORDERS_2026B' would delete 'ORDERS_202'.
 *
 * CCSID. The name is encoded in the CCSID of the server, as in JT400: it is
 * written the way it appears in CL for that user. The host servers compare
 * the bytes of the name without converting them. The special characters of
 * names are three fixed bytes, 5B 7B 7C, that each CCSID shows in its own
 * way: `$ # @` in 37, `$ £ §` in 280, `$ £ à` in 297, `Å Æ Ø` in 277.
 *
 * Spelling check. Writing `#`, `@` or `$` (the CCSID 37 spelling) where the
 * CCSID of the server maps them to a byte other than 5B/7B/7C gives an error
 * BEFORE the request is sent, with the right spelling: that byte is never
 * valid in an unquoted name, so this is not a guess. No aliases, no automatic
 * correction.
 */

export const OBJECT_NAME_MAX_LENGTH = 10;

export type ObjectNameErrorCode = 'EMPTY' | 'TOO_LONG' | 'VARIANT_SPELLING';

export class ObjectNameError extends Error {
  constructor(
    /** The name as it was passed. */
    readonly objectName: string,
    readonly code: ObjectNameErrorCode,
    message: string
  ) {
    super(message);
    this.name = 'ObjectNameError';
  }
}

/** The three variant characters in the CCSID 37 spelling → their byte. */
const VARIANT_37: Readonly<Record<string, number>> = { '$': 0x5b, '#': 0x7b, '@': 0x7c };

/**
 * Upper case as in JT400 (QSYSObjectPathName.toQSYSName): character by
 * character, except quoted text and `à` (in 297 it is the character of byte
 * 7C, valid in names: À would be a different byte).
 */
export function qsysUpper(name: string): string {
  let out = '';
  let quoted = false;
  for (const c of name) {
    if (c === '"') quoted = !quoted;
    if (quoted || c === '"' || c === 'à') { out += c; continue; }
    const up = c.toUpperCase();
    out += up.length === 1 ? up : c;          // e.g. 'ß' → 'SS': left as is, as in Java
  }
  return out;
}

/** Converter for names; unsuitable CCSIDs → an error that says which name is involved. */
function nameConverter(name: string, what: string, ccsid: number): CcsidConverter {
  let conv: CcsidConverter;
  try {
    conv = getConverter(ccsid);
  } catch (err) {
    if (!(err instanceof CcsidError)) throw err;
    const hint = err.code === 'BINARY_CCSID'
      ? ' (65535 = no conversion: this happens with a user profile without a CCSID on a ' +
        'system with QCCSID 65535; assign a CCSID to the profile, e.g. CHGUSRPRF <USER_NAME> CCSID(37))'
      : '';
    throw new CcsidError(err.ccsid, err.code,
      `Name of ${what} '${name}': cannot be encoded in the server CCSID ${ccsid}${hint}. ${err.message}`);
  }
  if (conv.kind !== 'single') {
    throw new CcsidError(ccsid, 'UNKNOWN_CCSID',
      `Name of ${what} '${name}': CCSID ${ccsid} is not a single-byte EBCDIC CCSID ` +
      `and cannot be used for object names`);
  }
  return conv;
}

/** Spelling check: `#` `@` `$` written in the CCSID 37 spelling where the CCSID does not allow them. */
function checkVariantSpelling(name: string, upper: string, what: string, ccsid: number, conv: CcsidConverter): void {
  let quoted = false;
  let suggested = '';
  const wrong: string[] = [];
  for (const c of upper) {
    if (c === '"') quoted = !quoted;
    const byte = quoted ? undefined : VARIANT_37[c];
    if (byte === undefined || conv.encode(c)[0] === byte) { suggested += c; continue; }
    const national = conv.decode(Buffer.from([byte]));
    if (!wrong.includes(c)) wrong.push(c);
    suggested += national;
  }
  if (wrong.length === 0) return;
  const pairs = wrong.map(c => `'${c}' is written '${conv.decode(Buffer.from([VARIANT_37[c]]))}'`).join(', ');
  throw new ObjectNameError(name, 'VARIANT_SPELLING',
    `Name of ${what} '${name}': in the server CCSID ${ccsid} ${pairs} (name: '${suggested}'). ` +
    `Object names are written as in CL on that system.`);
}

/**
 * Checks an object name and returns it upper-cased as JT400 does.
 * @param what   what the name is, for the error message (e.g. 'library')
 * @param ccsid  CCSID of the server: if given, the spelling of the variant
 *               characters is checked too
 */
export function checkObjectName(name: string, what: string = 'object', ccsid?: number): string {
  if (name.length === 0) {
    throw new ObjectNameError(name, 'EMPTY', `Empty ${what} name`);
  }
  if (name.length > OBJECT_NAME_MAX_LENGTH) {
    throw new ObjectNameError(name, 'TOO_LONG',
      `Name of ${what} '${name}' is too long: ${name.length} characters, maximum ` +
      `${OBJECT_NAME_MAX_LENGTH}. IBM i does not truncate names. Only objects created by SQL ` +
      `have a long name, and here their 10-character system name must be used ` +
      `(for a schema: SYSTEM_SCHEMA_NAME in QSYS2.SYSSCHEMAS; for a table: ` +
      `SYSTEM_TABLE_NAME in QSYS2.SYSTABLES).`);
  }
  const upper = qsysUpper(name);
  if (ccsid !== undefined) checkVariantSpelling(name, upper, what, ccsid, nameConverter(name, what, ccsid));
  return upper;
}

/**
 * Object name → 10 EBCDIC bytes in the CCSID of the server, padded with
 * blanks (0x40). Characters that cannot be represented → 0x3F, as in JT400.
 */
export function encodeObjectName(name: string, ccsid: number, what: string = 'object'): Buffer {
  const upper = checkObjectName(name, what, ccsid);
  const buf = Buffer.alloc(OBJECT_NAME_MAX_LENGTH, 0x40);
  nameConverter(name, what, ccsid).encode(upper, 0x3f).copy(buf);
  return buf;
}
