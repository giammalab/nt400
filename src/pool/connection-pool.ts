import { EventEmitter } from 'events';
import { DBConnectionOptions } from '../database/db-connection';
import { IBMiSession, IBMiSessionOptions, SessionService } from '../session/ibmi-session';
import { CredentialVault } from './credential-vault';
import { SecureOption } from '../connection/transport';
import {
  PoolProperties,
  resolvePoolProperties,
} from './pool-properties';
import { PooledConnection } from './pooled-connection';

/**
 * Factory that creates a new session of the pool. By default it creates a
 * real IBMiSession (which opens no socket until it is used); it can be
 * injected for tests (to avoid touching the network) or for advanced
 * uses.
 */
export type SessionFactory = (options: IBMiSessionOptions) => IBMiSession | Promise<IBMiSession>;

const defaultSessionFactory: SessionFactory = (options) => new IBMiSession(options);

export interface IBMiConnectionPoolOptions {
  host:  string;
  user:  string;
  vault: CredentialVault;

  /** See PoolProperties — every field not given uses the default. */
  properties?: Partial<PoolProperties>;

  /** Passed to IBMiDatabase.open() when a session opens the database. */
  autoCommit?: boolean;

  /** Passed to IBMiDatabase.open() — see DBConnectionOptions.extendedFormats (default true). */
  extendedFormats?: boolean;

  /** Passed to IBMiDatabase.open() — see DBConnectionOptions.dateFormat/timeFormat (default 'job'). */
  dateFormat?: DBConnectionOptions['dateFormat'];
  timeFormat?: DBConnectionOptions['timeFormat'];
  /** Passed to IBMiDatabase.open() — see DBConnectionOptions.binaryChars (default 'text'). */
  binaryChars?: DBConnectionOptions['binaryChars'];

  /** NLV (message language) of the Command Server. Default '0000' = language of the system. */
  nlv?: string;

  /** Timeout (ms) for opening each service. Default 15000. */
  timeout?: number;

  /** Timeout (ms) waiting for the reply for commands/programs, data queues and IFS. Default -1 = disabled. */
  callTimeout?: number;

  /** Bytes per request in IFSConnection.readFile()/writeFile(). Default 1 MiB. */
  ifsChunkSize?: number;

  /**
   * All the services of the sessions over TLS (ports 947x) instead of
   * plain text — see SecureOption. Default false. The signon is done by
   * the vault: set `secure` the same way there too.
   */
  secure?: SecureOption;

  /**
   * TCP keepalive of the session connections: milliseconds of
   * inactivity before the probes, -1 = disabled (default, as JT400).
   * Useful if between the pool and IBM i there is a firewall or a NAT that
   * closes idle connections: set it below that time (e.g. 60000).
   */
  keepAlive?: number;

  /**
   * Services to open right away when the pool creates a session, instead
   * of on first use. Default: none, everything on first use: no IBM i
   * job is opened for a service the application does not use. Note:
   * without warmServices minConnections opens no socket either, it only
   * creates the sessions; to have connections ready both are needed,
   * e.g. { minConnections: 5, warmServices: ['database'] }.
   */
  warmServices?: SessionService[];

  /** Tests/advanced use only — see SessionFactory. */
  sessionFactory?: SessionFactory;
}

interface Waiter {
  resolve:   (session: IBMiSession) => void;
  reject:    (err: Error) => void;
  timeoutHandle?: ReturnType<typeof setTimeout>;
  warningHandle?: ReturnType<typeof setTimeout>;
}

/**
 * IBMiConnectionPool — a pool for a fixed set of credentials
 * (not a generic pool shared between users).
 *
 * The pool lends SESSIONS (IBMiSession): a session is the logical
 * connection to all the services — database, commands and programs, data
 * queues, IFS — and opens the socket (and the job) of each one only on
 * first use. Who holds a session does not need to ask for another one
 * for another service. maxConnections limits the sessions: each one may
 * end up with one socket per service used (database and commands have a
 * job each; data queues and IFS are served by a shared job).
 *
 * On release: defensive rollback if the database has an open
 * transaction; IFS files left open are closed; a data queue with a
 * read still waiting is closed; the commands connection stays open or
 * is closed according to keepCommandJobOnRelease.
 *
 * Events emitted (see Node EventEmitter):
 *   'connectionCreated'             (session: IBMiSession)
 *   'connectionAcquired'            (session: IBMiSession)
 *   'connectionReleased'            (session: IBMiSession)
 *   'connectionExpired'             (session: IBMiSession)
 *   'connectionRollbackOnRelease'   (session: IBMiSession, rollbackSucceeded: boolean)
 *   'connectionAbandoned'           (session: IBMiSession, rollbackSucceeded: boolean)
 *   'maintenanceRun'                ()
 *   'acquireTimeoutWarning'         (waitedMs: number)
 *   'poolClosed'                    ()
 *
 * Recommended use: withConnection(fn) — it guarantees the release
 * even in case of exception. acquire()/release() remain available
 * for advanced cases that must keep the connection open beyond the
 * scope of a single function.
 *
 * Note: release() is asynchronous because, when the returned
 * connection has an open transaction, it must wait for the defensive
 * rollback before putting it back in circulation — handing it to
 * another requester in the middle of the rollback would be a worse bug
 * than the one it is meant to prevent.
 */
export class IBMiConnectionPool extends EventEmitter {

  private readonly _host:  string;
  private readonly _user:  string;
  private readonly _vault: CredentialVault;
  private readonly _properties: PoolProperties;
  private readonly _autoCommit?: boolean;
  private readonly _extendedFormats?: boolean;
  private readonly _dateFormat?: DBConnectionOptions['dateFormat'];
  private readonly _timeFormat?: DBConnectionOptions['timeFormat'];
  private readonly _binaryChars?: DBConnectionOptions['binaryChars'];
  private readonly _nlv?: string;
  private readonly _timeout?: number;
  private readonly _callTimeout?: number;
  private readonly _ifsChunkSize?: number;
  private readonly _secure?: SecureOption;
  private readonly _keepAlive?: number;
  private readonly _warmServices: SessionService[];
  private readonly _sessionFactory: SessionFactory;

  private readonly _connections: PooledConnection[] = [];
  private readonly _waiters: Waiter[] = [];
  /** Session openings in progress: they count towards maxConnections. */
  private _opening = 0;
  /** Connections with a release() in progress: a second concurrent release is ignored. */
  private readonly _releasing = new Set<PooledConnection>();

  private _maintenanceTimer: ReturnType<typeof setInterval> | null = null;
  private _maintenanceRunning = false;
  private _closed = false;

  constructor(options: IBMiConnectionPoolOptions) {
    super();
    this._host              = options.host;
    this._user              = options.user;
    this._vault             = options.vault;
    this._properties        = resolvePoolProperties(options.properties);
    this._autoCommit        = options.autoCommit;
    this._extendedFormats   = options.extendedFormats;
    this._dateFormat        = options.dateFormat;
    this._timeFormat        = options.timeFormat;
    this._binaryChars       = options.binaryChars;
    this._nlv               = options.nlv;
    this._timeout           = options.timeout;
    this._callTimeout       = options.callTimeout;
    this._ifsChunkSize      = options.ifsChunkSize;
    this._secure            = options.secure;
    this._keepAlive         = options.keepAlive;
    this._warmServices      = options.warmServices ?? [];
    this._sessionFactory    = options.sessionFactory ?? defaultSessionFactory;

    this._maintenanceTimer = setInterval(
      () => { void this._runMaintenance(); },
      this._properties.maintenanceIntervalMs
    );
    // Do not keep the Node process alive just for the pool timer.
    this._maintenanceTimer.unref?.();
  }

  // ── Public API ──────────────────────────────────────────────

  /**
   * Borrows a session. If the pool is full, it waits up to
   * acquireTimeoutMs (emitting a warning past
   * acquireWarningThresholdMs) before failing.
   */
  async acquire(): Promise<IBMiSession> {
    if (this._closed) {
      throw new Error('The pool is closed — cannot acquire connections');
    }

    const existing = this._takeIdleConnection();
    if (existing) {
      if (this._properties.pretest && !(await this._validate(existing))) {
        // Not healthy: discard it and retry the search/creation once.
        this._removeConnection(existing);
        existing.close();
        return this.acquire();
      }
      existing.markInUse();
      this.emit('connectionAcquired', existing.session);
      return existing.session;
    }

    // Pool full of expired idle connections: retire one to make room
    // instead of waiting for the maintenance.
    if (!this._hasCapacity()) this._retireExpiredIdle();

    if (this._hasCapacity()) {
      let pc: PooledConnection;
      try {
        pc = await this._openNewConnection();
      } catch (err) {
        this._serveWaiters();          // the reserved slot is free again
        throw err;
      }
      pc.markInUse();
      this.emit('connectionAcquired', pc.session);
      return pc.session;
    }

    return this._waitForConnection();
  }

  /**
   * Returns a session to the pool. If its database still has an
   * explicit open transaction (session.inTransaction) and
   * defensiveRollbackOnRelease is enabled (default true), it tries a
   * rollback before going on — if the rollback itself fails
   * (e.g. connection died in the meantime), the connection is
   * discarded instead of going back into circulation in an uncertain state.
   *
   * If there are requests waiting, the (healthy) connection goes
   * directly to the first in the queue instead of becoming idle.
   */
  async release(session: IBMiSession): Promise<void> {
    const pc = this._connections.find(c => c.session === session);
    if (!pc) return; // already removed from the pool (e.g. discarded as not healthy)
    // Repeated or concurrent release of the same session: ignored, the
    // session must not go back into circulation twice. (A repeated release
    // AFTER the session has passed to another user cannot be recognized.)
    if (pc.state !== 'in-use' || this._releasing.has(pc)) return;
    this._releasing.add(pc);
    try {
      await this._release(pc, session);
    } finally {
      this._releasing.delete(pc);
    }
  }

  private async _release(pc: PooledConnection, session: IBMiSession): Promise<void> {
    this.emit('connectionReleased', session);

    if (this._properties.defensiveRollbackOnRelease && session.inTransaction) {
      const rollbackSucceeded = await this._attemptDefensiveRollback(pc);
      this.emit('connectionRollbackOnRelease', session, rollbackSucceeded);
      if (!rollbackSucceeded) {
        this._discard(pc);
        return;
      }
    }

    // Non-DB services: open IFS files, waiting reads, commands job.
    try {
      await session.prepareForRelease({ keepCommandJob: this._properties.keepCommandJobOnRelease });
    } catch {
      this._discard(pc);
      return;
    }

    if (this._closed) {
      this._removeConnection(pc);
      pc.close();
      return;
    }

    const waiter = this._waiters.shift();
    if (waiter) {
      if (waiter.timeoutHandle) clearTimeout(waiter.timeoutHandle);
      if (waiter.warningHandle) clearTimeout(waiter.warningHandle);
      pc.markInUse();
      this.emit('connectionAcquired', pc.session);
      waiter.resolve(pc.session);
      return;
    }

    pc.markIdle();
  }

  /**
   * try-with-resources pattern: acquires, runs fn, guarantees the
   * release even if fn throws. Recommended API for the ordinary
   * use of the pool.
   */
  async withConnection<T>(fn: (session: IBMiSession) => Promise<T>): Promise<T> {
    const session = await this.acquire();
    try {
      return await fn(session);
    } finally {
      await this.release(session);
    }
  }

  /**
   * Closes the pool: stops the maintenance, rejects the waiting
   * requests, closes all the physical connections (idle and in use).
   */
  async close(): Promise<void> {
    if (this._closed) return;
    this._closed = true;

    if (this._maintenanceTimer) {
      clearInterval(this._maintenanceTimer);
      this._maintenanceTimer = null;
    }

    for (const waiter of this._waiters.splice(0)) {
      if (waiter.timeoutHandle) clearTimeout(waiter.timeoutHandle);
      if (waiter.warningHandle) clearTimeout(waiter.warningHandle);
      waiter.reject(new Error('The pool was closed while waiting for a connection'));
    }

    for (const pc of this._connections.splice(0)) {
      pc.close();
    }

    this.emit('poolClosed');
  }

  /** Readable snapshot of the current state — for observability. */
  get stats() {
    return {
      total:   this._connections.length,
      idle:    this._connections.filter(c => c.state === 'idle').length,
      inUse:   this._connections.filter(c => c.state === 'in-use').length,
      waiting: this._waiters.length,
    };
  }

  // ── Internals ───────────────────────────────────────────────

  private _takeIdleConnection(): PooledConnection | null {
    for (const pc of this._connections) {
      if (pc.state === 'idle' && !pc.isExpired(this._properties)) {
        return pc;
      }
    }
    return null;
  }

  private _removeConnection(pc: PooledConnection): void {
    const idx = this._connections.indexOf(pc);
    if (idx !== -1) this._connections.splice(idx, 1);
  }

  /** Discards a connection and passes the freed slot to whoever is waiting. */
  private _discard(pc: PooledConnection): void {
    this._removeConnection(pc);
    pc.close();
    this._serveWaiters();
  }

  /** Is there room for one more session (openings in progress included)? */
  private _hasCapacity(): boolean {
    return this._connections.length + this._opening < this._properties.maxConnections;
  }

  /** Retires an expired idle connection, if any; true if it retired one. */
  private _retireExpiredIdle(): boolean {
    const pc = this._connections.find(c => c.state === 'idle' && c.isExpired(this._properties));
    if (!pc) return false;
    this._removeConnection(pc);
    pc.close();
    this.emit('connectionExpired', pc.session);
    return true;
  }

  /** Removes the first in the queue and stops its timers. */
  private _shiftWaiter(): Waiter | undefined {
    const waiter = this._waiters.shift();
    if (waiter?.timeoutHandle) clearTimeout(waiter.timeoutHandle);
    if (waiter?.warningHandle) clearTimeout(waiter.warningHandle);
    return waiter;
  }

  /**
   * Serves the waiters with what is there: healthy idle connections, then
   * free slots (also retiring expired idle connections) with a new
   * dedicated opening. Called every time a slot is freed without going
   * through release(): discarded connection, failed opening,
   * maintenance.
   */
  private _serveWaiters(): void {
    while (this._waiters.length > 0 && !this._closed) {
      const idle = this._takeIdleConnection();
      if (idle) {
        if (!idle.session.isConnected()) {
          this._removeConnection(idle);
          idle.close();
          continue;
        }
        const waiter = this._shiftWaiter()!;
        idle.markInUse();
        this.emit('connectionAcquired', idle.session);
        waiter.resolve(idle.session);
        continue;
      }
      if (!this._hasCapacity() && !this._retireExpiredIdle()) return;
      if (!this._hasCapacity()) return;
      const waiter = this._shiftWaiter()!;
      this._openNewConnection().then(pc => {
        pc.markInUse();
        this.emit('connectionAcquired', pc.session);
        waiter.resolve(pc.session);
      }, err => {
        waiter.reject(err as Error);
        this._serveWaiters();
      });
    }
  }

  private async _openNewConnection(): Promise<PooledConnection> {
    this._opening++;
    let pc: PooledConnection;
    try {
      pc = await this._createSession();
    } finally {
      this._opening--;
    }
    if (this._closed) {
      pc.close();
      throw new Error('The pool was closed while opening a connection');
    }
    this._connections.push(pc);
    this.emit('connectionCreated', pc.session);
    return pc;
  }

  private async _createSession(): Promise<PooledConnection> {
    const session = await this._sessionFactory({
      host:  this._host,
      user:  this._user,
      vault: this._vault,
      database: {
        autoCommit:      this._autoCommit,
        extendedFormats: this._extendedFormats,
        dateFormat:      this._dateFormat,
        timeFormat:      this._timeFormat,
        binaryChars:     this._binaryChars,
      },
      nlv:          this._nlv,
      timeout:      this._timeout,
      callTimeout:  this._callTimeout,
      ifsChunkSize: this._ifsChunkSize,
      secure:       this._secure,
      keepAlive:    this._keepAlive,
    });
    const pc = new PooledConnection(session);
    if (this._warmServices.length > 0) {
      try {
        await session.warm(this._warmServices);
      } catch (err) {
        pc.close();
        throw err;
      }
    }
    return pc;
  }

  private _waitForConnection(): Promise<IBMiSession> {
    return new Promise<IBMiSession>((resolve, reject) => {
      const waiter: Waiter = { resolve, reject };

      if (this._properties.acquireWarningThresholdMs >= 0
          && this._properties.acquireTimeoutMs !== 0) {
        waiter.warningHandle = setTimeout(() => {
          this.emit('acquireTimeoutWarning', this._properties.acquireWarningThresholdMs);
        }, this._properties.acquireWarningThresholdMs);
      }

      if (this._properties.acquireTimeoutMs !== -1) {
        waiter.timeoutHandle = setTimeout(() => {
          const idx = this._waiters.indexOf(waiter);
          if (idx !== -1) this._waiters.splice(idx, 1);
          reject(new Error(
            `Timeout (${this._properties.acquireTimeoutMs}ms) waiting for a connection from the pool`
          ));
        }, this._properties.acquireTimeoutMs);
      }

      this._waiters.push(waiter);
    });
  }

  /**
   * Light validation before handing out (pretest): it only checks that
   * the session has not been closed. The sockets of the single services
   * are not tried: a dropped socket is reopened by the session on first
   * use.
   */
  private async _validate(pc: PooledConnection): Promise<boolean> {
    pc.markValidating();
    const healthy = pc.session.isConnected();
    if (!healthy) return false;
    pc.markIdle();
    return true;
  }

  /**
   * Tries a defensive rollback on a connection with a transaction
   * still open. Shared between release() and the maintenance
   * (abandonedTransactionTimeoutMs check) — same logic, two different
   * triggers. It never throws: it returns false if the rollback itself
   * fails (e.g. dead connection), a signal for the caller to discard
   * the connection instead of putting it back in circulation in an
   * uncertain state.
   */
  private async _attemptDefensiveRollback(pc: PooledConnection): Promise<boolean> {
    try {
      await pc.session.rollback();
      return true;
    } catch {
      return false;
    }
  }

  private async _runMaintenance(): Promise<void> {
    if (this._maintenanceRunning || this._closed) return;
    this._maintenanceRunning = true;

    try {
      // 1. Retire the expired idle connections.
      for (const pc of this._connections.filter(c => c.state === 'idle')) {
        if (pc.isExpired(this._properties)) {
          this._removeConnection(pc);
          pc.close();
          this.emit('connectionExpired', pc.session);
          this._serveWaiters();
        }
      }

      // 2. Abandoned transactions among the connections in use — only
      //    if abandonedTransactionTimeoutMs has been enabled
      //    explicitly (default: disabled, see PoolProperties).
      for (const pc of this._connections.filter(c => c.state === 'in-use')) {
        if (pc.isTransactionAbandoned(this._properties)) {
          const rollbackSucceeded = await this._attemptDefensiveRollback(pc);
          this._discard(pc);
          this.emit('connectionAbandoned', pc.session, rollbackSucceeded);
        }
      }

      // 3. Bring the pool back to minConnections, if below.
      while (this._connections.length + this._opening < this._properties.minConnections
             && this._hasCapacity()) {
        try {
          await this._openNewConnection();
          this._serveWaiters();          // the new idle connection goes to whoever is waiting
        } catch {
          // The maintenance is not blocked by a failed opening —
          // it will retry at the next round.
          break;
        }
      }

      this.emit('maintenanceRun');
    } finally {
      this._maintenanceRunning = false;
    }
  }
}
