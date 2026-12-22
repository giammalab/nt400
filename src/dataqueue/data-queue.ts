import { SecureOption, hostServerPort } from '../connection/transport';
import { startHostServer, HostSession } from '../connection/host-server';
import { EbcdicConverter } from '../signon/ebcdic';
import {
  DATAQUEUE_SERVER_ID, DQ_REPLY, DQ_RC,
  DQExchangeAttrReq, DQCreateReq, DQDeleteReq, DQAttributesReq, DQClearReq, DQWriteReq, DQReadReq,
  DQReply, DQCommonReply, DQReadReply, DQAttributesReply,
  DQAuthority, DQSearch,
} from './datastream';

export interface DataQueueConnectionOptions {
  host:         string;
  user:         string;
  profileToken: Buffer;
  /**
   * CCSID of the server (from the signon: `signonInfo.serverCCSID`). Required:
   * it encodes the queue and library names (as JT400) and converts strings and
   * messages. A wrong default would silently make queues with `£ § à …` in
   * their name impossible to find.
   */
  serverCCSID:  number;
  /** Timeout (ms) for opening the connection. Default 15000. */
  timeout?:     number;
  /**
   * Timeout (ms) waiting for the reply to the requests. Default -1 =
   * disabled. For read/peek with a wait it is added to the wait asked of
   * the server; with an infinite wait (-1) it does not apply.
   */
  callTimeout?: number;
  /** TLS connection (ports 947x) instead of plain text — see SecureOption. Default false. */
  secure?:      SecureOption;
  /** TCP keepalive: delay in ms, -1 = disabled (default) — see KEEP_ALIVE_DISABLED. */
  keepAlive?:   number;
}

export interface DataQueueCreateOptions {
  /** Maximum length of an entry, in bytes (1-64512). */
  maxEntryLength:     number;
  /** Public authority. Default '*LIBCRTAUT'. */
  authority?:         DQAuthority;
  /** Saves the sender information of each entry. Default false. */
  saveSenderInfo?:    boolean;
  /** Order for non-keyed queues. Default 'fifo'. */
  order?:             'fifo' | 'lifo';
  /** Key length: if > 0 the queue is keyed. Default 0. */
  keyLength?:         number;
  /** Forces writing to auxiliary storage at each operation. Default false. */
  forceToAuxStorage?: boolean;
  /** Description (max 50 characters). */
  description?:       string;
}

export interface DataQueueAttributes {
  maxEntryLength:    number;
  saveSenderInfo:    boolean;
  type:              'fifo' | 'lifo' | 'keyed';
  keyLength:         number;
  forceToAuxStorage: boolean;
  description:       string;
}

export interface DataQueueReadOptions {
  /**
   * Seconds to wait if the queue is empty: 0 = none (default),
   * -1 = wait forever.
   *
   * During the wait the data queue connection is BUSY: the other
   * data queue requests of the same connection (or of the same
   * IBMiSession) wait behind this one until the wait is over. It does not
   * affect the other sessions of the pool nor the other services (database,
   * commands, IFS, spool have their own sockets). For long waits in
   * parallel use a second session. Releasing to the pool a session with a
   * wait in progress closes its data queue connection (the abandoned read
   * would consume an entry that nobody receives).
   */
  wait?:   number;
  /** Key (keyed queues only). */
  key?:    Buffer | string;
  /** Criterion for comparing with the key. Default 'EQ'. */
  search?: DQSearch;
}

/** An entry read from a data queue. */
export class DataQueueEntry {
  constructor(
    /** Content of the entry, raw bytes. */
    readonly data: Buffer,
    /** Key of the entry (keyed queues), otherwise null. */
    readonly key: Buffer | null,
    /**
     * Sender information (36 characters: job, user, job number, current
     * profile) if the queue saves it, otherwise null.
     */
    readonly senderInfo: string | null,
    private readonly ccsid: number
  ) {}

  /** Content as text, converted from the CCSID of the server (or from the one given). */
  getString(ccsid: number = this.ccsid): string {
    return EbcdicConverter.ebcdicToString(this.data, false, ccsid);
  }

  /** Key as text, or null. */
  getKeyString(ccsid: number = this.ccsid): string | null {
    return this.key ? EbcdicConverter.ebcdicToString(this.key, false, ccsid) : null;
  }
}

/** Error returned by the Data Queue Server. */
export class DataQueueError extends Error {
  constructor(
    message: string,
    /** RC of the reply (e.g. 0xF001). */
    readonly rc: number,
    /** Id of the IBM i message (e.g. 'CPF9801'), if present. */
    readonly messageId: string | null
  ) {
    super(message);
    this.name = 'DataQueueError';
  }
}

/**
 * Connection to the Data Queue Server (port 8472). All the operations on
 * the queues go through here, one at a time (see HostSession).
 *
 * Usage:
 *   const conn = await DataQueueConnection.open({ host, user, profileToken, serverCCSID });
 *   const dq = conn.queue('MYLIB', 'MYDTAQ');
 *   await dq.write('hello');
 *   const entry = await dq.read({ wait: 5 });
 *   conn.close();
 */
export class DataQueueConnection {
  readonly jobName:     string;
  readonly serverCCSID: number;

  private readonly _session:     HostSession;
  private readonly _callTimeout: number;

  private constructor(session: HostSession, jobName: string, serverCCSID: number, callTimeout: number) {
    this._session     = session;
    this.jobName      = jobName;
    this.serverCCSID  = serverCCSID;
    this._callTimeout = callTimeout;
  }

  static async open(options: DataQueueConnectionOptions): Promise<DataQueueConnection> {
    const { host, user, profileToken, serverCCSID, timeout = 15000, callTimeout = -1, secure, keepAlive } = options;
    if (!Number.isInteger(serverCCSID) || serverCCSID <= 0) {
      throw new Error(`DataQueueConnection: serverCCSID is required (from the signon), received ${serverCCSID}`);
    }

    const { socket, jobName } = await startHostServer({
      host, port: hostServerPort('DATAQUEUE', secure), serverId: DATAQUEUE_SERVER_ID, user, profileToken,
      timeout, secure, keepAlive,
    });
    const session = new HostSession(socket, callTimeout);
    const conn    = new DataQueueConnection(session, jobName, serverCCSID, callTimeout);

    try {
      const rep = new DQReply(await session.sendAndReceive(new DQExchangeAttrReq().data, timeout));
      if (rep.getReplyId() !== DQ_REPLY.EXCHANGE_ATTRIBUTES) {
        throw conn._error(rep, 'exchange attributes');
      }
    } catch (err) {
      session.close();
      throw err;
    }
    return conn;
  }

  /** Reference to a data queue (it does not check that it exists). */
  queue(library: string, name: string): DataQueue {
    return new DataQueue(this, library, name);
  }

  close(): void { this._session.close(); }

  isConnected(): boolean { return this._session.isOpen(); }

  /** true if a request is in progress (e.g. a read with wait that has not returned yet). */
  isBusy(): boolean { return this._session.isBusy(); }

  // ── internal use (DataQueue) ────────────────────────────────

  /** @internal */
  async _request(request: Buffer, timeout: number = this._callTimeout): Promise<DQReply> {
    return new DQReply(await this._session.sendAndReceive(request, timeout));
  }

  /** @internal Client timeout for a read with a wait of `wait` seconds on the server. */
  _readTimeout(wait: number): number {
    if (wait < 0 || this._callTimeout <= 0) return -1;
    return this._callTimeout + wait * 1000;
  }

  /** @internal String → bytes in the CCSID of the server. */
  _encode(value: Buffer | string): Buffer {
    return typeof value === 'string' ? EbcdicConverter.encodeString(value, this.serverCCSID) : value;
  }

  /** @internal Builds the error from an unexpected reply or one with an error RC. */
  _error(rep: DQReply, operation: string): DataQueueError {
    if (rep.getReplyId() !== DQ_REPLY.COMMON) {
      return new DataQueueError(
        `Data queue ${operation}: unexpected reply 0x${rep.getReplyId().toString(16)}`, -1, null
      );
    }
    const common = new DQCommonReply(rep.data);
    const rc     = common.getRC();
    const bytes  = common.getMessageBytes();
    if (rc === DQ_RC.MESSAGE && bytes && bytes.length >= 7) {
      const all  = EbcdicConverter.ebcdicToString(bytes, true, this.serverCCSID);
      const id   = all.substring(0, 7);
      const text = all.substring(9).trim();
      return new DataQueueError(`Data queue ${operation}: [${id}] ${text}`, rc, id);
    }
    return new DataQueueError(
      `Data queue ${operation}: RC 0x${rc.toString(16).toUpperCase()}`, rc, null
    );
  }

  /** @internal Requires a common reply with RC = OK. */
  _expectOk(rep: DQReply, operation: string): void {
    if (rep.getReplyId() !== DQ_REPLY.COMMON || new DQCommonReply(rep.data).getRC() !== DQ_RC.OK) {
      throw this._error(rep, operation);
    }
  }
}

/**
 * A data queue (*DTAQ), keyed or not. The entries are raw bytes: strings
 * passed to write()/keys are converted to the CCSID of the server; when
 * reading use entry.getString() or entry.data.
 */
export class DataQueue {
  constructor(
    private readonly conn: DataQueueConnection,
    readonly library: string,
    readonly name: string
  ) {}

  /** Creates the queue. Error (CPF9870) if it already exists. */
  async create(options: DataQueueCreateOptions): Promise<void> {
    const description = Buffer.alloc(50, 0x40);
    this.conn._encode((options.description ?? '').substring(0, 50)).copy(description);
    const rep = await this.conn._request(new DQCreateReq(this.library, this.name, {
      maxEntryLength:    options.maxEntryLength,
      authority:         options.authority ?? '*LIBCRTAUT',
      saveSenderInfo:    options.saveSenderInfo ?? false,
      fifo:              (options.order ?? 'fifo') === 'fifo',
      keyLength:         options.keyLength ?? 0,
      forceToAuxStorage: options.forceToAuxStorage ?? false,
      description,
    }, this.conn.serverCCSID).data);
    this.conn._expectOk(rep, 'create');
  }

  /** Deletes the queue. */
  async delete(): Promise<void> {
    const rep = await this.conn._request(new DQDeleteReq(this.library, this.name, this.conn.serverCCSID).data);
    this.conn._expectOk(rep, 'delete');
  }

  /** Attributes of the queue. */
  async getAttributes(): Promise<DataQueueAttributes> {
    const rep = await this.conn._request(new DQAttributesReq(this.library, this.name, this.conn.serverCCSID).data);
    if (rep.getReplyId() !== DQ_REPLY.ATTRIBUTES) throw this.conn._error(rep, 'attributes');
    const a    = new DQAttributesReply(rep.data);
    const type = a.getType();
    return {
      maxEntryLength:    a.getMaxEntryLength(),
      saveSenderInfo:    a.getSaveSenderInfo(),
      type:              type === 2 ? 'keyed' : type === 1 ? 'lifo' : 'fifo',
      keyLength:         a.getKeyLength(),
      forceToAuxStorage: a.getForceToAuxStorage(),
      description:       EbcdicConverter.ebcdicToString(a.getDescriptionBytes(), true, this.conn.serverCCSID),
    };
  }

  /** Writes an entry; `key` is required for keyed queues. */
  async write(data: Buffer | string, key?: Buffer | string): Promise<void> {
    const rep = await this.conn._request(new DQWriteReq(
      this.library, this.name, this.conn._encode(data),
      key === undefined ? null : this.conn._encode(key), this.conn.serverCCSID
    ).data);
    this.conn._expectOk(rep, 'write');
  }

  /** Reads and removes an entry; null if there are none (within the wait). With `wait` it keeps the connection busy: see DataQueueReadOptions.wait. */
  read(options: DataQueueReadOptions = {}): Promise<DataQueueEntry | null> {
    return this._read(options, false);
  }

  /** Reads an entry leaving it in the queue; null if there are none. With `wait` it keeps the connection busy: see DataQueueReadOptions.wait. */
  peek(options: DataQueueReadOptions = {}): Promise<DataQueueEntry | null> {
    return this._read(options, true);
  }

  /** Clears the queue; with `key` removes only the entries with that key. */
  async clear(key?: Buffer | string): Promise<void> {
    const rep = await this.conn._request(new DQClearReq(
      this.library, this.name, key === undefined ? null : this.conn._encode(key), this.conn.serverCCSID
    ).data);
    this.conn._expectOk(rep, 'clear');
  }

  private async _read(options: DataQueueReadOptions, peek: boolean): Promise<DataQueueEntry | null> {
    const wait   = options.wait ?? 0;
    const key    = options.key === undefined ? null : this.conn._encode(options.key);
    const search = key ? (options.search ?? 'EQ') : null;
    const what   = peek ? 'peek' : 'read';

    const rep = await this.conn._request(
      new DQReadReq(this.library, this.name, search, wait, peek, key, this.conn.serverCCSID).data,
      this.conn._readTimeout(wait)
    );

    if (rep.getReplyId() === DQ_REPLY.READ) {
      const r      = new DQReadReply(rep.data);
      const sender = r.getSenderInfoBytes();
      return new DataQueueEntry(
        r.getEntry() ?? Buffer.alloc(0),
        r.getKey(),
        sender[0] === 0x40
          ? null
          : EbcdicConverter.ebcdicToString(sender, false, this.conn.serverCCSID),
        this.conn.serverCCSID
      );
    }
    if (rep.getReplyId() === DQ_REPLY.COMMON && new DQCommonReply(rep.data).getRC() === DQ_RC.NO_ENTRY) {
      return null;
    }
    throw this.conn._error(rep, what);
  }
}
