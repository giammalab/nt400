/**
 * Functional test of the connection pool — it uses a REAL connection
 * to IBM i (no mocks).
 *
 * It requires the same environment variables as database.test.ts:
 *   IBM_HOST, IBM_USER, IBM_PASSWORD
 */
import { IBMiConnectionPool } from '../../src/pool/connection-pool';
import { StaticCredentialVault } from '../../src/pool/credential-vault';

const host     = process.env.IBM_HOST;
const user     = process.env.IBM_USER;
const password = process.env.IBM_PASSWORD;

const haveCredentials = host && user && password;

describe('IBMiConnectionPool integration', () => {

  // ── Scenario 1: real signon + real connection opening ────────

  (haveCredentials ? it : it.skip)(
    'opens a real connection through StaticCredentialVault', async () => {
      const vault = new StaticCredentialVault({
        host: host!, user: user!, password: password!,
      });
      const pool = new IBMiConnectionPool({
        host: host!, user: user!, vault,
      });

      const s  = await pool.acquire();
      const db = await s.database();
      expect(db.isConnected()).toBe(true);
      expect(pool.stats).toMatchObject({ total: 1, inUse: 1, idle: 0 });

      await pool.release(s);
      await pool.close();
    }, 30000
  );

  // ── Scenario 2: acquire → query → release cycle ────────────────

  (haveCredentials ? it : it.skip)(
    'runs a real query on the acquired connection', async () => {
      const vault = new StaticCredentialVault({
        host: host!, user: user!, password: password!,
      });
      const pool = new IBMiConnectionPool({
        host: host!, user: user!, vault,
      });

      const s  = await pool.acquire();
      const db = await s.database();
      const result = await db.query(
        'SELECT CUSNUM, LSTNAM FROM QIWS.QCUSTCDT FETCH FIRST 1 ROWS ONLY'
      );
      await pool.release(s);

      expect(result.rows.length).toBe(1);
      expect(result.rows[0]).toMatchObject({ CUSNUM: 938472, LSTNAM: 'Henning' });

      await pool.close();
    }, 30000
  );

  // ── Scenario 3: the physical connection is reused ──────────────

  (haveCredentials ? it : it.skip)(
    'reuses the same physical connection on following acquisitions', async () => {
      const vault = new StaticCredentialVault({
        host: host!, user: user!, password: password!,
      });
      const pool = new IBMiConnectionPool({
        host: host!, user: user!, vault,
      });

      const db1 = await pool.acquire();
      await pool.release(db1);

      const db2 = await pool.acquire();
      await pool.release(db2);

      // Same session = same sockets and same jobs,
      // not a new connection opened at every acquire().
      expect(db2).toBe(db1);
      expect(pool.stats.total).toBe(1);

      await pool.close();
    }, 30000
  );

  // ── Scenario 4: withConnection() with a real query ─────────────

  (haveCredentials ? it : it.skip)(
    'withConnection() runs a real query and releases by itself', async () => {
      const vault = new StaticCredentialVault({
        host: host!, user: user!, password: password!,
      });
      const pool = new IBMiConnectionPool({
        host: host!, user: user!, vault,
      });

      const rowCount = await pool.withConnection(async s => {
        const db = await s.database();
        const result = await db.query(
          'SELECT CUSNUM FROM QIWS.QCUSTCDT FETCH FIRST 3 ROWS ONLY'
        );
        return result.rows.length;
      });

      expect(rowCount).toBe(3);
      expect(pool.stats).toMatchObject({ idle: 1, inUse: 0 });

      await pool.close();
    }, 30000
  );

  (haveCredentials ? it : it.skip)(
    'withConnection() releases even if the query fails', async () => {
      const vault = new StaticCredentialVault({
        host: host!, user: user!, password: password!,
      });
      const pool = new IBMiConnectionPool({
        host: host!, user: user!, vault,
      });

      await expect(
        pool.withConnection(async s => (await s.database()).query('SELECT * FROM NOSUCHLIB.NOSUCHTABLE'))
      ).rejects.toThrow();

      // The connection becomes available anyway, it does not stay stuck in-use.
      expect(pool.stats).toMatchObject({ idle: 1, inUse: 0 });

      await pool.close();
    }, 30000
  );

  // ── Scenario 5: real concurrency beyond maxConnections ─────────

  (haveCredentials ? it : it.skip)(
    'queues and serves a third concurrent request beyond maxConnections', async () => {
      const vault = new StaticCredentialVault({
        host: host!, user: user!, password: password!,
      });
      const pool = new IBMiConnectionPool({
        host: host!, user: user!, vault,
        properties: {
          maxConnections: 2,
          acquireTimeoutMs: 20000,
          acquireWarningThresholdMs: 5000,
        },
      });

      const db1 = await pool.acquire();
      const db2 = await pool.acquire();
      expect(pool.stats).toMatchObject({ total: 2, inUse: 2, waiting: 0 });

      // Third request: it must queue, not open a third connection.
      const p3 = pool.acquire();
      await new Promise(r => setTimeout(r, 50));
      expect(pool.stats.waiting).toBe(1);

      await pool.release(db1);
      const db3 = await p3;

      expect(db3).toBe(db1); // the freed connection goes to the third requester
      expect(pool.stats.total).toBe(2); // a third physical connection was never opened

      await pool.release(db2);
      await pool.release(db3);
      await pool.close();
    }, 30000
  );

});
