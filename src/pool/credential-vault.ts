import { signonConnect } from '../connection/socket';
import { PROFILE_TOKEN_LIFETIME_SECONDS } from '../signon/gen-auth-token';
import { SecureOption } from '../connection/transport';

/**
 * A token ready to be used to open a DB connection
 * (or any other host server) with IBMiDatabase.open(...).
 *
 * IBMiDatabase.open() accepts exactly these two fields
 * (profileToken, serverCCSID).
 */
export interface CredentialToken {
  profileToken: Buffer;
  serverCCSID:  number;
  /**
   * Signon Server job that did the signon and generated the token (e.g.
   * `123456/QUSER/QZSOSIGN`). Optional: a custom vault may not know
   * it.
   */
  signonJobName?: string;
}

/**
 * CredentialVault — knows how to get a valid token to open a
 * connection, without the caller knowing *how* it gets it
 * (direct signon, external provider, vault/secret manager).
 *
 * The pool calls getToken() every time it must open a new physical
 * job. The implementation decides whether to reuse a cached token
 * or to sign on again.
 *
 * getToken() may be called concurrently by several requests of the
 * pool (e.g. when the pool is opening several connections in
 * parallel to reach minConnections) — implementations must be safe
 * with respect to concurrent calls (see the note on the renewal
 * lock in StaticCredentialVault).
 */
export interface CredentialVault {
  /**
   * Returns a token ready to be used. If the cached token has
   * expired or is about to expire, it renews it before returning it.
   */
  getToken(): Promise<CredentialToken>;

  /**
   * Marks the current token as no longer valid, forcing a renewal
   * at the next getToken(). To be called when a physical
   * connection fails with an error that suggests credentials/token
   * no longer valid.
   */
  invalidate(): void;
}

// ── Pattern 1: static credentials (default) ─────────────────────

export interface StaticCredentialVaultOptions {
  host:     string;
  user:     string;
  password: string;

  /**
   * Safety margin, in milliseconds, within which a token still
   * formally valid is considered expired anyway and renewed in
   * advance. It avoids handing the pool a token that expires in the
   * middle of opening a new job.
   * Default: 60000 (1 minute).
   */
  refreshMarginMs?: number;

  /**
   * Signon over TLS (port 9476) instead of plain text — see
   * SecureOption. Set it the same way on the pool / on the session
   * that uses this vault: they are two separate connections.
   */
  secure?: SecureOption;

  /** CCSID of the IBM i messages in the signon errors — see ConnectionOptions.messageCCSID. */
  messageCCSID?: number;
}

/**
 * StaticCredentialVault — fixed user/password, given once when the
 * pool is created. The credentials stay only in the process memory
 * for the whole life of the vault: this class never writes them to
 * disk nor logs them.
 *
 * It signs on the first time a token is needed, and renews it
 * transparently when getToken() finds that it has expired or is
 * about to — the caller (the pool) never has to handle the
 * expiration itself.
 */
export class StaticCredentialVault implements CredentialVault {

  private readonly _host:            string;
  private readonly _user:            string;
  private          _password:        Buffer;
  private readonly _refreshMarginMs: number;
  private readonly _secure?: SecureOption;
  private readonly _messageCCSID?: number;

  private _cached:         CredentialToken | null = null;
  private _cachedExpiry:   number = 0; // epoch ms, 0 = no cached token

  // Avoids concurrent renewals if several requests arrive together
  // while the token is already being renewed (same spirit as
  // preventRefresh()/allowRefresh() in JT400 ProfileTokenVault,
  // simplified here with a single shared promise).
  private _pendingRefresh: Promise<CredentialToken> | null = null;

  constructor(options: StaticCredentialVaultOptions) {
    this._host            = options.host;
    this._user            = options.user;
    this._password        = Buffer.from(options.password, 'utf8');
    this._refreshMarginMs = options.refreshMarginMs ?? 60_000;
    this._secure          = options.secure;
    this._messageCCSID    = options.messageCCSID;
  }

  async getToken(): Promise<CredentialToken> {
    if (this._cached && Date.now() < this._cachedExpiry) {
      return this._cached;
    }

    // If a renewal is already in progress, join it instead of
    // starting a second one in parallel.
    if (this._pendingRefresh) {
      return this._pendingRefresh;
    }

    this._pendingRefresh = this._refresh();
    try {
      return await this._pendingRefresh;
    } finally {
      this._pendingRefresh = null;
    }
  }

  invalidate(): void {
    this._cached       = null;
    this._cachedExpiry = 0;
  }

  /**
   * Frees the password from the process memory. To be called when
   * the vault (and therefore the pool it belongs to) is no longer
   * needed — after this call getToken() fails.
   */
  destroy(): void {
    this._password.fill(0);
    this._cached       = null;
    this._cachedExpiry = 0;
  }

  private async _refresh(): Promise<CredentialToken> {
    // The lifetime counts from BEFORE the signon: a small prudent margin.
    const requestedAt = Date.now();
    const signon = await signonConnect({
      host:     this._host,
      user:     this._user,
      password: this._password.toString('utf8'),
      secure:   this._secure,
      messageCCSID: this._messageCCSID,
    });

    const token: CredentialToken = {
      profileToken: signon.profileToken,
      serverCCSID:  signon.signonInfo.serverCCSID,
      signonJobName: signon.jobName,
    };

    // The signon reply does not tell the granted lifetime: the requested
    // one applies (PROFILE_TOKEN_LIFETIME_SECONDS). The token is only
    // used to open connections: those already open do not drop at
    // expiration.
    this._cached       = token;
    this._cachedExpiry = requestedAt + PROFILE_TOKEN_LIFETIME_SECONDS * 1000 - this._refreshMarginMs;

    return token;
  }
}

// ── Pattern 2: external provider (custom rotation / vault) ──────

export type CredentialProvider = () => Promise<CredentialToken>;

/**
 * CallbackCredentialVault — the logic of how to get/renew the token
 * is delegated entirely to a function supplied by the caller (e.g.
 * read from a secret manager, or a token already managed elsewhere
 * with its own rotation).
 *
 * It does no caching of its own: every getToken() calls the provider.
 * If the provider itself is expensive, it is up to it to keep an
 * internal cache — this vault stays an intentionally simple
 * pass-through.
 */
export class CallbackCredentialVault implements CredentialVault {

  constructor(private readonly _provider: CredentialProvider) {}

  async getToken(): Promise<CredentialToken> {
    return this._provider();
  }

  invalidate(): void {
    // No state to invalidate here: the provider decides by itself
    // whether and when to renew. The method exists to honour the
    // common interface and for possible future extensions
    // (e.g. a provider that also exposes an invalidation hook).
  }
}