/**
 * Functional test of callProcedure() — REAL connection.
 *
 * The SQL procedures are created by the globalSetup in the test library
 * (support/procedures.ts) and read the types table NT4TIPI, so the
 * expected values are exact (expectedTypesRow). Qualified names: no
 * library list to set.
 *
 * Cases: IN + OUT of different types; INOUT (direction F2) also with NULL;
 * IN + result set past the first block and empty; OUT + result set
 * together; error from SIGNAL and connection still usable.
 */
import { IBMiDatabase } from '../../src/database/db-connection';
import { signonConnect } from '../../src/connection/socket';
import { testLib } from './support/battery';
import { expectedTypesRow } from './support/types-table';
import {
  PROC_ERROR, PROC_ERROR_STATE, PROC_INOUT, PROC_ROW, PROC_RS, PROC_RS_OUT,
} from './support/procedures';

const host     = process.env.IBM_HOST;
const user     = process.env.IBM_USER;
const password = process.env.IBM_PASSWORD;
const haveCredentials = host && user && password;

const LIB = testLib();
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
const rsRow = (n: number) => {
  const e = expectedTypesRow(n);
  return { ID: n, C_CHAR: e.C_CHAR, C_VARCHAR: e.C_VARCHAR };
};

(haveCredentials ? describe : describe.skip)('IBMiDatabase.callProcedure', () => {

  let db: IBMiDatabase;

  beforeAll(async () => {
    const signon = await signonConnect({ host: host!, user: user!, password: password! });
    db = await IBMiDatabase.open({
      host:         host!,
      user:         user!,
      profileToken: signon.profileToken,
      serverCCSID:  signon.signonInfo.serverCCSID,
      dateFormat:   'iso',   // dates expected in ISO, as in types-table.test.ts
      timeFormat:   'iso',
    });
  }, 30000);

  afterAll(() => {
    if (db?.isConnected()) db.close();
  });

  // ── IN + OUT ────────────────────────────────────────────────

  it.each([3, 5, 1999])(`${PROC_ROW}: 1 IN + 8 OUT with the values of row %i`, async n => {
    const result = await db.callProcedure(
      `CALL ${LIB}.${PROC_ROW}(?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [n, null, null, null, null, null, null, null, null]
    );

    expect(result.cursor).toBeUndefined();
    expect(result.sqlca?.sqlCode).toBeGreaterThanOrEqual(0);
    expect(result.paramDescriptor.map(p => p.name)).toEqual(
      ['P_ID', 'P_CHAR', 'P_VARCHAR', 'P_DEC', 'P_NUM', 'P_INT', 'P_BIG', 'P_DATE', 'P_TS']);
    expect(result.paramDescriptor.map(p => p.direction)).toEqual(
      ['IN', 'OUT', 'OUT', 'OUT', 'OUT', 'OUT', 'OUT', 'OUT', 'OUT']);

    const e = expectedTypesRow(n);
    expect(result.params).toMatchObject({
      P_CHAR: e.C_CHAR, P_VARCHAR: e.C_VARCHAR, P_DEC: e.C_DEC, P_NUM: e.C_NUM,
      P_INT: e.C_INT, P_BIG: e.C_BIG, P_DATE: e.C_DATE, P_TS: e.C_TS,
    });
  }, 30000);

  // ── INOUT ───────────────────────────────────────────────────

  it(`${PROC_INOUT}: 3 INOUT, values transformed by the procedure`, async () => {
    const result = await db.callProcedure(`CALL ${LIB}.${PROC_INOUT}(?, ?, ?)`, [21, 'ciao ', -10.5]);

    expect(result.cursor).toBeUndefined();
    expect(result.paramDescriptor.map(p => p.direction)).toEqual(['INOUT', 'INOUT', 'INOUT']);
    expect(result.params).toEqual({ P_N: 42, P_S: 'ciao !', P_D: -9.5 });
  }, 30000);

  it(`${PROC_INOUT}: INOUT NULL resta NULL`, async () => {
    const result = await db.callProcedure(`CALL ${LIB}.${PROC_INOUT}(?, ?, ?)`, [null, null, null]);
    expect(result.params).toEqual({ P_N: null, P_S: null, P_D: null });
  }, 30000);

  // ── Result set ──────────────────────────────────────────────

  it(`${PROC_RS}: result set of 250 rows (past the first block), exact values`, async () => {
    const result = await db.callProcedure(`CALL ${LIB}.${PROC_RS}(?, ?)`, [1, 250]);

    expect(result.sqlca?.sqlCode).toBe(466);
    expect(result.cursor).toBeDefined();
    expect(result.cursor!.columns.map(c => c.name)).toEqual(['ID', 'C_CHAR', 'C_VARCHAR']);

    const rows = await result.cursor!.fetchAll();
    await result.cursor!.close();
    expect(rows).toEqual(range(1, 250).map(rsRow));
  }, 60000);

  it(`${PROC_RS}: empty result set, then the connection still answers`, async () => {
    const result = await db.callProcedure(`CALL ${LIB}.${PROC_RS}(?, ?)`, [100000, 100010]);
    const rows   = await result.cursor?.fetchAll() ?? [];
    if (result.cursor) await result.cursor.close();
    expect(rows).toEqual([]);

    const again = await db.callProcedure(`CALL ${LIB}.${PROC_RS}(?, ?)`, [7, 8]);
    const rows2 = await again.cursor!.fetchAll();
    await again.cursor!.close();
    expect(rows2).toEqual([rsRow(7), rsRow(8)]);
  }, 30000);

  it(`${PROC_RS_OUT}: OUT and result set together`, async () => {
    const result = await db.callProcedure(`CALL ${LIB}.${PROC_RS_OUT}(?, ?, ?)`, [101, 350, null]);

    expect(result.sqlca?.sqlCode).toBe(466);
    expect(result.paramDescriptor.map(p => p.direction)).toEqual(['IN', 'IN', 'OUT']);
    expect(result.params).toMatchObject({ P_COUNT: 250 });

    const rows = await result.cursor!.fetchAll();
    await result.cursor!.close();
    expect(rows).toEqual(range(101, 350).map(rsRow));
  }, 60000);

  // ── Error from the procedure ────────────────────────────────

  it(`${PROC_ERROR}: SIGNAL SQLSTATE ${PROC_ERROR_STATE} becomes an error, the connection stays usable`, async () => {
    const ok = await db.callProcedure(`CALL ${LIB}.${PROC_ERROR}(?)`, [0]);
    expect(ok.sqlca?.sqlCode).toBeGreaterThanOrEqual(0);

    await expect(db.callProcedure(`CALL ${LIB}.${PROC_ERROR}(?)`, [1]))
      .rejects.toThrow(new RegExp(`sqlState=${PROC_ERROR_STATE}`));

    const after = await db.callProcedure(`CALL ${LIB}.${PROC_ROW}(?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [42, null, null, null, null, null, null, null, null]);
    expect(after.params.P_CHAR).toBe(expectedTypesRow(42).C_CHAR);
  }, 30000);

});
