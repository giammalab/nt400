import { COMMAND_SERVER_ID, RunCommandReq, RunCommandRep } from './datastream';
import { openCommandSocket } from './command-socket';
import { HostSession } from '../connection/host-server';
import { SecureOption } from '../connection/transport';
import { CallProgramReq } from '../program/datastream';
import { ProgramParameter } from '../program/parameter';
import { CommandResult } from './messages';
import { ProgramCallResult, readProgramCallReply } from '../program/program-call';
import {
  ServiceProgramCallResult, buildQzruclspParams, readQzruclspResult,
} from '../program/service-program-call';

export interface CommandConnectionOptions {
  host:         string;
  user:         string;
  profileToken: Buffer;
  /** CCSID of the server (from the signon). Default 37. */
  serverCCSID?: number;
  /** NLV (message language). Default '0000' = language of the system. */
  nlv?:         string;
  /** Timeout (ms) for opening the connection. Default 15000. */
  timeout?:     number;
  /** Timeout (ms) waiting for the reply. Default -1 = disabled. */
  callTimeout?: number;
  /** TLS connection (ports 947x) instead of plain text — see SecureOption. Default false. */
  secure?:      SecureOption;
  /** TCP keepalive: delay in ms, -1 = disabled (default) — see KEEP_ALIVE_DISABLED. */
  keepAlive?:   number;
}

/**
 * Persistent connection to the Remote Command Server (port 8475) opened
 * with a profile token: CL commands, programs and service program
 * procedures all run in the same job. It is the "commands" part of an
 * IBMiSession (IBMiSession.open({ host, user, password }) to start from
 * user and password).
 */
export class CommandConnection {
  private constructor(
    private readonly _session: HostSession,
    /** Server job, e.g. '075086/QUSER/QZRCSRVS'. */
    readonly jobName: string,
    /** CCSID of the server job. */
    readonly serverCCSID: number,
    private readonly _dsLevel: number
  ) {}

  static async open(options: CommandConnectionOptions): Promise<CommandConnection> {
    const { socket, jobName, dsLevel, ccsid } = await openCommandSocket({
      host:         options.host,
      user:         options.user,
      profileToken: options.profileToken,
      serverCCSID:  options.serverCCSID,
      nlv:          options.nlv,
      timeout:      options.timeout,
      secure:       options.secure,
      keepAlive:    options.keepAlive,
    });
    const session = new HostSession(socket, options.callTimeout ?? -1, { endJobServerId: COMMAND_SERVER_ID });
    return new CommandConnection(session, jobName, ccsid, dsLevel);
  }

  /** Runs a CL command in the job of the connection. */
  async runCommand(command: string): Promise<CommandResult> {
    const rep = new RunCommandRep(
      await this._session.sendAndReceive(new RunCommandReq(command, this._dsLevel).data)
    );
    const rc = rep.getRC();
    return { success: rc === 0, rc, messages: rep.parseMessages(this.serverCCSID), jobName: this.jobName };
  }

  /** Calls a program in the job of the connection. */
  async callProgram(library: string, program: string, params: ProgramParameter[]): Promise<ProgramCallResult> {
    const req = new CallProgramReq(library, program, params, this._dsLevel, this.serverCCSID);
    return readProgramCallReply(
      await this._session.sendAndReceive(req.data), params, this.serverCCSID, this.jobName
    );
  }

  /** Calls a service program procedure (QZRUCLSP) in the job of the connection. */
  async callServiceProgram(
    library: string, srvpgm: string, procedureName: string,
    returnValueFormat: number, params: ProgramParameter[]
  ): Promise<ServiceProgramCallResult> {
    const qzruclspParams = buildQzruclspParams(library, srvpgm, procedureName, returnValueFormat, params, this.serverCCSID);
    const result = await this.callProgram('QSYS', 'QZRUCLSP', qzruclspParams);
    return readQzruclspResult(result, qzruclspParams, returnValueFormat);
  }

  /** Closes the socket (and with it the server job). */
  close(): void { this._session.close(); }

  isConnected(): boolean { return this._session.isOpen(); }

  /** true if a call is in progress (e.g. a program that has not returned yet). */
  isBusy(): boolean { return this._session.isBusy(); }
}
