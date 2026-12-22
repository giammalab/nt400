/**
 * DATE/TIME/TIMESTAMP formats when reading — REAL connection.
 * Options dateFormat/timeFormat (same choices as the JT400 properties
 * "date format"/"time format"): default 'job' = the CPs 0x3807/0x3809 are
 * not sent and the format of the job applies; otherwise SET_ATTRIBUTES
 * with the index of the choice (e.g. iso=5/2).
 * The actual format is declared by the server in the descriptor and
 * exposed in cursor.dateTimeFormat.
 */
import { IBMiDatabase, DBConnectionOptions } from '../../src/database/db-connection';
import { signonConnect } from '../../src/connection/socket';
import { ParamValue } from '../../src/database/db-types';

const host     = process.env.IBM_HOST;
const user     = process.env.IBM_USER;
const password = process.env.IBM_PASSWORD;
const haveCredentials = host && user && password;

const SQL =
  "SELECT DATE('2026-12-31') AS D, TIME('23.59.58') AS T, " +
  "TIMESTAMP('2026-12-31-23.59.58.123456') AS TS, " +
  'CAST(NULL AS DATE) AS DNULL FROM SYSIBM.SYSDUMMY1';

/** Digits expected for 2026-02-28 in each date format (separators excluded). */
const DIGITS_28_FEB_2026: Record<string, string> = {
  julian: '26059', mdy: '022826', dmy: '280226', ymd: '260228',
  usa: '02282026', iso: '20260228', eur: '28022026', jis: '20260228',
};

(haveCredentials ? describe : describe.skip)('DATE/TIME/TIMESTAMP — formats when reading', () => {

  async function open(
    dateFormat?: DBConnectionOptions['dateFormat'],
    timeFormat?: DBConnectionOptions['timeFormat']
  ): Promise<IBMiDatabase> {
    const signon = await signonConnect({ host: host!, user: user!, password: password! });
    return IBMiDatabase.open({
      host:         host!,
      user:         user!,
      profileToken: signon.profileToken,
      serverCCSID:  signon.signonInfo.serverCCSID,
      dateFormat,
      timeFormat,
    });
  }

  /**
   * Runs SQL and returns the row together with cursor.dateTimeFormat.
   * Without params it goes through the "simple" PREPARE (where the header
   * of the descriptor always declares the format of the job), with params
   * through the RPB flow as JT400 (correct header): in both cases
   * dateTimeFormat must report the format requested by the connection.
   */
  async function readRow(db: IBMiDatabase, sql: string = SQL, params?: ParamValue[]) {
    const cur = await db.cursor(sql, params);
    const row = await cur.fetch();
    const fmt = cur.dateTimeFormat;
    await cur.close();
    return { row: row!, fmt };
  }

  it('default (job): format of the job, declared in cursor.dateTimeFormat', async () => {
    const db = await open();
    try {
      const { row, fmt } = await readRow(db);
      console.log(`  job format: D=${row.D} T=${row.T} declared=${JSON.stringify(fmt)}`);
      expect(fmt).not.toBeNull();
      expect(fmt!.dateFormat).not.toBeNull();
      expect(fmt!.timeFormat).not.toBeNull();
      expect(String(row.D).length).toBeGreaterThanOrEqual(6);
      expect(String(row.T).length).toBe(8);
      expect(row.TS).toBe('2026-12-31-23.59.58.123456');
      expect(row.DNULL).toBeNull();
    } finally {
      db.close();
    }
  }, 30000);

  it('iso/iso: DATE yyyy-mm-dd, TIME hh.mm.ss', async () => {
    const db = await open('iso', 'iso');
    try {
      const { row, fmt } = await readRow(db);
      expect(row).toEqual({
        D: '2026-12-31', T: '23.59.58', TS: '2026-12-31-23.59.58.123456', DNULL: null,
      });
      expect(fmt).toMatchObject({ dateFormat: 'iso', timeFormat: 'iso' });
    } finally {
      db.close();
    }
  }, 30000);

  it('iso/iso with parameters (RPB flow, as JT400)', async () => {
    const db = await open('iso', 'iso');
    try {
      const { row, fmt } = await readRow(
        db,
        "SELECT DATE('2026-12-31') AS D, TIME('23.59.58') AS T, CAST(? AS INTEGER) AS N FROM SYSIBM.SYSDUMMY1",
        [7]
      );
      expect(row).toEqual({ D: '2026-12-31', T: '23.59.58', N: 7 });
      expect(fmt).toMatchObject({ dateFormat: 'iso', timeFormat: 'iso' });
    } finally {
      db.close();
    }
  }, 30000);

  it('usa/usa: DATE mm/dd/yyyy, TIME hh:mm AM/PM', async () => {
    const db = await open('usa', 'usa');
    try {
      const { row, fmt } = await readRow(db);
      expect(row.D).toBe('12/31/2026');
      expect(row.T).toBe('11:59 PM');
      expect(row.TS).toBe('2026-12-31-23.59.58.123456');
      expect(fmt).toMatchObject({ dateFormat: 'usa', timeFormat: 'usa' });
    } finally {
      db.close();
    }
  }, 30000);

  it('eur for the date only: DATE dd.mm.yyyy, TIME stays in the format of the job', async () => {
    const db = await open('eur');
    const dbJob = await open();
    try {
      const { row, fmt } = await readRow(db);
      const job = await readRow(dbJob);
      expect(row.D).toBe('31.12.2026');
      expect(fmt!.dateFormat).toBe('eur');
      expect(row.T).toBe(job.row.T);
      expect(fmt!.timeFormat).toBe(job.fmt!.timeFormat);
    } finally {
      db.close();
      dbJob.close();
    }
  }, 30000);

  it('iso: DATE/TIME parameters (string and JS Date) round trip', async () => {
    const db = await open('iso', 'iso');
    try {
      const cur = await db.cursor(
        'SELECT CAST(? AS DATE) AS D1, CAST(? AS DATE) AS D2, CAST(? AS TIME) AS T FROM SYSIBM.SYSDUMMY1',
        ['2026-02-28', new Date(2026, 11, 31, 10, 20, 30), '13:45:30']
      );
      const row = await cur.fetch();
      await cur.close();
      expect(row).toEqual({ D1: '2026-02-28', D2: '2026-12-31', T: '13.45.30' });
    } finally {
      db.close();
    }
  }, 30000);

  it('job: DATE parameter passed as yyyy-mm-dd, read back in the format of the job', async () => {
    const db = await open();
    try {
      const cur = await db.cursor(
        'SELECT CAST(? AS DATE) AS D FROM SYSIBM.SYSDUMMY1', ['2026-02-28']
      );
      const row = await cur.fetch();
      const fmt = cur.dateTimeFormat;
      await cur.close();
      console.log(`  DATE parameter in job format: D=${row!.D} declared=${fmt?.dateFormat}`);
      expect(String(row!.D).replace(/\D/g, '')).toBe(DIGITS_28_FEB_2026[fmt!.dateFormat!]);
    } finally {
      db.close();
    }
  }, 30000);
});
