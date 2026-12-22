/**
 * Functional test of LOB/CLOB reading — REAL connection.
 *
 * Reads the table NT4LOB of the test library, created by the globalSetup
 * with three fixed rows (support/lob-tables.ts): small CLOB and BLOB, CLOB
 * and BLOB of 70000 characters / bytes, NULL CLOB and BLOB. The expected
 * values come from the same function that wrote them: exact comparisons.
 */
import { IBMiDatabase } from '../../src/database/db-connection';
import { signonConnect } from '../../src/connection/socket';
import { testLib } from './support/battery';
import {
  LOB_LARGE_ID, LOB_LARGE_LENGTH, LOB_NULL_ID, LOB_SMALL_ID, LOB_TABLE, lobRows,
} from './support/lob-tables';

const host     = process.env.IBM_HOST;
const user     = process.env.IBM_USER;
const password = process.env.IBM_PASSWORD;
const haveCredentials = host && user && password;

(haveCredentials ? describe : describe.skip)('LOB/CLOB — lettura', () => {

  let db: IBMiDatabase;
  const table = `${testLib()}.${LOB_TABLE}`;
  const expected = lobRows();
  const byId = (id: number) => expected.find(r => r.ID === id)!;

  beforeAll(async () => {
    const signon = await signonConnect({ host: host!, user: user!, password: password! });
    db = await IBMiDatabase.open({
      host:         host!,
      user:         user!,
      profileToken: signon.profileToken,
      serverCCSID:  signon.signonInfo.serverCCSID,
      // Required for LOBs: with the original format the PREPARE fails with -101.
      extendedFormats: true,
    });
  }, 30000);

  afterAll(() => {
    if (db?.isConnected()) db.close();
  });

  const rowSQL = `SELECT ID, NOTE, DOC FROM ${table} WHERE ID = ?`;

  it('the row carries a reference (LobLocator), never the real value', async () => {
    const cur = await db.cursor(rowSQL, [LOB_SMALL_ID]);
    const row = await cur.fetch();
    await cur.close();

    expect(row).not.toBeNull();
    expect(row!.NOTE).toMatchObject({ isLobLocator: true });
    expect(row!.DOC).toMatchObject({ isLobLocator: true });
  }, 30000);

  it('two LOB columns in the same row have distinct lobIndex (1 and 2)', async () => {
    const cur = await db.cursor(rowSQL, [LOB_SMALL_ID]);
    const row = await cur.fetch();
    await cur.close();

    expect((row!.NOTE as any).lobIndex).toBe(1);
    expect((row!.DOC as any).lobIndex).toBe(2);
  }, 30000);

  it('readLob() on small CLOB and BLOB returns the exact values', async () => {
    const cur = await db.cursor(rowSQL, [LOB_SMALL_ID]);
    const row = await cur.fetch();
    const text = await cur.readLob(row!.NOTE as any);
    const bin   = await cur.readLob(row!.DOC as any);
    await cur.close();

    expect(text).toBe(byId(LOB_SMALL_ID).NOTE);
    expect(Buffer.isBuffer(bin)).toBe(true);
    expect((bin as Buffer).equals(byId(LOB_SMALL_ID).DOC!)).toBe(true);
  }, 30000);

  it(`readLob() on values of ${LOB_LARGE_LENGTH} characters / bytes returns everything, identical`, async () => {
    const cur = await db.cursor(rowSQL, [LOB_LARGE_ID]);
    const row = await cur.fetch();
    expect(row).not.toBeNull();
    const text = await cur.readLob(row!.NOTE as any) as string;
    const bin   = await cur.readLob(row!.DOC as any) as Buffer;
    await cur.close();

    expect(text.length).toBe(LOB_LARGE_LENGTH);
    expect(text).toBe(byId(LOB_LARGE_ID).NOTE);
    expect(bin.length).toBe(LOB_LARGE_LENGTH);
    expect(bin.equals(byId(LOB_LARGE_ID).DOC!)).toBe(true);
  }, 60000);

  it('a row with NULL LOBs: the reference is null, not a LobLocator', async () => {
    const cur = await db.cursor(rowSQL, [LOB_NULL_ID]);
    const row = await cur.fetch();
    await cur.close();

    expect(row).not.toBeNull();
    expect(row!.NOTE).toBeNull();
    expect(row!.DOC).toBeNull();
  }, 30000);

  it('all the rows in a cursor: each LOB read after the fetch of its row', async () => {
    const cur = await db.cursor(`SELECT ID, NOTE, DOC FROM ${table} ORDER BY ID`);
    const readRows: Array<{ ID: number; NOTE: string | null; DOC: Buffer | null }> = [];
    for (let row = await cur.fetch(); row; row = await cur.fetch()) {
      readRows.push({
        ID:   Number(row.ID),
        NOTE: row.NOTE ? await cur.readLob(row.NOTE as any) as string : null,
        DOC:  row.DOC  ? await cur.readLob(row.DOC  as any) as Buffer : null,
      });
    }
    await cur.close();

    expect(readRows.map(r => r.ID)).toEqual(expected.map(r => r.ID));
    for (const r of readRows) {
      const e = byId(r.ID);
      expect(r.NOTE).toBe(e.NOTE);
      if (e.DOC === null) expect(r.DOC).toBeNull();
      else expect(r.DOC!.equals(e.DOC)).toBe(true);
    }
  }, 60000);

  it('server-side LENGTH() matches the values written', async () => {
    const res = await db.query(
      `SELECT ID, LENGTH(NOTE) AS LN, LENGTH(DOC) AS LD FROM ${table} ORDER BY ID`);
    expect(res.rows.map(r => [Number(r.ID), r.LN === null ? null : Number(r.LN), r.LD === null ? null : Number(r.LD)]))
      .toEqual(expected.map(e => [e.ID, e.NOTE?.length ?? null, e.DOC?.length ?? null]));
  }, 30000);

});
