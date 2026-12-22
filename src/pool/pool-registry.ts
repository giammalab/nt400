import { IBMiConnectionPool, IBMiConnectionPoolOptions } from './connection-pool';

/**
 * PoolRegistry — a small registry on top of IBMiConnectionPool, for
 * applications that must talk to several IBM i systems or several
 * different sets of credentials in the same Node process.
 *
 * It is not mandatory: an application with a single set of credentials
 * can create an IBMiConnectionPool directly without going through
 * here. The registry only saves who needs several pools from
 * handling a scattered map of instances by hand.
 *
 * Typical use:
 *   const registry = new PoolRegistry();
 *   registry.createPool('production', { host, user, vault });
 *   registry.createPool('test',       { host: host2, user: user2, vault: vault2 });
 *   ...
 *   const pool = registry.getPool('production');
 *   await registry.closeAll(); // when the application shuts down
 */
export class PoolRegistry {

  private readonly _pools = new Map<string, IBMiConnectionPool>();

  /**
   * Creates a new pool with the given name and registers it.
   * Fails if a pool with the same name already exists — use
   * getPool() to get an existing one, or closePool()
   * followed by createPool() to replace it.
   */
  createPool(name: string, options: IBMiConnectionPoolOptions): IBMiConnectionPool {
    if (this._pools.has(name)) {
      throw new Error(`A pool is already registered with the name "${name}"`);
    }
    const pool = new IBMiConnectionPool(options);
    this._pools.set(name, pool);
    return pool;
  }

  /**
   * Returns the pool registered with the given name.
   * Throws if it does not exist — use hasPool() for a safe check.
   */
  getPool(name: string): IBMiConnectionPool {
    const pool = this._pools.get(name);
    if (!pool) {
      throw new Error(`No pool registered with the name "${name}"`);
    }
    return pool;
  }

  /** Checks whether a pool with that name is registered, without throwing. */
  hasPool(name: string): boolean {
    return this._pools.has(name);
  }

  /** List of the names currently registered. */
  poolNames(): string[] {
    return Array.from(this._pools.keys());
  }

  /**
   * Closes and removes the pool with the given name. Does nothing
   * (silently) if the name is not registered.
   */
  async closePool(name: string): Promise<void> {
    const pool = this._pools.get(name);
    if (!pool) return;
    await pool.close();
    this._pools.delete(name);
  }

  /**
   * Closes all the registered pools and empties the registry — to
   * be called when the application shuts down.
   */
  async closeAll(): Promise<void> {
    const names = this.poolNames();
    await Promise.all(names.map(name => this.closePool(name)));
  }
}
