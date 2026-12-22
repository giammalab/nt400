import { getConverter } from '../ccsid/registry';
import type { IBMiMessage } from '../command/messages';
import type { SignonServerCode } from './signon-rc';

/**
 * Encoding of user ID and password for the signon, as in JT400
 * (SignonConverter + AS400ImplRemote.getPassword).
 *
 * It is not CCSID 37: it is a table of its own. Only these are allowed
 *   - the printable ASCII characters except [ \ ] ^ ` { | } ~ , encoded
 *     as in 37;
 *   - 13 national characters, mapped to the three variant bytes of names:
 *     £ Ä Æ Ñ → 7B, § Ð Ö Ø à Ş → 7C, ¥ Å İ → 5B (the same idea as object
 *     names: `#` in 37 is `£` in 280, `Æ` in 277, `Ñ` in 284...).
 * Any other character, space included, is a LOCAL error: sending it to the
 * server would produce a failed signon, which counts towards QMAXSIGN.
 */

/** AS400SecurityException codes (JT400) for the errors reproduced here. */
export const SIGNON_RC = {
  PASSWORD_LENGTH_NOT_VALID: 10,
  USERID_LENGTH_NOT_VALID:   29,
  /** "The user ID or password contains a character that is not valid." */
  CHARACTER_NOT_VALID:       63,
} as const;

/** Errors detected locally, before anything is sent to the server. */
export type SignonLocalErrorCode = 'USERID_LENGTH_NOT_VALID' | 'PASSWORD_LENGTH_NOT_VALID' | 'CHARACTER_NOT_VALID'
  | 'PASSWORD_EMPTY' | 'PASSWORD_STARTS_WITH_ASTERISK';

/** Local error or JT400 name of the error returned by the server (see signon-rc.ts). */
export type SignonErrorCode = SignonLocalErrorCode | SignonServerCode;

export class SignonError extends Error {
  /** 4-byte RC of the server (e.g. 0x0003000D); absent for local errors. */
  readonly serverRC?: number;
  /** IBM i messages attached by the server to the reply, if any. */
  readonly messages: IBMiMessage[];

  constructor(
    readonly code: SignonErrorCode,
    /** Corresponding AS400SecurityException (or ServerStartupException) code in JT400. */
    readonly rc: number,
    message: string,
    details: { serverRC?: number; messages?: IBMiMessage[] } = {}
  ) {
    super(message);
    this.name     = 'SignonError';
    this.serverRC = details.serverRC;
    this.messages = details.messages ?? [];
  }
}

const NOT_ALLOWED_ASCII = '[\\]^`{|}~';
const NATIONAL: Readonly<Record<string, number>> = {
  '£': 0x7b, 'Ä': 0x7b, 'Æ': 0x7b, 'Ñ': 0x7b,
  '§': 0x7c, 'Ð': 0x7c, 'Ö': 0x7c, 'Ø': 0x7c, 'à': 0x7c, 'Ş': 0x7c,
  '¥': 0x5b, 'Å': 0x5b, 'İ': 0x5b,
};

/** A character → its signon byte; error if not allowed. */
function signonByte(c: string, what: 'user ID' | 'password'): number {
  const national = NATIONAL[c];
  if (national !== undefined) return national;
  const code = c.charCodeAt(0);
  if (c.length === 1 && code >= 0x21 && code <= 0x7e && !NOT_ALLOWED_ASCII.includes(c)) {
    return getConverter(37).encode(c)[0];
  }
  throw new SignonError('CHARACTER_NOT_VALID', SIGNON_RC.CHARACTER_NOT_VALID,
    `The ${what === 'user ID' ? 'user ID' : 'password'} contains a character that is not allowed in the signon ` +
    `(${what === 'user ID' ? `'${c}'` : 'character not shown'}): IBM i accepts letters, digits, ` +
    `ASCII punctuation except [ \\ ] ^ \` { | } ~ and some national characters (£ § Ä Å Æ Ñ Ö Ø à...)`);
}

/** Single characters (code points), not UTF-16 units. */
const chars = (s: string): string[] => Array.from(s);

/**
 * User ID → 10 EBCDIC signon bytes. Upper case as in JT400 (AS400 applies
 * String.toUpperCase), at most 10 characters, padded with blanks.
 */
export function encodeSignonUserId(userId: string): Buffer {
  const upper = userId.toUpperCase();
  const list  = chars(upper);
  if (list.length > 10) {
    throw new SignonError('USERID_LENGTH_NOT_VALID', SIGNON_RC.USERID_LENGTH_NOT_VALID,
      `User ID '${userId}' is too long: ${list.length} characters, maximum 10`);
  }
  const buf = Buffer.alloc(10, 0x40);
  list.forEach((c, i) => { buf[i] = signonByte(c, 'user ID'); });
  return buf;
}

/**
 * Signon bytes of the user ID → the 10 characters JT400 uses at password
 * levels 2 and 3 (SignonConverter.byteArrayToCharArray): the three variant
 * bytes become `$ # @` again, blanks stay spaces.
 */
export function decodeSignonUserId(ebcdic: Buffer): string {
  return getConverter(37).decode(ebcdic.subarray(0, 10));
}

/**
 * Password for levels 0 and 1 (DES) → 10 EBCDIC bytes. As in JT400: a
 * password that starts with a digit gets a 'Q' in front, then at most 10
 * characters, lower case to upper case character by character, padded with
 * blanks. Empty → 10 blanks.
 */
export function encodeSignonPasswordDES(password: string): Buffer {
  let list = chars(password);
  if (list.length > 0 && /^\p{Nd}$/u.test(list[0])) list = ['Q', ...list];
  if (list.length > 10) {
    throw new SignonError('PASSWORD_LENGTH_NOT_VALID', SIGNON_RC.PASSWORD_LENGTH_NOT_VALID,
      `Password too long for the password level of the system (0 or 1): maximum 10 characters` +
      (list[0] === 'Q' && /^\p{Nd}$/u.test(list[1] ?? '') ? ', including the Q that IBM i puts in front of passwords starting with a digit' : ''));
  }
  const buf = Buffer.alloc(10, 0x40);
  list.forEach((c, i) => {
    const up = c.toUpperCase();
    buf[i] = signonByte(up.length === 1 ? up : c, 'password');   // e.g. 'ß': left as is, as Character.toUpperCase does
  });
  return buf;
}

/** Checks common to levels 2-4 (JT400: AS400SecurityException 63). */
function checkPasswordLevel2Plus(password: string): void {
  if (password.length === 0) {
    throw new SignonError('PASSWORD_EMPTY', SIGNON_RC.CHARACTER_NOT_VALID, 'Empty password');
  }
  if (password.startsWith('*')) {
    throw new SignonError('PASSWORD_STARTS_WITH_ASTERISK', SIGNON_RC.CHARACTER_NOT_VALID,
      'The password cannot start with *');
  }
}

/**
 * Password for levels 2 and 3 (SHA-1) → UTF-16 big endian, without the
 * trailing spaces (JT400 trimUnicodeSpace, see trimSignonPassword).
 */
export function encodeSignonPasswordSHA1(password: string): Buffer {
  checkPasswordLevel2Plus(password);
  const trimmed = trimSignonPassword(password);
  if (trimmed.length === 0) {
    throw new SignonError('PASSWORD_EMPTY', SIGNON_RC.CHARACTER_NOT_VALID, 'Empty password (only spaces)');
  }
  return utf16be(trimmed);
}

/**
 * JT400 trimUnicodeSpace: removes U+0020, U+3000 and U+0000 ONLY AT THE END;
 * leading ones are kept. A password made only of spaces ends in an
 * ArrayIndexOutOfBoundsException in JT400: here it becomes empty, that is
 * error 63.
 */
export function trimSignonPassword(password: string): string {
  let end = password.length;
  while (end > 0 && TRAILING_TRIM.has(password[end - 1])) end--;
  return password.substring(0, end);
}

const TRAILING_TRIM = new Set([' ', '　', '\u0000']);

/** Password for level 4: only the checks, it is used as is (JT400 does not trim it). */
export function checkSignonPasswordLevel4(password: string): void {
  checkPasswordLevel2Plus(password);
}

/** String → UTF-16 big endian (BinaryConverter.charArrayToByteArray, Charset "utf-16be"). */
export function utf16be(s: string): Buffer {
  return Buffer.from(s, 'utf16le').swap16();
}
