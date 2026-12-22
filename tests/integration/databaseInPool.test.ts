/**
 * Repeats the most delicate scenarios of database.test.ts (parameterized
 * query, parameterized cursor, multi-block paging on a PACKED/ZONED
 * table), but getting the connection through IBMiConnectionPool instead of
 * a direct IBMiDatabase.open() — to check that the DB level behaves in
 * the same way when there is a pool on top, without knowing it.
 */
import { IBMiConnectionPool } from '../../src/pool/connection-pool';
import { StaticCredentialVault } from '../../src/pool/credential-vault';
import { testLib } from './support/battery';
import { TYPES_ROWS, TYPES_TABLE, expectedTypesRow } from './support/types-table';

const host     = process.env.IBM_HOST;
const user     = process.env.IBM_USER;
const password = process.env.IBM_PASSWORD;

const haveCredentials = host && user && password;

describe('IBMiDatabase integration — via connection pool', () => {

  let pool: IBMiConnectionPool;

  beforeAll(() => {
    if (!haveCredentials) return;
    const vault = new StaticCredentialVault({
      host: host!, user: user!, password: password!,
    });
    pool = new IBMiConnectionPool({ host: host!, user: user!, vault });
  });

  afterAll(async () => {
    if (pool) await pool.close();
  });

  (haveCredentials ? it : it.skip)(
    'should query with a string parameter (via pool)', async () => {
      const result = await pool.withConnection(async s =>
        (await s.database()).query(
          'SELECT CUSNUM, LSTNAM, STATE FROM QIWS.QCUSTCDT WHERE STATE = ?',
          ['TX']
        )
      );

      expect(result.rows.length).toBeGreaterThan(0);
      result.rows.forEach(r => expect(r.STATE).toBe('TX'));
    }, 30000
  );

  (haveCredentials ? it : it.skip)(
    'should cursor with a numeric parameter (via pool)', async () => {
      const rows = await pool.withConnection(async s => {
        const db = await s.database();
        const cursor = await db.cursor(
          'SELECT CUSNUM, LSTNAM FROM QIWS.QCUSTCDT WHERE CUSNUM > ? FETCH FIRST 3 ROWS ONLY',
          [900000]
        );
        const result = await cursor.fetchAll();
        await cursor.close();
        return result;
      });

      expect(rows.length).toBeGreaterThan(0);
      rows.forEach(r => expect(Number(r.CUSNUM)).toBeGreaterThan(900000));
    }, 30000
  );

  (haveCredentials ? it : it.skip)(
    'should query a large PACKED/ZONED table with pagination (via pool)', async () => {
      const result = await pool.withConnection(async s =>
        (await s.database()).query(
          `SELECT ID, C_DEC, C_NUM, C_VARCHAR FROM ${testLib()}.${TYPES_TABLE} WHERE ID > ? ORDER BY ID`,
          [0]
        )
      );

      expect(result.rows.length).toBe(TYPES_ROWS);
      result.rows.forEach((r, i) => {
        const e = expectedTypesRow(i + 1);
        expect(r).toEqual({ ID: e.ID, C_DEC: e.C_DEC, C_NUM: e.C_NUM, C_VARCHAR: e.C_VARCHAR });
      });
    }, 60000
  );

  (haveCredentials ? it : it.skip)(
    'should reuse the same physical connection across sequential pool queries', async () => {
      const db1 = await pool.acquire();
      await (await db1.database()).query('SELECT CUSNUM FROM QIWS.QCUSTCDT FETCH FIRST 1 ROWS ONLY');
      await pool.release(db1);

      const db2 = await pool.acquire();
      await (await db2.database()).query('SELECT CUSNUM FROM QIWS.QCUSTCDT FETCH FIRST 1 ROWS ONLY');
      await pool.release(db2);

      expect(db2).toBe(db1);
    }, 30000
  );

});
