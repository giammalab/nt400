/**
 * PoolProperties — configuration of the pool. Data only, no
 * behaviour: the logic that applies these thresholds lives in
 * PooledConnection.isExpired() and in IBMiConnectionPool.
 */
export interface PoolProperties {
  /**
   * Minimum number of sessions kept in the pool. Each session opens its
   * services on first use: to really have them open in advance
   * ("warm" pool, without the latency of the first opening under load)
   * warmServices must be given in the pool options too, e.g.
   * ['database']. On its own minConnections opens no socket.
   * Default: 0.
   */
  minConnections: number;

  /**
   * Maximum number of physical connections open at the same time
   * for this pool (= maximum number of IBM i jobs this pool will
   * open in parallel for the configured set of credentials).
   * Default: 10.
   */
  maxConnections: number;

  /**
   * Maximum time, in milliseconds, a connection can stay inactive
   * (idle, not in use) before being closed by the maintenance
   * thread. -1 for no limit.
   * Default: 3_600_000 (60 minutes).
   */
  maxIdleTimeMs: number;

  /**
   * Maximum age, in milliseconds, of a physical connection,
   * regardless of how much it has been used or how long it has
   * stayed idle. Even a healthy, active connection is retired
   * past this threshold. -1 for no limit.
   * Default: 86_400_000 (24 hours).
   */
  maxLifetimeMs: number;

  /**
   * Maximum number of times a single physical connection can be
   * borrowed (acquire) before being retired and replaced.
   * -1 for no limit.
   * Default: -1 (no limit).
   */
  maxUseCount: number;

  /**
   * Maximum time, in milliseconds, a connection can stay borrowed
   * (in-use, between an acquire() and the following release())
   * before the maintenance thread considers it abandoned and
   * retires it forcibly (with an attempt of defensive rollback
   * if it is in a transaction). This timer starts at the moment
   * of acquire() and is NOT refreshed by activity — unlike
   * maxIdleTimeMs, which measures inactivity and is therefore always
   * "reset" at every use. Tune it on the duration of the longest
   * legitimate operation expected by the application: it protects
   * from forgotten connections (acquire() never followed by release()),
   * not from genuinely long single operations if the threshold is
   * set consistently. -1 for no limit (no protection from abandoned
   * connections).
   * Default: 900_000 (15 minutes).
   */
  maxUseTimeMs: number;

  /**
   * Maximum time, in milliseconds, an acquire() waits before
   * failing with a timeout error. -1 for an indefinite wait
   * (not recommended in production).
   * Default: 30_000 (30 seconds).
   */
  acquireTimeoutMs: number;

  /**
   * If an acquire() is still waiting after this threshold (in
   * milliseconds), the pool emits a warning event (see
   * 'acquireTimeoutWarning' on IBMiConnectionPool) before possibly
   * failing when acquireTimeoutMs is reached.
   * Useful to diagnose an exhausted prestart pool on the IBM i side.
   * It must be less than acquireTimeoutMs to have an effect.
   * Default: 5_000 (5 seconds).
   */
  acquireWarningThresholdMs: number;

  /**
   * How often, in milliseconds, the maintenance thread runs; it
   * applies maxIdleTimeMs to the idle connections and
   * maxLifetimeMs/maxUseCount/maxUseTimeMs to all the connections,
   * regardless of their state (idle or in-use).
   * Default: 300_000 (5 minutes).
   */
  maintenanceIntervalMs: number;

  /**
   * If true, release() runs a defensive rollback (plus a
   * 'connectionRollbackOnRelease' event) when the returned connection
   * still has an explicit open transaction (db.inTransaction).
   * It protects the pool from "dirty" connections put back in
   * circulation with uncommitted work — almost always the sign of an
   * application bug (commit()/rollback() forgotten before the release),
   * rarely a false positive: an explicit release with a transaction
   * still open is never "legitimate work in progress".
   * Default: true.
   */
  defensiveRollbackOnRelease: boolean;

  /**
   * Maximum time, in milliseconds, an in-use connection can stay
   * with an explicit open transaction before the maintenance thread
   * considers it abandoned (defensive rollback + forced close,
   * 'connectionAbandoned' event). A threshold distinct from and more
   * specific than maxUseTimeMs: a transaction open for a long time
   * keeps locks/resources busy on IBM i, a more concrete risk than
   * a simple "long loan". Disabled by default so as not to risk
   * false positives on legitimately long transactions: enable it
   * explicitly, tuning it on the real use case.
   * -1 = disabled (the pool never touches an in-use connection
   * just because its transaction has been open for long).
   * It NEVER applies to an explicit pool.close(), which always
   * closes all the connections regardless of this threshold.
   * Default: -1 (disabled).
   */
  abandonedTransactionTimeoutMs: number;

  /**
   * If true, acquire() discards a closed session instead of handing it out.
   * A light check, WITHOUT network round trips: it does not try the
   * sockets of the services. A socket closed by the server is reopened
   * by the session on first use anyway; a connection that vanished
   * silently (no close received, e.g. a firewall) is not detected.
   * Default: false. (QINACTITV does not end the host server jobs: an
   * idle session keeps its connections.)
   */
  pretest: boolean;

  /**
   * What to do on release with the commands connection (Remote Command
   * Server) of a session. Its job keeps library list, QTEMP,
   * overrides and activation groups of whoever used it.
   *   true  (default) — the connection stays open and the job is
   *                     reused by the next user, who inherits its
   *                     state (faster; as JT400);
   *   false           — it is closed at every release: every user
   *                     starts from a clean job, at the cost of
   *                     starting a job at every loan that uses the commands.
   */
  keepCommandJobOnRelease: boolean;
}

/**
 * Default values, applied to any field not given
 * by whoever creates the pool.
 */
export const DEFAULT_POOL_PROPERTIES: PoolProperties = {
  minConnections:             0,
  maxConnections:             10,
  maxIdleTimeMs:               3_600_000,   // 60 minutes
  maxLifetimeMs:              86_400_000,   // 24 hours
  maxUseCount:                -1,
  maxUseTimeMs:              900_000,      // 15 minutes
  acquireTimeoutMs:           30_000,       // 30 seconds
  acquireWarningThresholdMs:   5_000,       // 5 seconds
  maintenanceIntervalMs:      300_000,      // 5 minutes
  defensiveRollbackOnRelease: true,
  abandonedTransactionTimeoutMs: -1,        // disabled
  pretest:                    false,
  keepCommandJobOnRelease:    true,
};

/**
 * Combines the (partial) options given by the caller with the
 * defaults, applying a few minimal consistency checks.
 */
export function resolvePoolProperties(
  overrides?: Partial<PoolProperties>
): PoolProperties {
  const props: PoolProperties = {
    ...DEFAULT_POOL_PROPERTIES,
    ...overrides,
  };

  if (props.minConnections < 0) {
    throw new RangeError('minConnections cannot be negative');
  }
  if (props.maxConnections < 1) {
    throw new RangeError('maxConnections must be at least 1');
  }
  if (props.minConnections > props.maxConnections) {
    throw new RangeError('minConnections cannot exceed maxConnections');
  }
  if (props.acquireWarningThresholdMs >= props.acquireTimeoutMs
      && props.acquireTimeoutMs !== -1) {
    throw new RangeError(
      'acquireWarningThresholdMs must be less than acquireTimeoutMs'
    );
  }
  if (props.abandonedTransactionTimeoutMs < -1) {
    throw new RangeError('abandonedTransactionTimeoutMs cannot be less than -1');
  }

  return props;
}
