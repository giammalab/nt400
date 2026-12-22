/**
 * Types table NT4TIPI (created and filled by the globalSetup, see
 * support/types-table.ts). Exact comparisons with the inserted values:
 * reading of all the rows (many blocks), `?` parameters of every type
 * (negatives included), writing with parameters into a copy of the table
 * created and deleted by this suite.
 */
import { IBMiDatabase } from '../../src/database/db-connection';
import { signonConnect } from '../../src/connection/socket';
import { ParamValue } from '../../src/database/db-types';
import { haveCredentials, testLib } from './support/battery';
import {
  TYPES_COLUMNS, TYPES_ROWS, TYPES_TABLE, TypesRow, expectedTypesRow, typesRowDifferences,
} from './support/types-table';

const LIB   = testLib();
const TABLE = `${LIB}.${TYPES_TABLE}`;
const COPY  = `${LIB}.NT4TIPW`;   // copy for writing, used only by this suite

const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

(haveCredentials() ? describe : describe.skip)(`Types table ${TYPES_TABLE}`, () => {

  let db: IBMiDatabase;

  beforeAll(async () => {
    const signon = await signonConnect({
      host: process.env.IBM_HOST!, user: process.env.IBM_USER!, password: process.env.IBM_PASSWORD!,
    });
    db = await IBMiDatabase.open({
      host:         process.env.IBM_HOST!,
      user:         process.env.IBM_USER!,
      profileToken: signon.profileToken,
      serverCCSID:  signon.signonInfo.serverCCSID,
      dateFormat:   'iso',
      timeFormat:   'iso',
    });
  }, 30000);

  afterAll(async () => {
    if (db?.isConnected()) {
      await db.execute(`DROP TABLE ${COPY}`).catch(() => undefined);
      db.close();
    }
  }, 30000);

  it(`query without parameters: all the ${TYPES_ROWS} rows, exact values`, async () => {
    const r = await db.query(`SELECT * FROM ${TABLE} ORDER BY ID`);
    expect(typesRowDifferences(r.rows, range(1, TYPES_ROWS))).toEqual([]);
  }, 120000);

  it('cursor with a parameter (RPB flow): rows past the first block, exact values', async () => {
    const cur  = await db.cursor(`SELECT * FROM ${TABLE} WHERE ID > ? ORDER BY ID`, [1234]);
    const rows = await cur.fetchAll();
    await cur.close();
    expect(typesRowDifferences(rows, range(1235, TYPES_ROWS))).toEqual([]);
  }, 120000);

  it('query with an SQL text over 65535 bytes (CP 0x3831): exact result', async () => {
    const ids = range(1, TYPES_ROWS).filter(n => n % 7 === 0);
    const sql = `SELECT * FROM ${TABLE} WHERE ID IN (` +
      range(1, 6000).map(n => (n % 7 === 0 && n <= TYPES_ROWS ? n : -n)).join(', ') + ') ORDER BY ID';
    expect(sql.length * 2).toBeGreaterThan(0xFFFF);
    const r = await db.query(sql);
    expect(typesRowDifferences(r.rows, ids)).toEqual([]);
  }, 60000);

  // Each row has a different value in each of these columns: the equality
  // search with the parameter must find only the starting row.
  // Rows chosen with negatives: 3 (DECIMAL), 5 (NUMERIC), 1 (SMALLINT, INTEGER, BIGINT, DOUBLE).
  const probes: Array<[keyof TypesRow, number]> = [
    ['C_CHAR', 77], ['C_VARCHAR', 1432], ['C_DEC', 3], ['C_DEC', 4], ['C_NUM', 5], ['C_NUM', 6],
    ['C_SMALL', 1], ['C_INT', 1], ['C_BIG', 1], ['C_BIG', 1999], ['C_DOUBLE', 1], ['C_DOUBLE', 1600],
    ['C_REAL', 1601], ['C_DATE', 1250], ['C_TIME', 1500], ['C_TS', 1333],
  ];
  it.each(probes)('parameter ? on %s (row %i)', async (column, n) => {
    const value = expectedTypesRow(n)[column] as ParamValue;
    const r = await db.query(`SELECT ID FROM ${TABLE} WHERE ${column} = ?`, [value]);
    expect(r.rows.map(x => x.ID)).toEqual([n]);
  }, 30000);

  it('INSERT with parameters of all the types into a copy, read back identical', async () => {
    await db.execute(`CREATE OR REPLACE TABLE ${COPY} LIKE ${TABLE}`);
    await db.execute(`DELETE FROM ${COPY}`);   // CREATE OR REPLACE keeps the rows of a leftover copy
    const ids = [...range(1, 12), TYPES_ROWS - 1, TYPES_ROWS];
    const marks = TYPES_COLUMNS.map(() => '?').join(', ');
    for (const n of ids) {
      const row = expectedTypesRow(n) as unknown as Record<string, ParamValue>;
      await db.execute(`INSERT INTO ${COPY} VALUES (${marks})`, TYPES_COLUMNS.map(c => row[c]));
    }
    const r = await db.query(`SELECT * FROM ${COPY} ORDER BY ID`);
    expect(typesRowDifferences(r.rows, ids)).toEqual([]);
  }, 60000);
});
