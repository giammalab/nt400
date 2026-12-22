/**
 * End job on disconnection — REAL connection. A session opens database
 * and commands, then it is closed in two ways: with the end job of JT400
 * (0x1FFF database, 0x1004 commands, 0x7006 signon) and with the socket
 * close only. A second session watches the jobs with
 * QSYS2.ACTIVE_JOB_INFO and prints status and user before and after.
 * No object created.
 */
import { IBMiSession } from '../../src/session/ibmi-session';
import { IBMiDatabase } from '../../src/database/db-connection';

const host     = process.env.IBM_HOST;
const user     = process.env.IBM_USER;
const password = process.env.IBM_PASSWORD;
const haveCredentials = host && user && password;

interface JobState { job: string; user: string; status: string; type: string }

/** State of the given jobs (full name `number/user/name`); the inactive ones are missing. */
async function jobStates(observer: IBMiDatabase, jobs: string[]): Promise<Map<string, JobState>> {
  const list = jobs.map(j => `'${j.replace(/'/g, "''")}'`).join(', ');
  const r = await observer.query(
    'SELECT JOB_NAME, AUTHORIZATION_NAME, JOB_STATUS, JOB_TYPE ' +
    `FROM TABLE(QSYS2.ACTIVE_JOB_INFO()) X WHERE JOB_NAME IN (${list})`);
  const out = new Map<string, JobState>();
  for (const row of r.rows) {
    const job = String(row.JOB_NAME).trim();
    out.set(job, {
      job, user: String(row.AUTHORIZATION_NAME ?? '').trim(),
      status: String(row.JOB_STATUS ?? '').trim(), type: String(row.JOB_TYPE ?? '').trim(),
    });
  }
  return out;
}

function describeStates(label: string, jobs: string[], states: Map<string, JobState>): string {
  return `${label}\n` + jobs.map(j => {
    const s = states.get(j);
    return `  ${j.padEnd(28)} ${s ? `user ${s.user.padEnd(10)} status ${s.status.padEnd(5)} type ${s.type}` : 'not active'}`;
  }).join('\n');
}

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

(haveCredentials ? describe : describe.skip)('end job on disconnection', () => {
  let observerSession: IBMiSession;
  let observer: IBMiDatabase;

  beforeAll(async () => {
    observerSession = await IBMiSession.open({ host: host!, user: user!, password: password! });
    observer = await observerSession.database();
  });

  afterAll(() => { observerSession?.close(); });

  async function run(mode: 'end job' | 'socket only'): Promise<{ jobs: string[]; after: Map<string, JobState> }> {
    const s   = await IBMiSession.open({ host: host!, user: user!, password: password! });
    const db  = await s.database();
    const cmd = await s.commands();
    const jobs = [s.signonJobName!, db.jobName, cmd.jobName];

    const before = await jobStates(observer, jobs);
    const log = [describeStates(`[${mode}] before the close`, jobs, before)];
    expect(before.get(db.jobName)?.user).toBe(user!.toUpperCase());
    expect(before.get(cmd.jobName)?.user).toBe(user!.toUpperCase());

    if (mode === 'socket only') {
      // Sockets destroyed without end job.
      (db as unknown as { socket: { destroy(): void } }).socket.destroy();
      (cmd as unknown as { _session: { socket: { destroy(): void } } })._session.socket.destroy();
    }
    s.close();

    let after = before;
    for (const ms of [500, 2000, 5000]) {
      await sleep(ms === 500 ? 500 : ms === 2000 ? 1500 : 3000);
      after = await jobStates(observer, jobs);
      log.push(describeStates(`[${mode}] ${ms} ms after the close`, jobs, after));
    }
    console.log(log.join('\n'));
    return { jobs, after };
  }

  it('with the end job: the database and commands jobs no longer work for the user', async () => {
    const { jobs, after } = await run('end job');
    for (const job of jobs.slice(1)) {
      const state = after.get(job);
      // Job ended, or prestart job back waiting under QUSER.
      expect(state === undefined || state.user !== user!.toUpperCase()).toBe(true);
    }
  }, 60000);

  it('socket close only: comparison, print only', async () => {
    await run('socket only');
  }, 60000);
});
