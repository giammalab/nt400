/**
 * Functional test of the bidirectional navigation of cursors
 * (scrollable: true) — REAL connection.
 *
 * It uses the types table of the battery (NT4TIPI, 2000 rows with ID from
 * 1 to 2000, blockFactor 100) on purpose, to really cross the block
 * boundaries and not only stay inside a single block already buffered.
 */
import { IBMiDatabase } from '../../src/database/db-connection';
import { signonConnect } from '../../src/connection/socket';
import { testLib } from './support/battery';
import { TYPES_ROWS, TYPES_TABLE, expectedTypesRow } from './support/types-table';

const host     = process.env.IBM_HOST;
const user     = process.env.IBM_USER;
const password = process.env.IBM_PASSWORD;
const haveCredentials = host && user && password;

(haveCredentials ? describe : describe.skip)('Scrollable cursors', () => {

  let db: IBMiDatabase;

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

  const SQL = `SELECT ID, C_CHAR FROM ${testLib()}.${TYPES_TABLE} ORDER BY ID`;
  /** Row expected at position n (ID = n). */
  const at = (n: number) => ({ ID: n, C_CHAR: expectedTypesRow(n).C_CHAR });

  it('a normal cursor (scrollable not requested) rejects navigation', async () => {
    const cur = await db.cursor(SQL);
    expect(cur.scrollable).toBe(false);

    await expect(cur.first()).rejects.toThrow(/scrollable/i);
    await expect(cur.last()).rejects.toThrow(/scrollable/i);
    await expect(cur.previous()).rejects.toThrow(/scrollable/i);
    await expect(cur.relative(1)).rejects.toThrow(/scrollable/i);
    await expect(cur.absolute(1)).rejects.toThrow(/scrollable/i);

    await cur.close();
  }, 30000);

  it('first() and absolute(1) return the same row, the first in order', async () => {
    const cur = await db.cursor(SQL, undefined, { scrollable: true });
    expect(cur.scrollable).toBe(true);

    const viaFirst = await cur.first();
    expect(viaFirst).toEqual(at(1));

    const viaAbsolute = await cur.absolute(1);
    expect(viaAbsolute).toEqual(at(1));

    await cur.close();
  }, 30000);

  it('last() returns the last row in order, past the first block', async () => {
    const cur = await db.cursor(SQL, undefined, { scrollable: true });

    const lastRow = await cur.last();
    expect(lastRow).toEqual(at(TYPES_ROWS));

    // Comparison: reading everything with a separate forward-only cursor,
    // the last row must match.
    const plainCur = await db.cursor(SQL);
    const allRows  = await plainCur.fetchAll();
    await plainCur.close();

    expect(allRows.length).toBe(TYPES_ROWS);
    expect(allRows[allRows.length - 1]).toEqual(lastRow);

    await cur.close();
  }, 60000);

  it('absolute(1600) and relative() really cross the block boundaries', async () => {
    const cur = await db.cursor(SQL, undefined, { scrollable: true });

    expect(await cur.absolute(1600)).toEqual(at(1600));
    expect(await cur.relative(-800)).toEqual(at(800));
    expect(await cur.relative(1200)).toEqual(at(TYPES_ROWS));

    await cur.close();
  }, 30000);

  it('previous() after first() goes out of range and returns null', async () => {
    const cur = await db.cursor(SQL, undefined, { scrollable: true });

    await cur.first();
    const beforeFirst = await cur.previous();
    expect(beforeFirst).toBeNull();

    await cur.close();
  }, 30000);

  it('after a valid jump the cursor is usable again even if it was exhausted', async () => {
    const cur = await db.cursor(SQL, undefined, { scrollable: true });

    await cur.last();
    // At this point a normal forward fetch() should be exhausted
    // (we are past the last row in the forward-only sense).
    const afterLast = await cur.fetch();
    expect(afterLast).toBeNull();

    // An explicit jump must work anyway, even when exhausted.
    const backToFirst = await cur.first();
    expect(backToFirst).toEqual(at(1));

    await cur.close();
  }, 60000);

  it('scrollable + sensitive=true cursor opens without errors', async () => {
    const cur = await db.cursor(SQL, undefined, { scrollable: true, sensitive: true });
    const row = await cur.first();
    expect(row).toEqual(at(1));
    await cur.close();
  }, 30000);

});
