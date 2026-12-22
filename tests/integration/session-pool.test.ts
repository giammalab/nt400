/**
 * Multi-service session — REAL connection. A single session taken from
 * the pool uses database, commands, programs, data queues and IFS; the
 * jobs of the services start at first use and are reused by the next
 * loan. Test objects: data queue <lib>/NT4SDQ, folder /tmp/nt4sess,
 * output queue <lib>/NT4SSQ and printer file <lib>/NT4SSF, created and
 * deleted by the test.
 */
import { IBMiConnectionPool } from '../../src/pool/connection-pool';
import { StaticCredentialVault } from '../../src/pool/credential-vault';
import { IBMiSession } from '../../src/session/ibmi-session';
import { ProgramParameter } from '../../src/program/parameter';
import { EbcdicConverter } from '../../src/signon/ebcdic';
import { testLib } from './support/battery';

const host     = process.env.IBM_HOST;
const user     = process.env.IBM_USER;
const password = process.env.IBM_PASSWORD;
const haveCredentials = host && user && password;

const LIB = testLib();
const DQ  = 'NT4SDQ';
const DIR = '/tmp/nt4sess';

/** PACKED(15,5), like the second parameter of QCMDEXC. */
function packed15_5(value: number): Buffer {
  const d = value.toFixed(5).replace('.', '').padStart(15, '0');
  const b = Buffer.alloc(8);
  for (let i = 0; i < 7; i++) b[i] = (Number(d[i * 2]) << 4) | Number(d[i * 2 + 1]);
  b[7] = (Number(d[14]) << 4) | 0x0F;
  return b;
}

/** true if the data area QTEMP/NT4SESS exists in the commands job of the session. */
async function areaInQtemp(s: IBMiSession): Promise<boolean> {
  const cmd = await s.commands();
  return (await cmd.runCommand('CHKOBJ OBJ(QTEMP/NT4SESS) OBJTYPE(*DTAARA)')).success;
}

(haveCredentials ? describe : describe.skip)('IBMiSession from the pool', () => {

  let vault: StaticCredentialVault;

  beforeAll(() => {
    vault = new StaticCredentialVault({ host: host!, user: user!, password: password! });
  });

  afterAll(() => { vault.destroy(); });

  it('one session: SQL, command, program, data queue and IFS without asking for other connections', async () => {
    const pool = new IBMiConnectionPool({ host: host!, user: user!, vault });
    try {
      await pool.withConnection(async (s) => {
        expect(s.openServices).toEqual([]);                 // no job until it is needed

        const db = await s.database();
        const r  = await db.query('SELECT CUSNUM FROM QIWS.QCUSTCDT FETCH FIRST 1 ROWS ONLY');
        expect(r.rows).toHaveLength(1);
        expect(s.openServices).toEqual(['database']);

        const cmd = await s.commands();
        const c   = await cmd.runCommand('CRTDTAARA DTAARA(QTEMP/NT4SESS) TYPE(*CHAR) LEN(10)');
        expect(c.success).toBe(true);

        // Program in the same job as the command: QCMDEXC sees the data area in QTEMP.
        const text = 'CHKOBJ OBJ(QTEMP/NT4SESS) OBJTYPE(*DTAARA)';
        const len   = packed15_5(text.length);
        const pgm = await cmd.callProgram('QSYS', 'QCMDEXC', [
          ProgramParameter.input(EbcdicConverter.stringToEbcdic(text)), ProgramParameter.input(len),
        ]);
        expect(pgm.rc).toBe(0);

        const dq = await s.dataQueue(LIB, DQ);
        await dq.delete().catch(() => undefined);
        await dq.create({ maxEntryLength: 50 });
        await dq.write('from the session');
        expect((await dq.read())!.getString()).toBe('from the session');
        await dq.delete();

        const ifs = await s.ifs();
        if (await ifs.exists(DIR)) {
          for (const v of await ifs.list(DIR)) await ifs.deleteFile(`${DIR}/${v.name}`);
          await ifs.rmdir(DIR);
        }
        await ifs.mkdir(DIR);
        await ifs.writeFile(`${DIR}/a.txt`, Buffer.from('hello', 'utf8'));
        expect((await ifs.readFile(`${DIR}/a.txt`)).toString('utf8')).toBe('hello');
        await ifs.deleteFile(`${DIR}/a.txt`);
        await ifs.rmdir(DIR);

        expect(s.openServices).toEqual(['database', 'commands', 'dataQueue', 'ifs']);
        console.log(`  job: signon ${s.signonJobName}, database ${db.jobName}, commands ${cmd.jobName}, ` +
          `data queue ${(await s.dataQueues()).jobName}, IFS ${ifs.jobName}`);
        expect(db.jobName).toMatch(/^\d{6}\/\S+\/QZDASOINIT$/);
        expect(s.signonJobName).toMatch(/^\d{6}\/\S+\/QZSOSIGN$/);
      });
      expect(pool.stats).toMatchObject({ total: 1, idle: 1, inUse: 0 });
    } finally {
      await pool.close();
    }
  }, 60000);

  it('default: at the next loan the session still has the same jobs (QTEMP included)', async () => {
    const pool = new IBMiConnectionPool({ host: host!, user: user!, vault });
    try {
      const s1   = await pool.acquire();
      const cmd1 = await s1.commands();
      const job1 = cmd1.jobName;
      expect((await cmd1.runCommand('CRTDTAARA DTAARA(QTEMP/NT4SESS) TYPE(*CHAR) LEN(10)')).success).toBe(true);
      await (await s1.ifs()).exists('/tmp');
      await pool.release(s1);

      const s2 = await pool.acquire();
      expect(s2).toBe(s1);
      expect(s2.openServices).toEqual(['commands', 'ifs']);
      expect((await s2.commands()).jobName).toBe(job1);
      expect(await areaInQtemp(s2)).toBe(true);             // the state of the job passed to the new user
      await pool.release(s2);
    } finally {
      await pool.close();
    }
  }, 60000);

  it('keepCommandJobOnRelease: false → new commands job and clean QTEMP at every loan', async () => {
    const pool = new IBMiConnectionPool({
      host: host!, user: user!, vault, properties: { keepCommandJobOnRelease: false },
    });
    try {
      const s1   = await pool.acquire();
      const cmd1 = await s1.commands();
      const job1 = cmd1.jobName;
      expect((await cmd1.runCommand('CRTDTAARA DTAARA(QTEMP/NT4SESS) TYPE(*CHAR) LEN(10)')).success).toBe(true);
      const ifs1 = await s1.ifs();
      await pool.release(s1);

      const s2 = await pool.acquire();
      expect(s2).toBe(s1);
      expect(s2.openServices).toEqual(['ifs']);             // IFS stays, commands closed
      expect((await s2.commands()).jobName).not.toBe(job1);
      expect(await areaInQtemp(s2)).toBe(false);
      expect(await s2.ifs()).toBe(ifs1);
      await pool.release(s2);
    } finally {
      await pool.close();
    }
  }, 60000);

  it('release with a read waiting on the data queue and an open IFS file', async () => {
    const pool = new IBMiConnectionPool({ host: host!, user: user!, vault });
    try {
      const s  = await pool.acquire();
      const dq = await s.dataQueue(LIB, DQ);
      await dq.delete().catch(() => undefined);
      await dq.create({ maxEntryLength: 50 });
      const conn1 = await s.dataQueues();
      const pending = dq.read({ wait: 30 });               // does not return before the release
      pending.catch(() => undefined);

      const ifs = await s.ifs();
      await ifs.writeFile('/tmp/nt4sess.tmp', Buffer.from('x', 'utf8'));
      const file = await ifs.openFile('/tmp/nt4sess.tmp');
      expect(ifs.openFileCount).toBe(1);

      await new Promise(r => setTimeout(r, 300));
      await pool.release(s);
      await expect(pending).rejects.toThrow();             // the pending read was cut short
      expect(ifs.openFileCount).toBe(0);                    // the file was closed by the pool
      await file.close();                                   // no effect

      // The entry written now is not "stolen" by the abandoned read.
      const s2  = await pool.acquire();
      const dq2 = await s2.dataQueue(LIB, DQ);
      // New connection: the one with the pending read was closed. (The job
      // tells nothing: QZHQSSRV serves all the connections from the same job.)
      expect(conn1.isConnected()).toBe(false);
      expect(await s2.dataQueues()).not.toBe(conn1);
      await dq2.write('not lost');
      expect((await dq2.read())!.getString()).toBe('not lost');
      await dq2.delete();
      await (await s2.ifs()).deleteFile('/tmp/nt4sess.tmp');
      await pool.release(s2);
    } finally {
      await pool.close();
    }
  }, 60000);

  it('spooled file from the session: page reader left open closed at release, connection reused', async () => {
    const OUTQ = `${LIB}/NT4SSQ`, PRTF = `${LIB}/NT4SSF`;
    const pool = new IBMiConnectionPool({ host: host!, user: user!, vault });
    const s = await pool.acquire();
    const cmd = await s.commands();
    const cleanup = async (): Promise<void> => {
      await cmd.runCommand(`CLROUTQ OUTQ(${OUTQ})`);
      await cmd.runCommand(`DLTOUTQ OUTQ(${OUTQ})`);
      await cmd.runCommand(`DLTF FILE(${PRTF})`);
    };
    try {
      await cleanup();
      expect((await cmd.runCommand(`CRTOUTQ OUTQ(${OUTQ})`)).success).toBe(true);
      expect((await cmd.runCommand(`CRTPRTF FILE(${PRTF})`)).success).toBe(true);

      const sp = await s.spool();
      const line = (t: string): Buffer => Buffer.concat([EbcdicConverter.encodeString(t, 280), Buffer.from([0x15, 0x0c])]);
      const f = await sp.create(Buffer.concat([line('PAGE ONE'), line('PAGE TWO')]), { printerFile: PRTF, queue: OUTQ });
      const reader = await sp.openPages(f);
      expect(reader.pages).toBe(2);
      expect(sp.openReaderCount).toBe(1);
      expect(s.openServices).toEqual(['commands', 'spool']);
      console.log(`  job spool: ${sp.jobName}`);

      await pool.release(s);
      expect(sp.openReaderCount).toBe(0);                   // closed by the pool
      await reader.close();                                 // no effect

      const s2 = await pool.acquire();
      expect(s2).toBe(s);
      expect(await s2.spool()).toBe(sp);                    // same connection
      expect((await sp.list({ user: '*ALL', queue: OUTQ })).map(x => x.number)).toEqual([f.number]);
      await sp.delete(f);
      await pool.release(s2);
    } finally {
      const s3 = await pool.acquire();
      await (await s3.commands()).runCommand(`CLROUTQ OUTQ(${OUTQ})`);
      await (await s3.commands()).runCommand(`DLTOUTQ OUTQ(${OUTQ})`);
      await (await s3.commands()).runCommand(`DLTF FILE(${PRTF})`);
      await pool.release(s3);
      await pool.close();
    }
  }, 60000);

  it('IBMiSession.open(): standalone session without pool', async () => {
    const s = await IBMiSession.open({ host: host!, user: user!, password: password! });
    try {
      expect(s.openServices).toEqual([]);
      const db = await s.database();
      expect((await db.query('SELECT 1 AS ONE FROM SYSIBM.SYSDUMMY1')).rows).toHaveLength(1);
      expect((await (await s.commands()).runCommand('CHKOBJ OBJ(QSYS/QCMD) OBJTYPE(*PGM)')).success).toBe(true);
    } finally {
      s.close();
    }
    await expect(s.database()).rejects.toThrow(/closed/);
  }, 30000);

  it('IBMiSession.open() with a wrong password fails at once', async () => {
    if (process.env.NT400_TEST_BAD_PASSWORD !== '1') {
      // Off by default: a failed signon counts towards disabling the
      // profile (QMAXSIGN).
      return;
    }
    await expect(IBMiSession.open({ host: host!, user: user!, password: 'NT4WRONG' })).rejects.toThrow();
  }, 30000);
});
