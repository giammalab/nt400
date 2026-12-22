import * as net from 'net';
import { SecureOption, hostServerPort } from '../connection/transport';
import { startHostServer } from '../connection/host-server';
import { sendEndJobAndClose } from '../connection/end-job';
import { COMMAND_SERVER_ID, ExchangeAttrReq, ExchangeAttrRep } from './datastream';

/**
 * Opening of a session with the Remote Command Server (port 8475),
 * shared by Command Call, Program Call and CommandConnection:
 *   1-2. startHostServer: TCP connect + StartServerReq → RC + job name
 *   3.   ExchangeAttrReq (0x1001) → CCSID and DS level of the server
 */
export interface CommandSocketOptions {
  host:         string;
  user:         string;
  profileToken: Buffer;
  /** CCSID sent in the Exchange Attributes. Default 37. */
  serverCCSID?: number;
  /**
   * NLV (message language) sent in the Exchange Attributes, e.g.
   * '2932' Italian, '2924' English. Default '0000' = language of the system
   * (the server answers with an NLV warning, not fatal, and uses its
   * default language). It does not affect the CCSID of the texts.
   */
  nlv?:         string;
  /** Inactivity timeout (ms) while opening. Default 15000. */
  timeout?:     number;
  /** TLS connection (ports 947x) instead of plain text — see SecureOption. Default false. */
  secure?:      SecureOption;
  /** TCP keepalive: delay in ms, -1 = disabled (default) — see KEEP_ALIVE_DISABLED. */
  keepAlive?:   number;
}

export interface CommandSession {
  /** Open socket, without listeners and without timeout: the caller owns it. */
  socket:  net.Socket;
  /** Command server job, e.g. '075086/QUSER/QZRCSRVS'. */
  jobName: string;
  /** DS level of the server (Exchange Attributes reply). */
  dsLevel: number;
  /** CCSID of the server job (Exchange Attributes reply). */
  ccsid:   number;
}

/** Non-fatal Exchange Attributes RCs: NLV not valid / not installed (JT400 traces them and goes on). */
const EXCHANGE_ATTR_WARNINGS = [0x0106, 0x0107, 0x0108];

export async function openCommandSocket(options: CommandSocketOptions): Promise<CommandSession> {
  const {
    host,
    user,
    profileToken,
    serverCCSID = 37,
    nlv         = '0000',
    timeout     = 15000,
    secure,
    keepAlive,
  } = options;

  const { socket, jobName } = await startHostServer({
    host, port: hostServerPort('COMMAND', secure), serverId: COMMAND_SERVER_ID, user, profileToken,
    timeout, secure, keepAlive,
  });

  const rep = new ExchangeAttrRep(await exchangeOnce(
    socket, new ExchangeAttrReq(nlv, serverCCSID).data, timeout, 'exchange attributes'
  ));
  const rc = rep.getRC();
  if (rc !== 0 && !EXCHANGE_ATTR_WARNINGS.includes(rc)) {
    socket.destroy();
    throw new Error(`Exchange attributes failed, RC: 0x${rc.toString(16).padStart(8, '0')}`);
  }

  return { socket, jobName, dsLevel: rep.getDSLevel(), ccsid: rep.getCCSID() };
}

/**
 * A single request/reply exchange on a socket without listeners; at the
 * end the socket is left without listeners and without timeout. On
 * error the socket is closed. `timeout` is an inactivity timeout (0 = none).
 */
export function exchangeOnce(
  socket: net.Socket, request: Buffer, timeout: number, what: string
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let recvBuf = Buffer.alloc(0);
    let done    = false;

    const finish = (err: Error | null, msg?: Buffer): void => {
      if (done) return;
      done = true;
      socket.removeAllListeners('data');
      socket.removeAllListeners('timeout');
      socket.removeAllListeners('error');
      socket.removeAllListeners('close');
      socket.setTimeout(0);
      if (err) { socket.destroy(); reject(err); } else resolve(msg!);
    };

    socket.setTimeout(timeout);
    socket.on('error',   (err) => finish(new Error(`${what} error: ${err.message}`)));
    socket.on('timeout', ()    => finish(new Error(`Timeout ${what}`)));
    socket.on('close',   ()    => finish(new Error(`${what}: connection closed by the server`)));
    socket.on('data', (chunk: Buffer) => {
      recvBuf = Buffer.concat([recvBuf, chunk]);
      if (recvBuf.length < 4) return;
      const totalLen = recvBuf.readUInt32BE(0);
      if (recvBuf.length < totalLen) return;
      finish(null, Buffer.from(recvBuf.subarray(0, totalLen)));
    });

    socket.write(request);
  });
}

/**
 * A single request/reply exchange on a session just opened, then the
 * socket is closed — for the "one-shot" calls (runCommand,
 * callProgram). `timeout` is the inactivity timeout of the socket (0 = none).
 */
export async function exchangeAndClose(
  session: CommandSession, request: Buffer, timeout: number, what: string
): Promise<Buffer> {
  const msg = await exchangeOnce(session.socket, request, timeout, what);
  sendEndJobAndClose(session.socket, COMMAND_SERVER_ID);
  return msg;
}
