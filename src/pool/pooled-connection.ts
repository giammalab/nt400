import { IBMiSession } from '../session/ibmi-session';
import { PoolProperties } from './pool-properties';

/**
 * Life state of a connection inside the pool.
 *
 *   idle       → free, ready to be lent
 *   in-use     → assigned to whoever requested it with acquire()
 *   validating → being health-checked (pretest) before being
 *                handed out or before being declared expired by
 *                the maintenance thread
 *   closed     → physically closed, no longer usable; a
 *                PooledConnection in this state must be removed from
 *                the pool and not reused
 */
export type PooledConnectionState = 'idle' | 'in-use' | 'validating' | 'closed';

/**
 * PooledConnection — not a new kind of connection: it wraps an
 * IBMiSession (the logical connection to all the services)
 * adding the metadata
 * the pool must track to decide when to reuse it, when to retire it,
 * when it is "too old" or "too used".
 */
export class PooledConnection {

  readonly session: IBMiSession;

  private _state:      PooledConnectionState = 'idle';
  private _createdAt:  number;
  private _lastUsedAt: number;
  private _useCount:   number = 0;

  /**
   * Time of the last acquire() (set only by markInUse()).
   * Unlike lastUsedAt, it is not refreshed by activity: it stays
   * fixed for the whole loan, as the base for maxUseTimeMs (see
   * isExpired()). 0 until it has never been borrowed.
   */
  private _acquiredAt: number = 0;

  constructor(session: IBMiSession) {
    this.session     = session;
    this._createdAt  = Date.now();
    this._lastUsedAt = this._createdAt;
  }

  get state(): PooledConnectionState {
    return this._state;
  }

  get createdAt(): number {
    return this._createdAt;
  }

  get lastUsedAt(): number {
    return this._lastUsedAt;
  }

  get useCount(): number {
    return this._useCount;
  }

  get acquiredAt(): number {
    return this._acquiredAt;
  }

  /**
   * Marks the connection as assigned to a caller. Increments the
   * use counter, updates lastUsedAt and sets acquiredAt to the
   * current time (starting point for maxUseTimeMs, not touched
   * again until it goes back to idle) — called by
   * IBMiConnectionPool.acquire() right before returning it.
   */
  markInUse(): void {
    this._state      = 'in-use';
    this._useCount   += 1;
    this._lastUsedAt  = Date.now();
    this._acquiredAt  = this._lastUsedAt;
  }

  /**
   * Puts the connection back in the idle state. Updates lastUsedAt
   * (the time it became free again, starting point for counting
   * the inactivity) — called by
   * IBMiConnectionPool.release().
   */
  markIdle(): void {
    this._state      = 'idle';
    this._lastUsedAt = Date.now();
  }

  /**
   * Marks the connection as being validated (pretest).
   * Transient state: after validation it goes back to idle
   * (if healthy) or to closed (if not).
   */
  markValidating(): void {
    this._state = 'validating';
  }

  /**
   * Marks the connection as closed. To be called only after
   * actually closing the underlying physical socket
   * (this.session.close()) — this method only updates the state,
   * it closes nothing by itself.
   */
  markClosed(): void {
    this._state = 'closed';
  }

  /**
   * Determines whether this connection must be retired from the pool
   * according to the configured thresholds.
   *
   * maxIdleTimeMs applies only when the state is idle (it measures
   * inactivity, which makes no sense for a working connection).
   * maxUseTimeMs applies only when the state is in-use (it measures
   * how long it has been borrowed, regardless of activity — it is
   * the watchdog against forgotten connections: see the comment
   * on acquiredAt). maxLifetimeMs and maxUseCount always apply,
   * regardless of the state.
   *
   * Thresholds with value -1 in PoolProperties are treated as
   * "no limit" for that specific threshold.
   *
   * Note: it does NOT evaluate abandonedTransactionTimeoutMs — that
   * threshold is specific to open transactions, handled separately by
   * isTransactionAbandoned() because it has a different response
   * (defensive rollback, not only expiration) compared with the
   * thresholds above.
   */
  isExpired(properties: PoolProperties): boolean {
    if (this._state === 'closed') return true;

    const now = Date.now();

    if (properties.maxLifetimeMs !== -1) {
      if (now - this._createdAt >= properties.maxLifetimeMs) return true;
    }

    if (properties.maxIdleTimeMs !== -1 && this._state === 'idle') {
      if (now - this._lastUsedAt >= properties.maxIdleTimeMs) return true;
    }

    if (properties.maxUseTimeMs !== -1 && this._state === 'in-use') {
      if (now - this._acquiredAt >= properties.maxUseTimeMs) return true;
    }

    if (properties.maxUseCount !== -1) {
      if (this._useCount >= properties.maxUseCount) return true;
    }

    return false;
  }

  /**
   * true if this connection is in-use, has an explicit open
   * transaction (session.inTransaction), and it has been open for at
   * least abandonedTransactionTimeoutMs milliseconds. The threshold -1
   * (default) disables this check entirely — see
   * PoolProperties.abandonedTransactionTimeoutMs for why it is
   * disabled by default (risk of false positives on legitimately
   * long transactions).
   */
  isTransactionAbandoned(properties: PoolProperties): boolean {
    if (properties.abandonedTransactionTimeoutMs === -1) return false;
    if (this._state !== 'in-use') return false;
    if (!this.session.inTransaction) return false;

    const startedAt = this.session.transactionStartedAt;
    if (startedAt === -1) return false; // inconsistent state, do not risk it

    return Date.now() - startedAt >= properties.abandonedTransactionTimeoutMs;
  }

  /**
   * Physically closes the underlying connection and updates the
   * state. Idempotent: calling it several times has no side
   * effects beyond the first.
   */
  close(): void {
    if (this._state === 'closed') return;
    if (this.session.isConnected()) {
      this.session.close();
    }
    this.markClosed();
  }
}
