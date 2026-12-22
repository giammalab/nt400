import { DataStream } from '../signon/datastream';
import { EbcdicConverter } from '../signon/ebcdic';
import { encodeObjectName } from '../ccsid/object-name';

/**
 * Datastreams of the Data Queue Server (port 8472, server ID 0xE007).
 *
 * Layouts as in JT400 (DQ*DataStream classes and
 * BaseDataQueueImplRemote). Common 20-byte header; the template
 * starts at 20 with queue name CHAR(10) and library CHAR(10) in EBCDIC.
 *
 * Request ID: 0x0000 exchange attributes, 0x0001 attributes, 0x0002
 * read/peek, 0x0003 create, 0x0004 delete, 0x0005 write, 0x0006 clear.
 * Reply ID:   0x8000 exchange attributes, 0x8001 attributes, 0x8002
 * common reply (RC + message), 0x8003 read with entry.
 * Optional parameters LL(4)+CP(2)+data: 0x5001 entry, 0x5002 key.
 */
export const DATAQUEUE_SERVER_ID = 0xE007;

export const DQ_REPLY = {
  EXCHANGE_ATTRIBUTES: 0x8000,
  ATTRIBUTES:          0x8001,
  COMMON:              0x8002,
  READ:                0x8003,
} as const;

/** RCs of the common reply (0x8002). */
export const DQ_RC = {
  OK:       0xF000,
  /** Error with a message (id + text) in the reply. */
  MESSAGE:  0xF001,
  /** No entry in the queue (read/peek): not an error. */
  NO_ENTRY: 0xF006,
} as const;

const CP_ENTRY = 0x5001;
const CP_KEY   = 0x5002;

const EBCDIC_YES = 0xF1;
const EBCDIC_NO  = 0xF0;

/**
 * Object name: 10 EBCDIC bytes in the CCSID of the server (as JT400
 * BaseDataQueueImplRemote: CCSID of the signon), padded with blanks. Empty
 * name, more than 10 characters or `# @ $` with the wrong spelling for that
 * CCSID → ObjectNameError: see src/ccsid/object-name.ts.
 */
export function objectName10(name: string, ccsid: number, what: string = 'object'): Buffer {
  return encodeObjectName(name, ccsid, what);
}

/** Base of the requests: header + queue and library. */
class DQRequest extends DataStream {
  constructor(totalLen: number, reqId: number, templateLen: number = totalLen - 20) {
    super(Buffer.alloc(totalLen));
    this.setLength(totalLen);
    this.setServerID(DATAQUEUE_SERVER_ID);
    this.setTemplateLen(templateLen);
    this.setReqRepID(reqId);
  }

  protected setQueueAndLibrary(library: string, queue: string, ccsid: number): void {
    objectName10(queue, ccsid, 'data queue').copy(this.data, 20);
    objectName10(library, ccsid, 'library').copy(this.data, 30);
  }

  /** Optional parameter LL(4) + CP(2) + data; returns the next offset. */
  protected setOptional(offset: number, cp: number, value: Buffer): number {
    this.set32bit(6 + value.length, offset);
    this.set16bit(cp, offset + 4);
    value.copy(this.data, offset + 6);
    return offset + 6 + value.length;
  }
}

/** DQExchangeAttributesDataStream: 26 bytes, client version 1 at offset 20. */
export class DQExchangeAttrReq extends DQRequest {
  constructor() {
    super(26, 0x0000);
    this.set32bit(1, 20);
  }
}

/** Public authority of the queue at creation. */
export type DQAuthority = '*LIBCRTAUT' | '*ALL' | '*CHANGE' | '*EXCLUDE' | '*USE';

const AUTHORITY_BYTE: Record<DQAuthority, number> = {
  '*ALL':       0xF0,
  '*CHANGE':    0xF1,
  '*EXCLUDE':   0xF2,
  '*USE':       0xF3,
  '*LIBCRTAUT': 0xF4,
};

export interface DQCreateAttributes {
  maxEntryLength:    number;
  authority:         DQAuthority;
  saveSenderInfo:    boolean;
  /** Order of non-keyed queues: true = FIFO, false = LIFO. */
  fifo:              boolean;
  /** 0 = non-keyed queue; > 0 = keyed queue with a key of this length. */
  keyLength:         number;
  forceToAuxStorage: boolean;
  /** Description already encoded: 50 EBCDIC bytes padded with blanks. */
  description:       Buffer;
}

/**
 * DQCreateDataStream (0x0003), 100 bytes: maximum entry length(4)@40,
 * authority(1)@44, save sender(1)@45, type(1)@46 (F0 FIFO, F1 LIFO,
 * F2 keyed), key length(2)@47, force to auxiliary storage(1)@49,
 * description(50)@50.
 */
export class DQCreateReq extends DQRequest {
  constructor(library: string, queue: string, a: DQCreateAttributes, ccsid: number = 37) {
    super(100, 0x0003);
    this.setQueueAndLibrary(library, queue, ccsid);
    this.set32bit(a.maxEntryLength, 40);
    this.set8bit(AUTHORITY_BYTE[a.authority], 44);
    this.set8bit(a.saveSenderInfo ? EBCDIC_YES : EBCDIC_NO, 45);
    this.set8bit(a.keyLength !== 0 ? 0xF2 : (a.fifo ? 0xF0 : 0xF1), 46);
    this.set16bit(a.keyLength, 47);
    this.set8bit(a.forceToAuxStorage ? EBCDIC_YES : EBCDIC_NO, 49);
    this.data.fill(0x40, 50, 100);
    a.description.copy(this.data, 50, 0, Math.min(a.description.length, 50));
  }
}

/** DQDeleteDataStream (0x0004), 40 bytes. */
export class DQDeleteReq extends DQRequest {
  constructor(library: string, queue: string, ccsid: number = 37) {
    super(40, 0x0004);
    this.setQueueAndLibrary(library, queue, ccsid);
  }
}

/** DQRequestAttributesDataStream (0x0001), 40 bytes. */
export class DQAttributesReq extends DQRequest {
  constructor(library: string, queue: string, ccsid: number = 37) {
    super(40, 0x0001);
    this.setQueueAndLibrary(library, queue, ccsid);
  }
}

/**
 * DQClearDataStream (0x0006), template 21: at 40 F1 if there is a key
 * (only the entries with that key), F0 otherwise; optional key
 * CP 0x5002 from 41.
 */
export class DQClearReq extends DQRequest {
  constructor(library: string, queue: string, key: Buffer | null, ccsid: number = 37) {
    super(key ? 47 + key.length : 41, 0x0006, 21);
    this.setQueueAndLibrary(library, queue, ccsid);
    this.set8bit(key ? EBCDIC_YES : EBCDIC_NO, 40);
    if (key) this.setOptional(41, CP_KEY, key);
  }
}

/**
 * DQWriteDataStream (0x0005), template 22: at 40 F1 if there is a key,
 * at 41 F1 (reply requested), entry CP 0x5001 from 42, then optional
 * key CP 0x5002.
 */
export class DQWriteReq extends DQRequest {
  constructor(library: string, queue: string, entry: Buffer, key: Buffer | null, ccsid: number = 37) {
    super(48 + entry.length + (key ? 6 + key.length : 0), 0x0005, 22);
    this.setQueueAndLibrary(library, queue, ccsid);
    this.set8bit(key ? EBCDIC_YES : EBCDIC_NO, 40);
    this.set8bit(EBCDIC_YES, 41);
    const next = this.setOptional(42, CP_ENTRY, entry);
    if (key) this.setOptional(next, CP_KEY, key);
  }
}

/** Search criterion for keyed queues. */
export type DQSearch = 'EQ' | 'NE' | 'LT' | 'LE' | 'GT' | 'GE';

/**
 * DQReadDataStream (0x0002), template 28: at 40 F1 if there is a key;
 * search criterion(2)@41 (EBCDIC, 0000 without a key); wait in
 * seconds(4)@43 (-1 = forever, 0 = none); at 47 F1 = peek (the entry
 * stays in the queue), F0 = read; optional key CP 0x5002 from 48.
 */
export class DQReadReq extends DQRequest {
  constructor(
    library: string, queue: string,
    search: DQSearch | null, wait: number, peek: boolean, key: Buffer | null,
    ccsid: number = 37
  ) {
    super(key ? 54 + key.length : 48, 0x0002, 28);
    this.setQueueAndLibrary(library, queue, ccsid);
    this.set8bit(key ? EBCDIC_YES : EBCDIC_NO, 40);
    if (search) EbcdicConverter.stringToEbcdic(search).copy(this.data, 41, 0, 2);
    this.data.writeInt32BE(wait, 43);
    this.set8bit(peek ? EBCDIC_YES : EBCDIC_NO, 47);
    if (key) this.setOptional(48, CP_KEY, key);
  }
}

/** Generic reply: used to read the reply ID before interpreting it. */
export class DQReply extends DataStream {
  constructor(data: Buffer) { super(data); }

  getReplyId(): number { return this.data.readUInt16BE(18); }
}

/**
 * DQCommonReplyDataStream (0x8002): RC(2)@20; if the reply is longer
 * than 22 bytes, message LL(4)@22 CP(2)@26 (0x5000) data@28 (LL-6 bytes)
 * in the CCSID of the job: "CPF9801: text", i.e. id in the first 7
 * characters, text from the tenth.
 */
export class DQCommonReply extends DQReply {
  getRC(): number { return this.data.readUInt16BE(20); }

  getMessageBytes(): Buffer | null {
    if (this.data.length <= 28) return null;
    const len = this.get32bit(22) - 6;
    if (len <= 0) return null;
    return this.data.subarray(28, 28 + len);
  }
}

/**
 * DQReadNormalReplyDataStream (0x8003): sender information
 * CHAR(36)@22 (all blanks if the queue does not save it); from 58 the
 * optional parameters: entry CP 0x5001, key CP 0x5002.
 */
export class DQReadReply extends DQReply {
  getSenderInfoBytes(): Buffer { return this.data.subarray(22, 58); }

  getEntry(): Buffer | null { return this._optional(CP_ENTRY); }
  getKey():   Buffer | null { return this._optional(CP_KEY); }

  private _optional(cp: number): Buffer | null {
    let offset = 58;
    while (offset + 6 <= this.data.length) {
      const ll = this.get32bit(offset);
      if (ll < 6 || offset + ll > this.data.length) break;
      if (this.get16bit(offset + 4) === cp) {
        return Buffer.from(this.data.subarray(offset + 6, offset + ll));
      }
      offset += ll;
    }
    return null;
  }
}

/**
 * DQRequestAttributesNormalReplyDataStream (0x8001): maximum entry
 * length(4)@22, save sender(1)@26, type(1)@27 (low nibble: 0 FIFO,
 * 1 LIFO, 2 keyed), key length(2)@28, force to auxiliary storage(1)@30,
 * description(50)@31.
 */
export class DQAttributesReply extends DQReply {
  getMaxEntryLength():    number  { return this.get32bit(22); }
  getSaveSenderInfo():    boolean { return this.data[26] === EBCDIC_YES; }
  getType():              number  { return this.data[27] & 0x0F; }
  getKeyLength():         number  { return this.get16bit(28); }
  getForceToAuxStorage(): boolean { return this.data[30] === EBCDIC_YES; }
  getDescriptionBytes():  Buffer  { return this.data.subarray(31, 81); }
}
