import { EbcdicConverter } from '../signon/ebcdic';
import { CcsidError, getConverter } from '../ccsid/registry';
import { fromPacked, fromZoned } from '../types/ibmi-types';
import { ColumnDescriptor } from './db-datastream';

/**
 * CHAR/VARCHAR columns with CCSID 65535 (FOR BIT DATA): 'text' = text
 * in the CCSID of the job (default: in real data they are almost always
 * text tagged as binary), 'buffer' = raw bytes. BINARY, VARBINARY and
 * BLOB are always Buffer.
 */
export type BinaryCharsMode = 'text' | 'buffer';

export interface RowDecodeOptions {
  binaryChars?: BinaryCharsMode;
}

/**
 * Text of a column in ITS CCSID (the server sends the bytes as they are
 * stored, not converted).
 * CCSID 0 (not declared) → CCSID of the server. A CCSID not available
 * throws CcsidError with the name of the column.
 */
function decodeColumnText(
  buf: Buffer, col: ColumnDescriptor, ccsid: number, trim: boolean
): string {
  try {
    return getConverter(ccsid).decode(buf, trim);
  } catch (err) {
    if (err instanceof CcsidError) {
      throw new CcsidError(err.ccsid, err.code, `Column ${col.name}: ${err.message}`);
    }
    throw err;
  }
}

/**
 * CHAR/VARCHAR text, or Buffer for the 65535 ones with binaryChars 'buffer'.
 * Trailing spaces: removed from fixed-length fields (CHAR, GRAPHIC: they are
 * padding), kept in VARCHAR/VARGRAPHIC, where they are data written
 * by the application (as JT400).
 */
function decodeCharColumn(
  buf: Buffer, col: ColumnDescriptor, serverCCSID: number, options: RowDecodeOptions,
  trim: boolean
): string | Buffer {
  if (col.ccsid === 65535) {
    if (options.binaryChars === 'buffer') return buf;
    return decodeColumnText(buf, col, serverCCSID, trim);
  }
  return decodeColumnText(buf, col, col.ccsid || serverCCSID, trim);
}

/**
 * IBM i SQL types → JavaScript.
 *
 * The low bit of the type means nullable (0=not null, 1=nullable).
 * We always use baseType = sqlType & 0xFFFE.
 */
export const SQL_TYPES = {
  CHAR:        452,
  VARCHAR:     448,
  BINARY:      912,
  VARBINARY:   908,
  SMALLINT:    500,
  INTEGER:     496,
  BIGINT:      492,
  FLOAT:       480,
  DOUBLE:      480,
  DECIMAL:     484,  // packed decimal
  NUMERIC:     488,  // zoned decimal
  DATE:        384,
  TIME:        388,
  TIMESTAMP:   392,
  CLOB:        408,
  BLOB:        404,
  DBCLOB:      412,
  // Locator types: declared by the server with the Super Extended format
  // (SET_ATTRIBUTES 0x3821=F2): e.g. CLOB column = 965 (CLOB locator,
  // nullable), BLOB column = 961 (BLOB locator, nullable).
  BLOB_LOCATOR:   960,
  CLOB_LOCATOR:   964,
  DBCLOB_LOCATOR: 968,
  // Codes from JT400 SQLDataFactory: 464 SQLVargraphic, 468 SQLGraphic,
  // 472 SQLLongVargraphic.
  VARGRAPHIC:      464,
  GRAPHIC:         468,
  LONG_VARGRAPHIC: 472,
} as const;

/**
 * Reference to a LOB/CLOB/BLOB/DBCLOB value — NOT the value
 * itself. A LOB column, in the row returned by a normal FETCH,
 * never carries the real value — only a 4-byte handle to a
 * server-side locator, which must be resolved explicitly with
 * cursor.readLob(locator) (separate network round trip, never
 * automatic — a LOB can be arbitrarily large).
 */
export interface LobLocator {
  readonly isLobLocator: true;
  readonly handle:   number;
  readonly sqlType:  number;
  readonly ccsid:    number;
  /** 1-based index among the LOB columns of the query only (not the
   *  position among all the columns) — required by the protocol to
   *  identify which LOB is to be read. */
  readonly lobIndex: number;
}

/** true for CLOB(408)/BLOB(404)/DBCLOB(412) and their locators (964/960/968) — compared on the baseType. */
export function isLobType(sqlType: number): boolean {
  const baseType = sqlType & 0xFFFE;
  return baseType === SQL_TYPES.CLOB || baseType === SQL_TYPES.BLOB || baseType === SQL_TYPES.DBCLOB
      || baseType === SQL_TYPES.CLOB_LOCATOR || baseType === SQL_TYPES.BLOB_LOCATOR
      || baseType === SQL_TYPES.DBCLOB_LOCATOR;
}

/** true for BLOB(404) and BLOB locator(960): raw binary data, no conversion. */
export function isBlobType(sqlType: number): boolean {
  const baseType = sqlType & 0xFFFE;
  return baseType === SQL_TYPES.BLOB || baseType === SQL_TYPES.BLOB_LOCATOR;
}

/**
 * Converts a raw value (Buffer) to the corresponding JavaScript type.
 */
export function convertField(
  rawValue: Buffer,
  col: ColumnDescriptor,
  serverCCSID: number,
  lobIndex?: number,
  options: RowDecodeOptions = {}
): unknown {
  if (rawValue.length === 0) return null;

  const baseType = col.sqlType & 0xFFFE;

  switch (baseType) {
    // ── LOB — the column carries only a 4-byte handle to a
    // locator, never the real value.
    // lobIndex is 1-based among the LOB columns only, passed by
    // parseRows(), which keeps the count while walking the columns.
    case 408: // CLOB
    case 404: // BLOB
    case 412: // DBCLOB
    case 964: // CLOB locator   (Super Extended format)
    case 960: // BLOB locator
    case 968: // DBCLOB locator
      return {
        isLobLocator: true,
        handle:   rawValue.readUInt32BE(0),
        sqlType:  col.sqlType,
        ccsid:    col.ccsid,
        lobIndex: lobIndex ?? 1,
      };

    // ── Strings ──────────────────────────────────────────────
    // Each in the CCSID of the column (col.ccsid), not in the one of the
    // server: 37, 500, 1144, 1208... arrive not converted.
    case 452: // CHAR
      return decodeCharColumn(rawValue, col, serverCCSID, options, true);

    case 448: // VARCHAR
    case 456: { // LONG VARCHAR — prefix in BYTES (1208 too)
      const len = rawValue.readUInt16BE(0);
      return decodeCharColumn(rawValue.slice(2, 2 + len), col, serverCCSID, options, false);
    }

    case 468: // GRAPHIC — fixed length, no prefix
      return decodeColumnText(rawValue, col, col.ccsid || serverCCSID, true);

    case 464: // VARGRAPHIC
    case 472: { // LONG VARGRAPHIC — prefix in 2-byte CHARACTERS (JT400 SQLVarcharBase)
      const len = rawValue.readUInt16BE(0) * 2;
      return decodeColumnText(rawValue.slice(2, 2 + len), col, col.ccsid || serverCCSID, false);
    }

    // ── Integers ─────────────────────────────────────────────
    case 500: // SMALLINT
      return rawValue.readInt16BE(0);

    case 496: // INTEGER
      return rawValue.readInt32BE(0);

    case 492: // BIGINT
      return rawValue.readBigInt64BE(0);

    // ── Floating point ───────────────────────────────────────
    case 480: // FLOAT/DOUBLE
      return col.length === 4
        ? rawValue.readFloatBE(0)
        : rawValue.readDoubleBE(0);

    // ── Decimal/Numeric ──────────────────────────────────────
    case 484: // DECIMAL (packed)
      return fromPacked(rawValue, col.scale);

    case 488: // NUMERIC (zoned)
      return fromZoned(rawValue, col.scale);

    // ── Date/Time ────────────────────────────────────────────
    // EBCDIC text as the server sends it: DATE and TIME in the
    // format chosen with dateFormat/timeFormat (default: format of the
    // job; the actual format is in cursor.dateTimeFormat). TIMESTAMP
    // always 'yyyy-mm-dd-hh.mm.ss.ffffff'.
    case 384: { // DATE
      const str = EbcdicConverter.ebcdicToString(rawValue, true, serverCCSID);
      return str;
    }

    case 388: { // TIME
      const str = EbcdicConverter.ebcdicToString(rawValue, true, serverCCSID);
      return str;
    }

    case 392: { // TIMESTAMP
      const str = EbcdicConverter.ebcdicToString(rawValue, true, serverCCSID);
      return str;
    }

    // ── Binary ───────────────────────────────────────────────
    case 912: // BINARY
      return rawValue;

    case 908: { // VARBINARY
      const len = rawValue.readUInt16BE(0);
      return rawValue.slice(2, 2 + len);
    }

    default:
      return rawValue; // type not handled — returns the raw bytes
  }
}

/**
 * Parses a block of result data into row objects.
 *
 * @param data        buffer with the raw data (from DBReply.getResultData())
 * @param columns     column descriptors
 * @param serverCCSID CCSID of the server for the EBCDIC decoding
 */

export function parseRows(
  data: Buffer,
  columns: ColumnDescriptor[],
  serverCCSID: number,
  options: RowDecodeOptions = {}
): Record<string, unknown>[] {
  const rows: Record<string, unknown>[] = [];
  if (data.length < 14) return rows;

  const rowCount = data.readInt32BE(4);
  const colCount = data.readInt16BE(8);
  const indSize  = data.readInt16BE(10);

  if (rowCount === 0 || colCount === 0) return rows;

  // The header format differs depending on the reply:
  // - "extended" (20 bytes): 4-byte recordSize, offset+16
  // - "original"/DBOriginalData (14 bytes): 2-byte recordSize, offset+12
  // The extended one is tried first; if the resulting row count does not
  // add up, we fall back on the original one. With nullable columns
  // (indSize>0) the reply is often in the original format even when
  // other queries on the same connection used the extended one.
  function tryLayout(headerSize: number, recordSize: number) {
    if (recordSize === 0) return null;
    const indStart       = headerSize;
    const indicatorsSize = rowCount * colCount * indSize;
    const dataStart      = indStart + indicatorsSize;
    if (dataStart > data.length) return null;
    const availableBytes = data.length - dataStart;
    const actualRows      = Math.min(rowCount, Math.floor(availableBytes / recordSize));
    // <= 0, not only === 0: a negative recordSize (read as a SIGNED
    // integer from bytes that in this reply format are not a length
    // field at all) gives a negative actualRows that would otherwise
    // slip past this check, be accepted as a "valid" but empty
    // layout, and prevent the correct fallback to the next layout.
    if (actualRows <= 0) return null;
    return { indStart, dataStart, actualRows };
  }

  let layout = data.length >= 20
    ? tryLayout(20, data.readInt32BE(16))       // extended
    : null;
  if (!layout && data.length >= 14) {
    layout = tryLayout(14, data.readInt16BE(12)); // original
  }
  if (!layout) return rows;

  const { indStart, dataStart, actualRows } = layout;
  let offset = dataStart;

  // Computed only once, not per row: the index of a LOB column among
  // the LOB columns only is a property of the POSITION in the query,
  // not of the single row — it is the same for every row even if in
  // a specific row that value is NULL.
  let lobCounter = 0;
  const lobIndices = columns.map(col =>
    isLobType(col.sqlType) ? ++lobCounter : undefined
  );

  for (let r = 0; r < actualRows; r++) {
    const row: Record<string, unknown> = {};
    let colIdx = 0;
    for (const col of columns) {
      if (offset >= data.length) break;

      // The null indicators live in a dedicated block BEFORE the
      // data (already skipped to reach dataStart), not inline in
      // each row — reading them again here would count them twice and
      // misalign every following column by one byte.
      let isNull = false;
      if (indSize > 0) {
        const indOffset = indStart + (r * colCount + colIdx) * indSize;
        const indValue = indSize === 2
          ? data.readInt16BE(indOffset)
          : data[indOffset];
        isNull = indValue !== 0;
      }

      if (isNull) {
        row[col.name] = null;
        offset += isLobType(col.sqlType) ? 4 : col.length;
      } else {
        // LOB column: the row holds only a 4-byte handle to a
        // locator, NEVER the real value — however large the declared
        // type is (e.g. CLOB(1M)); using col.length here would read and
        // advance the offset by a wrong amount, misaligning all the
        // following columns.
        const fieldLength = isLobType(col.sqlType) ? 4 : col.length;
        const rawValue    = data.slice(offset, offset + fieldLength);
        row[col.name]     = convertField(rawValue, col, serverCCSID, lobIndices[colIdx], options);
        offset += fieldLength;
      }
      colIdx++;
    }
    rows.push(row);
  }
  return rows;
}

export type ParamValue = string | number | bigint | boolean | Date | Buffer | null;

/**
 * Converts a JavaScript value to bytes for the Parameter Marker Data
 * (original format). The server knows the expected types from the
 * PREPARE — we send the most natural representation and the server converts.
 */
export function encodeParam(value: ParamValue, serverCCSID: number = 37): Buffer {
  if (value === null) return Buffer.alloc(0);

  if (typeof value === 'string') {
    // String → EBCDIC (EbcdicConverter.stringToEbcdic: serverCCSID is not used)
    return EbcdicConverter.stringToEbcdic(value);
  }
      
  if (typeof value === 'number') {
    if (Number.isInteger(value)) {
      // Integer → BIN(4)
      const buf = Buffer.alloc(4);
      buf.writeInt32BE(value, 0);
      return buf;
    } else {
    // Float → DOUBLE (8 bytes)
      const buf = Buffer.alloc(8);
      buf.writeDoubleBE(value, 0);
      return buf;
    }
  }

  if (typeof value === 'bigint') {
    const buf = Buffer.alloc(8);
    buf.writeBigInt64BE(value, 0);
    return buf;
  }

  if (typeof value === 'boolean') {
    return Buffer.from([value ? 0xF1 : 0xF0]); // EBCDIC '1' or '0'
  }

  if (value instanceof Date) {
    // Date → ISO string in UTF-16BE 'YYYY-MM-DD'
    const str = value.toISOString().substring(0, 10);
    return Buffer.from(str, 'utf16le').swap16();
  }

  if (Buffer.isBuffer(value)) {
    return value;
  }

  return Buffer.alloc(0);
}