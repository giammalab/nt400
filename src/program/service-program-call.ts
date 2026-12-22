import { ProgramCallOptions, ProgramCallResult, callProgramOneShot } from './program-call';
import { ProgramParameter } from './parameter';
import { EbcdicConverter } from '../signon/ebcdic';
import { encodeObjectName } from '../ccsid/object-name';
import { IBMiMessage } from '../command/messages';

export interface ServiceProgramCallResult {
  /** true if QZRUCLSP called the procedure and it ended normally. */
  success:     boolean;
  /** Return code of the Command Server (0x0501 if the procedure ends with an escape or does not exist). */
  rc:          number;
  /** Value returned by the procedure; null if it has none or if the call failed. */
  returnValue: number | null;
  /**
   * errno of the job after the call. It is meaningful ONLY if the procedure
   * reports an error (usually with the return value): QZRUCLSP does not
   * reset it, so after a successful call it may contain the value left by
   * an earlier call in the same job.
   */
  errno:       number;
  parameters:  ProgramParameter[];
  messages:    IBMiMessage[];
  jobName:     string;
}

export const ReturnValueFormat = {
  NO_RETURN_VALUE: 0,
  RETURN_INTEGER:  1,
} as const;

export type ReturnValueFormatType =
  typeof ReturnValueFormat[keyof typeof ReturnValueFormat];

/** Number of QZRUCLSP service parameters that precede those of the procedure. */
const QZRUCLSP_FIXED_PARAMS = 7;

/**
 * Builds the parameter list of QSYS/QZRUCLSP (the API JT400 uses to
 * call a service program procedure):
 *   1. qualified service program name CHAR(20): name(10) + library(10)
 *   2. name of the exported procedure, terminated by 0x00 (case sensitive)
 *   3. format of the return value BIN(4)
 *   4. parameter formats, BIN(4) array (1 = by value, 2 = by reference)
 *   5. number of parameters BIN(4)
 *   6. error code CHAR(8) — zero: errors arrive as messages
 *   7. return value (output)
 *   8..N. the parameters of the procedure
 */
export function buildQzruclspParams(
  library:           string,
  srvpgm:            string,
  procedureName:     string,
  returnValueFormat: number,
  params:            ProgramParameter[],
  /** CCSID of the server job: encodes name and library of the service program (as JT400). */
  ccsid:             number = 37
): ProgramParameter[] {
  // Name errors: ObjectNameError (src/ccsid/object-name.ts)
  const srvpgmNameBuf = Buffer.concat([
    encodeObjectName(srvpgm, ccsid, 'service program'),
    encodeObjectName(library, ccsid, 'library'),
  ]);

  // The procedure name instead stays in 37 (JT400 procedureNameCCSID_):
  // it is an exported symbol, not an object name
  const procNameEncoded = EbcdicConverter.stringToEbcdic(procedureName);
  const procNameBuf     = Buffer.alloc(procNameEncoded.length + 1, 0x00);
  procNameEncoded.copy(procNameBuf, 0);

  // JT400 internally uses RETURN_INTEGER_AND_ERRNO (3) instead of 1
  const internalReturnFormat =
    returnValueFormat === ReturnValueFormat.RETURN_INTEGER ? 3 : 0;
  const returnFmtBuf = Buffer.alloc(4);
  returnFmtBuf.writeInt32BE(internalReturnFormat, 0);

  // PASS_BY_VALUE=1, PASS_BY_REFERENCE=2 — always by reference
  const paramFormatsBuf = Buffer.alloc(params.length * 4);
  for (let i = 0; i < params.length; i++) {
    paramFormatsBuf.writeInt32BE(2, i * 4);
  }

  const numParamsBuf = Buffer.alloc(4);
  numParamsBuf.writeInt32BE(params.length, 0);

  // 4 bytes if void, 8 bytes if int (4 = value + 4 = errno)
  const returnValueLen = internalReturnFormat === 0 ? 4 : 8;

  return [
    ProgramParameter.input(srvpgmNameBuf),
    ProgramParameter.input(procNameBuf),
    ProgramParameter.input(returnFmtBuf),
    ProgramParameter.input(paramFormatsBuf),
    ProgramParameter.input(numParamsBuf),
    ProgramParameter.inout(Buffer.alloc(8, 0x00), 8),
    ProgramParameter.output(returnValueLen),
    ...params,
  ];
}

/**
 * Builds the result of a QZRUCLSP call: return value and errno from
 * parameter 7, procedure parameters from the eighth on.
 */
export function readQzruclspResult(
  result:            ProgramCallResult,
  qzruclspParams:    ProgramParameter[],
  returnValueFormat: number
): ServiceProgramCallResult {
  const returnValueBuf = qzruclspParams[QZRUCLSP_FIXED_PARAMS - 1].outputData;
  let returnValue: number | null = null;
  let errno = 0;

  if (returnValueBuf && returnValueFormat === ReturnValueFormat.RETURN_INTEGER) {
    returnValue = returnValueBuf.readInt32BE(0);
    if (returnValueBuf.length >= 8) {
      errno = returnValueBuf.readInt32BE(4);
    }
  }

  return {
    success:    result.success,
    rc:         result.rc,
    returnValue,
    errno,
    parameters: qzruclspParams.slice(QZRUCLSP_FIXED_PARAMS),
    messages:   result.messages,
    jobName:    result.jobName,
  };
}

/**
 * Calls a procedure in an IBM i Service Program, in a dedicated
 * connection (for several calls in the same job use
 * IBMiSession.open(...) and then s.commands(), or CommandConnection).
 *
 * Internally it calls QSYS/QZRUCLSP exactly as JT400 does.
 *
 * @param options          connection options
 * @param library          library of the service program
 * @param srvpgm           name of the service program (without .SRVPGM)
 * @param procedureName    name of the procedure (case sensitive, CCSID 37)
 * @param returnValueFormat 0=void, 1=int
 * @param params           parameters of the procedure
 */
export async function callServiceProgram(
  options:           ProgramCallOptions,
  library:           string,
  srvpgm:            string,
  procedureName:     string,
  returnValueFormat: ReturnValueFormatType,
  params:            ProgramParameter[]
): Promise<ServiceProgramCallResult> {
  // The service program name must be encoded with the CCSID of the server
  // job, known only after opening: the parameters are prepared there.
  let qzruclspParams: ProgramParameter[] = [];
  const result = await callProgramOneShot(options, (ccsid) => {
    qzruclspParams = buildQzruclspParams(library, srvpgm, procedureName, returnValueFormat, params, ccsid);
    return { library: 'QSYS', program: 'QZRUCLSP', params: qzruclspParams };
  });
  return readQzruclspResult(result, qzruclspParams, returnValueFormat);
}
