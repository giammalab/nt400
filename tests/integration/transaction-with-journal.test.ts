/**
 * Transaction tests with real journaling.
 *
 * Commitment control on IBM i requires journaled tables (otherwise
 * SQL7008): the table NT4TRN is created by the globalSetup of the battery
 * and journaled on NT4JRN (support/global-setup.ts); here it is only
 * emptied. The negative case uses the types table NT4TIPI, which is not
 * journaled.
 */
import { IBMiDatabase } from '../../src/database/db-connection';
import { signonConnect } from '../../src/connection/socket';
import { TX_TABLE, testLib } from './support/battery';
import { TYPES_TABLE } from './support/types-table';

const host     = process.env.IBM_HOST;
const user     = process.env.IBM_USER;
const password = process.env.IBM_PASSWORD;
const haveCredentials = host && user && password;

const LIB   = testLib();
const TABLE = TX_TABLE;

(haveCredentials ? describe : describe.skip)('IBMiDatabase transactions — with real journaling', () => {

  let db: IBMiDatabase;

  beforeAll(async () => {
    const signon = await signonConnect({ host: host!, user: user!, password: password! });

    db = await IBMiDatabase.open({
      host:         host!,
      user:         user!,
      profileToken: signon.profileToken,
      serverCCSID:  signon.signonInfo.serverCCSID,
    });

    // Autocommit on: the DELETE applies immediately.
    await db.execute(`DELETE FROM ${LIB}.${TABLE}`);
  }, 60000);

  afterAll(() => {
    if (db?.isConnected()) db.close();
  });

  it('inTransaction is false before beginTransaction()', () => {
    expect(db.inTransaction).toBe(false);
  });

  it('commit() makes the changes visible', async () => {
    await db.beginTransaction();
    await db.execute(`INSERT INTO ${LIB}.${TABLE} (ID, NAME) VALUES (1, 'Alice')`);
    await db.commit();

    const result = await db.query(`SELECT ID, NAME FROM ${LIB}.${TABLE} WHERE ID = 1`);
    expect(result.rows.length).toBe(1);
    expect(result.rows[0]).toMatchObject({ ID: 1, NAME: 'Alice' });
  }, 30000);

  it('rollback() really undoes the changes', async () => {
    await db.beginTransaction();
    await db.execute(`INSERT INTO ${LIB}.${TABLE} (ID, NAME) VALUES (2, 'Bob')`);

    const inside = await db.query(`SELECT ID FROM ${LIB}.${TABLE} WHERE ID = 2`);
    expect(inside.rows.length).toBe(1); // visible inside the transaction

    await db.rollback();
    expect(db.inTransaction).toBe(false);

    const after = await db.query(`SELECT ID FROM ${LIB}.${TABLE} WHERE ID = 2`);
    expect(after.rows.length).toBe(0); // gone after the rollback
  }, 30000);

  it('several operations in the same transaction are atomic together', async () => {
    await db.beginTransaction();
    await db.execute(`INSERT INTO ${LIB}.${TABLE} (ID, NAME) VALUES (4, 'Dave')`);
    await db.execute(`INSERT INTO ${LIB}.${TABLE} (ID, NAME) VALUES (5, 'Erin')`);
    await db.commit();

    const result = await db.query(`SELECT ID FROM ${LIB}.${TABLE} WHERE ID IN (4, 5)`);
    expect(result.rows.length).toBe(2);
  }, 30000);

  it('rollback on several operations undoes both', async () => {
    await db.beginTransaction();
    await db.execute(`INSERT INTO ${LIB}.${TABLE} (ID, NAME) VALUES (6, 'Frank')`);
    await db.execute(`INSERT INTO ${LIB}.${TABLE} (ID, NAME) VALUES (7, 'Grace')`);
    await db.rollback();

    const result = await db.query(`SELECT ID FROM ${LIB}.${TABLE} WHERE ID IN (6, 7)`);
    expect(result.rows.length).toBe(0);
  }, 30000);

  it('rollback with real parameters (RPB flow) undoes the INSERT', async () => {
    await db.beginTransaction();
    await db.execute(`INSERT INTO ${LIB}.${TABLE} (ID, NAME) VALUES (?, ?)`, [10, 'Parametro']);
    await db.rollback();

    const result = await db.query(`SELECT ID FROM ${LIB}.${TABLE} WHERE ID = 10`);
    expect(result.rows.length).toBe(0);
  }, 30000);

  it('beginTransaction() throws if a transaction is already in progress', async () => {
    await db.beginTransaction();
    await expect(db.beginTransaction()).rejects.toThrow(/transaction is already in progress/i);
    await db.rollback();
  });

  it('after commit(), the following queries work with autocommit restored', async () => {
    await db.beginTransaction();
    await db.execute(`INSERT INTO ${LIB}.${TABLE} (ID, NAME) VALUES (8, 'Henry')`);
    await db.commit();

    await db.execute(`INSERT INTO ${LIB}.${TABLE} (ID, NAME) VALUES (9, 'Iris')`);
    const result = await db.query(`SELECT ID FROM ${LIB}.${TABLE} WHERE ID IN (8, 9)`);
    expect(result.rows.length).toBe(2);
  }, 30000);

  it('exact final content: only the committed rows', async () => {
    const result = await db.query(`SELECT ID, NAME FROM ${LIB}.${TABLE} ORDER BY ID`);
    expect(result.rows).toEqual([
      { ID: 1, NAME: 'Alice' }, { ID: 4, NAME: 'Dave' }, { ID: 5, NAME: 'Erin' },
      { ID: 8, NAME: 'Henry' }, { ID: 9, NAME: 'Iris' },
    ]);
  }, 30000);

  // NT4TIPI is not journaled: under commitment control the write must
  // fail with SQL7008 and the row must not appear (ID 0 is not among the
  // rows 1..TYPES_ROWS read by the other suites).
  it('table not journaled: SQL7008 and connection still usable', async () => {
    const types = `${LIB}.${TYPES_TABLE}`;
    await db.beginTransaction();
    try {
      await expect(db.execute(
        `INSERT INTO ${types} (ID, C_CHAR, C_VARCHAR, C_DEC, C_NUM, C_SMALL, C_INT, C_BIG, ` +
        `C_DOUBLE, C_REAL, C_DATE, C_TIME, C_TS) VALUES (0, 'X', 'X', 0, 0, 0, 0, 0, 0, 0, ` +
        `CURRENT DATE, CURRENT TIME, CURRENT TIMESTAMP)`
      )).rejects.toThrow(/sqlCode=-7008 sqlState=55019/);   // message id and text not requested (ORS without MESSAGE_ID)
    } finally {
      await db.rollback();
    }
    expect(db.inTransaction).toBe(false);

    const result = await db.query(`SELECT COUNT(*) AS N FROM ${types} WHERE ID = 0`);
    expect(Number(result.rows[0].N)).toBe(0);
  }, 30000);

});
