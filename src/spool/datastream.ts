import { EbcdicConverter } from '../signon/ebcdic';
import { qsysUpper } from '../ccsid/object-name';

/**
 * Datastreams of the Network Print Server (port 8474, server ID 0xE003).
 *
 * Layout as in JT400 (NPDataStream, NPCodePoint, NPCPAttributeValue,
 * NPCPAttributeIDList, NPAttr*):
 *
 *   20-byte header like the other host servers (len, server ID @6,
 *   correlation @12, template 12 @16, reqRepID @18 = object type,
 *   reply = | 0x8000), then the template:
 *     action(2)@20, flags(4)@22, RC(2)@26, EO(4)@28
 *   then the code points, in ID order: LL(4) CP(2) data.
 *
 * Reply flags: 0x80000000 = more replies follow for the same
 * request (list of spooled files: one reply per spooled file).
 */

export const NP_SERVER_ID = 0xE003;

const HEADER_LEN   = 20;
const TEMPLATE_LEN = 12;
const CP_OFFSET    = HEADER_LEN + TEMPLATE_LEN;

/** Not the last reply: the server will send more messages for the same request. */
export const NP_FLAG_MORE_REPLIES = 0x80000000;

/** Object type (reqRepID of the request). */
export const NP_OBJECT = {
  SPOOLED_FILE:   1,
  WRITER_JOB:     2,
  OUTPUT_QUEUE:   3,
  PRINTER_FILE:   4,
  PRINTER:        5,
  /** The Network Print Server itself (server attributes). */
  NP_SERVER:      8,
} as const;

export const NP_ACTION = {
  CREATE:              1,
  OPEN:                2,
  READ:                3,
  WRITE:               4,
  CLOSE:               5,
  HOLD:                6,
  RELEASE:             7,
  START:               8,
  END:                 9,
  DELETE:              10,
  MOVE:                11,
  SEND:                12,
  CALL_EXIT_PROGRAM:   13,
  CHANGE_ATTRIBUTES:   14,
  RETRIEVE_ATTRIBUTES: 15,
  RETRIEVE_ATTR_INFO:  16,
  RETRIEVE_MESSAGE:    17,
  ANSWER_MESSAGE:      18,
  WATCH:               19,
  CHECK_AUTHORITY:     20,
  PURGE:               21,
  LIST:                22,
  SEEK:                23,
  TELL:                24,
  SELECT_PAGE:         25,
  OPEN_MODIFIED_SPLF:  26,
  COPY:                27,
} as const;

/** Code point (index in the codePoints_ array of NPDataStream). */
export const NP_CP = {
  SPOOLED_FILE_ID:        1,
  WRITER_JOB_ID:          2,
  OUTPUT_QUEUE_ID:        3,
  PRINTER_FILE_ID:        4,
  PRINTER_DEVICE_ID:      5,
  SELECTION:              6,
  ATTRIBUTE_LIST:         7,
  ATTRIBUTE_VALUE:        8,
  DATA:                   9,
  EXIT_PROGRAM_DATA:      10,
  TARGET_SPOOLED_FILE_ID: 11,
  SPOOLED_FILE_HANDLE:    12,
  MESSAGE_HANDLE:         13,
  LIBRARY_ID:             14,
  RESOURCE_ID:            15,
  RESOURCE_HANDLE:        16,
} as const;

/** Return code (NPDataStream.RET_*). */
export const NP_RC = {
  OK:                     0,
  INV_REQ_STRUCT:         1,
  INV_REQ_ID:             2,
  INV_ACT_ID:             3,
  INV_REQ_ACT:            4,
  INV_CODEPOINT:          5,
  INV_ATTR:               6,
  INV_ATTRVALUE:          7,
  NOT_AUTHORIZED:         8,
  CPF_MESSAGE:            9,
  INV_SPLF_HANDLE:        10,
  SPLF_CREATE_ERR:        11,
  CL_ERROR:               12,
  SPLF_NOT_OPEN:          13,
  SPLF_NO_MESSAGE:        14,
  SPLF_OPEN_FAILED:       15,
  SEEK_OFF_BAD:           16,
  SEEK_FAILED:            17,
  READ_INCOMPLETE:        18,
  READ_EOF:               19,
  EMPTY_LIST:             20,
  FUNCTION_NOT_SUP:       21,
  CANNOT_ACC_PRTF:        22,
  CANNOT_ACC_PRTF_ATTR:   23,
  WRITER_NOT_FOUND:       24,
  RETURN_CP_MISSING:      25,
  NO_EXIT_PGM:            26,
  EXIT_PGM_DENIED:        27,
  NLV_NOT_AVAILABLE:      28,
  INV_BYTE_COUNT:         29,
  SPLF_NOT_FOUND:         30,
  INV_DATA_TYPE:          31,
  READ_OUT_OF_RANGE:      32,
  PAGE_OUT_OF_RANGE:      33,
} as const;

const RC_NAMES = new Map<number, string>(Object.entries(NP_RC).map(([k, v]) => [v, k]));

export function npReturnCodeName(rc: number): string {
  return RC_NAMES.get(rc) ?? `RC_${rc}`;
}

/** Type of an attribute value (NPAttribute). */
export const NP_TYPE = {
  /** 4-byte integer. */
  INT:           3,
  /** 4-byte integer with enumerated values. */
  INT_ENUM:      4,
  /** EBCDIC string terminated by 0x00. */
  STRING:        5,
  /** String with enumerated values. */
  STRING_ENUM:   6,
  /** 8-byte packed decimal: 15 digits, 5 decimals (JT400 calls it FLOAT). */
  DECIMAL:       7,
  /** List of strings (strings separated by 0x00). */
  STRING_LIST:   9,
} as const;

/**
 * IDs of the attributes used by nt400 (PrintObject.ATTR_*). The full
 * list is in the JT400 documentation.
 */
export const NP_ATTR = {
  ALIGN:            11,
  CPI:              23,
  COPIES:           28,
  COPIES_LEFT:      29,
  CURRENT_PAGE:     30,
  DATE:             34,
  PAGE_ROTATION:    36,
  END_PAGE:         43,
  FORM_TYPE:        48,
  HOLD:             57,
  JOB_NAME:         59,
  JOB_NUMBER:       60,
  JOB_USER:         62,
  LAST_PAGE:        63,
  LPI:              64,
  MFG_TYPE:         65,
  MAX_RECORDS:      66,
  OUTPUT_PRIORITY:  72,
  OUTQ_LIBRARY:     73,
  OUTQ:             74,
  OVERFLOW:         76,
  PAGE_LENGTH:      78,
  MEASUREMENT:      79,
  PAGE_WIDTH:       81,
  PRINTER:          89,
  PRINTER_DEVTYPE:  90,
  PRTF_LIBRARY:     91,
  PRTF:             92,
  RECORD_LENGTH:    95,
  RESTART:          99,
  SAVE:             100,
  SPOOLED_FILE:     104,
  SPOOLED_FILE_NUM: 105,
  STATUS:           106,
  SCHEDULE:         107,
  START_PAGE:       108,
  DESCRIPTION:      109,
  TIME:             110,
  PAGES:            111,
  USER_COMMENT:     115,
  USER_DATA:        116,
  NUM_BYTES:        125,
  MSG_TEXT:         128,
  MSG_HELP:         129,
  NPS_CCSID:        138,
  NPS_LEVEL:        141,
  MSG_TYPE:         142,
  MSG_ID:           147,
  WSCST_OBJECT:     149,
  WSCST_LIBRARY:    150,
  HOLD_TYPE:        158,
  MSG_SEVERITY:     159,
  NLV_ID:           180,
  PRECOMPUTE_NUMBYTES: 184,
  PAGE_AT_A_TIME:   214,
  PAGE_NUMBER:      215,
  NUM_BYTES_SPLF:   217,
  PAGES_ESTIMATED:  218,
  JOB_SYSTEM:       251,
  DATE_END:         253,
  TIME_END:         254,
  /** ACIF: 'Y' AFP stream with embedded resources, 'N' without (getAFPInputStream / getInputACIFMergedStream). */
  ACIF:             315,
} as const;

/**
 * String attributes whose value JT400 sends as it is; for all the
 * others it upper-cases it (NPAttrString.set), except names in
 * quotes.
 */
const CASE_SENSITIVE_ATTRS = new Set([115, 116, 93, 250, 229, 230, 231, 232, 233, 96, 48, 162, 163, 109]);

/** Decoded value of an attribute. */
export type NPValue = string | number;

/** An attribute to encode. */
export interface NPAttrEntry {
  id:    number;
  type:  number;
  value: NPValue;
}

// ── Attribute lists ───────────────────────────────────────────────

/**
 * Order in which JT400 writes the entries: the enumeration order of
 * java.util.Hashtable (initial capacity 41, NPCPAttributeValue) —
 * bucket indexes `id % capacity` in descending order, and within the
 * same bucket the last entry inserted first. The capacity grows (×2+1)
 * when the entries reach 3/4. Reproducing it gives requests laid out
 * exactly as JT400's.
 * An entry with an ID already present replaces the value without
 * changing its position, as Hashtable.put does.
 */
export function javaHashtableOrder<T extends { id: number }>(entries: T[], initialCapacity = 41): T[] {
  let capacity = initialCapacity;
  let table: T[][] = Array.from({ length: capacity }, () => []);
  let count = 0;
  for (const e of entries) {
    let bucket = table[e.id % capacity];
    const existing = bucket.findIndex(x => x.id === e.id);
    if (existing >= 0) { bucket[existing] = e; continue; }
    if (count >= Math.floor(capacity * 0.75)) {
      // Hashtable.rehash: old buckets from the last to the first, each chain
      // from the head, inserting at the head of the new buckets.
      const old = table;
      capacity = capacity * 2 + 1;
      table = Array.from({ length: capacity }, () => []);
      for (let i = old.length - 1; i >= 0; i--) {
        for (const x of old[i]) table[x.id % capacity].unshift(x);
      }
      bucket = table[e.id % capacity];
    }
    bucket.unshift(e);
    count++;
  }
  const out: T[] = [];
  for (let i = table.length - 1; i >= 0; i--) out.push(...table[i]);
  return out;
}

/** 8-byte packed decimal, 15 digits of which 5 decimals; sign F (+) or D (-). */
export function encodeNPDecimal(value: number): Buffer {
  const scaled = Math.round(Math.abs(value) * 100000);
  const digits = scaled.toString().padStart(15, '0');
  if (digits.length > 15) throw new Error(`Spool: decimal value out of range (${value})`);
  const nibbles = digits + (value < 0 ? 'd' : 'f');
  return Buffer.from(nibbles, 'hex');
}

export function decodeNPDecimal(buf: Buffer): number {
  const hex = buf.toString('hex');
  const sign = hex[hex.length - 1];
  const value = Number(hex.slice(0, -1)) / 100000;
  return sign === 'd' || sign === 'b' ? -value : value;
}

function encodeValue(e: NPAttrEntry, ccsid: number): Buffer {
  switch (e.type) {
    case NP_TYPE.INT:
    case NP_TYPE.INT_ENUM: {
      const b = Buffer.alloc(4);
      b.writeInt32BE(Number(e.value), 0);
      return b;
    }
    case NP_TYPE.DECIMAL:
      return encodeNPDecimal(Number(e.value));
    case NP_TYPE.STRING:
    case NP_TYPE.STRING_ENUM: {
      let s = String(e.value);
      // Upper case as JT400 toQSYSName: not `à` (in 297 it is a name character)
      if (!CASE_SENSITIVE_ATTRS.has(e.id) && !s.startsWith('"')) s = qsysUpper(s);
      return Buffer.concat([EbcdicConverter.encodeString(s, ccsid), Buffer.from([0])]);
    }
    default:
      throw new Error(`Spool: attribute type ${e.type} cannot be encoded (attribute ${e.id})`);
  }
}

/**
 * Data of a "value list" code point (CP 1, 3, 4, 6, 8, …):
 * count(2), entry length(2) = 12, entries id(2) type(2) len(4)
 * offset(4) — offset from the start of the code point, LL+CP header included —
 * then the values, in the same order.
 */
export function encodeAttrValues(entries: NPAttrEntry[], ccsid: number): Buffer {
  const ordered = javaHashtableOrder(entries);
  const values  = ordered.map(e => encodeValue(e, ccsid));
  const tableLen = 4 + 12 * ordered.length;
  const out = Buffer.alloc(tableLen + values.reduce((n, v) => n + v.length, 0));
  out.writeUInt16BE(ordered.length, 0);
  out.writeUInt16BE(12, 2);
  let dataOff = tableLen;
  ordered.forEach((e, i) => {
    const p = 4 + i * 12;
    out.writeUInt16BE(e.id, p);
    out.writeUInt16BE(e.type, p + 2);
    out.writeUInt32BE(values[i].length, p + 4);
    out.writeUInt32BE(dataOff + 6, p + 8);
    values[i].copy(out, dataOff);
    dataOff += values[i].length;
  });
  return out;
}

/** Decoded value list: ID → value (strings without terminator and without surrounding spaces). */
export function decodeAttrValues(data: Buffer, ccsid: number): Map<number, NPValue> {
  const result = new Map<number, NPValue>();
  if (data.length < 4) return result;
  const count = data.readUInt16BE(0);
  const entryLen = data.readUInt16BE(2);
  if (entryLen < 12) return result;
  for (let i = 0; i < count; i++) {
    const p = 4 + i * entryLen;
    if (p + 12 > data.length) break;
    const id   = data.readUInt16BE(p);
    const type = data.readUInt16BE(p + 2);
    const len  = data.readUInt32BE(p + 4);
    const off  = data.readUInt32BE(p + 8) - 6;
    if (off < 0 || off + len > data.length) continue;
    const v = data.subarray(off, off + len);
    switch (type) {
      case NP_TYPE.INT:
      case NP_TYPE.INT_ENUM:
        if (len === 4) result.set(id, v.readInt32BE(0));
        break;
      case NP_TYPE.DECIMAL:
        if (len === 8) result.set(id, decodeNPDecimal(v));
        break;
      case NP_TYPE.STRING:
      case NP_TYPE.STRING_ENUM:
        // as JT400 (NPAttrString): without terminator and trimmed on both sides
        result.set(id, EbcdicConverter.ebcdicToString(v.subarray(0, Math.max(0, len - 1)), false, ccsid).trim());
        break;
      case NP_TYPE.STRING_LIST: {
        // strings separated by 0x00, the last one terminated by 0x00
        const parts = splitNul(v).map(s => EbcdicConverter.ebcdicToString(s, false, ccsid).trim());
        result.set(id, parts.filter(s => s.length > 0).join(' '));
        break;
      }
      default:
        break;    // unknown type: ignored
    }
  }
  return result;
}

function splitNul(b: Buffer): Buffer[] {
  const out: Buffer[] = [];
  let start = 0;
  for (let i = 0; i < b.length; i++) {
    if (b[i] === 0) { out.push(b.subarray(start, i)); start = i + 1; }
  }
  if (start < b.length) out.push(b.subarray(start));
  return out;
}

/**
 * Data of the "attribute ID list" code point (CP 7): count(2), 2,
 * id(2)… in the given order. `declaredCount` is only used to reproduce the
 * default list of JT400, which declares fewer IDs than it contains.
 */
export function encodeAttrIdList(ids: readonly number[], declaredCount: number = ids.length): Buffer {
  const out = Buffer.alloc(4 + ids.length * 2);
  out.writeUInt16BE(declaredCount, 0);
  out.writeUInt16BE(2, 2);
  ids.forEach((id, i) => out.writeUInt16BE(id, 4 + i * 2));
  return out;
}

// ── Messages ──────────────────────────────────────────────────────

/** Request: header + template + code points in ID order. */
export function buildNPRequest(object: number, action: number, codePoints: Map<number, Buffer>): Buffer {
  const cps = [...codePoints.entries()].filter(([, d]) => d.length > 0).sort((a, b) => a[0] - b[0]);
  const total = CP_OFFSET + cps.reduce((n, [, d]) => n + 6 + d.length, 0);
  const b = Buffer.alloc(total);
  b.writeUInt32BE(total, 0);
  b.writeUInt16BE(0, 4);              // header ID
  b.writeUInt16BE(NP_SERVER_ID, 6);
  b.writeUInt32BE(0, 8);              // CS instance
  b.writeUInt32BE(0, 12);             // correlation
  b.writeUInt16BE(TEMPLATE_LEN, 16);
  b.writeUInt16BE(object, 18);
  b.writeUInt16BE(action, 20);
  // flags, RC, EO: zero in requests
  let p = CP_OFFSET;
  for (const [cp, d] of cps) {
    b.writeUInt32BE(6 + d.length, p);
    b.writeUInt16BE(cp, p + 4);
    d.copy(b, p + 6);
    p += 6 + d.length;
  }
  return b;
}

export class NPReply {
  readonly codePoints = new Map<number, Buffer>();

  constructor(readonly data: Buffer) {
    if (data.length < CP_OFFSET) throw new Error(`Spool: reply too short (${data.length} bytes)`);
    let p = CP_OFFSET;
    while (p + 6 <= data.length) {
      const ll = data.readUInt32BE(p);
      if (ll < 6 || p + ll > data.length) break;
      this.codePoints.set(data.readUInt16BE(p + 4), Buffer.from(data.subarray(p + 6, p + ll)));
      p += ll;
    }
  }

  getServerId(): number { return this.data.readUInt16BE(6); }
  /** Object type | 0x8000. */
  getReplyId(): number  { return this.data.readUInt16BE(18); }
  getAction(): number   { return this.data.readUInt16BE(20); }
  getFlags(): number    { return this.data.readUInt32BE(22); }
  getRC(): number       { return this.data.readUInt16BE(26); }
  isLast(): boolean     { return (this.getFlags() & NP_FLAG_MORE_REPLIES) === 0; }
  getCodePoint(cp: number): Buffer | undefined { return this.codePoints.get(cp); }
}

/** true on the last reply of a request (flag 0x80000000 absent). */
export function npIsLastReply(msg: Buffer): boolean {
  return msg.length < 26 || (msg.readUInt32BE(22) & NP_FLAG_MORE_REPLIES) === 0;
}

/** IBM i message attached to a reply with RC 9 (CP 8). */
export interface NPMessage {
  id:       string;
  text:     string;
  help:     string;
  severity: number;
  /** Type of the message (2 digits, e.g. '17'). */
  type:     string;
}

export function extractNPMessage(rep: NPReply, ccsid: number): NPMessage | null {
  const cp = rep.getCodePoint(NP_CP.ATTRIBUTE_VALUE);
  if (!cp) return null;
  const a = decodeAttrValues(cp, ccsid);
  const id = a.get(NP_ATTR.MSG_ID);
  if (id === undefined) return null;
  return {
    id:       String(id),
    text:     String(a.get(NP_ATTR.MSG_TEXT) ?? ''),
    help:     String(a.get(NP_ATTR.MSG_HELP) ?? ''),
    severity: Number(a.get(NP_ATTR.MSG_SEVERITY) ?? 0),
    type:     String(a.get(NP_ATTR.MSG_TYPE) ?? ''),
  };
}
