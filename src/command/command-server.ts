import { RunCommandReq, RunCommandRep } from './datastream';
import { CommandResult } from './messages';
import { SecureOption } from '../connection/transport';
import { openCommandSocket, exchangeAndClose } from './command-socket';

export interface CommandOptions {
  host:         string;
  user:         string;
  profileToken: Buffer;
  serverCCSID?: number;  // default 37
  nlv?:         string;  // default '0000' = language of the system
  timeout?:     number;  // ms, default 15000
  /** TLS connection (ports 947x) instead of plain text — see SecureOption. Default false. */
  secure?:      SecureOption;
}

/**
 * Runs a CL command on IBM i through the Command Server (port 8475),
 * in a dedicated connection that is closed at the end (the server job
 * ends with it: for several commands in the same job use
 * IBMiSession.open(...) and then s.commands(), or CommandConnection).
 *
 * Flow:
 *   1-5. session opening (openCommandSocket): StartServer + ExchangeAttr
 *   6.   RunCommandReq → CL command
 *   7.   RunCommandRep → RC + messages
 */
export async function runCommand(
  options: CommandOptions,
  command: string
): Promise<CommandResult> {
  const { timeout = 15000 } = options;

  const session = await openCommandSocket({ ...options, timeout });
  const msgBuf  = await exchangeAndClose(
    session, new RunCommandReq(command, session.dsLevel).data, timeout, 'command call'
  );

  const rep = new RunCommandRep(msgBuf);
  const rc  = rep.getRC();
  return {
    success:  rc === 0,
    rc,
    messages: rep.parseMessages(session.ccsid),
    jobName:  session.jobName,
  };
}
