import { DataStream } from '../signon/datastream';
import { EbcdicConverter } from '../signon/ebcdic';
import { IBMiMessage } from './messages';

// Server ID of the Command Server
export const COMMAND_SERVER_ID = 0xE008;

/**
 * Which job messages to return with the reply — same values as
 * JT400 (AS400Message.MESSAGE_OPTION_*).
 */
export const MessageOption = {
  UP_TO_10: 0,
  NONE:     1,
  ALL:      2,
} as const;
export type MessageOptionType = typeof MessageOption[keyof typeof MessageOption];

/**
 * "message option" byte of Run Command (offset 20) and Call Program
 * (offset 40), depending on the DS level of the server — JT400 logic
 * (RCCallProgramRequestDataStream / RCRunCommandRequestDataStream):
 * below level 7 "all" does not exist (→ 0); at level 10 up to 10 = 3,
 * all = 4; from level 11 up to 10 = 5, all = 6. JT400 by default (up
 * to 10) sends 5 to a level 11 server.
 */
export function messageOptionByte(option: number, dsLevel: number): number {
  let opt = option;
  if (dsLevel < 7 && opt === MessageOption.ALL) opt = MessageOption.UP_TO_10;
  if (dsLevel >= 10 && dsLevel < 11) {
    if (opt === MessageOption.UP_TO_10) opt = 3;
    else if (opt === MessageOption.ALL) opt = 4;
  }
  if (dsLevel >= 11) {
    if (opt === MessageOption.UP_TO_10) opt = 5;
    else if (opt === MessageOption.ALL) opt = 6;
  }
  return opt;
}

/**
 * AS400StrSvrDS — Start Server Request
 *
 * Authenticates the client on the Command Server.
 * Same structure as SignonInfoReq but with ReqRepID=0x7002
 * and header attribute byte at offset 4 = 0x02 (job info wanted).
 */
export class StartServerReq extends DataStream {
  constructor(
    serverId:     number,
    userIdEbcdic: Buffer,
    authBytes:    Buffer,
    scheme:       'password' | 'token',
    passwordLevel: number = 0
  ) {
    const totalLen = 44 + authBytes.length;
    super(Buffer.alloc(totalLen));

    this.setLength(totalLen);
    this.data[4] = 0x02;
    this.setServerID(serverId);
    this.setTemplateLen(2);
    this.setReqRepID(0x7002);

    // auth type
    if (scheme === 'token') {
      this.set8bit(0x02, 20); // profile token
    } else {
      this.set8bit(StartServerReq._authTypeByte(authBytes.length, passwordLevel), 20);
    }
    this.set8bit(0x01, 21); // send reply

    // CP 0x1115 for a token, 0x1105 for a password
    const cp = scheme === 'token' ? 0x1115 : 0x1105;
    this.set32bit(6 + authBytes.length, 22);
    this.set16bit(cp, 26);
    authBytes.copy(this.data, 28);

    // CP 0x1104 — user ID EBCDIC
    this.set32bit(16, 28 + authBytes.length);
    this.set16bit(0x1104, 32 + authBytes.length);
    userIdEbcdic.copy(this.data, 34 + authBytes.length);
  }

  private static _authTypeByte(authLen: number, passwordLevel: number): number {
    if (passwordLevel <= 1) return 0x01;
    if (passwordLevel <= 3) return 0x03;
    return 0x07;
  }
}


/**
 * AS400StrSvrReplyDS — Start Server Reply
 *
 * Server reply to StartServerReq.
 * Contains RC and job name of the command server.
 */
export class StartServerRep extends DataStream {
  constructor(data: Buffer) { super(data); }

  getRC(): number { return this.get32bit(20); }

  getJobNameBytes(): Buffer {
    const offset = this.findCP(0x111F, 24);
    if (offset === -1) return Buffer.alloc(0);
    const ll = this.get32bit(offset);
    return this.data.slice(offset + 10, offset + ll);
  }
}

/**
 * RCExchangeAttributesRequestDataStream
 *
 * Exchanges CCSID and DS level with the Command Server.
 * It must be the first message sent after StartServerReq.
 */
export class ExchangeAttrReq extends DataStream {
  constructor(nlv: string = '0000', ccsid: number = 37) {
    super(Buffer.alloc(34));
    this.setLength(34);
    this.setServerID(COMMAND_SERVER_ID);
    this.setTemplateLen(14);
    this.setReqRepID(0x1001);

    // CCSID client
    this.set32bit(ccsid, 20);

    // NLV — ORed with 0xF0 for EBCDIC zoned decimal
    const nlvChars = (nlv + '    ').substring(0, 4);
    for (let i = 0; i < 4; i++) {
      this.set8bit(nlvChars.charCodeAt(i) | 0xF0, 24 + i);
    }

    // client version = 1
    this.set32bit(1, 28);
    // client DS level = 0
    this.set16bit(0, 32);
  }
}

/**
 * RCExchangeAttributesReplyDataStream
 *
 * Server reply with server CCSID and DS level.
 */
export class ExchangeAttrRep extends DataStream {
  constructor(data: Buffer) { super(data); }

  getRC(): number     { return this.get16bit(20); }
  getCCSID(): number  { return this.get32bit(22); }
  getDSLevel(): number { return this.get16bit(34); }
}

/**
 * RCRunCommandRequestDataStream
 *
 * CL command run request.
 * The command is sent in UTF-16 if dsLevel >= 10, otherwise in EBCDIC.
 */
export class RunCommandReq extends DataStream {
  constructor(
    commandStr: string,
    dsLevel:    number,
    messageOption: number = MessageOption.ALL
  ) {
    // Encoding of the command
    const commandBytes = dsLevel >= 10
      ? Buffer.from(commandStr, 'utf16le').swap16()  // ← convert to big-endian
      : EbcdicConverter.stringToEbcdic(commandStr.toUpperCase());

    const ccsid    = dsLevel >= 10 ? 1200 : 0;
    const totalLen = dsLevel >= 10
      ? 31 + commandBytes.length
      : 27 + commandBytes.length;

    super(Buffer.alloc(totalLen));

    this.setLength(totalLen);
    this.setServerID(COMMAND_SERVER_ID);
    this.setTemplateLen(0x0001);
    this.setReqRepID(0x1002);

    // message option — see messageOptionByte()
    this.set8bit(messageOptionByte(messageOption, dsLevel), 20);

    if (dsLevel >= 10) {
      // LL = 4(LL) + 2(CP) + 4(CCSID) + cmdLen
      this.set32bit(10 + commandBytes.length, 21);
      this.set16bit(0x1104, 25);
      this.set32bit(ccsid, 27);
      commandBytes.copy(this.data, 31);
    } else {
      // LL = 4(LL) + 2(CP) + cmdLen
      this.set32bit(6 + commandBytes.length, 21);
      this.set16bit(0x1101, 25);
      commandBytes.copy(this.data, 27);
    }
  }
}

/**
 * RCRunCommandReplyDataStream
 *
 * Server reply with RC and list of messages.
 */
export class RunCommandRep extends DataStream {
  constructor(data: Buffer) { super(data); }

  getRC(): number { return this.get16bit(20); }

  getMessageCount(): number {
    return this.data.readUInt16BE(22);
  }

  /**
   * Parses the messages of the reply — as JT400
   * RemoteCommandImplRemote.parseMessages. Each message is
   * LL(4) + CP(2) + data; the low byte of the CP (offset+5) gives the format:
   *   0x07 → extended format (level 11 servers);
   *   0x06 → format with CCSID and variable-length fields (JT400
   *          AS400ImplRemote.parseMessage);
   *   other → base format with fixed offsets (older servers).
   */
  parseMessages(serverCCSID: number): IBMiMessage[] {
    const count = this.getMessageCount();
    const messages: IBMiMessage[] = [];
    let offset = 24;

    for (let i = 0; i < count; i++) {
      const msgFormat = this.data[offset + 5];
      const msgLL     = this.get32bit(offset);

      if (msgFormat === 0x07) {
        // Extended format with BIN(32)-length prefixed fields
        messages.push(this._parseExtendedMessage(offset + 6, serverCCSID, offset + msgLL));
      } else if (msgFormat === 0x06) {
        messages.push(this._parseFormat6Message(offset + 6, serverCCSID));
      } else {
        // Base format with fixed offsets
        messages.push(this._parseBaseMessage(offset, serverCCSID));
      }

      offset += msgLL;
    }

    return messages;
  }

  private _parseBaseMessage(offset: number, serverCCSID: number): IBMiMessage {
    const id       = EbcdicConverter.ebcdicToString(
      this.data.slice(offset + 6, offset + 13), true, serverCCSID
    );
    const type     = (this.data[offset + 13] & 0x0F) * 10 +
                     (this.data[offset + 14] & 0x0F);
    const severity = this.data.readUInt16BE(offset + 15);
    const fileName = EbcdicConverter.ebcdicToString(
      this.data.slice(offset + 17, offset + 27), true, serverCCSID
    );
    const libraryName = EbcdicConverter.ebcdicToString(
      this.data.slice(offset + 27, offset + 37), true, serverCCSID
    );
    const subLen  = this.data.readUInt16BE(offset + 37);
    const textLen = this.data.readUInt16BE(offset + 39);
    const substitutionData = this.data.slice(offset + 41, offset + 41 + subLen);
    const text    = EbcdicConverter.ebcdicToString(
      this.data.slice(offset + 41 + subLen, offset + 41 + subLen + textLen), 
      false, serverCCSID
    );

    return { id, type, severity, text, fileName, libraryName, substitutionData };
  }

  /**
   * Format 0x06 (JT400 AS400ImplRemote.parseMessage): text CCSID
   * BIN(4), substitution data CCSID BIN(4), severity BIN(2), then
   * fields preceded by a BIN(4) length: type (2 EBCDIC digits), id, file,
   * library, text, substitution data, second-level text.
   */
  private _parseFormat6Message(offset: number, serverCCSID: number): IBMiMessage {
    return parseMessageFormat6(this.data, offset, serverCCSID);
  }

  private _parseExtendedMessage(offset: number, serverCCSID: number, end: number): IBMiMessage {
    // Each field is preceded by a BIN(32) length
    const readField = (): Buffer => {
      const len = this.get32bit(offset);
      offset += 4;
      const data = this.data.slice(offset, offset + len);
      offset += len;
      return data;
    };
    const readInt = (): number => {
      const len = this.get32bit(offset);
      offset += 4;
      const val = len > 0 ? this.get32bit(offset) : 0;
      offset += len;
      return val;
    };
    const readStr = (): string => {
      const buf = readField();
      return EbcdicConverter.ebcdicToString(buf, true, serverCCSID);
    };

    const severity    = readInt();
    const id          = readStr();
    const type        = (() => {
      const buf = readField();
      return buf.length >= 2
        ? (buf[0] & 0x0F) * 10 + (buf[1] & 0x0F)
        : 0;
    })();
    readField(); // message key
    const fileName    = readStr();
    readField(); // file library specified
    const libraryName = readStr();
    readField(); // sending job
    readField(); // sending user profile
    readField(); // sending job number
    readField(); // sending program name
    readField(); // sending program instruction number
    readField(); // date sent
    readField(); // time sent
    readField(); // receiving program name
    readField(); // receiving program instruction number
    readField(); // sending type
    readField(); // receiving type
    readInt();   // text CCSID conversion status
    readInt();   // data CCSID conversion status
    readField(); // alert option
    readInt();   // message CCSID
    readInt();   // substitution data CCSID
    const substitutionData = readField();
    const text             = readStr();
    // Last field: second-level text.
    const help = offset + 4 <= end ? readStr() : undefined;

    return { id, type, severity, text, help, fileName, libraryName, substitutionData };
  }
}

/**
 * A message in format 0x06 (JT400 AS400ImplRemote.parseMessage),
 * from `offset` = right after LL and CP: text CCSID BIN(4), substitution
 * data CCSID BIN(4), severity BIN(2), then fields preceded by a BIN(4)
 * length: type (2 EBCDIC digits), id, file, library, text, substitution
 * data, second-level text. Used by the replies of the Command Server and
 * of the Signon Server.
 */
export function parseMessageFormat6(data: Buffer, offset: number, ccsid: number): IBMiMessage {
  const declaredCCSID = data.readUInt32BE(offset);
  offset += 8;                                     // text CCSID + data CCSID
  const severity = data.readUInt16BE(offset);
  offset += 2;
  const readField = (): Buffer => {
    const len = data.readUInt32BE(offset);
    offset += 4;
    const field = data.subarray(offset, offset + len);
    offset += len;
    return field;
  };
  const readStr = (trim: boolean): string =>
    EbcdicConverter.ebcdicToString(readField(), trim, ccsid);

  const typeBuf = readField();
  const type    = typeBuf.length >= 2 ? (typeBuf[0] & 0x0F) * 10 + (typeBuf[1] & 0x0F) : 0;
  const id               = readStr(true);
  const fileName         = readStr(true);
  const libraryName      = readStr(true);
  const text             = readStr(false);
  const substitutionData = readField();
  const help             = readStr(false);

  return { id, type, severity, text, help, fileName, libraryName, substitutionData, ccsid: declaredCCSID };
}
