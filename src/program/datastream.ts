import { DataStream } from '../signon/datastream';
import { encodeObjectName } from '../ccsid/object-name';
import { ProgramParameter, ParameterUsage } from './parameter';
import { IBMiMessage } from '../command/messages';
import { RunCommandRep, MessageOption, messageOptionByte } from '../command/datastream';
import { decompressRLE } from './rle';

export const COMMAND_SERVER_ID = 0xE008;

/**
 * RCCallProgramRequestDataStream
 *
 * Call request of an RPG/CL/COBOL program on IBM i.
 *
 * Layout:
 *   [header 20 bytes]
 *   [offset 20: program name EBCDIC 10 bytes]
 *   [offset 30: library name EBCDIC 10 bytes]
 *   [offset 40: message count 1 byte]
 *   [offset 41: number of parameters 2 bytes]
 *   [offset 43+: LL-CP parameters]
 */
export class CallProgramReq extends DataStream {

  constructor(
    library:       string,
    program:       string,
    params:        ProgramParameter[],
    dsLevel:       number,
    serverCCSID:   number = 37,
    messageOption: number = MessageOption.ALL
  ) {
    // Prepare the parameters and compute the total length
    const preparedParams = CallProgramReq._prepareParams(params, dsLevel);
    const totalLen = 43 + preparedParams.reduce((sum, p) => sum + 12 + p._length, 0);

    super(Buffer.alloc(totalLen));

    this.setLength(totalLen);
    this.setServerID(COMMAND_SERVER_ID);
    this.setTemplateLen(23);
    this.setReqRepID(0x1003);

    // Program and library — 10 EBCDIC bytes in the CCSID of the server job
    // (as JT400: CCSID of the Exchange Attributes reply), padded with
    // blanks; name errors: ObjectNameError (src/ccsid/object-name.ts)
    encodeObjectName(program, serverCCSID, 'program').copy(this.data, 20);
    encodeObjectName(library, serverCCSID, 'library').copy(this.data, 30);

    // Message option — see messageOptionByte(). Default "all";
    // JT400 asks for "up to 10" by default.
    this.set8bit(messageOptionByte(messageOption, dsLevel), 40);

    // Number of parameters
    this.set16bit(params.length, 41);

    // Parameters
    let offset = 43;
    for (const param of preparedParams) {
      // LL = 12 + dataLen
      this.set32bit(12 + param._length, offset);
      // CP
      this.set16bit(0x1103, offset + 4);
      // max output length
      this.set32bit(param._maxLength, offset + 6);
      // usage
      this.set16bit(param._usage, offset + 10);
      // input data
      if (param._length > 0 && param._compressedInput) {
        param._compressedInput.copy(this.data, offset + 12, 0, param._length);
      }
      offset += 12 + param._length;
    }
  }

  /**
   * Prepares the parameters computing usage, length and maxLength
   * as RCCallProgramRequestDataStream does in JT400.
   */
  private static _prepareParams(
    params:  ProgramParameter[],
    dsLevel: number
  ): ProgramParameter[] {
    for (const p of params) {
      let inputData     = p.getInputData() ?? Buffer.alloc(0);
      let usage         = p.usage;
      let paramLength   = 0;
      const maxLength   = p.getMaxLength();

      if (usage === ParameterUsage.OUTPUT) {
        // Output only — no input data
        p._usage    = usage + 20; // 22
        p._length   = 0;
        p._maxLength = p.outputDataLength;
        p._compressedInput = null;
      } else {
        // INPUT or INOUT
        // Trailing zero bytes are truncated
        paramLength = inputData.length;
        while (paramLength >= 1 && inputData[paramLength - 1] === 0) {
          paramLength--;
        }

        if (usage === ParameterUsage.INOUT && dsLevel >= 5) {
          p._usage = usage + 30; // 33
        } else {
          p._usage = usage + 10; // 11 for INPUT, 13 for INOUT
        }

        p._length          = paramLength;
        p._maxLength       = maxLength;
        p._compressedInput = inputData;
      }
    }
    return params;
  }
}

/**
 * RCCallProgramReplyDataStream
 *
 * Server reply: RC at 20, then — as in JT400
 * (RemoteCommandImplRemote.runProgramOffThread) —
 *   - RC = 0:  from offset 24 the output parameters (getParameterList);
 *   - RC ≠ 0:  at 22 the number of messages and from 24 the message list,
 *              same format as the Run Command reply (parseMessages).
 * The two areas are alternative: with RC ≠ 0 there are no parameters.
 *
 * Known RCs (processReturnCode): 0x0000 ok; 0x0500 "could not resolve
 * program" (program/library not found, MCH3401); 0x0501 "error
 * calling the program" (the program ended with an escape message).
 * The others (0x02xx invalid datastream, 0x03xx exit point, ...) are
 * protocol errors.
 */
export class CallProgramRep extends DataStream {

  constructor(data: Buffer) { super(data); }

  getRC(): number { return this.get16bit(20); }

  getMessageCount(): number { return this.data.readUInt16BE(22); }

  /**
   * Reads the output parameters (only with RC = 0) — as JT400
   * RCCallProgramReplyDataStream.getParameterList. The reply contains
   * one element for each parameter with outputDataLength > 0, in the
   * same order: LL(4), CP(2), output length(4) at +6,
   * usage(2) at +10, data from +12 (LL-12 bytes).
   * usage 22 or 23 = RLE-compressed data (escape 0x1B), to be expanded
   * to the output length; otherwise plain data, with any missing
   * trailing bytes set to zero.
   */
  readOutputParams(params: ProgramParameter[]): void {
    let offset = 24;

    for (const param of params) {
      if (param.outputDataLength <= 0) continue;

      if (offset + 12 > this.data.length) {
        throw new Error(
          `Program call: truncated reply, output parameter missing at offset ${offset}`
        );
      }
      const ll     = this.get32bit(offset);
      const outLen = this.get32bit(offset + 6);
      const usage  = this.get16bit(offset + 10);
      if (ll < 12 || offset + ll > this.data.length) {
        throw new Error(
          `Program call: invalid output parameter at offset ${offset} (LL=${ll})`
        );
      }

      if (usage === 22 || usage === 23) {
        param.outputData = decompressRLE(this.data, offset + 12, ll - 12, outLen);
      } else {
        const outputData = Buffer.alloc(outLen);
        this.data.copy(outputData, 0, offset + 12, offset + 12 + Math.min(ll - 12, outLen));
        param.outputData = outputData;
      }
      offset += ll;
    }
  }

  /**
   * Messages of the reply (only with RC ≠ 0): same format and same
   * position (count at 22, list from 24) as the Run Command reply —
   * JT400 uses the same RemoteCommandImplRemote.parseMessages.
   */
  parseMessages(serverCCSID: number): IBMiMessage[] {
    return new RunCommandRep(this.data).parseMessages(serverCCSID);
  }
}