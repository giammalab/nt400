import { IBMiDatabase, DBConnectionOptions } from '../database/db-connection';
import { CommandConnection } from '../command/command-connection';
import { DataQueueConnection, DataQueue } from '../dataqueue/data-queue';
import { IFSConnection } from '../ifs/ifs';
import { SpoolConnection } from '../spool/spool';
import { CredentialVault, CredentialToken, StaticCredentialVault } from '../pool/credential-vault';
import { SecureOption } from '../connection/transport';

/** The services (host servers) reachable from a session. */
export type SessionService = 'database' | 'commands' | 'dataQueue' | 'ifs' | 'spool';

/** Database options passed to IBMiDatabase.open(). */
export type SessionDatabaseOptions =
  Pick<DBConnectionOptions, 'autoCommit' | 'extendedFormats' | 'dateFormat' | 'timeFormat' | 'binaryChars'>;

/** How to open the connection of each service — replaceable in tests. */
export interface SessionOpeners {
  database:  (token: CredentialToken) => Promise<IBMiDatabase>;
  commands:  (token: CredentialToken) => Promise<CommandConnection>;
  dataQueue: (token: CredentialToken) => Promise<DataQueueConnection>;
  ifs:       (token: CredentialToken) => Promise<IFSConnection>;
  spool:     (token: CredentialToken) => Promise<SpoolConnection>;
}

export interface IBMiSessionOptions {
  host:  string;
  user:  string;
  /** Supplies the profile token at every opening of a service. */
  vault: CredentialVault;
  /** Database options (autoCommit, extendedFormats, dateFormat, timeFormat, binaryChars). */
  database?:     SessionDatabaseOptions;
  /**
   * NLV (message language), e.g. '2932'. Command Server: default
   * '0000' = language of the system. Spooled files: sent only if given
   * (without it, the Network Print Server uses its own).
   */
  nlv?:          string;
  /** Timeout (ms) for opening each service. Default 15000. */
  timeout?:      number;
  /**
   * Timeout (ms) waiting for the reply for commands/programs, data
   * queues, IFS and spooled files. Default -1 = disabled.
   */
  callTimeout?:  number;
  /** Bytes per request in IFSConnection.readFile()/writeFile(). Default 1 MiB. */
  ifsChunkSize?: number;
  /**
   * All the services over TLS (ports 947x) instead of plain text — see
   * SecureOption. Default false. The signon is done by the vault: with
   * IBMiSession.open() it follows this option, otherwise it must be set
   * on the vault too.
   */
  secure?:       SecureOption;
  /**
   * TCP keepalive of all the service connections: milliseconds of
   * inactivity before the probes, -1 = disabled (default, as JT400) —
   * see KEEP_ALIVE_DISABLED. Set it below the idle timeout of the
   * firewalls and NAT devices between the client and IBM i.
   */
  keepAlive?:    number;
  /** Tests/advanced use only: replaces the real opening of one or more services. */
  openers?:      Partial<SessionOpeners>;
}

export interface IBMiSessionOpenOptions extends Omit<IBMiSessionOptions, 'vault'> {
  password: string;
  /** CCSID of the IBM i messages in the signon errors — see ConnectionOptions.messageCCSID. */
  messageCCSID?: number;
}

export interface SessionReleaseOptions {
  /** false = closes the commands connection, so that the job does not pass to the next user. */
  keepCommandJob: boolean;
}

/**
 * Connection of a service opened on first use: a single opening even
 * with concurrent requests, reopened if the socket dropped.
 */
class LazyService<T> {
  private _value:      T | null = null;
  private _opening:    Promise<T> | null = null;
  /** Changes at every close(): an opening still in progress is discarded. */
  private _generation  = 0;

  constructor(
    private readonly _open:  () => Promise<T>,
    private readonly _alive: (value: T) => boolean,
    private readonly _close: (value: T) => void
  ) {}

  /** The open and live connection, or null. */
  peek(): T | null {
    return this._value !== null && this._alive(this._value) ? this._value : null;
  }

  get(): Promise<T> {
    const current = this.peek();
    if (current !== null) return Promise.resolve(current);
    if (this._opening) return this._opening;

    this._value = null;               // any dropped connection
    const generation = this._generation;
    const opening = this._open().then(
      (value) => {
        if (this._opening === opening) this._opening = null;
        if (generation !== this._generation) {
          this._close(value);
          throw new Error('Session closed while opening the service');
        }
        this._value = value;
        return value;
      },
      (err) => {
        if (this._opening === opening) this._opening = null;
        throw err;
      }
    );
    this._opening = opening;
    return opening;
  }

  close(): void {
    this._generation++;
    this._opening = null;
    if (this._value !== null) {
      const value = this._value;
      this._value = null;
      if (this._alive(value)) this._close(value);
    }
  }
}

/**
 * IBMiSession — "the connection" to IBM i from the point of view of the
 * application: a single object for SQL, commands and programs, data
 * queues and IFS.
 *
 * On IBM i each service is a separate host server, with its own port and
 * job: the session opens the socket of each service ON FIRST USE (who
 * uses only SQL creates no other jobs) and keeps them until it is
 * closed. All of them use the profile token supplied by the vault: a
 * single signon.
 *
 * Direct use:
 *   const s = await IBMiSession.open({ host, user, password });
 *   const db  = await s.database();
 *   const cmd = await s.commands();
 *   const dq  = await s.dataQueue('MYLIB', 'MYDTAQ');
 *   const ifs = await s.ifs();
 *   const sp  = await s.spool();
 *   s.close();
 *
 * From the pool: pool.acquire() / pool.withConnection() return an
 * IBMiSession.
 */
export class IBMiSession {
  readonly host: string;
  readonly user: string;

  private readonly _vault: CredentialVault;
  private readonly _services: {
    database:  LazyService<IBMiDatabase>;
    commands:  LazyService<CommandConnection>;
    dataQueue: LazyService<DataQueueConnection>;
    ifs:       LazyService<IFSConnection>;
    spool:     LazyService<SpoolConnection>;
  };
  private _closed = false;
  /** Vault created by IBMiSession.open(): destroyed on close. */
  private _ownVault: StaticCredentialVault | null = null;

  constructor(options: IBMiSessionOptions) {
    const {
      host, user, vault, database = {}, nlv, timeout, callTimeout, ifsChunkSize, secure, keepAlive, openers = {},
    } = options;
    this.host   = host;
    this.user   = user;
    this._vault = vault;

    const open: SessionOpeners = {
      database: (t) => IBMiDatabase.open({
        host, user, profileToken: t.profileToken, serverCCSID: t.serverCCSID, timeout, secure, keepAlive, ...database,
      }),
      commands: (t) => CommandConnection.open({
        host, user, profileToken: t.profileToken, serverCCSID: t.serverCCSID, nlv, timeout, callTimeout,
        secure, keepAlive,
      }),
      dataQueue: (t) => DataQueueConnection.open({
        host, user, profileToken: t.profileToken, serverCCSID: t.serverCCSID, timeout, callTimeout, secure, keepAlive,
      }),
      ifs: (t) => IFSConnection.open({
        host, user, profileToken: t.profileToken, timeout, callTimeout, chunkSize: ifsChunkSize, secure, keepAlive,
      }),
      spool: (t) => SpoolConnection.open({
        host, user, profileToken: t.profileToken, timeout, callTimeout, nlv, secure, keepAlive,
      }),
      ...openers,
    };
    const lazy = <T extends { isConnected(): boolean; close(): void }>(
      opener: (token: CredentialToken) => Promise<T>
    ): LazyService<T> => new LazyService<T>(
      async () => opener(await this._token()),
      (c) => c.isConnected(),
      (c) => c.close()
    );
    this._services = {
      database:  lazy(open.database),
      commands:  lazy(open.commands),
      dataQueue: lazy(open.dataQueue),
      ifs:       lazy(open.ifs),
      spool:     lazy(open.spool),
    };
  }

  /**
   * Standalone session (without a pool) from user and password. It signs
   * on right away, so wrong credentials fail here; the services are
   * opened on first use.
   */
  static async open(options: IBMiSessionOpenOptions): Promise<IBMiSession> {
    const { password, messageCCSID, ...rest } = options;
    const vault = new StaticCredentialVault({
      host: options.host, user: options.user, password, secure: options.secure, messageCCSID,
    });
    let token: CredentialToken;
    try {
      token = await vault.getToken();
    } catch (err) {
      vault.destroy();
      throw err;
    }
    const session = new IBMiSession({ ...rest, vault });
    session._ownVault = vault;
    session._signonJobName = token.signonJobName;
    return session;
  }

  /**
   * Signon Server job of the last signon used by the session (e.g.
   * `123456/QUSER/QZSOSIGN`): the one of `open()`, or the one of the token
   * used to open the last service. undefined if the vault does not
   * supply it or if no token has been requested yet.
   */
  get signonJobName(): string | undefined { return this._signonJobName; }

  private _signonJobName: string | undefined;

  private async _token(): Promise<CredentialToken> {
    const token = await this._vault.getToken();
    if (token.signonJobName) this._signonJobName = token.signonJobName;
    return token;
  }

  // ── Services (opened on first use) ──────────────────────────

  /** Database (SQL). */
  database(): Promise<IBMiDatabase> { return this._get('database'); }

  /** CL commands, programs and service programs: all in the same job. */
  commands(): Promise<CommandConnection> { return this._get('commands'); }

  /** Connection to the Data Queue Server (for several queues: conn.queue(lib, name)). */
  dataQueues(): Promise<DataQueueConnection> { return this._get('dataQueue'); }

  /** A data queue. */
  async dataQueue(library: string, name: string): Promise<DataQueue> {
    return (await this.dataQueues()).queue(library, name);
  }

  /** IFS files. */
  ifs(): Promise<IFSConnection> { return this._get('ifs'); }

  /** Spooled files (Network Print Server). */
  spool(): Promise<SpoolConnection> { return this._get('spool'); }

  /** Services with a connection open right now. */
  get openServices(): SessionService[] {
    return (Object.keys(this._services) as SessionService[])
      .filter(name => this._services[name].peek() !== null);
  }

  /** Opens the given services right away (to "warm up" a session). */
  async warm(services: SessionService[]): Promise<void> {
    for (const name of services) await this._get(name);
  }

  // ── State, also used by the pool ────────────────────────────

  /** true if the session can be used (not closed). A dropped service is reopened on next use. */
  isConnected(): boolean { return !this._closed; }

  /** true if the database is open and has an explicit transaction in progress. */
  get inTransaction(): boolean {
    return this._services.database.peek()?.inTransaction ?? false;
  }

  /** Start of the transaction in progress (ms), -1 if there is none. */
  get transactionStartedAt(): number {
    return this._services.database.peek()?.transactionStartedAt ?? -1;
  }

  /** Rollback of the transaction in progress on the database, if it is open. */
  async rollback(): Promise<void> {
    const db = this._services.database.peek();
    if (db) await db.rollback();
  }

  /**
   * Prepares the session to pass to another user (called by the pool
   * on release). It never throws: what cannot be cleaned up is closed
   * and will be reopened on next use.
   *  - commands: closed if keepCommandJob is false or if a call is
   *    still in progress;
   *  - data queue: closed if a request is in progress (a read with a
   *    wait would consume an entry that nobody receives any more);
   *  - IFS: the files left open are closed;
   *  - spooled files: closed if a request is in progress, otherwise
   *    the page readers left open are closed.
   * The database transaction is handled by the pool (defensive rollback).
   */
  async prepareForRelease(options: SessionReleaseOptions): Promise<void> {
    const commands = this._services.commands.peek();
    if (commands && (!options.keepCommandJob || commands.isBusy())) this._services.commands.close();

    const dataQueue = this._services.dataQueue.peek();
    if (dataQueue && dataQueue.isBusy()) this._services.dataQueue.close();

    const ifs = this._services.ifs.peek();
    if (ifs) {
      if (ifs.isBusy()) {
        this._services.ifs.close();
      } else if (ifs.openFileCount > 0) {
        try {
          await ifs.closeOpenFiles();
        } catch {
          this._services.ifs.close();
        }
      }
    }

    const spool = this._services.spool.peek();
    if (spool) {
      if (spool.isBusy()) {
        this._services.spool.close();
      } else if (spool.openReaderCount > 0) {
        try {
          await spool.closeOpenReaders();
        } catch {
          this._services.spool.close();
        }
      }
    }
  }

  /** Closes all the open connections. The session can no longer be used. */
  close(): void {
    if (this._closed) return;
    this._closed = true;
    for (const service of Object.values(this._services)) service.close();
    if (this._ownVault) {
      this._ownVault.destroy();
      this._ownVault = null;
    }
  }

  private _get<K extends SessionService>(name: K): ReturnType<IBMiSession['_services'][K]['get']> {
    if (this._closed) {
      return Promise.reject(new Error('Session closed')) as ReturnType<IBMiSession['_services'][K]['get']>;
    }
    return this._services[name].get() as ReturnType<IBMiSession['_services'][K]['get']>;
  }
}
