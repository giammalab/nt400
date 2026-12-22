/**
 * Functional test of LOB WRITING and execute() with real parameters —
 * REAL connection. Flow as JT400: PREPARE (0x3812=1) → CHANGE_DESCRIPTOR →
 * LOB_WRITE for each LOB → EXECUTE with the handles of the locators.
 *
 * It writes to the table NT4LOBW of the test library (identity ID, NOTE
 * CLOB, DOC BLOB), created empty by the globalSetup and deleted at the end
 * of the run (support/lob-tables.ts); lob-read.test.ts has its own table.
 */
import { IBMiDatabase } from '../../src/database/db-connection';
import { signonConnect } from '../../src/connection/socket';
import { testLib } from './support/battery';
import { LOB_WRITE_TABLE } from './support/lob-tables';

const host     = process.env.IBM_HOST;
const user     = process.env.IBM_USER;
const password = process.env.IBM_PASSWORD;
const haveCredentials = host && user && password;

(haveCredentials ? describe : describe.skip)('LOB/CLOB — writing and execute() with real parameters', () => {

  let db: IBMiDatabase;
  const table = `${testLib()}.${LOB_WRITE_TABLE}`;

  beforeAll(async () => {
    const signon = await signonConnect({ host: host!, user: user!, password: password! });
    db = await IBMiDatabase.open({
      host:         host!,
      user:         user!,
      profileToken: signon.profileToken,
      serverCCSID:  signon.signonInfo.serverCCSID,
    });
  }, 30000);

  afterAll(() => {
    if (db?.isConnected()) db.close();
  });

  /** CLOB and BLOB of the large case (100KB), the same at every call. */
  function largeValues(): { text: string; bin: Buffer } {
    let text = 'nt400: ';
    while (text.length < 100_000) text += 'Città, perché è già più su: àèéìòù @#§£. ';
    const bin = Buffer.alloc(100_000);
    for (let i = 0; i < bin.length; i++) bin[i] = (i * 7) % 256;
    return { text, bin };
  }

  /** Reads back NOTE and DOC of the row with the highest ID inserted. */
  async function lastRow(): Promise<{ id: number; note: string | null; doc: Buffer | null }> {
    const cur = await db.cursor(
      `SELECT ID, NOTE, DOC FROM ${table} ORDER BY ID DESC FETCH FIRST 1 ROWS ONLY`
    );
    const row = await cur.fetch();
    expect(row).not.toBeNull();
    const note = row!.NOTE ? await cur.readLob(row!.NOTE as any) as string : null;
    const doc  = row!.DOC  ? await cur.readLob(row!.DOC  as any) as Buffer : null;
    await cur.close();
    return { id: Number(row!.ID), note, doc };
  }

  it('INSERT of small CLOB and BLOB, read back identical', async () => {
    const res = await db.execute(
      `INSERT INTO ${table} (NOTE, DOC) VALUES (?, ?)`,
      ['nt400: small write.', Buffer.from('NT400-01', 'ascii')]
    );
    expect(res.rowCount).toBe(1);

    const r = await lastRow();
    expect(r.note).toBe('nt400: small write.');
    expect(r.doc!.toString('ascii')).toBe('NT400-01');
  }, 30000);

  it('INSERT of large LOBs (100KB) with national characters, read back identical', async () => {
    const { text, bin } = largeValues();

    const res = await db.execute(`INSERT INTO ${table} (NOTE, DOC) VALUES (?, ?)`, [text, bin]);
    expect(res.rowCount).toBe(1);

    const r = await lastRow();
    expect(r.note!.length).toBe(text.length);
    expect(r.note).toBe(text);
    expect(r.doc!.equals(bin)).toBe(true);
  }, 60000);

  it('INSERT with NULL LOBs', async () => {
    const res = await db.execute(`INSERT INTO ${table} (NOTE, DOC) VALUES (?, ?)`, [null, null]);
    expect(res.rowCount).toBe(1);

    const r = await lastRow();
    expect(r.note).toBeNull();
    expect(r.doc).toBeNull();
  }, 30000);

  it('UPDATE with a LOB and an INTEGER', async () => {
    const { id } = await lastRow();
    const res = await db.execute(`UPDATE ${table} SET NOTE = ? WHERE ID = ?`, ['nt400: updated.', id]);
    expect(res.rowCount).toBe(1);

    const r = await lastRow();
    expect(r.note).toBe('nt400: updated.');
  }, 30000);

  it('final content of the table: only the rows written here, with the expected lengths', async () => {
    const res = await db.query(`SELECT LENGTH(NOTE) AS LN, LENGTH(DOC) AS LD FROM ${table} ORDER BY ID`);
    const len = (v: unknown) => v === null ? null : Number(v);
    const { text, bin } = largeValues();
    expect(res.rows.map(x => [len(x.LN), len(x.LD)])).toEqual([
      ['nt400: small write.'.length, 'NT400-01'.length],
      [text.length, bin.length],
      ['nt400: updated.'.length, null],
    ]);
  }, 30000);

  it('SMALLINT/BIGINT/VARCHAR/TIME/TIMESTAMP/DOUBLE/REAL parameters (round trip)', async () => {
    const cur = await db.cursor(
      'SELECT CAST(? AS SMALLINT) AS S, CAST(? AS BIGINT) AS B, CAST(? AS VARCHAR(20)) AS V, ' +
      'CAST(? AS TIME) AS T, CAST(? AS TIMESTAMP) AS TS, CAST(? AS DOUBLE) AS D, CAST(? AS REAL) AS R ' +
      'FROM SYSIBM.SYSDUMMY1',
      [-1234, 9876543210123n, 'Varchar più così', '13:45:30', '2026-11-11 13:45:30.123456', 3.14159265358979, 2.5]
    );
    const row = await cur.fetch();
    await cur.close();
    expect(row).not.toBeNull();
    expect(Number(row!.S)).toBe(-1234);
    expect(String(row!.B)).toBe('9876543210123');
    expect(String(row!.V).trim()).toBe('Varchar più così');
    expect(String(row!.T)).toMatch(/13.45.30/);
    expect(String(row!.TS)).toContain('2026-11-11');
    expect(String(row!.TS)).toContain('123456');
    expect(Number(row!.D)).toBeCloseTo(3.14159265358979, 12);
    expect(Number(row!.R)).toBeCloseTo(2.5, 5);
  }, 30000);
});
