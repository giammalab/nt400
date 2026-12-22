import { DataStream } from '../signon/datastream';

/**
 * Datastreams of the File Server (IFS, port 8473, server ID 0xE002).
 *
 * Layout: field offsets from the constants of the JT400 classes IFS*Req /
 * IFS*Rep.
 *
 * Common 20-byte header, then at 20 the "chain indicator" (2 bytes: in
 * replies 1 = more messages follow for the same request, 0 = last one).
 * The template therefore starts at 22. After the template the optional
 * fields LL(4)+CP(2)+data. Names are absolute paths in UTF-16BE.
 *
 * The requests have the layout of datastream level 16 (the one requested
 * by JT400: offsets and lengths on 8 bytes); the layout of levels < 16 is
 * not implemented.
 */
export const FILE_SERVER_ID = 0xE002;

/** Datastream level requested in the Exchange Attributes (as JT400). */
export const IFS_DATASTREAM_LEVEL = 16;

export const IFS_REPLY = {
  RETURN_CODE:         0x8001,
  OPEN:                0x8002,
  READ:                0x8003,
  CLOSE:               0x8004,
  LIST_ATTRIBUTES:     0x8005,
  EXCHANGE_ATTRIBUTES: 0x8009,
  WRITE:               0x800B,
} as const;

/** Return codes of the File Server (JT400 IFSReturnCodeRep). */
export const IFS_RC = {
  SUCCESS:                    0,
  FILE_IN_USE:                1,
  FILE_NOT_FOUND:             2,
  PATH_NOT_FOUND:             3,
  DUPLICATE_DIR_ENTRY_NAME:   4,
  ACCESS_DENIED_TO_DIR_ENTRY: 5,
  INVALID_HANDLE:             6,
  INVALID_DIR_ENTRY_NAME:     7,
  INVALID_ATTRIBUTE_NAME:     8,
  DIR_IS_NOT_EMPTY:           9,
  FILE_SUBSTREAM_IN_USE:      10,
  RESOURCE_LIMIT_EXCEEDED:    11,
  RESOURCE_NOT_AVAILABLE:     12,
  ACCESS_DENIED_TO_REQUEST:   13,
  DIRECTORY_ENTRY_DAMAGED:    14,
  INVALID_CONNECTION:         15,
  INVALID_REQUEST:            16,
  DATA_STREAM_SYNTAX_ERROR:   17,
  NO_MORE_FILES:              18,
  PARM_NOT_SUPPORTED:         19,
  PARM_VALUE_NOT_SUPPORTED:   20,
  CANNOT_CONVERT_VALUE:       21,
  NO_MORE_DATA:               22,
  REQUEST_NOT_SUPPORTED:      23,
  INVALID_USER:               24,
  UNKNOWN_ERROR:              25,
  SHARING_VIOLATION:          32,
  LOCK_VIOLATION:             33,
  STALE_HANDLE:               34,
} as const;

/** Symbolic name of a return code, e.g. 2 → 'FILE_NOT_FOUND'. */
export function ifsReturnCodeName(rc: number): string {
  const found = Object.entries(IFS_RC).find(([, value]) => value === rc);
  return found ? found[0] : `RC_${rc}`;
}

/** Access requested when opening (ACCESS field). */
export const IFS_ACCESS = { READ: 1, WRITE: 2, READ_WRITE: 3 } as const;

/**
 * What to do when opening if the file exists / does not exist
 * (DUPLICATE_FILE_OPT field).
 */
export const IFS_OPEN_OPTION = {
  /** Create if missing, open if it exists. */
  CREATE_OPEN:    1,
  /** Create if missing, replace (truncate) if it exists. */
  CREATE_REPLACE: 2,
  /** Create if missing, error if it exists. */
  CREATE_FAIL:    4,
  /** Error if missing, open if it exists. */
  FAIL_OPEN:      8,
  /** Error if missing, replace if it exists. */
  FAIL_REPLACE:   16,
} as const;

const CP_DIR_NAME    = 0x0001;
const CP_FILE_NAME   = 0x0002;
const CP_SOURCE_NAME = 0x0003;
const CP_TARGET_NAME = 0x0004;
const CP_CCSID_LIST  = 0x000A;
const CP_FILE_DATA   = 0x0020;

/** Working directory handle: always 1 (absolute paths). */
const WORKING_DIR_HANDLE = 1;

/** Path → UTF-16BE (CCSID 1200 / 13488). */
export function ifsName(path: string): Buffer {
  return Buffer.from(path, 'utf16le').swap16();
}

/** UTF-16BE → string. */
export function ifsNameToString(bytes: Buffer): string {
  return Buffer.from(bytes).swap16().toString('utf16le');
}

/** Base of the requests: header with server ID, template length and request ID. */
class IFSRequest extends DataStream {
  constructor(totalLen: number, reqId: number, templateLen: number) {
    super(Buffer.alloc(totalLen));
    this.setLength(totalLen);
    this.setServerID(FILE_SERVER_ID);
    this.setTemplateLen(templateLen);
    this.setReqRepID(reqId);
  }

  /** Optional field LL(4) + CP(2) + data; returns the next offset. */
  protected setOptional(offset: number, cp: number, value: Buffer): number {
    this.data.writeUInt32BE(6 + value.length, offset);
    this.data.writeUInt16BE(cp, offset + 4);
    value.copy(this.data, offset + 6);
    return offset + 6 + value.length;
  }

  protected set64bit(value: number, offset: number): void {
    this.data.writeBigUInt64BE(BigInt(value), offset);
  }
}

/**
 * IFSExchangeAttrReq (0x0016), template 10: datastream level(2)@22,
 * flags(2)@24, maximum data block size(4)@26, then the list of the
 * CCSIDs accepted for names (CP 0x000A, 2 bytes each). JT400
 * values: level 16, flags 0x0006, block 0xFFFFFFFF, CCSIDs 1200, 13488,
 * 61952.
 */
export class IFSExchangeAttrReq extends IFSRequest {
  constructor() {
    const ccsids = [1200, 13488, 61952];
    super(36 + ccsids.length * 2, 0x0016, 10);
    this.data.writeUInt16BE(IFS_DATASTREAM_LEVEL, 22);
    this.data.writeUInt16BE(0x0006, 24);
    this.data.writeUInt32BE(0xFFFFFFFF, 26);
    this.data.writeUInt32BE(6 + ccsids.length * 2, 30);
    this.data.writeUInt16BE(CP_CCSID_LIST, 34);
    ccsids.forEach((ccsid, i) => this.data.writeUInt16BE(ccsid, 36 + i * 2));
  }
}

/**
 * IFSListAttrsReq (0x000A) by path, template 20: file handle(4)@22
 * = 0, name CCSID(2)@26, working dir handle(4)@28, authority
 * check(2)@32 = 0, maximum number of entries(2)@34 = 0xFFFF, attribute
 * list level(2)@36 = 1, pattern matching(2)@38 = 0 (POSIX), name
 * CP 0x0002 from 40. The name may contain wildcards in the last
 * element (e.g. '/tmp/dir/*').
 */
export class IFSListAttrsReq extends IFSRequest {
  constructor(name: Buffer, nameCCSID: number) {
    super(46 + name.length, 0x000A, 20);
    this.data.writeUInt32BE(0, 22);
    this.data.writeUInt16BE(nameCCSID, 26);
    this.data.writeUInt32BE(WORKING_DIR_HANDLE, 28);
    this.data.writeUInt16BE(0, 32);
    this.data.writeUInt16BE(0xFFFF, 34);
    this.data.writeUInt16BE(1, 36);
    this.data.writeUInt16BE(0, 38);
    this.setOptional(40, CP_FILE_NAME, name);
  }
}

/** IFSCreateDirReq (0x000D), template 8: CCSID(2)@22, working dir handle(4)@24, name CP 0x0001 from 28. */
export class IFSCreateDirReq extends IFSRequest {
  constructor(name: Buffer, nameCCSID: number) {
    super(34 + name.length, 0x000D, 8);
    this.data.writeUInt16BE(nameCCSID, 22);
    this.data.writeUInt32BE(WORKING_DIR_HANDLE, 24);
    this.setOptional(28, CP_DIR_NAME, name);
  }
}

/** IFSDeleteDirReq (0x000E), template 10: CCSID(2)@22, working dir handle(4)@24, flags(2)@28 = 0, name CP 0x0001 from 30. */
export class IFSDeleteDirReq extends IFSRequest {
  constructor(name: Buffer, nameCCSID: number) {
    super(36 + name.length, 0x000E, 10);
    this.data.writeUInt16BE(nameCCSID, 22);
    this.data.writeUInt32BE(WORKING_DIR_HANDLE, 24);
    this.data.writeUInt16BE(0, 28);
    this.setOptional(30, CP_DIR_NAME, name);
  }
}

/** IFSDeleteFileReq (0x000C), template 8: CCSID(2)@22, working dir handle(4)@24, name CP 0x0002 from 28. */
export class IFSDeleteFileReq extends IFSRequest {
  constructor(name: Buffer, nameCCSID: number) {
    super(34 + name.length, 0x000C, 8);
    this.data.writeUInt16BE(nameCCSID, 22);
    this.data.writeUInt32BE(WORKING_DIR_HANDLE, 24);
    this.setOptional(28, CP_FILE_NAME, name);
  }
}

/**
 * IFSRenameReq (0x000F), template 16: source CCSID(2)@22 and
 * target CCSID(2)@24, working dir handles(4)@26 and @30, flags(2)@34 (1 =
 * replace the target if it exists, 0 = no), source CP 0x0003 from
 * 36, then target CP 0x0004.
 */
export class IFSRenameReq extends IFSRequest {
  constructor(source: Buffer, target: Buffer, nameCCSID: number, replace: boolean) {
    super(48 + source.length + target.length, 0x000F, 16);
    this.data.writeUInt16BE(nameCCSID, 22);
    this.data.writeUInt16BE(nameCCSID, 24);
    this.data.writeUInt32BE(WORKING_DIR_HANDLE, 26);
    this.data.writeUInt32BE(WORKING_DIR_HANDLE, 30);
    this.data.writeUInt16BE(replace ? 1 : 0, 34);
    const next = this.setOptional(36, CP_SOURCE_NAME, source);
    this.setOptional(next, CP_TARGET_NAME, target);
  }
}

/**
 * IFSCopyReq (0x0001), template 16: like rename, but the CCSIDs of the
 * names are always 13488 and the field at 34 is the target option:
 * 8 + 1 if it must be replaced when it exists (JT400 copyTo: 9).
 */
export class IFSCopyReq extends IFSRequest {
  constructor(source: Buffer, target: Buffer, replace: boolean) {
    super(48 + source.length + target.length, 0x0001, 16);
    this.data.writeUInt16BE(13488, 22);
    this.data.writeUInt16BE(13488, 24);
    this.data.writeUInt32BE(WORKING_DIR_HANDLE, 26);
    this.data.writeUInt32BE(WORKING_DIR_HANDLE, 30);
    this.data.writeUInt16BE(8 + (replace ? 1 : 0), 34);
    const next = this.setOptional(36, CP_SOURCE_NAME, source);
    this.setOptional(next, CP_TARGET_NAME, target);
  }
}

export interface IFSOpenAttributes {
  /** CCSID of the name (the negotiated one). */
  nameCCSID:  number;
  /** CCSID of the data: it is the CCSID a created file is tagged with. */
  dataCCSID:  number;
  /** IFS_ACCESS */
  access:     number;
  /** IFS_OPEN_OPTION */
  openOption: number;
}

/**
 * IFSOpenReq (0x0002), template 44 (level 16): name CCSID(2)@22,
 * working dir handle(4)@24, data CCSID(2)@28, access(2)@30,
 * sharing(2)@32 = 0 (no restriction), data conversion(2)@34 = 0
 * (none), exists/missing option(2)@36, create size(4)@38
 * = 0, fixed attributes(4)@42 = 0, attribute list level(2)@46 = 1,
 * pre-read offset(4)@48 and length(4)@52 = 0, 8-byte create size
 * @56 = 0, name CP 0x0002 from 64.
 */
export class IFSOpenReq extends IFSRequest {
  constructor(name: Buffer, a: IFSOpenAttributes) {
    super(70 + name.length, 0x0002, 44);
    this.data.writeUInt16BE(a.nameCCSID, 22);
    this.data.writeUInt32BE(WORKING_DIR_HANDLE, 24);
    this.data.writeUInt16BE(a.dataCCSID, 28);
    this.data.writeUInt16BE(a.access, 30);
    this.data.writeUInt16BE(0, 32);
    this.data.writeUInt16BE(0, 34);
    this.data.writeUInt16BE(a.openOption, 36);
    this.data.writeUInt16BE(1, 46);
    this.setOptional(64, CP_FILE_NAME, name);
  }
}

/**
 * IFSReadReq (0x0003), template 38 (level 16): file handle(4)@22,
 * length to read(4)@34, pre-read(4)@38 = 0, 8-byte file offset
 * @50 (the 4-byte fields @26/@30 and the 8-byte base @42 stay 0).
 */
export class IFSReadReq extends IFSRequest {
  constructor(handle: number, offset: number, length: number) {
    super(58, 0x0003, 38);
    this.data.writeUInt32BE(handle, 22);
    this.data.writeUInt32BE(length, 34);
    this.set64bit(offset, 50);
  }
}

/**
 * IFSWriteReq (0x0004), template 34 (level 16): file handle(4)@22,
 * data flags(2)@34 = 2 (3 = with forced write to auxiliary storage),
 * CCSID(2)@36 = 0xFFFF, 8-byte file offset @46 (the 4-byte fields
 * @26/@30 and the 8-byte base @38 stay 0), data CP 0x0020 from 54.
 */
export class IFSWriteReq extends IFSRequest {
  constructor(handle: number, offset: number, data: Buffer) {
    super(60 + data.length, 0x0004, 34);
    this.data.writeUInt32BE(handle, 22);
    this.data.writeUInt16BE(2, 34);
    this.data.writeUInt16BE(0xFFFF, 36);
    this.set64bit(offset, 46);
    this.setOptional(54, CP_FILE_DATA, data);
  }
}

/**
 * IFSCloseReq (0x0009), template 21: file handle(4)@22, data flags(2)@26
 * = 2, CCSID(2)@28 = 0xFFFF, amount accessed(2)@30 = 100, access
 * history(1)@32 = 0, modification date(8)@33 = 0 (set by the server).
 */
export class IFSCloseReq extends IFSRequest {
  constructor(handle: number) {
    super(41, 0x0009, 21);
    this.data.writeUInt32BE(handle, 22);
    this.data.writeUInt16BE(2, 26);
    this.data.writeUInt16BE(0xFFFF, 28);
    this.data.writeUInt16BE(100, 30);
  }
}

// ── Reply ─────────────────────────────────────────────────────

/** Generic reply: reply ID and chain indicator. */
export class IFSReply extends DataStream {
  constructor(data: Buffer) { super(data); }

  getReplyId(): number { return this.data.readUInt16BE(18); }

  /** true if it is the last message of the reply (chain indicator 0). */
  isEndOfChain(): boolean { return this.data.readUInt16BE(20) === 0; }

  /** IFS date: seconds since 1970(4) + microseconds(4). */
  protected getDate(offset: number): Date {
    return new Date(
      this.data.readUInt32BE(offset) * 1000 + Math.floor(this.data.readUInt32BE(offset + 4) / 1000)
    );
  }

  protected get64bit(offset: number): number {
    return Number(this.data.readBigUInt64BE(offset));
  }
}

/** true if the message ends the reply to a request (see HostSession.sendAndReceiveAll). */
export function ifsIsLastReply(msg: Buffer): boolean {
  return msg.length < 22 || msg.readUInt16BE(20) === 0;
}

/** IFSReturnCodeRep (0x8001): return code(2)@22. */
export class IFSReturnCodeRep extends IFSReply {
  getRC(): number { return this.data.readUInt16BE(22); }
}

/**
 * IFSExchangeAttrRep (0x8009): datastream level of the server(2)@22,
 * maximum data block size(4)@26, list of the preferred CCSIDs for
 * names (LL@30, CP 0x000A @34, 2 bytes each from 36).
 */
export class IFSExchangeAttrRep extends IFSReply {
  getDataStreamLevel(): number { return this.data.readUInt16BE(22); }
  getMaxDataBlockSize(): number { return this.data.readUInt32BE(26); }

  getPreferredCCSIDs(): number[] {
    if (this.data.length < 36) return [];
    const count = Math.floor((this.data.readUInt32BE(30) - 6) / 2);
    const out: number[] = [];
    for (let i = 0; i < count && 38 + i * 2 <= this.data.length; i++) {
      out.push(this.data.readUInt16BE(36 + i * 2));
    }
    return out;
  }
}

/** Object type (OBJECT_TYPE field of the list reply). */
export const IFS_OBJECT_TYPE = { FILE: 1, DIRECTORY: 2, SYMBOLIC_LINK: 3 } as const;

/**
 * IFSListAttrsRep (0x8005), one per entry: creation date(8)@22,
 * modification(8)@30, access(8)@38, fixed attributes(4)@50 (0x01 read
 * only, 0x02 hidden, 0x04 system, 0x10 directory, 0x20
 * archive), object type(2)@54, name CCSID(2)@73, restart ID(4)@77,
 * 8-byte size @81; after the template (20 + template length) the
 * name, CP 0x0002, without path.
 */
export class IFSListAttrsRep extends IFSReply {
  getCreationDate():     Date   { return this.getDate(22); }
  getModificationDate(): Date   { return this.getDate(30); }
  getAccessDate():       Date   { return this.getDate(38); }
  getFixedAttributes():  number { return this.data.readUInt32BE(50); }
  getObjectType():       number { return this.data.readUInt16BE(54); }
  getSize():             number { return this.get64bit(81); }

  /** Name of the entry (UTF-16BE), or null if the reply does not contain it. */
  getNameBytes(): Buffer | null {
    let offset = 20 + this.getTemplateLen();
    while (offset + 6 <= this.data.length) {
      const ll = this.data.readUInt32BE(offset);
      if (ll < 6 || offset + ll > this.data.length) break;
      if (this.data.readUInt16BE(offset + 4) === CP_FILE_NAME) {
        return this.data.subarray(offset + 6, offset + ll);
      }
      offset += ll;
    }
    return null;
  }
}

/**
 * IFSOpenRep (0x8002): file handle(4)@22, file ID(8)@26, data CCSID(2)@34,
 * action taken(2)@36 (1 = opened, 4 = created), dates
 * of creation(8)@38, modification(8)@46, access(8)@54, 8-byte
 * size @89.
 */
export class IFSOpenRep extends IFSReply {
  getFileHandle():       number { return this.data.readUInt32BE(22); }
  getDataCCSID():        number { return this.data.readUInt16BE(34); }
  getActionTaken():      number { return this.data.readUInt16BE(36); }
  getCreationDate():     Date   { return this.getDate(38); }
  getModificationDate(): Date   { return this.getDate(46); }
  getAccessDate():       Date   { return this.getDate(54); }
  getFileSize():         number { return this.get64bit(89); }
}

/** IFSReadRep (0x8003): CCSID(2)@22, LL(4)@24, CP(2)@28, data from 30 (LL - 6 bytes; no data at end of file). */
export class IFSReadRep extends IFSReply {
  getReadData(): Buffer {
    const len = this.data.readUInt32BE(24) - 6;
    return len > 0 ? this.data.subarray(30, 30 + len) : Buffer.alloc(0);
  }
}

/** IFSWriteRep (0x800B): return code(2)@22, previous size(4)@24, bytes not written(4)@28. */
export class IFSWriteRep extends IFSReply {
  getRC():               number { return this.data.readUInt16BE(22); }
  getLengthNotWritten(): number { return this.data.readUInt32BE(28); }
}

/** IFSCloseRep (0x8004): return code(2)@22. */
export class IFSCloseRep extends IFSReply {
  getRC(): number { return this.data.readUInt16BE(22); }
}
