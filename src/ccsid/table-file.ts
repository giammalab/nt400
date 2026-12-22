import * as fs from 'fs';
import * as path from 'path';

/**
 * Single-byte conversion tables supplied by the user, for the CCSIDs that
 * nt400 does not include.
 *
 * The table is computed by the IBM i system with an SQL statement
 * (`ccsidTableSQL`, to be run for instance with ACS "Run SQL Scripts"):
 * the result is ONE line of text
 *
 *   NT400-CCSID;<ccsid>;<U>;<B>
 *
 * with U = the 256 bytes 0x00-0xFF converted to UTF-16BE (1024 hexadecimal
 * digits, index = EBCDIC byte) and B = U converted back to the original
 * CCSID (512 digits: the round trip, computed by the server). The line is
 * copied into the file `ccsid-<ccsid>.txt` of the tables folder
 * (`NT400_CCSID_DIR`, otherwise `nt400-ccsid` in the working directory of
 * the application): the registry looks it up by itself when it meets a CCSID
 * it does not know.
 *
 * Same conversion as scripts/gen-ccsid-tables.ts ("CAST via FOR BIT DATA"
 * strategy), which generated the tables of the package.
 */

/** Environment variable with the tables folder. */
export const CCSID_TABLE_DIR_ENV = 'NT400_CCSID_DIR';
/** Default folder, relative to the working directory of the process. */
export const CCSID_TABLE_DEFAULT_DIR = 'nt400-ccsid';
/** First part of the line. */
export const CCSID_TABLE_TAG = 'NT400-CCSID';

/** Error in a table supplied by the user (file not readable or not valid). */
export class CcsidTableError extends Error {
  constructor(readonly ccsid: number | undefined, readonly file: string | undefined, message: string) {
    super(message);
    this.name = 'CcsidTableError';
  }
}

export interface CcsidTable {
  ccsid: number;
  /** 256 characters, index = EBCDIC byte. */
  toUnicode: string;
  /** Bytes the server cannot convert (U+001A), except 0x3F, which IS the EBCDIC SUB. */
  unmapped: number[];
}

/** Folder where tables are looked up. */
export function ccsidTableDir(): string {
  const env = process.env[CCSID_TABLE_DIR_ENV];
  return path.resolve(env && env.trim() ? env.trim() : CCSID_TABLE_DEFAULT_DIR);
}

/** File name of the table of a CCSID. */
export function ccsidTableFileName(ccsid: number): string {
  return `ccsid-${ccsid}.txt`;
}

const ALL_BYTES_HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'))
  .join('').toUpperCase();

/** SQL statement that produces the line of the file for the given CCSID. */
export function ccsidTableSQL(ccsid: number): string {
  checkCcsidNumber(ccsid);
  return [
    `WITH T(U) AS (SELECT CAST(CAST(CAST(X'${ALL_BYTES_HEX}'`,
    `  AS VARCHAR(256) FOR BIT DATA) AS VARCHAR(256) CCSID ${ccsid})`,
    `  AS VARGRAPHIC(512) CCSID 1200) FROM SYSIBM.SYSDUMMY1)`,
    `SELECT '${CCSID_TABLE_TAG};${ccsid};' CONCAT HEX(U) CONCAT ';' CONCAT`,
    `  HEX(CAST(CAST(U AS VARCHAR(512) CCSID ${ccsid}) AS VARCHAR(512) FOR BIT DATA)) AS TABLE_LINE`,
    `FROM T`,
  ].join('\n');
}

/** Instructions to obtain the table of a CCSID (text of the error messages). */
export function ccsidTableInstructions(ccsid: number): string {
  return [
    `To use CCSID ${ccsid}: run on the IBM i system (e.g. ACS, "Run SQL Scripts") the statement`,
    ccsidTableSQL(ccsid),
    `and copy the line it returns (it starts with ${CCSID_TABLE_TAG};${ccsid};) into the file`,
    path.join(ccsidTableDir(), ccsidTableFileName(ccsid)),
    `(folder: environment variable ${CCSID_TABLE_DIR_ENV}, otherwise ${CCSID_TABLE_DEFAULT_DIR} in the working directory).`,
  ].join('\n');
}

function checkCcsidNumber(ccsid: number): void {
  if (!Number.isInteger(ccsid) || ccsid < 1 || ccsid > 65534) {
    throw new CcsidTableError(ccsid, undefined, `CCSID not valid: ${ccsid}`);
  }
}

const hex2 = (n: number): string => n.toString(16).padStart(2, '0').toUpperCase();

/**
 * Reads and checks the line produced by `ccsidTableSQL`. Spaces and line
 * breaks are ignored (a copy and paste may split the line).
 * `expectedCcsid`: if given, it must match.
 */
export function parseCcsidTable(text: string, expectedCcsid?: number, file?: string): CcsidTable {
  const where = file ? ` (${file})` : '';
  const fail = (ccsid: number | undefined, msg: string): never => {
    throw new CcsidTableError(ccsid, file, `CCSID table${where}: ${msg}`);
  };
  const line = text.replace(/^﻿/, '').replace(/\s+/g, '');
  const parts = line.split(';');
  if (parts[0].toUpperCase() === CCSID_TABLE_TAG && parts.length < 4) {
    fail(expectedCcsid, `incomplete line (${parts.length} parts of 4): was it copied entirely?`);
  }
  if (parts.length !== 4 || parts[0].toUpperCase() !== CCSID_TABLE_TAG) {
    fail(expectedCcsid, `the line must have the form ${CCSID_TABLE_TAG};<ccsid>;<hexadecimal>;<hexadecimal>`);
  }
  const ccsid = /^\d+$/.test(parts[1]) ? Number(parts[1]) : NaN;
  if (!Number.isInteger(ccsid) || ccsid < 1 || ccsid > 65534) fail(expectedCcsid, `CCSID not valid: '${parts[1]}'`);
  if (expectedCcsid !== undefined && ccsid !== expectedCcsid) {
    fail(expectedCcsid, `it contains the table of CCSID ${ccsid}, not of ${expectedCcsid}`);
  }
  const [u, b] = [parts[2], parts[3]];
  if (!/^[0-9A-Fa-f]{1024}$/.test(u)) fail(ccsid, `the first hexadecimal part must have 1024 digits (it has ${u.length}): was the line copied entirely?`);
  if (!/^[0-9A-Fa-f]{512}$/.test(b))  fail(ccsid, `the second hexadecimal part must have 512 digits (it has ${b.length}): was the line copied entirely?`);

  const ubuf = Buffer.from(u, 'hex');
  let toUnicode = '';
  for (let i = 0; i < 256; i++) toUnicode += String.fromCharCode(ubuf.readUInt16BE(i * 2));
  const back = Buffer.from(b, 'hex');

  const unmapped: number[] = [];
  const bad: number[] = [];
  for (let i = 0; i < 256; i++) {
    const c = toUnicode.charCodeAt(i);
    if (c >= 0xD800 && c <= 0xDFFF) bad.push(i);   // half of a UTF-16 character: not single-byte
    else if (c === 0x1A && i !== 0x3F) unmapped.push(i);
    else if (back[i] !== i) bad.push(i);
  }
  if (bad.length) {
    fail(ccsid, `the server does not convert these bytes back to their original value: ${bad.map(hex2).join(' ')}. ` +
      'The table cannot be used safely (CCSID not single-byte?)');
  }
  return { ccsid, toUnicode, unmapped };
}

/** Reads the file of a table; `undefined` if it does not exist. */
export function readCcsidTableFile(file: string, expectedCcsid?: number): CcsidTable | undefined {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new CcsidTableError(expectedCcsid, file, `CCSID table (${file}): file not readable: ${(err as Error).message}`);
  }
  return parseCcsidTable(text, expectedCcsid, file);
}

/** Looks up the table of the CCSID in the tables folder; `undefined` if it is not there. */
export function findCcsidTable(ccsid: number): CcsidTable | undefined {
  return readCcsidTableFile(path.join(ccsidTableDir(), ccsidTableFileName(ccsid)), ccsid);
}
