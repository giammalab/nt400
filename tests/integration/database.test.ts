import { IBMiDatabase } from '../../src/database/db-connection';
import { signonConnect } from '../../src/connection/socket';
import { testLib } from './support/battery';
import { TYPES_ROWS, TYPES_TABLE, expectedTypesRow } from './support/types-table';

const host     = process.env.IBM_HOST;
const user     = process.env.IBM_USER;
const password = process.env.IBM_PASSWORD;

const haveCredentials = host && user && password;

describe('IBMiDatabase integration', () => {

  let db: IBMiDatabase;

  beforeAll(async () => {
    if (!haveCredentials) return;
    const signon = await signonConnect({ host: host!, user: user!, password: password! });
    db = await IBMiDatabase.open({
      host:         host!,
      user:         user!,
      profileToken: signon.profileToken,
      serverCCSID:  signon.signonInfo.serverCCSID,
    });
  });

  afterAll(() => {
    if (db?.isConnected()) db.close();
  });

  // ── Simple queries, without parameters ───────────────────────

  (haveCredentials ? it : it.skip)(
    'should query QIWS.QCUSTCDT', async () => {
      const result = await db.query(
        'SELECT CUSNUM, LSTNAM, INIT, CITY, STATE, ZIPCOD FROM QIWS.QCUSTCDT FETCH FIRST 4 ROWS ONLY'
      );

      expect(result.rows.length).toBe(4);
      expect(result.rows[0]).toMatchObject({
        CUSNUM: 938472,
        LSTNAM: 'Henning',
        INIT:   'G K',
        CITY:   'Dallas',
        STATE:  'TX',
        ZIPCOD: 75217,
      });
    }, 30000
  );

  (haveCredentials ? it : it.skip)(
    'should execute EXECUTE_IMMEDIATE', async () => {
      // table of the test only, deleted immediately (no object left in the library)
      const table = `${testLib()}.NT4EXIM`;
      const result = await db.execute(`CREATE OR REPLACE TABLE ${table} (ID INTEGER, NAME VARCHAR(50))`);
      expect(result.sqlca).not.toBeNull();
      expect(result.sqlca?.sqlCode).toBeGreaterThanOrEqual(0);
      const dropped = await db.execute(`DROP TABLE ${table}`);
      expect(dropped.sqlca?.sqlCode).toBeGreaterThanOrEqual(0);
    }, 20000
  );

  (haveCredentials ? it : it.skip)(
    'should iterate with cursor', async () => {
      const cursor = await db.cursor(
        "SELECT CUSNUM, LSTNAM, STATE FROM QIWS.QCUSTCDT WHERE STATE = 'TX' FETCH FIRST 5 ROWS ONLY"
      );

      const rows: Record<string, unknown>[] = [];
      let row = await cursor.fetch();
      while (row !== null) {
        rows.push(row);
        row = await cursor.fetch();
      }
      await cursor.close();

      expect(rows.length).toBeGreaterThan(0);
      expect(cursor.lastSqlca?.sqlState).toBe('02000');
    }, 30000
  );

  (haveCredentials ? it : it.skip)(
    'should iterate with for await', async () => {
      const cursor = await db.cursor(
        'SELECT CUSNUM, LSTNAM FROM QIWS.QCUSTCDT FETCH FIRST 3 ROWS ONLY'
      );

      const rows: Record<string, unknown>[] = [];
      for await (const row of cursor) {
        rows.push(row);
      }
      // cursor closed automatically by the for await

      expect(rows.length).toBeGreaterThan(0);
      expect(cursor.isClosed).toBe(true);
    }, 30000
  );

  // ── Queries with parameters (?) — RPB flow ───────────────────

  (haveCredentials ? it : it.skip)(
    'should query with a string parameter', async () => {
      const result = await db.query(
        'SELECT CUSNUM, LSTNAM, STATE FROM QIWS.QCUSTCDT WHERE STATE = ?',
        ['TX']
      );

      expect(result.rows.length).toBeGreaterThan(0);
      result.rows.forEach(r => expect(r.STATE).toBe('TX'));
    }, 30000
  );

  (haveCredentials ? it : it.skip)(
    'should cursor with a numeric parameter', async () => {
      const cursor = await db.cursor(
        'SELECT CUSNUM, LSTNAM FROM QIWS.QCUSTCDT WHERE CUSNUM > ? FETCH FIRST 3 ROWS ONLY',
        [900000]
      );
      const rows = await cursor.fetchAll();
      await cursor.close();

      expect(rows.length).toBeGreaterThan(0);
      rows.forEach(r => expect(Number(r.CUSNUM)).toBeGreaterThan(900000));
    }, 30000
  );

  // ── Queries with parameters on the types table of the battery
  //    (PACKED/ZONED with negatives, multi-block result set: the fetch
  //    must get all the rows, not only the first block) ──

  (haveCredentials ? it : it.skip)(
    'should query a large PACKED/ZONED table with pagination', async () => {
      const result = await db.query(
        `SELECT ID, C_DEC, C_NUM, C_VARCHAR FROM ${testLib()}.${TYPES_TABLE} WHERE ID > ? ORDER BY ID`,
        [0]
      );

      expect(result.rows.length).toBe(TYPES_ROWS);
      result.rows.forEach((r, i) => {
        const e = expectedTypesRow(i + 1);
        expect(r).toEqual({ ID: e.ID, C_DEC: e.C_DEC, C_NUM: e.C_NUM, C_VARCHAR: e.C_VARCHAR });
      });
    }, 60000
  );

  // The message of ObjectNameError (name over 10 characters) refers to
  // SYSTEM_SCHEMA_NAME of QSYS2.SYSSCHEMAS and SYSTEM_TABLE_NAME of
  // QSYS2.SYSTABLES: here it is checked that they exist.
  (haveCredentials ? it : it.skip)(
    'SQL catalog: the system names cited by the messages on long names', async () => {
      const tables = await db.query(
        "SELECT SYSTEM_TABLE_SCHEMA, SYSTEM_TABLE_NAME FROM QSYS2.SYSTABLES " +
        "WHERE TABLE_SCHEMA = 'QIWS' AND TABLE_NAME = 'QCUSTCDT'"
      );
      expect(tables.rows).toEqual([{ SYSTEM_TABLE_SCHEMA: 'QIWS', SYSTEM_TABLE_NAME: 'QCUSTCDT' }]);
      const schemas = await db.query(
        "SELECT SYSTEM_SCHEMA_NAME FROM QSYS2.SYSSCHEMAS WHERE SCHEMA_NAME = 'QIWS'"
      );
      expect(schemas.rows).toEqual([{ SYSTEM_SCHEMA_NAME: 'QIWS' }]);
    }
  );

});