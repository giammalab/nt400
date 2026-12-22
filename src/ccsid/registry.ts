import { CcsidConverter, SingleByteConverter } from './converter';
import { Utf16BEConverter, Utf8Converter } from './unicode';
import { CcsidTableError, ccsidTableInstructions, findCcsidTable, readCcsidTableFile } from './table-file';

/**
 * CCSID registry: one converter per CCSID, created on first use.
 *
 * - single-byte CCSIDs included in the package: 37 and the European ones,
 *   with and without the euro. Tables generated from an IBM i system
 *   (scripts/gen-ccsid-tables.ts), each in a file loaded only when needed;
 * - Unicode: 1200, 13488, 61952 (UTF-16BE), 1208 (UTF-8);
 * - DBCS and mixed: in a separate package (not available yet);
 * - other single-byte CCSIDs: table supplied by the user, computed by the
 *   system with an SQL statement and saved to a file (table-file.ts), looked
 *   up here on first use or registered with registerCcsidTable;
 * - any other CCSID: an explicit error with instructions to obtain the
 *   table, never a silent fallback.
 */

export type CcsidErrorCode = 'UNKNOWN_CCSID' | 'BINARY_CCSID' | 'DBCS_PACKAGE_MISSING' | 'TABLE_NOT_VALID';

export class CcsidError extends Error {
  constructor(readonly ccsid: number, readonly code: CcsidErrorCode, message: string) {
    super(message);
    this.name = 'CcsidError';
  }
}

/* eslint-disable @typescript-eslint/no-var-requires */
const SBCS_TABLES: Record<number, () => string> = {
  37:   () => require('./tables/sbcs/37').TO_UNICODE,
  273:  () => require('./tables/sbcs/273').TO_UNICODE,
  277:  () => require('./tables/sbcs/277').TO_UNICODE,
  278:  () => require('./tables/sbcs/278').TO_UNICODE,
  280:  () => require('./tables/sbcs/280').TO_UNICODE,
  284:  () => require('./tables/sbcs/284').TO_UNICODE,
  285:  () => require('./tables/sbcs/285').TO_UNICODE,
  297:  () => require('./tables/sbcs/297').TO_UNICODE,
  500:  () => require('./tables/sbcs/500').TO_UNICODE,
  871:  () => require('./tables/sbcs/871').TO_UNICODE,
  1140: () => require('./tables/sbcs/1140').TO_UNICODE,
  1141: () => require('./tables/sbcs/1141').TO_UNICODE,
  1142: () => require('./tables/sbcs/1142').TO_UNICODE,
  1143: () => require('./tables/sbcs/1143').TO_UNICODE,
  1144: () => require('./tables/sbcs/1144').TO_UNICODE,
  1145: () => require('./tables/sbcs/1145').TO_UNICODE,
  1146: () => require('./tables/sbcs/1146').TO_UNICODE,
  1147: () => require('./tables/sbcs/1147').TO_UNICODE,
  1148: () => require('./tables/sbcs/1148').TO_UNICODE,
  1149: () => require('./tables/sbcs/1149').TO_UNICODE,
};
/* eslint-enable @typescript-eslint/no-var-requires */

const UNICODE: Record<number, (ccsid: number) => CcsidConverter> = {
  1200:  (c) => new Utf16BEConverter(c),
  13488: (c) => new Utf16BEConverter(c),
  61952: (c) => new Utf16BEConverter(c),
  1208:  (c) => new Utf8Converter(c),
};

/** DBCS and mixed CCSIDs: they will require the separate package. */
const DBCS_CCSIDS = new Set([
  300, 834, 835, 837, 930, 933, 935, 937, 939, 1364, 1371, 1388, 1390, 1399,
  4396, 4930, 4933, 5026, 5035, 13121, 16684,
]);

export const DBCS_PACKAGE = 'nt400-ccsid-dbcs';

const converters = new Map<number, CcsidConverter>();
const registered = new Map<number, string>();

/** Converter for the given CCSID; CcsidError if it is not available. */
export function getConverter(ccsid: number): CcsidConverter {
  const cached = converters.get(ccsid);
  if (cached) return cached;

  let conv: CcsidConverter;
  const custom = registered.get(ccsid);
  if (custom !== undefined) {
    conv = new SingleByteConverter(ccsid, custom);
  } else if (SBCS_TABLES[ccsid]) {
    conv = new SingleByteConverter(ccsid, SBCS_TABLES[ccsid]());
  } else if (UNICODE[ccsid]) {
    conv = UNICODE[ccsid](ccsid);
  } else if (ccsid === 65535) {
    throw new CcsidError(ccsid, 'BINARY_CCSID',
      'CCSID 65535: binary data, no conversion to text');
  } else if (DBCS_CCSIDS.has(ccsid)) {
    throw new CcsidError(ccsid, 'DBCS_PACKAGE_MISSING',
      `CCSID ${ccsid} (double-byte) requires the ${DBCS_PACKAGE} package, not available yet`);
  } else if (!Number.isInteger(ccsid) || ccsid < 1 || ccsid > 65534) {
    throw new CcsidError(ccsid, 'UNKNOWN_CCSID', `CCSID ${ccsid} not supported`);
  } else {
    let table;
    try {
      table = findCcsidTable(ccsid);
    } catch (err) {
      if (!(err instanceof CcsidTableError)) throw err;
      throw new CcsidError(ccsid, 'TABLE_NOT_VALID', err.message);   // file present but not valid
    }
    if (!table) {
      throw new CcsidError(ccsid, 'UNKNOWN_CCSID',
        `CCSID ${ccsid} is not supported by nt400.\n${ccsidTableInstructions(ccsid)}`);
    }
    registered.set(ccsid, table.toUnicode);
    conv = new SingleByteConverter(ccsid, table.toUnicode);
  }
  converters.set(ccsid, conv);
  return conv;
}

/** true if the CCSID can be converted without errors. */
export function isSupported(ccsid: number): boolean {
  if (registered.has(ccsid) || ccsid in SBCS_TABLES || ccsid in UNICODE) return true;
  if (ccsid === 65535 || DBCS_CCSIDS.has(ccsid)) return false;
  try {
    getConverter(ccsid);                       // table in the tables folder
    return true;
  } catch {
    return false;
  }
}

/**
 * Registers (or replaces) a single-byte table: 256 characters,
 * index = EBCDIC byte.
 */
export function registerSingleByte(ccsid: number, toUnicode: string): void {
  new SingleByteConverter(ccsid, toUnicode);   // validates the table
  registered.set(ccsid, toUnicode);
  converters.delete(ccsid);
}

/**
 * Registers the table contained in a file produced by the SQL statement of
 * ccsidTableSQL (for those who do not use the tables folder). Returns the
 * CCSID; CcsidTableError if the file is missing or not valid. Does not
 * replace the tables included in the package.
 */
export function registerCcsidTable(file: string): number {
  const table = readCcsidTableFile(file);
  if (!table) throw new CcsidTableError(undefined, file, `CCSID table: file not found: ${file}`);
  if (table.ccsid in SBCS_TABLES || table.ccsid in UNICODE) return table.ccsid;
  if (table.ccsid === 65535 || DBCS_CCSIDS.has(table.ccsid)) {
    throw new CcsidError(table.ccsid, table.ccsid === 65535 ? 'BINARY_CCSID' : 'DBCS_PACKAGE_MISSING',
      `CCSID table (${file}): CCSID ${table.ccsid} is not single-byte`);
  }
  registerSingleByte(table.ccsid, table.toUnicode);
  return table.ccsid;
}

/** Available CCSIDs, in ascending order. */
export function supportedCCSIDs(): number[] {
  const all = new Set<number>([
    ...Object.keys(SBCS_TABLES).map(Number),
    ...Object.keys(UNICODE).map(Number),
    ...registered.keys(),
  ]);
  return [...all].sort((a, b) => a - b);
}
