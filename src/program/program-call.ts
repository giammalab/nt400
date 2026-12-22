import { CallProgramReq, CallProgramRep } from './datastream';
import { ProgramParameter } from './parameter';
import { SecureOption } from '../connection/transport';
import { IBMiMessage } from '../command/messages';
import { openCommandSocket, exchangeAndClose } from '../command/command-socket';

export interface ProgramCallOptions {
  host:         string;
  user:         string;
  profileToken: Buffer;
  serverCCSID?: number;
  nlv?:         string;
  timeout?:     number;
  /** TLS connection (ports 947x) instead of plain text — see SecureOption. Default false. */
  secure?:      SecureOption;
}

export interface ProgramCallResult {
  /** true if RC = 0: the program was called and ended normally. */
  success:    boolean;
  /**
   * Return code of the Command Server: 0 ok; 0x0500 program not
   * resolved (not found); 0x0501 error during the call (the program
   * ended with an escape message).
   */
  rc:         number;
  /** The parameters passed; outputData is set only on success. */
  parameters: ProgramParameter[];
  /** Job messages, present only if RC ≠ 0. */
  messages:   IBMiMessage[];
  jobName:    string;
}

/**
 * Interprets the Call Program reply — as JT400: RC = 0 → output
 * parameters; RC ≠ 0 → messages (the two areas are alternative, see
 * CallProgramRep). Used both by callProgram and by CommandConnection.
 */
export function readProgramCallReply(
  msgBuf: Buffer, params: ProgramParameter[], ccsid: number, jobName: string
): ProgramCallResult {
  const rep = new CallProgramRep(msgBuf);
  const rc  = rep.getRC();

  let messages: IBMiMessage[] = [];
  if (rc === 0) {
    rep.readOutputParams(params);
  } else {
    messages = rep.parseMessages(ccsid);
  }

  return { success: rc === 0, rc, parameters: params, messages, jobName };
}

/**
 * Calls an RPG/CL/COBOL program on IBM i through the Command Server,
 * in a dedicated connection that is closed at the end (for several
 * calls in the same job use IBMiSession.open(...) and then s.commands(), or CommandConnection).
 *
 * Same flow as runCommand up to ExchangeAttr, then
 * RCCallProgramRequestDataStream instead of RCRunCommandRequestDataStream.
 */
export async function callProgram(
  options:  ProgramCallOptions,
  library:  string,
  program:  string,
  params:   ProgramParameter[]
): Promise<ProgramCallResult> {
  return callProgramOneShot(options, () => ({ library, program, params }));
}

/** Program to call, prepared once the CCSID of the job is known. */
export interface PreparedProgramCall {
  library: string;
  program: string;
  params:  ProgramParameter[];
}

/**
 * @internal One-shot call in which the call is prepared AFTER opening
 * the session, with the CCSID of the server job: needed by whoever must
 * encode object names in the parameters (callServiceProgram). If the
 * preparation fails (e.g. ObjectNameError) the socket is closed.
 */
export async function callProgramOneShot(
  options: ProgramCallOptions,
  prepare: (ccsid: number) => PreparedProgramCall
): Promise<ProgramCallResult> {
  const { timeout = 15000 } = options;

  const session = await openCommandSocket({ ...options, timeout });
  let call: PreparedProgramCall;
  let request: Buffer;
  try {
    call    = prepare(session.ccsid);
    request = new CallProgramReq(call.library, call.program, call.params, session.dsLevel, session.ccsid).data;
  } catch (err) {
    session.socket.destroy();
    throw err;
  }
  const msgBuf = await exchangeAndClose(session, request, timeout, 'program call');

  return readProgramCallReply(msgBuf, call.params, session.ccsid, session.jobName);
}
