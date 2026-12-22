/**
 * Physical and logical file from DDS (support/dds-file.ts), created by
 * the globalSetup with CRTPF / CRTLF from the sources in the test library,
 * with the same layout and the same rows as the types table NT4TIPI. The
 * physical file must be indistinguishable from the SQL table for whoever
 * reads it with nt400 (descriptors and values); the logical file shows
 * only the rows of its selection.
 */
import { IBMiDatabase } from '../../src/database/db-connection';
import { signonConnect } from '../../src/connection/socket';
import { ParamValue } from '../../src/database/db-types';
import { haveCredentials, testLib } from './support/battery';
import {
  TYPES_COLUMNS, TYPES_ROWS, TYPES_TABLE, expectedTypesRow, typesRowDifferences,
} from './support/types-table';
import { DDS_LF, DDS_PF, ddsLogicalSelects } from './support/dds-file';

const LIB = testLib();
const PF  = `${LIB}.${DDS_PF}`;
const LF  = `${LIB}.${DDS_LF}`;

const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

(haveCredentials() ? describe : describe.skip)(`Files from DDS ${DDS_PF} / ${DDS_LF}`, () => {

  let db: IBMiDatabase;
  const extraId = TYPES_ROWS + 1;   // row written with the parameters and then removed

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
      await db.execute(`DELETE FROM ${PF} WHERE ID = ?`, [extraId]).catch(() => undefined);
      db.close();
    }
  }, 30000);

  it('the catalog sees them as physical (P) and logical (L) file, the types table as a table (T)', async () => {
    const r = await db.query(
      'SELECT TABLE_NAME, TABLE_TYPE FROM QSYS2.SYSTABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME IN (?, ?, ?) ORDER BY TABLE_NAME',
      [LIB, DDS_LF, DDS_PF, TYPES_TABLE]);
    expect(r.rows.map(x => [String(x.TABLE_NAME).trim(), String(x.TABLE_TYPE).trim()]))
      .toEqual([[DDS_PF, 'P'], [DDS_LF, 'L'], [TYPES_TABLE, 'T']]);   // NT4DDSF < NT4DDSL < NT4TIPI
  }, 30000);

  it('column descriptors equal to those of the SQL table (name, type, length, scale, NULL)', async () => {
    const describeColumns = async (table: string) => {
      const cur = await db.cursor(`SELECT * FROM ${table} WHERE ID = ?`, [1]);
      const cols = cur.columns.map(c => ({
        name: c.name, sqlType: c.sqlType, length: c.length, scale: c.scale, nullable: c.nullable,
      }));
      await cur.close();
      return cols;
    };
    const pf  = await describeColumns(PF);
    const sql = await describeColumns(`${LIB}.${TYPES_TABLE}`);
    expect(pf.map(c => c.name)).toEqual([...TYPES_COLUMNS]);
    expect(pf).toEqual(sql);
  }, 30000);

  it(`all the ${TYPES_ROWS} rows of the physical file, exact values`, async () => {
    const r = await db.query(`SELECT * FROM ${PF} ORDER BY ID`);
    expect(typesRowDifferences(r.rows, range(1, TYPES_ROWS))).toEqual([]);
  }, 120000);

  it('cursor with a parameter on the physical file (RPB flow), exact values', async () => {
    const cur  = await db.cursor(`SELECT * FROM ${PF} WHERE ID > ? ORDER BY ID`, [1500]);
    const rows = await cur.fetchAll();
    await cur.close();
    expect(typesRowDifferences(rows, range(1501, TYPES_ROWS))).toEqual([]);
  }, 60000);

  it('the logical file returns only the rows of its selection (C_SMALL > 0), exact values', async () => {
    const ids = range(1, TYPES_ROWS).filter(n => ddsLogicalSelects(expectedTypesRow(n)));
    expect(ids.length).toBeGreaterThan(0);
    expect(ids.length).toBeLessThan(TYPES_ROWS);
    const r = await db.query(`SELECT * FROM ${LF} ORDER BY ID`);
    expect(typesRowDifferences(r.rows, ids)).toEqual([]);
  }, 120000);

  it('INSERT with parameters of all the types into the physical file: read back identical, seen by the logical file', async () => {
    const row   = expectedTypesRow(extraId) as unknown as Record<string, ParamValue>;
    const marks = TYPES_COLUMNS.map(() => '?').join(', ');
    const res = await db.execute(`INSERT INTO ${PF} VALUES (${marks})`, TYPES_COLUMNS.map(c => row[c]));
    expect(res.rowCount).toBe(1);

    const fromPf = await db.query(`SELECT * FROM ${PF} WHERE ID = ?`, [extraId]);
    expect(typesRowDifferences(fromPf.rows, [extraId])).toEqual([]);

    const inLf = ddsLogicalSelects(expectedTypesRow(extraId));
    const fromLf = await db.query(`SELECT ID FROM ${LF} WHERE ID = ?`, [extraId]);
    expect(fromLf.rows.map(x => x.ID)).toEqual(inLf ? [extraId] : []);

    const del = await db.execute(`DELETE FROM ${PF} WHERE ID = ?`, [extraId]);
    expect(del.rowCount).toBe(1);
  }, 30000);
});
