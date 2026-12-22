/**
 * Load test of the pool — REAL connection, active only with
 * IBM_STRESS=1. Meant for a quiet system, not a busy one: run it on its
 * own (`npm test -- stress`).
 *
 * N users in parallel share a pool of M sessions for a few minutes; each
 * round takes a session, does a random operation and releases it:
 *   - query on the catalog (QSYS2.SYSTABLES, with and without parameter),
 *   - CL command (CHKOBJ on QSYS/QCMDEXC),
 *   - keyed data queue: write + read with the key of the user,
 *   - IFS: writeFile + readFile + comparison.
 * It measures errors, times per type of operation, memory of the Node
 * process over time, and the QZDASOINIT / QZRCSRVS jobs of the user
 * before and after: with the pool closed no new ones must remain.
 *
 * Variables (default in brackets):
 *   IBM_STRESS_SESSIONS (8)    sessions of the pool
 *   IBM_STRESS_WORKERS  (24)   users in parallel
 *   IBM_STRESS_MINUTES  (5)    duration
 *   IBM_STRESS_PAUSE_MS (20)   pause between two rounds of each user
 *   IBM_STRESS_LIB      (NT400) library of the data queue NT4STQ
 * Objects created and deleted: <lib>/NT4STQ, folder /tmp/nt4stress.
 */
import { IBMiConnectionPool } from '../../src/pool/connection-pool';
import { StaticCredentialVault } from '../../src/pool/credential-vault';
import { IBMiSession } from '../../src/session/ibmi-session';
import { testLib } from './support/battery';

const host     = process.env.IBM_HOST;
const user     = process.env.IBM_USER;
const password = process.env.IBM_PASSWORD;
const enabled  = Boolean(host && user && password && process.env.IBM_STRESS === '1');

const num = (name: string, def: number): number => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : def;
};
const SESSIONS = num('IBM_STRESS_SESSIONS', 8);
const WORKERS  = num('IBM_STRESS_WORKERS', 24);
const MINUTES  = num('IBM_STRESS_MINUTES', 5);
const PAUSE_MS = num('IBM_STRESS_PAUSE_MS', 20);
const LIB      = (process.env.IBM_STRESS_LIB || testLib()).toUpperCase();
const DQ       = 'NT4STQ';
const DIR      = '/tmp/nt4stress';

type Op = 'query' | 'queryParam' | 'command' | 'dataQueue' | 'ifs';
const OPS: Op[] = ['query', 'queryParam', 'command', 'dataQueue', 'ifs'];

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));
const mb = (bytes: number): string => (bytes / 1048576).toFixed(1);

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
}

/** Database and commands jobs working for the user. */
async function userJobs(observer: IBMiSession): Promise<string[]> {
  const db = await observer.database();
  const r = await db.query(
    'SELECT JOB_NAME FROM TABLE(QSYS2.ACTIVE_JOB_INFO()) X ' +
    `WHERE AUTHORIZATION_NAME = '${user!.toUpperCase().replace(/'/g, "''")}' ` +
    "AND (JOB_NAME LIKE '%/QZDASOINIT' OR JOB_NAME LIKE '%/QZRCSRVS')");
  return r.rows.map(row => String(row.JOB_NAME).trim()).sort();
}

async function runOp(s: IBMiSession, op: Op, worker: number, i: number): Promise<void> {
  switch (op) {
    case 'query': {
      const db = await s.database();
      const r = await db.query('SELECT TABLE_SCHEMA, TABLE_NAME, TABLE_TYPE FROM QSYS2.SYSTABLES FETCH FIRST 100 ROWS ONLY');
      if (r.rows.length === 0) throw new Error('query: no rows');
      return;
    }
    case 'queryParam': {
      const db = await s.database();
      const r = await db.query('SELECT COUNT(*) AS N FROM QSYS2.SYSTABLES WHERE TABLE_SCHEMA = ?', ['QSYS2']);
      if (!(Number(r.rows[0].N) > 0)) throw new Error('queryParam: conteggio a zero');
      return;
    }
    case 'command': {
      const cmd = await s.commands();
      const r = await cmd.runCommand('CHKOBJ OBJ(QSYS/QCMDEXC) OBJTYPE(*PGM)');
      if (!r.success) throw new Error(`command: ${r.messages.map(m => m.id).join(',')}`);
      return;
    }
    case 'dataQueue': {
      const dq = await s.dataQueue(LIB, DQ);
      const key = `W${String(worker).padStart(4, '0')}`;
      const text = `user ${worker} round ${i}`;
      await dq.write(text, key);
      const entry = await dq.read({ key });
      // write() of a string encodes it in the CCSID of the server: read it back with getString().
      const back = entry ? entry.getString().trimEnd() : null;
      if (back !== text) {
        throw new Error(`dataQueue: expected entry "${text}", read ${back === null ? 'none' : `"${back}"`}`);
      }
      return;
    }
    case 'ifs': {
      const ifs = await s.ifs();
      const path = `${DIR}/w${worker}.txt`;
      const data = Buffer.from(`user ${worker} round ${i} ${'x'.repeat(2000)}`);
      await ifs.writeFile(path, data);
      const back = await ifs.readFile(path);
      if (!back.equals(data)) throw new Error(`ifs: different content (${back.length} bytes instead of ${data.length})`);
      return;
    }
  }
}

(enabled ? describe : describe.skip)('pool load test', () => {
  let observer: IBMiSession;

  beforeAll(async () => {
    observer = await IBMiSession.open({ host: host!, user: user!, password: password! });
    const dq = await observer.dataQueue(LIB, DQ);
    await dq.delete().catch(() => { /* it was not there */ });
    await dq.create({ maxEntryLength: 200, keyLength: 5, description: 'nt400: load test' });
    const ifs = await observer.ifs();
    if (!(await ifs.exists(DIR))) await ifs.mkdir(DIR);
  }, 60000);

  afterAll(async () => {
    if (!observer) return;
    try {
      const ifs = await observer.ifs();
      for (let w = 0; w < WORKERS; w++) await ifs.deleteFile(`${DIR}/w${w}.txt`).catch(() => { /* */ });
      await ifs.rmdir(DIR).catch(() => { /* */ });
      await (await observer.dataQueue(LIB, DQ)).delete().catch(() => { /* */ });
    } finally {
      observer.close();
    }
  }, 120000);

  it(`${WORKERS} users, pool of ${SESSIONS} sessions, ${MINUTES} minutes`, async () => {
    const jobsBefore = await userJobs(observer);
    console.log(`QZDASOINIT/QZRCSRVS jobs of the user before: ${jobsBefore.length} (those of the observer)`);

    const vault = new StaticCredentialVault({ host: host!, user: user!, password: password! });
    const pool = new IBMiConnectionPool({
      host: host!, user: user!, vault,
      properties: { maxConnections: SESSIONS, acquireTimeoutMs: 120_000, acquireWarningThresholdMs: 30_000 },
    });

    const times: Record<Op, number[]> = { query: [], queryParam: [], command: [], dataQueue: [], ifs: [] };
    const acquireTimes: number[] = [];
    // Errors grouped by type (digits removed from the message), with the first example.
    const errors = new Map<string, { count: number; example: string }>();
    const addError = (msg: string): void => {
      const kind = msg.replace(/d+/g, "#");
      const e = errors.get(kind);
      if (e) e.count++; else errors.set(kind, { count: 1, example: msg });
    };
    const memory: string[] = [];
    let maxTotal = 0;
    const t0 = Date.now();
    const end = t0 + MINUTES * 60_000;

    const sampler = setInterval(() => {
      const m = process.memoryUsage();
      const st = pool.stats;
      maxTotal = Math.max(maxTotal, st.total);
      memory.push(`${String(Math.round((Date.now() - t0) / 1000)).padStart(5)} s  heap ${mb(m.heapUsed).padStart(6)} MB  rss ${mb(m.rss).padStart(6)} MB  ` +
        `pool ${st.total} (in use ${st.inUse}, idle ${st.idle}, waiting ${st.waiting})`);
    }, 15_000);

    try {
      await Promise.all(Array.from({ length: WORKERS }, async (_, worker) => {
        let i = 0;
        while (Date.now() < end) {
          const op = OPS[Math.floor(Math.random() * OPS.length)];
          const a0 = Date.now();
          let s: IBMiSession;
          try {
            s = await pool.acquire();
          } catch (err) {
            addError(`acquire: ${(err as Error).message}`);
            continue;
          }
          acquireTimes.push(Date.now() - a0);
          maxTotal = Math.max(maxTotal, pool.stats.total);
          const o0 = Date.now();
          try {
            await runOp(s, op, worker, i++);
            times[op].push(Date.now() - o0);
          } catch (err) {
            addError(`${op}: ${(err as Error).message}`);
          } finally {
            await pool.release(s);
          }
          if (PAUSE_MS > 0) await sleep(PAUSE_MS);
        }
      }));
    } finally {
      clearInterval(sampler);
      await pool.close();
      vault.destroy();
    }

    await sleep(5000);
    const jobsAfter = await userJobs(observer);
    const leaked = jobsAfter.filter(j => !jobsBefore.includes(j));

    const elapsed = (Date.now() - t0) / 1000;
    const total = OPS.reduce((n, op) => n + times[op].length, 0);
    const lines = [
      `duration ${elapsed.toFixed(0)} s, successful operations ${total} (${(total / elapsed).toFixed(1)}/s), errors ${[...errors.values()].reduce((a, e) => a + e.count, 0)}`,
      `maximum sessions open: ${maxTotal} of ${SESSIONS}`,
      'times in ms (p50 / p95 / max):',
      ...(['acquire', ...OPS] as const).map(op => {
        const arr = [...(op === 'acquire' ? acquireTimes : times[op])].sort((a, b) => a - b);
        return `  ${op.padEnd(11)} n ${String(arr.length).padStart(6)}  ${percentile(arr, 0.5)} / ${percentile(arr, 0.95)} / ${arr[arr.length - 1] ?? 0}`;
      }),
      'memory and pool every 15 s:',
      ...memory.map(l => `  ${l}`),
      `QZDASOINIT/QZRCSRVS jobs of the user after closing the pool: ${jobsAfter.length}, new ones left: ${leaked.length}`,
      ...leaked.map(j => `  ${j}`),
      ...(errors.size > 0 ? ['errors:', ...[...errors.values()].map(e => `  ${e.count} × ${e.example}`)] : []),
    ];
    console.log(lines.join('\n'));

    expect([...errors.values()].map(e => `${e.count} × ${e.example}`)).toEqual([]);
    expect(maxTotal).toBeLessThanOrEqual(SESSIONS);
    expect(leaked).toEqual([]);
  }, MINUTES * 60_000 + 180_000);
});
