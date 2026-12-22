/**
 * Functional test of the defensive rollback of the pool — REAL
 * connection, on the journaled table NT4TRNP created by the globalSetup
 * of the battery (a table of its own: the suites run in parallel).
 *
 * It covers two scenarios:
 *   (a) open transaction + INSERT + release() without commit()
 *       → the row must not be visible afterwards
 *   (b) same scenario but via withConnection() when the callback
 *       throws an exception before commit()
 */
import { IBMiConnectionPool } from '../../src/pool/connection-pool';
import { StaticCredentialVault } from '../../src/pool/credential-vault';
import { TX_POOL_TABLE, testLib } from './support/battery';

const host     = process.env.IBM_HOST;
const user     = process.env.IBM_USER;
const password = process.env.IBM_PASSWORD;
const haveCredentials = host && user && password;

const LIB    = testLib();
const TABLE  = TX_POOL_TABLE;

(haveCredentials ? describe : describe.skip)('IBMiConnectionPool — real defensive rollback', () => {

  let pool: IBMiConnectionPool;

  beforeAll(() => {
    const vault = new StaticCredentialVault({ host: host!, user: user!, password: password! });
    pool = new IBMiConnectionPool({ host: host!, user: user!, vault });
  });

  afterAll(async () => {
    if (pool) await pool.close();
  });

  beforeEach(async () => {
    await pool.withConnection(async s => {
      const db = await s.database();
      await db.execute(`DELETE FROM ${LIB}.${TABLE}`);
    });
  }, 30000);

  it('release() without commit() rolls back the transaction (defensive rollback)', async () => {
    const s  = await pool.acquire();
    const db = await s.database();

    await db.beginTransaction();
    await db.execute(`INSERT INTO ${LIB}.${TABLE} (ID, NAME) VALUES (101, 'NonCommesso')`);

    // Release WITHOUT commit — the pool must roll back by itself.
    await pool.release(s);

    const result = await pool.withConnection(async s =>
      (await s.database()).query(`SELECT ID FROM ${LIB}.${TABLE} WHERE ID = 101`)
    );
    expect(result.rows.length).toBe(0);
  }, 30000);

  it('withConnection() with an exception before commit() rolls back the transaction', async () => {
    await expect(
      pool.withConnection(async s => {
        const db = await s.database();
        await db.beginTransaction();
        await db.execute(`INSERT INTO ${LIB}.${TABLE} (ID, NAME) VALUES (102, 'MaiCommesso')`);
        throw new Error('application error before the commit');
        // commit() is never called
      })
    ).rejects.toThrow('application error before the commit');

    const result = await pool.withConnection(async s =>
      (await s.database()).query(`SELECT ID FROM ${LIB}.${TABLE} WHERE ID = 102`)
    );
    expect(result.rows.length).toBe(0);
  }, 30000);

  it('release() after commit() does NOT trigger the defensive rollback', async () => {
    const s  = await pool.acquire();
    const db = await s.database();

    await db.beginTransaction();
    await db.execute(`INSERT INTO ${LIB}.${TABLE} (ID, NAME) VALUES (103, 'Commesso')`);
    await db.commit(); // committed BEFORE the release

    await pool.release(s);

    const result = await pool.withConnection(async s =>
      (await s.database()).query(`SELECT ID FROM ${LIB}.${TABLE} WHERE ID = 103`)
    );
    expect(result.rows.length).toBe(1); // still visible: it was already committed
  }, 30000);

});
