/**
 * IBMiTypes — conversion between JavaScript types and native IBM i types.
 *
 * Functions to convert JavaScript data types to the binary
 * formats used by IBM i in program parameters.
 *
 * Supported types:
 *   Zoned decimal   (ZONED / S in DDS)
 *   Packed decimal  (PACKED / P in DDS)
 *   Binary integer  (BIN(4) / BIN(2))
 *   Char            (CHAR / A in DDS)
 *   Date            (DATE *ISO / *EUR / *USA / *JIS)
 *   Indicator       (IND / boolean)
 */

import { EbcdicConverter } from '../signon/ebcdic';
import { getConverter } from '../ccsid/registry';

// ── Zoned Decimal ─────────────────────────────────────────────

/**
 * Converts a number to EBCDIC Zoned Decimal.
 *
 * Each digit takes 1 byte: high nibble = 0xF (zone), low nibble = digit.
 * E.g.: 6170372 with 7 digits → F6 F1 F7 F0 F3 F7 F2
 *
 * @param value   numeric value (may have decimals if decimals > 0)
 * @param digits  total number of digits
 * @param decimals number of decimals (default 0)
 */
export function toZoned(value: number, digits: number, decimals: number = 0): Buffer {
  const factor  = Math.pow(10, decimals);
  const integer = Math.round(Math.abs(value) * factor);
  const str     = integer.toString().padStart(digits, '0');
  const buf     = Buffer.alloc(digits);
  for (let i = 0; i < digits; i++) {
    buf[i] = 0xF0 | parseInt(str[i]);
  }
  // Sign in the zone of the last digit: 0xF positive, 0xD negative
  // (as JT400 AS400ZonedDecimal).
  if (value < 0 && integer !== 0) buf[digits - 1] = 0xD0 | (buf[digits - 1] & 0x0F);
  return buf;
}

/**
 * Reads an EBCDIC Zoned Decimal and converts it to a JavaScript number.
 *
 * @param buf      buffer containing the zoned value
 * @param decimals number of decimals (default 0)
 */
export function fromZoned(buf: Buffer, decimals: number = 0): number {
  let str = '';
  for (let i = 0; i < buf.length; i++) {
    str += (buf[i] & 0x0F).toString();
  }
  // Zone of the last digit 0xD or 0xB = negative (JT400 AS400ZonedDecimal).
  const zone    = buf.length ? buf[buf.length - 1] & 0xF0 : 0xF0;
  const sign    = zone === 0xD0 || zone === 0xB0 ? -1 : 1;
  const integer = parseInt(str, 10);
  const result  = decimals > 0 ? integer / Math.pow(10, decimals) : integer;
  return sign * result;
}

// ── Packed Decimal ────────────────────────────────────────────

/**
 * Converts a number to Packed Decimal.
 *
 * Two digits per byte, last nibble = sign (0xF positive, 0xD negative).
 * E.g.: 6904 with 13 digits → 00 00 00 00 00 06 9F (7 bytes)
 *
 * @param value    numeric value
 * @param digits   total number of digits
 * @param decimals number of decimals (default 0)
 */
export function toPacked(value: number, digits: number, decimals: number = 0): Buffer {
  const bytes   = Math.ceil((digits + 1) / 2);
  const factor  = Math.pow(10, decimals);
  const integer = Math.round(Math.abs(value) * factor);
  const str     = integer.toString().padStart(digits, '0');
  const buf     = Buffer.alloc(bytes, 0x00);

  for (let i = 0; i < digits; i++) {
    const byteIdx = Math.floor(i / 2);
    const nibble  = parseInt(str[i]);
    if (i % 2 === 0) buf[byteIdx] = nibble << 4;
    else             buf[byteIdx] |= nibble;
  }
  // Sign nibble: 0xF = positive, 0xD = negative
  const sign = value < 0 ? 0x0D : 0x0F;
  buf[bytes - 1] = (buf[bytes - 1] & 0xF0) | sign;
  return buf;
}

/**
 * Reads a Packed Decimal and converts it to a JavaScript number.
 *
 * @param buf      buffer containing the packed value
 * @param decimals number of decimals (default 0)
 */
export function fromPacked(buf: Buffer, decimals: number = 0): number {
  let str  = '';
  const lastByte = buf[buf.length - 1];
  const sign     = (lastByte & 0x0F) === 0x0D || (lastByte & 0x0F) === 0x0B ? -1 : 1;

  for (let i = 0; i < buf.length; i++) {
    str += ((buf[i] >> 4) & 0x0F).toString();
    if (i < buf.length - 1) {
      str += (buf[i] & 0x0F).toString();
    }
  }
  // (str is not used: the digits are computed again below)
  str += ((lastByte >> 4) & 0x0F).toString();

  // Digits: two per byte, plus the high nibble of the last byte (the low one is the sign)
  let digits = '';
  for (let i = 0; i < buf.length - 1; i++) {
    digits += ((buf[i] >> 4) & 0x0F).toString();
    digits += (buf[i] & 0x0F).toString();
  }
  digits += ((lastByte >> 4) & 0x0F).toString();

  const integer = parseInt(digits, 10);
  const result  = decimals > 0 ? integer / Math.pow(10, decimals) : integer;
  return sign * result;
}

// ── Binary Integer ────────────────────────────────────────────

/**
 * Converts a number to big-endian BIN(4) (int32).
 */
export function toBin4(value: number): Buffer {
  const buf = Buffer.alloc(4);
  buf.writeInt32BE(value, 0);
  return buf;
}

/**
 * Reads a big-endian BIN(4) and converts it to a number.
 */
export function fromBin4(buf: Buffer): number {
  return buf.readInt32BE(0);
}

/**
 * Converts a number to big-endian BIN(2) (int16).
 */
export function toBin2(value: number): Buffer {
  const buf = Buffer.alloc(2);
  buf.writeInt16BE(value, 0);
  return buf;
}

/**
 * Reads a big-endian BIN(2) and converts it to a number.
 */
export function fromBin2(buf: Buffer): number {
  return buf.readInt16BE(0);
}

/**
 * Converts a number to big-endian BIN(8) (int64).
 */
export function toBin8(value: bigint): Buffer {
  const buf = Buffer.alloc(8);
  buf.writeBigInt64BE(value, 0);
  return buf;
}

/**
 * Reads a big-endian BIN(8) and converts it to a bigint.
 */
export function fromBin8(buf: Buffer): bigint {
  return buf.readBigInt64BE(0);
}

// ── Char ──────────────────────────────────────────────────────

/**
 * Converts a string to a CHAR field of `len` bytes in the given CCSID,
 * padded with the space of that CCSID (0x40 in EBCDIC, U+0020 in a Unicode
 * CCSID). A value longer than the field is truncated, as when a value is
 * moved into a field (never in the middle of a UTF-16 character).
 * Characters that cannot be represented → 0x3F (SUB). CCSID not available →
 * CcsidError.
 *
 * @param value  string to convert
 * @param len    length of the field in bytes
 * @param ccsid  CCSID of the data (default 37; usually the serverCCSID)
 */
export function toChar(value: string, len: number, ccsid: number = 37): Buffer {
  const conv = getConverter(ccsid);
  const pad  = conv.encode(' ', 0x3f);
  const buf  = Buffer.alloc(len);
  for (let i = 0; i + pad.length <= len; i += pad.length) pad.copy(buf, i);
  const encoded = conv.encode(value, 0x3f);
  const n = Math.min(encoded.length, len);
  encoded.copy(buf, 0, 0, n - (n % pad.length));
  return buf;
}

/**
 * Reads an EBCDIC CHAR and converts it to a JavaScript string.
 *
 * @param buf    EBCDIC buffer
 * @param trim   if true, removes the trailing spaces
 * @param ccsid  CCSID for the conversion (default 37)
 */
export function fromChar(buf: Buffer, trim: boolean = true, ccsid: number = 37): string {
  return EbcdicConverter.ebcdicToString(buf, trim, ccsid);
}

// ── Date ──────────────────────────────────────────────────────

/**
 * Supported IBM i date formats.
 */
export type DateFormat = '*ISO' | '*EUR' | '*USA' | '*JIS';

const DATE_FORMATS: Record<DateFormat, { fmt: string; sep: string }> = {
  '*ISO': { fmt: 'YYYY-MM-DD', sep: '-' },
  '*EUR': { fmt: 'DD.MM.YYYY', sep: '.' },
  '*USA': { fmt: 'MM/DD/YYYY', sep: '/' },
  '*JIS': { fmt: 'YYYY-MM-DD', sep: '-' },
};

/**
 * Converts a JavaScript Date to EBCDIC CHAR(10) in the given IBM i format.
 *
 * @param date    date to convert
 * @param format  IBM i date format (default *ISO)
 * @param ccsid   CCSID for the conversion (default 37)
 */
export function toDate(
  date: Date,
  format: DateFormat = '*ISO',
  ccsid: number = 37
): Buffer {
  const y   = date.getFullYear().toString().padStart(4, '0');
  const m   = (date.getMonth() + 1).toString().padStart(2, '0');
  const d   = date.getDate().toString().padStart(2, '0');
  const sep = DATE_FORMATS[format].sep;

  let str: string;
  switch (format) {
    case '*ISO':
    case '*JIS': str = `${y}${sep}${m}${sep}${d}`; break;
    case '*EUR': str = `${d}${sep}${m}${sep}${y}`; break;
    case '*USA': str = `${m}${sep}${d}${sep}${y}`; break;
  }

  return toChar(str, 10, ccsid);
}

/**
 * Reads an EBCDIC CHAR(10) in IBM i format and converts it to a JavaScript Date.
 *
 * @param buf     EBCDIC buffer containing the date
 * @param format  IBM i date format (default *ISO)
 * @param ccsid   CCSID for the conversion (default 37)
 */
export function fromDate(
  buf: Buffer,
  format: DateFormat = '*ISO',
  ccsid: number = 37
): Date {
  const str = fromChar(buf, true, ccsid);
  const sep = DATE_FORMATS[format].sep;
  const parts = str.split(sep);

  let year: number, month: number, day: number;
  switch (format) {
    case '*ISO':
    case '*JIS':
      [year, month, day] = parts.map(Number);
      break;
    case '*EUR':
      [day, month, year] = parts.map(Number);
      break;
    case '*USA':
      [month, day, year] = parts.map(Number);
      break;
  }

  return new Date(year!, month! - 1, day!);
}

// ── Indicator ─────────────────────────────────────────────────

/**
 * Converts a boolean to an IBM i Indicator (1 byte: '1'=true, '0'=false).
 */
export function toIndicator(value: boolean): Buffer {
  return toChar(value ? '1' : '0', 1);
}

/**
 * Reads an IBM i Indicator and converts it to a boolean.
 */
export function fromIndicator(buf: Buffer): boolean {
  return fromChar(buf, true) === '1';
}

// ── *OMIT ─────────────────────────────────────────────────────

/**
 * Creates a buffer of zeros to be used as an *OMIT placeholder.
 * Used for optional parameters not passed to the procedure.
 *
 * @param size  size of the parameter in bytes
 */
export function omit(size: number): Buffer {
  return Buffer.alloc(size, 0x00);
}