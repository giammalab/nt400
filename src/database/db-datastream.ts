import { DataStream } from '../signon/datastream';
import { EbcdicConverter } from '../signon/ebcdic';
import { ParamValue, encodeParam } from './db-types';

// ── Constants ─────────────────────────────────────────────────

export const DB_SERVER_ID   = 0xE004; // SQL server
export const DB_SERVER_PORT = 8471;

// Operation Result Bitmap
export const ORS = {
  RETURN_DATA:       0x80000000,  // Bit 1 — send the reply immediately
  MESSAGE_ID:        0x40000000,  // Bit 2
  FIRST_LEVEL_TEXT:  0x20000000,  // Bit 3
  SECOND_LEVEL_TEXT: 0x10000000,  // Bit 4
  DATA_FORMAT:       0x08000000,  // Bit 5 — column descriptors
  RESULT_DATA:       0x04000000,  // Bit 6 — data rows
  SQLCA:             0x02000000,  // Bit 7 — SQL communications area
  SERVER_ATTRIBUTES: 0x01000000,  // Bit 8
  PARAMETER_MARKER_FORMAT: 0x00800000,
} as const;

/**
 * ORS bit REPLY_RLE_COMPRESSION (JT400 DBBaseRequestDS): when set the
 * server COMPRESSES the large replies (CP 0x3832). Never used: the
 * compressed replies are not decoded.
 */
export const ORS_REPLY_RLE_COMPRESSION = 0x00040000;

/** ORS copied from JT400 without the REPLY_RLE_COMPRESSION bit. */
export function ORS_NO_RLE(ors: number): number {
  return (ors & ~ORS_REPLY_RLE_COMPRESSION) >>> 0;
}

// Function IDs
export const FUNC = {
  SET_ATTRIBUTES:       0x1F80,
  CREATE_RPB:           0x1D00,
  CHANGE_RPB:           0x1D03,
  DELETE_RPB:           0x1D02,
  PREPARE_DESCRIBE:     0x1803,
  OPEN_DESCRIBE:        0x1804,
  DESCRIBE_PARM_MARKER: 0x1802,
  CHANGE_DESCRIPTOR:    0x1E00,
  OPEN_DESCRIBE_FETCH:  0x180E,
  FETCH:                0x180B,
  CLOSE:                0x180A,
  EXECUTE:              0x1805,
  EXECUTE_IMMEDIATE:    0x1806,
  COMMIT:               0x1807,
  ROLLBACK:             0x1808,
  EXECUTE_OPEN_DESCRIBE: 0x1812,
  LOB_READ:              0x1816,
  LOB_WRITE:             0x1817,
  DELETE_DESCRIPTOR:     0x1E01,  // JT400 sends it without RETURN_DATA (no reply)
} as const;

// Fetch scroll options — CP 0x380E, 2 bytes, as JT400.
// RELATIVE and ABSOLUTE are followed by 4 more bytes (signed for
// RELATIVE) with the value — see addParamFetchOrientation().
export const FETCH_NEXT     = 0x0000;
export const FETCH_FIRST    = 0x0002;
export const FETCH_RELATIVE = 0x0007;
export const FETCH_ABSOLUTE = 0x0008;
// LAST and PREVIOUS have no dedicated code here — JT400 itself
// implements last() by draining with FETCH_NEXT until the real end
// (the last, smaller block is the real tail of the table).
// nt400 implements them on top of FETCH_RELATIVE/FETCH_ABSOLUTE.

// CP 0x380D in OPEN_DESCRIBE_FETCH — scroll type of the cursor.
// Normal (forward-only) cursors use 0x0000; below the two values
// for scrolling, which differ only in sensitivity.
export const CURSOR_FORWARD_ONLY        = 0x0000;
export const CURSOR_SCROLL_SENSITIVE    = 0x0001;
export const CURSOR_SCROLL_INSENSITIVE  = 0x0002;

/**
 * Scale/precision to write in the extended CHANGE_DESCRIPTOR (CP 0x381E),
 * as JT400 sends them:
 *   CHAR(2)        server 0x3813: +8=2, +10=0   → JT400: scale 0, precision 2
 *   NUMERIC(6,0)   server: scale 0, prec 6      → JT400: 0 / 6
 *   NUMERIC(6,2)   server: scale 2, prec 6      → JT400: 2 / 6
 *   DECIMAL(13,0)  server: scale 0, prec 13     → JT400: 0 / 13
 *   INTEGER        server: scale 0, prec 9      → JT400: 0 / 10
 *   SMALLINT       server prec 4                → JT400: 0 / 5
 *   BIGINT         server prec 19               → JT400: 0 / 19
 *   VARCHAR(20)    len 22, server +8=20         → JT400: 0 / 20 (= len-2)
 *   DATE / TIME    len 10 / 8                   → JT400: 0 / 10, 0 / 8
 *   TIMESTAMP      len 26, server +8=26 +10=6   → JT400: 6 / 26
 *   DOUBLE / REAL  (type 480) len 8 / 4         → JT400: 0 / 53, 0 / 24
 *   CLOB/BLOB locator (964/960) len 4           → JT400: 0 / 0
 * Note: for the character/date types the server puts the length at +8
 * (where the reader reads "scale") and the scale, if any, at +10; JT400
 * always sends back scale at +8 and precision at +10.
 */
export function extendedPrecisionScale(
  p: { sqlType: number; length: number; scale: number; precision?: number }
): { scale: number; precision: number } {
  const baseType = p.sqlType & 0xFFFE;
  switch (baseType) {
    case 452: case 468:                       // CHAR, GRAPHIC
    case 912:                                 // BINARY
    case 384: case 388:                       // DATE, TIME
      return { scale: 0, precision: p.length };
    case 448: case 456:                       // VARCHAR, LONG VARCHAR
    case 908:                                 // VARBINARY
      return { scale: 0, precision: p.length - 2 };
    case 392:                                 // TIMESTAMP: scale = fractional digits (server +10)
      return { scale: p.precision ?? 6, precision: p.length };
    case 496: return { scale: 0, precision: 10 };   // INTEGER
    case 500: return { scale: 0, precision: 5 };    // SMALLINT
    case 492: return { scale: 0, precision: 19 };   // BIGINT
    case 480: return { scale: 0, precision: p.length === 4 ? 24 : 53 };  // REAL / DOUBLE
    case 960: case 964: case 968:             // BLOB / CLOB / DBCLOB locator
      return { scale: 0, precision: 0 };
    case 484: case 488:                       // DECIMAL, NUMERIC
      return { scale: p.scale, precision: p.precision ?? p.length };
    default:
      return { scale: p.scale ?? 0, precision: p.precision ?? p.length };
  }
}

/**
 * Base class for the Database Server datastreams.
 *
 * Header layout (40 bytes = 20 header + 20 template):
 *   offset 0   (4)  total LL
 *   offset 6   (2)  Server ID = 0xE004
 *   offset 16  (2)  Template length = 20
 *   offset 18  (2)  Function ID (request/reply ID)
 *   offset 20  (4)  Operation Result Bitmap
 *   offset 24  (4)  Reserved
 *   offset 28  (2)  Return ORS handle
 *   offset 30  (2)  Fill ORS handle
 *   offset 32  (2)  Based-on ORS handle
 *   offset 34  (2)  RPB handle
 *   offset 36  (2)  Parameter marker descriptor handle
 *   offset 38  (2)  Parameter count
 *   offset 40+      LL-CP parameters
 */
export class DBRequest extends DataStream {
  private _currentOffset: number;
  private _paramCount:    number;

  constructor(
  functionId:       number,
  orsBitmap:        number,
  rpbId:            number = 0,
  descriptorHandle: number = 0
) {
  super(Buffer.alloc(512));
  this._currentOffset = 40;
  this._paramCount    = 0;

  this.setServerID(DB_SERVER_ID);
  this.setTemplateLen(20);
  this.setReqRepID(functionId);

  this.set32bit(orsBitmap,       20);
  this.set32bit(0,               24);
  this.set16bit(rpbId,           28);  // Return ORS
  this.set16bit(rpbId,           30);  // Fill ORS
  this.set16bit(0,               32);  // Based-on ORS
  this.set16bit(rpbId,           34);  // RPB handle
  this.set16bit(descriptorHandle,36);  // PM descriptor handle
  // param count at offset 38
}
  
  setTemplateParamCount(count: number): void {
  this.set16bit(count, 38);
}
  setCorrId(id: number): void {
   this.set32bit(id, 12);  // bytes 12-15
  }

  // ── addParameter overloads ──────────────────────────────────

  addParamByte(cp: number, value: number): void {
    this._ensureCapacity(6 + 1);
    this.set32bit(7,  this._currentOffset);
    this.set16bit(cp, this._currentOffset + 4);
    this.set8bit(value, this._currentOffset + 6);
    this._currentOffset += 7;
    this._paramCount++;
  }

  addParamShort(cp: number, value: number): void {
    this._ensureCapacity(6 + 2);
    this.set32bit(8,  this._currentOffset);
    this.set16bit(cp, this._currentOffset + 4);
    this.set16bit(value, this._currentOffset + 6);
    this._currentOffset += 8;
    this._paramCount++;
  }

  addParamInt(cp: number, value: number): void {
    this._ensureCapacity(6 + 4);
    this.set32bit(10, this._currentOffset);
    this.set16bit(cp, this._currentOffset + 4);
    this.set32bit(value, this._currentOffset + 6);
    this._currentOffset += 10;
    this._paramCount++;
  }

  /**
   * Encodes CP 0x380E (FETCH orientation) — 2 bytes of code,
   * optionally followed by 4 more bytes with a value (signed
   * for FETCH_RELATIVE, 1-based position for FETCH_ABSOLUTE).
   * See the FETCH_* constants above. The 4-byte value is written
   * SIGNED (Buffer.writeInt32BE directly, not set32bit, to be safe:
   * set32bit is not guaranteed to handle negative values correctly).
   */
  addParamFetchOrientation(orientation: number, value?: number): void {
    const hasValue = value !== undefined;
    const dataSize = hasValue ? 6 : 2;

    this._ensureCapacity(6 + dataSize);
    this.set32bit(6 + dataSize, this._currentOffset);
    this.set16bit(0x380E, this._currentOffset + 4);
    let off = this._currentOffset + 6;

    this.set16bit(orientation, off); off += 2;
    if (hasValue) {
      this.data.writeInt32BE(value, off); off += 4;
    }

    this._currentOffset = off;
    this._paramCount++;
  }

  /**
   * Parameters of a LOB read request (FUNC.LOB_READ = 0x1816),
   * as JT400. handle is the 4-byte handle read from the row (see
   * LobLocator in db-types.ts), lobIndex is the 1-based index among
   * the LOB columns of the query only (not the position among all
   * the columns).
   *
   * CP 0x381a/0x381b/0x3821 are flags whose precise meaning is not
   * decoded one by one — the values here are those JT400 sends in
   * every read request, so they are fixed constants rather than
   * configurable parameters.
   */
  addParamLobRead(handle: number, maxLength: number, lobIndex: number): void {
    this.addParamInt(0x3818, handle);
    this.addParamInt(0x3819, maxLength);
    this.addParamInt(0x381a, 0);
    this.addParamByte(0x381b, 0xF0);
    this.addParamByte(0x3821, 0xF1);
    this.addParamInt(0x3828, lobIndex);
  }

  /**
   * Parameters of a LOB_WRITE (0x1817), as JT400: 3822=F0, 3818 handle
   * of the locator (assigned by the server in CP 0x3813, field +17),
   * 3819 length, 381A offset 0, 381B F0, 381D = CCSID 0xFFFF + len(4) +
   * data (CLOB already converted to the CCSID of the column, raw BLOB).
   * Even a 100KB value goes in a single request.
   */
  addParamLobWrite(handle: number, data: Buffer): void {
    this.addParamByte(0x3822, 0xF0);
    this.addParamInt(0x3818, handle);
    this.addParamInt(0x3819, data.length);
    this.addParamInt(0x381a, 0);
    this.addParamByte(0x381b, 0xF0);
    const value = Buffer.alloc(6 + data.length);
    value.writeUInt16BE(0xFFFF, 0);
    value.writeUInt32BE(data.length, 2);
    data.copy(value, 6);
    this.addParamBytes(0x381d, value);
  }

  addParamBytes(cp: number, value: Buffer): void {
    const len = value.length;
    this._ensureCapacity(6 + len);
    this.set32bit(6 + len, this._currentOffset);
    this.set16bit(cp,       this._currentOffset + 4);
    value.copy(this.data,   this._currentOffset + 6);
    this._currentOffset += 6 + len;
    this._paramCount++;
  }

  /**
   * Adds a string with CCSID (2 bytes) + SL (2 bytes) + UTF-16BE data.
   * Used for statement text, cursor name, statement name.
   */
  addParamString(cp: number, value: string): void {
    const strBuf = Buffer.from(value, 'utf16le').swap16(); // UTF-16BE
    const len    = strBuf.length;
    this._ensureCapacity(6 + 4 + len);
    this.set32bit(6 + 4 + len, this._currentOffset);
    this.set16bit(cp,           this._currentOffset + 4);
    this.set16bit(1200,         this._currentOffset + 6);  // CCSID UTF-16
    this.set16bit(len,          this._currentOffset + 8);  // SL
    strBuf.copy(this.data,      this._currentOffset + 10);
    this._currentOffset += 6 + 4 + len;
    this._paramCount++;
  }

  addParamStringExtended(cp: number, value: string): void {
    const encoded = Buffer.from(value, 'utf16le').swap16();
    const len     = encoded.length;
    this._ensureCapacity(12 + len);            // LL(4)+CP(2)+CCSID(2)+SL(4)+data
    this.set32bit(12 + len,  this._currentOffset);       // LL = 12 + len
    this.set16bit(cp,         this._currentOffset + 4);  // CP
    this.set16bit(0x34B0,     this._currentOffset + 6);  // CCSID 13488 (UTF-16BE)
    this.set32bit(len,        this._currentOffset + 8);  // SL — 4 bytes!
    encoded.copy(this.data,   this._currentOffset + 12); // data
    this._currentOffset += 12 + len;
    this._paramCount++;
  }

  /**
   * CHANGE_DESCRIPTOR in extended format (CP 0x381E): 16-byte header +
   * 64-byte fields. Field layout from JT400 DBExtendedDataFormat:
   * +0 LL, +2 sqlType, +4 length(4), +8 scale(2),
   * +10 precision(2), +12 CCSID(2). Scale/precision values as JT400
   * sends them: JT400 uses the precision of the type, not always the
   * one declared by the server in CP 0x3813 — see extendedPrecisionScale().
   */
  addParamDescriptorFormatExtended(params: Array<ParamDescriptor & { precision?: number }>): void {
    const FIELD_LEN = 64;
    const recordSize = params.reduce((s, p) => s + p.length, 0);
    const dataSize   = 16 + params.length * FIELD_LEN;  // 16-byte header + 64-byte fields

    this._ensureCapacity(6 + dataSize);
    const base = this._currentOffset;

    this.set32bit(6 + dataSize, base);      // LL
    this.set16bit(0x381E,       base + 4);  // CP

    let off = base + 6;
    // 16-byte header
    this.set32bit(1,              off); off += 4;  // consistency = 1
    this.set32bit(params.length,  off); off += 4;  // nFields (4 bytes)
    this.set32bit(0,              off); off += 4;  // reserved
    this.set32bit(recordSize,     off); off += 4;  // recordSize (4 bytes)

    for (const p of params) {
      const fo = off;
      const { scale, precision } = extendedPrecisionScale(p);
      this.set16bit(FIELD_LEN,          fo);       // field LL = 64
      this.set16bit(p.sqlType | 0x0001, fo + 2);   // sqlType nullable
      this.set32bit(p.length,           fo + 4);   // length — 4 bytes
      this.set16bit(scale,              fo + 8);   // scale
      this.set16bit(precision,          fo + 10);  // precision
      this.set16bit(p.ccsid,            fo + 12);  // CCSID
      // fo+14..fo+63 = zeros
      off += FIELD_LEN;
    }

    this._currentOffset = off;
    this._paramCount++;
  }

addParamDescriptorFormatOriginal(params: ParamDescriptor[]): void {
  const FIELD_LEN = 54;
  const dataSize  = 8 + params.length * FIELD_LEN;

  this._ensureCapacity(6 + dataSize);
  this.set32bit(6 + dataSize, this._currentOffset);
  this.set16bit(0x3801, this._currentOffset + 4);
  let off = this._currentOffset + 6;

  this.set32bit(0,             off); off += 4;
  this.set16bit(params.length, off); off += 2;
  const recordSize = params.reduce((s, p) => s + p.length, 0);
  this.set16bit(recordSize,    off); off += 2;

  for (const p of params) {
    const fo = off;
    const baseType = p.sqlType & 0xFFFE;
    // PACKED (484): length=byte count, precision=number of digits (length*2-1)
    // ZONED (488) and the others: length already is the right value
    const precision = baseType === 484 ? (p.length * 2 - 1) : p.length;

    this.set16bit(FIELD_LEN,          fo);
    this.set16bit(p.sqlType | 0x0001, fo + 2);
    this.set16bit(p.length,           fo + 4);   // length (bytes, as from the server)
    this.set16bit(p.scale,            fo + 6);   // scale
    this.set16bit(precision,          fo + 8);
    this.set16bit(p.ccsid,            fo + 10);
    this.set8bit(0,                   fo + 12);
    this.set16bit(0,                  fo + 20);
    this.set16bit(0,                  fo + 22);
    off += FIELD_LEN;
  }

  this._currentOffset = off;
  this._paramCount++;
}

  /**
   * Adds an EBCDIC CCSID 37 string with only CCSID (2 bytes) + data.
   * Used for client functional level and other ASCII parameters.
   */
  addParamStringEbcdic(cp: number, value: string): void {
    const encoded = EbcdicConverter.stringToEbcdic(value);
    const len     = encoded.length;
    this._ensureCapacity(6 + 2 + len);
    this.set32bit(6 + 2 + len, this._currentOffset);
    this.set16bit(cp,           this._currentOffset + 4);
    this.set16bit(37,           this._currentOffset + 6); // CCSID 37
    encoded.copy(this.data,     this._currentOffset + 8);
    this._currentOffset += 6 + 2 + len;
    this._paramCount++;
  }

  addParamStringEbcdicCCSID(cp: number, value: string, ccsid: number): void {
    const encoded = EbcdicConverter.stringToEbcdic(value);
    const len     = encoded.length;
    this._ensureCapacity(10 + len);
    this.set32bit(10 + len,  this._currentOffset);      // LL = 10 + len
    this.set16bit(cp,         this._currentOffset + 4); // CP
    this.set16bit(ccsid,      this._currentOffset + 6); // CCSID
    this.set16bit(len,        this._currentOffset + 8); // SL
    encoded.copy(this.data,   this._currentOffset + 10);// data
    this._currentOffset += 10 + len;
    this._paramCount++;
  }

  /**
   * Adds the Parameter Marker Data Format in the original layout,
   * with CP 0x381E: consistency(4) + recordSize(2) + nFields(2) +
   * for each field: LL(2)+sqlType(2)+len(2)+scale(1)+reserved(1)+
   *                ccsid(2)+reserved(8)+nameLen(2)+nameCCSID(2)
   */

  addParamDescriptorFormat(params: ParamDescriptor[]): void {
  const FIELD_LEN = 22;
  const dataSize  = 6 + 8 + params.length * FIELD_LEN;

  this._ensureCapacity(6 + dataSize);

  this.set32bit(6 + dataSize, this._currentOffset);
  this.set16bit(0x381E,       this._currentOffset + 4);
  let off = this._currentOffset + 6;

  this.set32bit(1,            off); off += 4;  // consistency = 1
  const recordSize = params.reduce((sum, p) => sum + p.length, 0);
  this.set16bit(recordSize,   off); off += 2;
  this.set16bit(params.length, off); off += 2;

  for (const p of params) {
    this.set16bit(FIELD_LEN,         off); off += 2;
    this.set16bit(p.sqlType | 0x0001, off); off += 2;
    this.set16bit(p.length,          off); off += 2;
    this.set8bit(p.scale,            off); off += 1;
    this.set8bit(0,                  off); off += 1;
    this.set16bit(p.ccsid,           off); off += 2;
    this.set32bit(0, off); off += 4;
    this.set32bit(0, off); off += 4;
    this.set16bit(0, off); off += 2;
    this.set16bit(0, off); off += 2;
  }

  this._currentOffset = off;
  this._paramCount++;
}

  /**
   * Finalizes the datastream: sets total length and param count.
   * Call it before sending.
   */
  finalize(): Buffer {
    this.setLength(this._currentOffset);
    this.set16bit(this._paramCount, 38);
    return this.data.slice(0, this._currentOffset);
  }

  private _ensureCapacity(needed: number): void {
    const required = this._currentOffset + needed;
    if (required > this.data.length) {
      // Grows until "required" really fits: doubling only once is
      // not enough for large requests (e.g. a 100KB LOB_WRITE) — the
      // data would be truncated silently while the header declared the
      // full length, and the server would keep waiting (hang).
      let size = this.data.length * 2;
      while (size < required) size *= 2;
      const newBuf = Buffer.alloc(size);
      this.data.copy(newBuf);
      this.data = newBuf;
    }
  }

  /**
 * Adds the Parameter Marker Data to the datastream.
 * Used to pass the values of the ? parameters to the query.
 *
 * Structure (original format CP 0x3811):
 *   consistency token (4) + nParams (2) + for each param:
 *     indicator (2) + length (4) + data (n)
 */
addParamMarkerData(params: ParamValue[], serverCCSID: number = 37): void {
  const bufs: Buffer[] = params.map(p => {
    if (typeof p === 'string') return EbcdicConverter.stringToEbcdic(p);
    return encodeParam(p, serverCCSID);
  });

  const rowSize = bufs.reduce((s, b) => s + b.length, 0);
  const indicatorSize = 2;
  const dataSize = 14 + params.length * indicatorSize + rowSize;

  this._ensureCapacity(6 + dataSize);
  this.set32bit(6 + dataSize, this._currentOffset);
  this.set16bit(0x3811, this._currentOffset + 4);
  let off = this._currentOffset + 6;

  this.set32bit(0,             off); off += 4;  // consistency
  this.set32bit(1,             off); off += 4;  // rowCount = 1
  this.set16bit(params.length, off); off += 2;  // columnCount
  this.set16bit(indicatorSize, off); off += 2;  // indicatorSize
  this.set16bit(rowSize,       off); off += 2;  // rowSize — 2 BYTES!

  for (const p of params) {
    this.set16bit(p === null ? 0xFFFF : 0x0000, off); off += 2;
  }
  for (const buf of bufs) {
    buf.copy(this.data, off); off += buf.length;
  }

  this._currentOffset = off;
  this._paramCount++;
}

/**
 * As addParamMarkerData but with buffers already encoded outside
 * according to the exact SQL type (zoned, packed, etc.) — DBOriginalData format.
 */
/**
 * As addParamDescriptorFormatOriginal, but for the CHANGE_DESCRIPTOR
 * of a stored procedure when the PREPARE answered in the original
 * format (see getParamMarkerDescriptorOriginalWithDirection).
 * Unlike the version for normal queries, here precision/scale are
 * NOT recomputed (e.g. for PACKED) — exactly what the server has
 * just described is sent back, the safest way to "echo" a
 * PREPARE->CHANGE_DESCRIPTOR round trip.
 */
addParamDescriptorFormatOriginalForCall(params: ProcedureParamDescriptor[]): void {
  const FIELD_LEN = 54;
  const dataSize  = 8 + params.length * FIELD_LEN;

  this._ensureCapacity(6 + dataSize);
  this.set32bit(6 + dataSize, this._currentOffset);
  this.set16bit(0x3801, this._currentOffset + 4);
  let off = this._currentOffset + 6;

  this.set32bit(0,             off); off += 4;
  this.set16bit(params.length, off); off += 2;
  const recordSize = params.reduce((s, p) => s + p.length, 0);
  this.set16bit(recordSize,    off); off += 2;

  for (const p of params) {
    const fo = off;
    this.set16bit(FIELD_LEN,          fo);
    this.set16bit(p.sqlType | 0x0001, fo + 2);
    this.set16bit(p.length,           fo + 4);
    this.set16bit(p.scale,            fo + 6);
    this.set16bit(p.precision,        fo + 8);  // value from the server, not recomputed
    this.set16bit(p.ccsid,            fo + 10);
    this.set8bit(0,                   fo + 12);  // the client never declares the direction
    this.set16bit(0,                  fo + 20);
    this.set16bit(0,                  fo + 22);
    off += FIELD_LEN;
  }

  this._currentOffset = off;
  this._paramCount++;
}

/**
 * Encodes the parameters of a query/CALL in the ORIGINAL format
 * (CP 0x3811), used by the OPEN_DESCRIBE_FETCH flow for normal
 * parameterized queries, and by the EXECUTE of a CALL when the
 * PREPARE answered in the original format instead of the extended one.
 */
addParamMarkerDataEncoded(bufs: Buffer[], nulls: boolean[]): void {
  const rowSize = bufs.reduce((s, b) => s + b.length, 0);
  const indicatorSize = 2;
  const dataSize = 14 + bufs.length * indicatorSize + rowSize;

  this._ensureCapacity(6 + dataSize);
  this.set32bit(6 + dataSize, this._currentOffset);
  this.set16bit(0x3811, this._currentOffset + 4);
  let off = this._currentOffset + 6;

  this.set32bit(0,          off); off += 4;  // consistency
  this.set32bit(1,          off); off += 4;  // rowCount
  this.set16bit(bufs.length,off); off += 2;  // columnCount
  this.set16bit(indicatorSize, off); off += 2; // indicatorSize
  this.set16bit(rowSize,    off); off += 2;  // rowSize — 2 bytes

  for (const isNull of nulls) {
    this.set16bit(isNull ? 0xFFFF : 0x0000, off); off += 2;
  }
  for (const buf of bufs) {
    buf.copy(this.data, off); off += buf.length;
  }

  this._currentOffset = off;
  this._paramCount++;
}

/**
 * As addParamMarkerDataEncoded but in EXTENDED format (CP 0x381F),
 * used by the EXECUTE of a stored procedure (CALL). 20-byte header
 * (consistency+rowCount+colCount+indSize+reserved+recordSize),
 * then the indicators (2 bytes each), then the data, as JT400.
 * For the OUT-only positions the caller passes a placeholder of the
 * right length (see outPlaceholder in db-connection.ts).
 */
addParamMarkerDataExtended(bufs: Buffer[], nulls: boolean[]): void {
  const rowSize       = bufs.reduce((s, b) => s + b.length, 0);
  const indicatorSize = 2;
  const dataSize       = 20 + bufs.length * indicatorSize + rowSize;

  this._ensureCapacity(6 + dataSize);
  this.set32bit(6 + dataSize, this._currentOffset);
  this.set16bit(0x381F, this._currentOffset + 4);
  let off = this._currentOffset + 6;

  this.set32bit(1,             off); off += 4;  // consistency
  this.set32bit(1,             off); off += 4;  // rowCount
  this.set16bit(bufs.length,   off); off += 2;  // columnCount
  this.set16bit(indicatorSize, off); off += 2;  // indicatorSize
  this.set32bit(0,             off); off += 4;  // reserved
  this.set32bit(rowSize,       off); off += 4;  // recordSize — 4 bytes

  for (const isNull of nulls) {
    this.set16bit(isNull ? 0xFFFF : 0x0000, off); off += 2;
  }
  for (const buf of bufs) {
    buf.copy(this.data, off); off += buf.length;
  }

  this._currentOffset = off;
  this._paramCount++;
}


}

// ── DBReply — parsing of the reply ───────────────────────────

export interface SQLCA {
  sqlCode:   number;   // 0=ok, <0=error, >0=warning
  sqlState:  string;   // 5 chars e.g. "00000"
  rowCount:  number;   // for INSERT/UPDATE/DELETE
}

export interface ColumnDescriptor {
  name:      string;
  sqlType:   number;
  length:    number;
  precision: number;
  scale:     number;
  ccsid:     number;
  nullable:  boolean;
}

export interface ParamDescriptor {
  sqlType: number;
  length:  number;
  scale:   number;
  ccsid:   number;
}

/**
 * Descriptor of a stored procedure parameter, read from the server
 * (Super Extended format, CP 0x3813 in the reply of the PREPARE_DESCRIBE
 * of a CALL). Unlike ParamDescriptor, it includes the direction
 * — the server knows it from the IBM i catalog of the procedure, the
 * client never declares it.
 */
export interface ProcedureParamDescriptor {
  name:      string;
  sqlType:   number;
  length:    number;
  scale:     number;
  precision: number;
  ccsid:     number;
  direction: 'IN' | 'OUT' | 'INOUT';
  nullable:  boolean;
  /** LOB locator parameters only (Super Extended): handle assigned by the
   *  server, to be used in the LOB_WRITE and as the value in CP 0x381F. */
  lobLocator?: number;
  /** LOB parameters only: maximum size of the column (e.g. 1MB for CLOB(1M)). */
  lobMaxSize?: number;
}

/**
 * Parsing of the generic reply of the Database Server.
 * Reads the LL-CP parameters starting at offset 40.
 */
export class DBReply extends DataStream {
  constructor(data: Buffer) { super(data); }

  getErrorClass(): number {
    return this.data.readUInt16BE(34);
  }

  getReturnCode(): number {
    return this.data.readInt32BE(36);
  }

  getReturnHandle(): number {
    return this.data.readUInt16BE(28);  // Return ORS handle in the template of the reply
  }
  /**
  * Reads the Return ORS handle from the reply — it is the assigned RPB id.
  * Offset 28 in the template of the reply.
  */
  getRPBHandle(): number {
    return this.data.readUInt16BE(28);
  }

  /**
  * Reads the parameter marker descriptor from the PREPARE reply.
  * CP 0x380B = parameter marker format
  * Returns the SQL types of the ? parameters of the query.
  */
getParamMarkerDescriptor(): ParamDescriptor[] {
  // CP 0x3808 = parameter marker format in the PREPARE reply
  const offset = this.findCP(0x3808, 40);
  if (offset === -1) return [];

  const base     = offset + 6;
  const colCount = this.data.readInt16BE(base + 6); // +6 after consistency(4)+reserved(2)
  const FIELD_LEN = 54;
  const fieldBase = base + 8;
  const params: ParamDescriptor[] = [];

  for (let i = 0; i < colCount; i++) {
    const fo     = fieldBase + i * FIELD_LEN;
    if (fo + FIELD_LEN > this.data.length) break;
    const sqlType = this.data.readUInt16BE(fo + 2);
    const rawLen  = this.data.readUInt16BE(fo + 4);
    const scale   = this.data[fo + 6];
    const ccsid   = this.data.readUInt16BE(fo + 10);
    params.push({ sqlType, length: rawLen, scale, ccsid });
  }
  return params;
}

  isOk(): boolean {
    return this.getErrorClass() === 0 && this.getReturnCode() === 0;
  }

getParamMarkerDescriptorExt(): ParamDescriptor[] {
  const off = this.findCP(0x380D, 40);
  if (off === -1) return this.getParamMarkerDescriptor();  // original fallback
  const base = off + 6;
  const n    = this.data.readInt32BE(base + 4);   // nFields
  const out: ParamDescriptor[] = [];
  for (let i = 0; i < n; i++) {
    out.push({
      sqlType: this.data.readUInt16BE(base + 18 + i * 64),
      length:  this.data.readUInt32BE(base + 20 + i * 64),
      scale:   this.data.readInt16BE(base + 24 + i * 64),
      ccsid:   this.data.readUInt16BE(base + 28 + i * 64),
    });
  }
  return out;
}

getColumnDescriptorsExt(serverCCSID: number): ColumnDescriptor[] {
  const off = this.findCP(0x380C, 40);
  if (off === -1) return this.getColumnDescriptors(serverCCSID);  // fallback
  const base = off + 6;
  const n    = this.data.readInt32BE(base + 4);
  const cols: ColumnDescriptor[] = [];
  for (let i = 0; i < n; i++) {
    const sqlType   = this.data.readUInt16BE(base + 18 + i * 64);
    const length    = this.data.readUInt32BE(base + 20 + i * 64);
    const scale     = this.data.readInt16BE(base + 24 + i * 64);
    const precision = this.data.readInt16BE(base + 26 + i * 64);
    const ccsid     = this.data.readUInt16BE(base + 28 + i * 64);
    const nameLen   = this.data.readInt16BE(base + 46 + i * 64);
    const nameCCSID = this.data.readUInt16BE(base + 48 + i * 64);
    const nameRaw   = this.data.slice(base + 50 + i * 64, base + 50 + i * 64 + nameLen);
    const name = (nameCCSID === 1200 || nameCCSID === 13488)
      ? Buffer.from(nameRaw).swap16().toString('utf16le')
      : EbcdicConverter.ebcdicToString(nameRaw, false);
    cols.push({ name, sqlType, length, scale, precision, ccsid } as any);
  }
  return cols;
}

/**
 * Reads the "Super Extended" descriptor (48 bytes per field + variable
 * area for the name). Layout from JT400 DBSuperExtendedDataFormat:
 * fieldDescLL(2)@16, sqlType(2)@18, length(4)@20, scale(2)@24,
 * precision(2)@26, ccsid(2)@28, paramType(1)@30 -- encoded as an
 * EBCDIC digit ('0'=IN, '1'=OUT, '2'=INOUT).
 *
 * @param cp          CP to read from: 0x3813 (parameters, reply
 *                    of the PREPARE_DESCRIBE of a CALL) or 0x3812
 *                    (columns of the result set, reply of the OPEN_DESCRIBE)
 * @param serverCCSID used as a fallback if the name has no CCSID
 *                    of its own
 */
private _readSuperExtendedDescriptor(
  cp: number, serverCCSID: number
): ProcedureParamDescriptor[] {
  const offset = this.findCP(cp, 40);
  if (offset === -1) return [];

  const base   = offset + 6;
  const n      = this.data.readInt32BE(base + 4);
  const STRIDE = 48;
  const out: ProcedureParamDescriptor[] = [];

  // 16-byte header, then the fixed 48-byte blocks (field i at
  // base + 16 + i*48). Each block has at +32 the offset (relative
  // to the start of the block) and at +36 the length of its own
  // variable area, which contains the name in CP 0x3840: JT400
  // DBSuperExtendedDataFormat.getFieldNameLength / findCodePoint
  // (offset_ + 48 + i*48 and offset_ + 52 + i*48, field at offset_ + 16 + i*48).
  // In the result set of a CALL the names do not follow the fixed
  // blocks directly: the fallback below is not enough there.
  const readName = (pos: number, end: number): string | undefined => {
    while (pos + 8 <= end && pos + 8 <= this.data.length) {
      const ll = this.data.readUInt32BE(pos);
      if (ll < 6 || pos + ll > this.data.length) return undefined;
      if (this.data.readUInt16BE(pos + 4) === 0x3840) {
        const nameCCSID = this.data.readUInt16BE(pos + 6);
        return EbcdicConverter.ebcdicToString(
          this.data.slice(pos + 8, pos + ll), true, nameCCSID || serverCCSID
        );
      }
      pos += ll;
    }
    return undefined;
  };

  const names: string[] = [];
  for (let i = 0; i < n; i++) {
    const fieldStart = base + 16 + i * STRIDE;
    if (fieldStart + STRIDE > this.data.length) break;
    const varOff = this.data.readInt32BE(fieldStart + 32);
    const varLen = this.data.readInt32BE(fieldStart + 36);
    const name = varOff > 0 && varLen >= 8
      ? readName(fieldStart + varOff, fieldStart + varOff + varLen)
      : undefined;
    names.push(name ?? '');
  }

  // Fallback: names in sequence right after the fixed blocks.
  if (!names.some(nm => nm !== '')) {
    names.length = 0;
    let namePos = base + 16 + n * STRIDE;
    while (namePos + 8 <= this.data.length && names.length < n) {
      const ll = this.data.readUInt32BE(namePos);
      if (ll < 6 || ll > this.data.length - namePos) break;
      if (this.data.readUInt16BE(namePos + 4) !== 0x3840) break;
      names.push(readName(namePos, namePos + ll) ?? '');
      namePos += ll;
    }
  }

  const PARAM_TYPE_MAP: Record<number, ProcedureParamDescriptor['direction']> = {
    0xF0: 'IN',
    0xF1: 'OUT',
    0xF2: 'INOUT',
  };

  for (let i = 0; i < n; i++) {
    const fo = base + i * STRIDE;
    if (fo + STRIDE > this.data.length) break;

    const sqlType    = this.data.readUInt16BE(fo + 18);
    const nullable   = (sqlType & 0x0001) === 1;
    const length     = this.data.readUInt32BE(fo + 20);
    const scale      = this.data.readInt16BE(fo + 24);
    const precision  = this.data.readInt16BE(fo + 26);
    const ccsid      = this.data.readUInt16BE(fo + 28);
    const paramType  = this.data[fo + 30];
    const direction  = PARAM_TYPE_MAP[paramType] ?? 'IN';

    // LOB locator: JT400 DBSuperExtendedDataFormat.getFieldLOBLocator
    // reads 4 bytes at offset_+33 and getFieldLOBMaxSize at offset_+42
    // — that is +17 and +26 from the start of the field (e.g. handle
    // 0x100/0x200, max size 0x00100000 for CLOB(1M)).
    const baseType = sqlType & 0xFFFE;
    const isLocator = baseType === 960 || baseType === 964 || baseType === 968;

    out.push({
      name: names[i] ?? '',
      sqlType, length, scale, precision, ccsid, direction, nullable,
      ...(isLocator ? {
        lobLocator: this.data.readUInt32BE(fo + 33),
        lobMaxSize: this.data.readUInt32BE(fo + 42),
      } : {}),
    });
  }
  return out;
}

/**
 * Descriptor of the parameters of a stored procedure (CP 0x3813,
 * reply of the PREPARE_DESCRIBE of a CALL) -- includes the direction
 * of each parameter, read from the server.
 */
getParamMarkerDescriptorSuperExtended(serverCCSID: number): ProcedureParamDescriptor[] {
  return this._readSuperExtendedDescriptor(0x3813, serverCCSID);
}

/**
 * Descriptor of the columns of the result set of a stored procedure
 * (CP 0x3812, reply of the OPEN_DESCRIBE) -- same Super Extended
 * format; here "direction" has no meaning for a column (the server
 * fills it anyway, typically with IN/0xF0: it is ignored by whoever
 * consumes this as ColumnDescriptor).
 */
getColumnDescriptorsSuperExtended(serverCCSID: number): ColumnDescriptor[] {
  return this._readSuperExtendedDescriptor(0x3812, serverCCSID).map(p => ({
    name: p.name, sqlType: p.sqlType, length: p.length,
    precision: p.precision, scale: p.scale, ccsid: p.ccsid,
    nullable: p.nullable,
  }));
}

/**
 * Column descriptors with automatic detection of the negotiated format
 * (SET_ATTRIBUTES CP 0x3821): CP 0x3812 = Super Extended (F2),
 * CP 0x380C = Extended (F1), otherwise original format.
 */
getColumnDescriptorsAuto(serverCCSID: number): ColumnDescriptor[] {
  if (this.findCP(0x3812, 40) !== -1) return this.getColumnDescriptorsSuperExtended(serverCCSID);
  if (this.findCP(0x380C, 40) !== -1) return this.getColumnDescriptorsExt(serverCCSID);
  return this.getColumnDescriptors(serverCCSID);
}

/**
 * Date/time formats the server used for DATE and TIME of this
 * result set: header of the Super Extended descriptor (CP 0x3812),
 * 1 byte each at +8 date format, +9 time format, +10 date
 * separator, +11 time separator (JT400 DBSuperExtendedDataFormat.
 * getDateFormat/getTimeFormat/getDateSeparator/getTimeSeparator).
 * E.g. format of the job dmy/hms: 02 00 ff 00 (DATE '31/12/26', TIME
 * '23:59:58'); with ISO 05 02 01 00.
 * The format codes are the same as in SET_ATTRIBUTES
 * (DATE_FORMAT_CODES/TIME_FORMAT_CODES); the separators are not exposed
 * (meaning of the codes not verified).
 * null if the reply has no Super Extended descriptor.
 *
 * WARNING: the header reflects the formats set with SET_ATTRIBUTES
 * only in the RPB flow (the one of JT400). In the "simple" PREPARE
 * without RPB it always keeps the format of the job, even if the data
 * arrives in the requested format: that is why IBMiDatabase gives
 * precedence to the format requested by the connection.
 */
getDateTimeFormatInfo(): DateTimeFormatInfo | null {
  const offset = this.findCP(0x3812, 40);
  if (offset === -1 || this.data.readUInt32BE(offset) < 6 + 12) return null;
  const base = offset + 6;
  const dateFormatCode = this.data.readUInt8(base + 8);
  const timeFormatCode = this.data.readUInt8(base + 9);
  return {
    dateFormat: dateFormatName(dateFormatCode),
    timeFormat: timeFormatName(timeFormatCode),
    dateFormatCode,
    timeFormatCode,
  };
}

/**
 * Descriptor of the parameters of a stored procedure when the
 * server answers in the ORIGINAL format (CP 0x3808 with a real
 * payload, not the simple empty flag used for normal queries) —
 * which happens with extendedFormats=false, where JT400 gets the
 * Super Extended format (CP 0x3813).
 * Layout per field (54 bytes, the same "original" layout, with a
 * 2-byte scale, not 1 — the only difference from the
 * getParamMarkerDescriptor() used for normal queries, where scale
 * is always 0 and the difference has no visible effect):
 * fieldDescLen(2)@0, sqlType(2)@2,
 * length(2)@4, scale(2)@6, precision(2)@8, ccsid(2)@10, paramType(1)@12, nameLength(2)@20, name@24.
 *
 * The number of fields is computed from the available bytes (LL of the
 * CP minus the header) instead of relying on a single "colCount" field
 * in the header, whose exact position for stored procedures does not
 * match the one used by normal queries — more robust.
 */
getParamMarkerDescriptorOriginalWithDirection(serverCCSID: number): ProcedureParamDescriptor[] {
  const offset = this.findCP(0x3808, 40);
  if (offset === -1) return [];

  const ll          = this.data.readUInt32BE(offset);
  const payloadEnd  = offset + ll;
  const base        = offset + 6;
  const fieldsStart = base + 8;
  const FIELD_LEN   = 54;
  const n           = Math.floor((payloadEnd - fieldsStart) / FIELD_LEN);

  const PARAM_TYPE_MAP: Record<number, ProcedureParamDescriptor['direction']> = {
    0xF0: 'IN',
    0xF1: 'OUT',
    0xF2: 'INOUT',
  };

  const out: ProcedureParamDescriptor[] = [];
  for (let i = 0; i < n; i++) {
    const fo = fieldsStart + i * FIELD_LEN;
    if (fo + FIELD_LEN > payloadEnd) break;

    const sqlType    = this.data.readUInt16BE(fo + 2);
    const nullable   = (sqlType & 0x0001) === 1;
    const length     = this.data.readUInt16BE(fo + 4);
    const scale      = this.data.readInt16BE(fo + 6);
    const precision  = this.data.readInt16BE(fo + 8);
    const ccsid      = this.data.readUInt16BE(fo + 10);
    const paramType  = this.data[fo + 12];
    const direction  = PARAM_TYPE_MAP[paramType] ?? 'IN';

    const nameLen = this.data.readUInt16BE(fo + 20);
    const nameBuf = this.data.slice(fo + 24, fo + 24 + nameLen);
    const name    = EbcdicConverter.ebcdicToString(nameBuf, true, serverCCSID);

    out.push({ name, sqlType, length, scale, precision, ccsid, direction, nullable });
  }
  return out;
}

/**
 * Tries first the Super Extended format (CP 0x3813 — the one JT400
 * uses), then falls back on the original format with direction (CP
 * 0x3808 with a real payload, with extendedFormats=false). Method to
 * use in callProcedure() instead of choosing a format in advance.
 */
getParamMarkerDescriptorForCall(serverCCSID: number): ProcedureParamDescriptor[] {
  const superExt = this.getParamMarkerDescriptorSuperExtended(serverCCSID);
  if (superExt.length > 0) return superExt;
  return this.getParamMarkerDescriptorOriginalWithDirection(serverCCSID);
}


/**
 * Reads the value returned by a FUNC.LOB_READ (0x1816).
 * CP 0x3810 carries a status code + the real length of the value
 * (last 4 bytes); CP 0x380f carries the real value — CCSID(2) +
 * length(4) + raw data (EBCDIC for CLOB/DBCLOB, not converted for
 * BLOB — the conversion is done by the caller according to the
 * sqlType of the LobLocator, not here).
 *
 * Returns null if CP 0x380f is not present (e.g. a length-only
 * read, which readLob() never does).
 */
getLobValue(): { ccsid: number; length: number; data: Buffer } | null {
  const offset = this.findCP(0x380f, 40);
  if (offset === -1) return null;
  const ll   = this.data.readUInt32BE(offset);
  const base = offset + 6;
  const ccsid  = this.data.readUInt16BE(base);
  const length = this.data.readUInt32BE(base + 2);
  const data   = this.data.slice(base + 6, offset + ll);
  return { ccsid, length, data };
}

getResultDataExt(): Buffer | null {
  const off = this.findCP(0x380E, 40);
  if (off === -1) return this.getResultData();  // original format fallback
  const base       = off + 6;
  const rowCount   = this.data.readInt32BE(base + 4);
  const colCount   = this.data.readInt16BE(base + 8);
  const indSize    = this.data.readInt16BE(base + 10);
  const rowSize    = this.data.readInt32BE(base + 16);
  const indStart   = base + 20;
  const dataStart  = indStart + rowCount * colCount * indSize;
  return this.data.slice(dataStart, dataStart + rowCount * rowSize);
}

getResultDataOriginalWide(): Buffer | null {
  const offset = this.findCP(0x3806, 40);
  if (offset === -1) return null;
  const base      = offset + 6;
  const rowCount  = this.data.readInt32BE(base + 4);
  const colCount  = this.data.readInt16BE(base + 8);
  const indSize   = this.data.readInt16BE(base + 10);
  const rowSize   = this.data.readInt32BE(base + 16);  // 4 bytes here!
  const indStart  = base + 20;
  const dataStart = indStart + rowCount * colCount * indSize;
  return this.data.slice(dataStart, dataStart + rowCount * rowSize);
}

  /**
 * Finds the offset of the first LL-CP parameter in the DB reply.
 * 
 * The DB reply has an extended template of variable length
 * before the parameters. The start is found by looking for the
 * first valid LL-CP after the fixed 40-byte header.
 */
private _findParamsStart(): number {
  // Strategy: look for the first valid LL (> 6, < totalLen)
  // followed by a CP in the range 0x3800-0x3FFF
  let offset = 40;
  while (offset < this.data.length - 6) {
    const possibleLL = this.data.readUInt32BE(offset);
    const possibleCP = this.data.readUInt16BE(offset + 4);
    if (
      possibleLL >= 6 &&
      possibleLL <= this.data.length - offset &&
      possibleCP >= 0x3800 &&
      possibleCP <= 0x3FFF
    ) {
      return offset;
    }
    offset++;
  }
  return 40; // fallback
}

findCP(cp: number, startOffset: number): number {
  // If startOffset is 40 (default), use the real start of the parameters
  const start = startOffset === 40
    ? this._findParamsStart()
    : startOffset;

  let offset = start;
  while (offset < this.data.length - 5) {
    if (offset + 6 > this.data.length) break;
    const ll = this.data.readUInt32BE(offset);
    if (ll < 6 || ll > this.data.length - offset) break;
    const foundCp = this.data.readUInt16BE(offset + 4);
    if (foundCp === cp) return offset;
    offset += ll;
  }
  return -1;
}

  // ── Reads LL-CP parameters from the reply ──────────────────


/**
 * Rows touched by INSERT/UPDATE/DELETE: SQLERRD(3) of the real SQLCA,
 * CP 0x3807 (layout: SQLCAID 8, SQLCABC 4, SQLCODE 4 @12, SQLERRML 2,
 * SQLERRMC 70, SQLERRP 8, SQLERRD 6×4 @96 → SQLERRD(3) @104).
 */
getRowCount(): number {
  const offset = this.findCP(0x3807, 40);
  if (offset === -1) return 0;
  const ll = this.data.readUInt32BE(offset);
  if (ll < 6 + 108) return 0;
  return this.data.readInt32BE(offset + 6 + 104);
}

/**
 * Real SQLCA of the reply: CP 0x3807, 136 bytes (LL=142). Layout:
 * SQLCODE @12, SQLERRD(3) @104, SQLSTATE @131 (e.g. UPDATE without
 * rows: ec=1 rc=100, SQLCODE 100, SQLSTATE '02000'; OPEN with
 * ec=2 rc=700: SQLCODE 0, SQLSTATE '00000').
 *
 * If the SQLCA is missing (ORS without the SQLCA bit, or truncated CP)
 * it falls back on ec/rc. Defensive: SQLCA present with SQLCODE 0 but
 * negative rc (non-SQL error of the server) → sqlCode = rc, so that
 * _checkError still sees it.
 */
getSQLCA(): SQLCA | null {
  const errorClass = this.getErrorClass();
  const returnCode = this.getReturnCode();

  const offset = this.findCP(0x3807, 40);
  if (offset !== -1 && this.data.readUInt32BE(offset) >= 6 + 136) {
    const base     = offset + 6;
    let   sqlCode  = this.data.readInt32BE(base + 12);
    const sqlState = EbcdicConverter.ebcdicToString(
      this.data.slice(base + 131, base + 136), false
    );
    const rowCount = this.data.readInt32BE(base + 104);
    if (sqlCode === 0 && errorClass !== 0 && returnCode < 0) {
      sqlCode = returnCode;
    }
    return { sqlCode, sqlState, rowCount };
  }

  // SQLCA not present — build it from the return codes

  // No error and no SQLCA → success
  if (errorClass === 0 && returnCode === 0) {
    return { sqlCode: 0, sqlState: '00000', rowCount: 0 };
  }

  // Error without SQLCA — use the error codes
  return {
    sqlCode:  returnCode,
    sqlState: '00000',
    rowCount: 0,
  };
}

getMessageId(): string {
  const offset = this.findCP(0x3800, 40);
  if (offset === -1) return '';
  return EbcdicConverter.ebcdicToString(
    this.data.slice(offset + 6, offset + 13), false
  ).trim();
}

getFirstLevelText(serverCCSID: number): string {
  const offset = this.findCP(0x3801, 40);
  if (offset === -1) return '';
  const ccsid = this.data.readUInt16BE(offset + 6);
  const sl    = this.data.readUInt16BE(offset + 8);
  return this._readString(offset + 10, sl, ccsid || serverCCSID);
}

getColumnDescriptors(serverCCSID: number): ColumnDescriptor[] {
  const offset = this.findCP(0x3805, 40);
  if (offset === -1) return [];

  const base      = offset + 6;  // after LL(4)+CP(2)
  const colCount  = this.data.readInt16BE(base + 4);
  const FIELD_LEN = 54;
  const fieldBase = base + 8;    // header = 8 bytes
  const cols: ColumnDescriptor[] = [];

  for (let i = 0; i < colCount; i++) {
    const fo = fieldBase + i * FIELD_LEN;
    if (fo + FIELD_LEN > this.data.length) break;

    // fo+0  (2): LL = 54
    // fo+2  (2): SQL type
    // fo+4  (2): field length / precision
    // fo+6  (2): scale (byte alto) + ?
    // fo+8  (2): reserved
    // fo+10 (2): CCSID (0 for numerics)
    // fo+12 (8): reserved
    // fo+20 (2): name length
    // fo+22 (2): name CCSID
    // fo+24 (n): name bytes (EBCDIC)

    const sqlType   = this.data.readUInt16BE(fo + 2);
    const nullable  = (sqlType & 0x0001) === 1;
    const baseType  = sqlType & 0xFFFE;
    const rawLen    = this.data.readUInt16BE(fo + 4);
    const scale     = this.data.readUInt16BE(fo + 6);
    const ccsid     = this.data.readUInt16BE(fo + 10);

    const nameLen   = this.data.readUInt16BE(fo + 20);
    const nameCCSID = this.data.readUInt16BE(fo + 22);
    const nameBytes = this.data.slice(fo + 24, fo + 24 + nameLen);
    const name      = EbcdicConverter.ebcdicToString(
      nameBytes, true, nameCCSID || serverCCSID
    );

    let length = rawLen;
    if (isVarType(baseType)) {
      length += 2;                            // VARCHAR + 2-byte prefix
    }
    // NUMERIC (488): length = rawLen (number of digits = number of bytes)

    cols.push({ name, sqlType, length, precision: rawLen, scale, ccsid, nullable });
  }
  return cols;
}



/**
 * Raw payload of the result data (header + indicators + rows), to be
 * passed to parseRows(). Original format: CP 0x3806. With the extended
 * formats (SET_ATTRIBUTES 0x3821=F1/F2) the server uses CP 0x380E
 * instead, with a 20-byte header. The fallback applies only if 0x3806
 * is missing.
 */
getResultData(): Buffer | null {
  let offset = this.findCP(0x3806, 40);
  if (offset === -1) offset = this.findCP(0x380E, 40);
  if (offset === -1) return null;
  const ll = this.data.readUInt32BE(offset);
  // data at offset+6, up to offset+ll
  return this.data.slice(offset + 6, offset + ll);
}

  private _readEbcdic(offset: number, len: number): string {
    return EbcdicConverter.ebcdicToString(
      this.data.slice(offset, offset + len), false
    );
  }

  private _readString(offset: number, len: number, ccsid: number): string {
    if (ccsid === 1200) {
      // UTF-16BE
      return this.data.slice(offset, offset + len).swap16().toString('utf16le');
    }
    return EbcdicConverter.ebcdicToString(
      this.data.slice(offset, offset + len), false, ccsid
    );
  }
}

function isVarType(baseType: number): boolean {
  return baseType === 448 || baseType === 456 ||
         baseType === 464 || baseType === 472 ||
         baseType === 908;
}
// ── Date/time formats ─────────────────────────────────────────
// Value of CP 0x3807 (date format) and 0x3809 (time format) of
// SET_ATTRIBUTES = index of the choice in the JDBC property of JT400
// (JDProperties: "date format" / "time format", in this order).
export const DATE_FORMAT_CODES = {
  julian: 0, mdy: 1, dmy: 2, ymd: 3, usa: 4, iso: 5, eur: 6, jis: 7,
} as const;
export const TIME_FORMAT_CODES = {
  hms: 0, usa: 1, iso: 2, eur: 3, jis: 4,
} as const;
export type DateFormatName = keyof typeof DATE_FORMAT_CODES;
export type TimeFormatName = keyof typeof TIME_FORMAT_CODES;

/** Name of the date format for a code (null = unknown code). */
export function dateFormatName(code: number): DateFormatName | null {
  const codes: Record<string, number> = DATE_FORMAT_CODES;
  return (Object.keys(codes).find(k => codes[k] === code) as DateFormatName | undefined) ?? null;
}

/** Name of the time format for a code (null = unknown code). */
export function timeFormatName(code: number): TimeFormatName | null {
  const codes: Record<string, number> = TIME_FORMAT_CODES;
  return (Object.keys(codes).find(k => codes[k] === code) as TimeFormatName | undefined) ?? null;
}

export interface DateTimeFormatInfo {
  /** Format of the DATE columns (null = not known). */
  dateFormat: DateFormatName | null;
  /** Format of the TIME columns (null = not known). */
  timeFormat: TimeFormatName | null;
  /** Corresponding codes; -1 = not known. */
  dateFormatCode: number;
  timeFormatCode: number;
}
