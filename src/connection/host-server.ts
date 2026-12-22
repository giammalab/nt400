import * as net from 'net';
import { SecureOption, openSocket, onSocketReady } from './transport';
import { sendEndJobAndClose } from './end-job';
import { EbcdicConverter } from '../signon/ebcdic';
import { signonServerError } from '../signon/signon-rc';
import { StartServerReq, StartServerRep } from '../command/datastream';

/**
 * Parts common to all the IBM i host servers (Command 8475, Data Queue
 * 8472, ...): server start with the profile token and serialized
 * request/reply exchange on a persistent socket.
 */

export interface StartHostServerOptions {
  host:         string;
  port:         number;
  /** Server ID of the header, e.g. 0xE008 Command, 0xE007 Data Queue. */
  serverId:     number;
  user:         string;
  profileToken: Buffer;
  /** Inactivity timeout (ms) while opening. Default 15000. */
  timeout?:     number;
  /** TLS connection: `port` must be the TLS port of the service — see SecureOption. */
  secure?:      SecureOption;
  /** TCP keepalive: delay in ms, -1 = disabled (default) — see KEEP_ALIVE_DISABLED. */
  keepAlive?:   number;
}

export interface StartedHostServer {
  /** Open socket, without listeners and without timeout: the caller owns it. */
  socket:  net.Socket;
  /** Server job, e.g. '075086/QUSER/QZRCSRVS'. */
  jobName: string;
}

/**
 * TCP connect + StartServerReq (0x7002, profile token) → RC and job name.
 */
export function startHostServer(options: StartHostServerOptions): Promise<StartedHostServer> {
  const { host, port, serverId, user, profileToken, timeout = 15000, secure, keepAlive } = options;

  return new Promise((resolve, reject) => {
    // Before opening the socket: an invalid user ID (SignonError) is rejected here.
    const userIdEbcdic = EbcdicConverter.userIdToEbcdic(user);
    const socket = openSocket(host, port, secure, keepAlive);
    socket.setTimeout(timeout);

    let recvBuf = Buffer.alloc(0);

    const fail = (err: Error): void => {
      socket.destroy();
      reject(err);
    };

    socket.on('error',   (err) => fail(new Error(`Host server ${host}:${port} error: ${err.message}`)));
    socket.on('timeout', ()    => fail(new Error(`Connection timeout to host server ${host}:${port}`)));

    onSocketReady(socket, () => {
      socket.write(new StartServerReq(serverId, userIdEbcdic, profileToken, 'token').data);
    });

    socket.on('data', (chunk: Buffer) => {
      recvBuf = Buffer.concat([recvBuf, chunk]);
      if (recvBuf.length < 4) return;
      const totalLen = recvBuf.readUInt32BE(0);
      if (recvBuf.length < totalLen) return;

      try {
        const rep = new StartServerRep(recvBuf.subarray(0, totalLen));
        if (rep.getRC() !== 0) {
          fail(signonServerError(rep.getRC(), user, `Host server start (port ${port})`));
          return;
        }
        const jobName = EbcdicConverter.ebcdicToString(rep.getJobNameBytes(), true);

        // From here on the socket belongs to the caller.
        socket.removeAllListeners('data');
        socket.removeAllListeners('timeout');
        socket.removeAllListeners('error');
        socket.setTimeout(0);
        resolve({ socket, jobName });
      } catch (err) {
        fail(err as Error);
      }
    });
  });
}

/**
 * Request/reply exchange on a persistent socket to a host
 * server.
 *
 * The server answers the requests in order and nt400 does not use the
 * correlation id (JT400 increments it at each request): calls are
 * therefore SERIALIZED, one request at a time. Concurrent calls on the
 * same session are allowed and are queued — they run in the same job,
 * one after the other.
 */
export interface HostSessionOptions {
  /**
   * Pairs replies with requests by correlation id, as JT400 does:
   * each request gets an increasing id (bytes 12-15) and replies with
   * a different id are discarded. Needed when the server may send an
   * extra reply (Network Print Server: two replies to the same AFP open
   * of a non-AFPDS spooled file). Default false: id 0 and no check, the
   * behaviour of the other services.
   */
  correlation?: boolean;
  /**
   * Server ID for which the end job is sent on close (`close()`), as
   * JT400 `AS400EndJobDS`. Only the Command Server (0xE008): for the file
   * server, print server and data queue JT400 just closes the socket.
   * Default: no end job.
   */
  endJobServerId?: number;
}

export class HostSession {
  private readonly socket: net.Socket;
  /** Timeout (ms) waiting for the reply; -1 = disabled. */
  private readonly callTimeout: number;
  private readonly _correlation: boolean;
  private readonly _endJobServerId: number | undefined;
  /** Last correlation id assigned (only with `correlation`). */
  private _lastCorrelation = 0;
  /** Replies discarded because of an unexpected correlation id. */
  private _discarded = 0;

  /** Bytes received and not consumed yet (kept between calls). */
  private _recvBuf: Buffer = Buffer.alloc(0);
  /** Request waiting for its reply — at most one. */
  private _pending: {
    /** Receives each message; returns true when the reply is complete. */
    onMessage: (msg: Buffer) => boolean;
    reject:    (err: Error) => void;
    timer:     ReturnType<typeof setTimeout> | null;
    /** Correlation id expected in the replies; -1 = no check. */
    correlation: number;
  } | null = null;
  /** Queue that serializes the calls. */
  private _chain: Promise<unknown> = Promise.resolve();
  /** Requests sent or queued that have not been answered yet. */
  private _inFlight = 0;
  /** Reason of the close, if the session can no longer be used. */
  private _closedReason: string | null = null;

  constructor(socket: net.Socket, callTimeout: number = -1, options: HostSessionOptions = {}) {
    this.socket       = socket;
    this.callTimeout  = callTimeout;
    this._correlation = options.correlation ?? false;
    this._endJobServerId = options.endJobServerId;

    // Permanent listeners: a single receiving point for the whole
    // life of the session.
    this.socket.on('data',  (chunk: Buffer) => this._onData(chunk));
    this.socket.on('error', (err: Error) => this._fail(`Socket error: ${err.message}`));
    this.socket.on('close', () => this._fail('Connection closed by the server'));
  }

  /**
   * Sends a request and waits for the complete reply.
   * @param timeout timeout (ms) for this call only; if omitted
   *                the session one applies; -1 = none.
   */
  sendAndReceive(request: Buffer, timeout: number = this.callTimeout): Promise<Buffer> {
    return this.sendAndReceiveAll(request, () => true, timeout).then(msgs => msgs[0]);
  }

  /**
   * Sends a request the server answers with SEVERAL messages (e.g.
   * File Server: one reply per entry of a list) and returns them
   * all, in order of arrival.
   * @param isLast  true on the message that ends the reply
   */
  sendAndReceiveAll(
    request: Buffer, isLast: (msg: Buffer) => boolean, timeout: number = this.callTimeout
  ): Promise<Buffer[]> {
    const run = (): Promise<Buffer[]> => this._exchange(request, isLast, timeout);
    const result = this._chain.then(run, run);
    this._inFlight++;
    const settled = (): void => { this._inFlight--; };
    this._chain = result.then(settled, settled);
    return result;
  }

  /** true if at least one request is in progress or queued (e.g. a read with wait). */
  isBusy(): boolean {
    return this._inFlight > 0;
  }

  /** Replies discarded because of an unexpected correlation id (only with `correlation`). */
  get discardedReplies(): number {
    return this._discarded;
  }

  /** A single request/reply exchange — never two in parallel. */
  private _exchange(
    request: Buffer, isLast: (msg: Buffer) => boolean, timeout: number
  ): Promise<Buffer[]> {
    return new Promise((resolve, reject) => {
      if (this._closedReason !== null || this.socket.destroyed) {
        reject(new Error(this._closedReason ?? 'Connection closed'));
        return;
      }
      let timer: ReturnType<typeof setTimeout> | null = null;
      if (timeout > 0) {
        timer = setTimeout(() => {
          // The late reply would leave the stream out of step:
          // the session can no longer be used.
          this._fail(`Timeout: no reply from the server within ${timeout} ms`);
          this.socket.destroy();
        }, timeout);
      }
      const msgs: Buffer[] = [];
      const onMessage = (msg: Buffer): boolean => {
        msgs.push(msg);
        if (!isLast(msg)) return false;
        resolve(msgs);
        return true;
      };
      let correlation = -1;
      let data = request;
      if (this._correlation && request.length >= 16) {
        this._lastCorrelation = this._lastCorrelation >= 0x7fffffff ? 1 : this._lastCorrelation + 1;
        correlation = this._lastCorrelation;
        data = Buffer.from(request);           // the caller buffer is not modified
        data.writeUInt32BE(correlation, 12);
      }
      this._pending = { onMessage, reject, timer, correlation };
      this.socket.write(data);
    });
  }

  /**
   * Receiving: reassembles the TCP chunks and delivers the complete
   * messages (even more than one in the same chunk).
   */
  private _onData(chunk: Buffer): void {
    this._recvBuf = this._recvBuf.length === 0 ? chunk : Buffer.concat([this._recvBuf, chunk]);
    while (this._recvBuf.length >= 4) {
      const totalLen = this._recvBuf.readUInt32BE(0);
      if (totalLen < 20) {
        this._fail(`Invalid reply from the server (length ${totalLen})`);
        this.socket.destroy();
        return;
      }
      if (this._recvBuf.length < totalLen) return;

      const msg = Buffer.from(this._recvBuf.subarray(0, totalLen));
      this._recvBuf = this._recvBuf.subarray(totalLen);

      const pending = this._pending;
      if (!pending) continue;    // unrequested message: ignored
      if (pending.correlation >= 0 && msg.length >= 16 && msg.readUInt32BE(12) !== pending.correlation) {
        this._discarded++;       // reply to an earlier request (e.g. a double reply)
        continue;
      }
      let done: boolean;
      try {
        done = pending.onMessage(msg);
      } catch (err) {
        this._pending = null;
        if (pending.timer) clearTimeout(pending.timer);
        pending.reject(err as Error);
        continue;
      }
      if (done) {
        this._pending = null;
        if (pending.timer) clearTimeout(pending.timer);
      }
    }
  }

  /** Session no longer usable: fails the pending request. */
  private _fail(reason: string): void {
    if (this._closedReason === null) this._closedReason = reason;
    const pending = this._pending;
    if (!pending) return;
    this._pending = null;
    if (pending.timer) clearTimeout(pending.timer);
    pending.reject(new Error(reason));
  }

  /**
   * Closes the socket; with `endJobServerId` it first sends the end job to
   * the server (as JT400 does at disconnection).
   */
  close(): void {
    this._fail('Connection closed (disconnect)');
    if (this._endJobServerId !== undefined) sendEndJobAndClose(this.socket, this._endJobServerId);
    else this.socket.destroy();
  }

  /** true if the socket is still open. */
  isOpen(): boolean {
    return !this.socket.destroyed;
  }
}
