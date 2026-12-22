/**
 * LONG test, opt-in: can a session idle beyond QINACTITV be reused?
 *
 * QINACTITV (e.g. 30 minutes) concerns the interactive jobs, while the
 * host server jobs are batch: the test shows whether the system also
 * closes the connections of nt400 and whether the session reopens them by
 * itself (LazyService: socket closed → reopened at first use). The pool
 * keeps idle sessions up to maxIdleTimeMs (default 60 min), so the case
 * is real.
 *
 * It runs ONLY with IBM_LONG_TEST=1 (and the usual credentials). Duration:
 * IBM_IDLE_MINUTES (default 35). Recommended launch, on its own:
 *   $env:IBM_LONG_TEST = '1'
 *   cmd /c "npm test -- idle-session > test-logs\idle-session.txt 2>&1"
 *
 * It opens all the services, stays idle checking every minute which
 * connections are still alive, then reuses each service and prints what
 * happened. It creates and deletes only the data queue <lib>/NT4IDQ.
 */

import { IBMiSession, SessionService } from '../../src/session/ibmi-session';
import { testLib } from './support/battery';

const host     = process.env.IBM_HOST;
const user     = process.env.IBM_USER;
const password = process.env.IBM_PASSWORD;
const enabled  = Boolean(host && user && password && process.env.IBM_LONG_TEST === '1');
const MINUTES  = Number(process.env.IBM_IDLE_MINUTES ?? 35);

const LIB = testLib();
const DQ  = 'NT4IDQ';

const ALL: SessionService[] = ['database', 'commands', 'dataQueue', 'ifs', 'spool'];

(enabled ? describe : describe.skip)(`Session idle for ${MINUTES} minutes (long test)`, () => {
  let session: IBMiSession;

  /** A light operation per service; returns the connection used. */
  async function use(name: SessionService): Promise<unknown> {
    switch (name) {
      case 'database': {
        const db = await session.database();
        await db.query('SELECT 1 AS X FROM SYSIBM.SYSDUMMY1');
        return db;
      }
      case 'commands': {
        const cmd = await session.commands();
        const r = await cmd.runCommand('CHKOBJ OBJ(QSYS) OBJTYPE(*LIB)');
        if (!r.success) throw new Error(r.messages.map(m => `${m.id} ${m.text}`).join(' | '));
        return cmd;
      }
      case 'dataQueue': {
        await (await session.dataQueue(LIB, DQ)).getAttributes();
        return session.dataQueues();
      }
      case 'ifs': {
        const ifs = await session.ifs();
        await ifs.stat('/tmp');
        return ifs;
      }
      case 'spool': {
        const sp = await session.spool();
        await sp.list({ userData: 'NT4IDLE' });
        return sp;
      }
    }
  }

  afterAll(async () => {
    if (!session) return;
    try { await (await session.dataQueue(LIB, DQ)).delete(); } catch { /* already deleted */ }
    session.close();
  });

  it('after the inactivity each service can be reused', async () => {
    session = await IBMiSession.open({ host: host!, user: user!, password: password! });
    const dqs = await session.dataQueue(LIB, DQ);
    try { await dqs.delete(); } catch { /* it was not there */ }
    await dqs.create({ maxEntryLength: 10 });

    const before = new Map<SessionService, unknown>();
    for (const s of ALL) before.set(s, await use(s));
    const cmdJob = (await session.commands()).jobName;
    const log: string[] = [`  t=0: open ${session.openServices.join(', ')}; commands job ${cmdJob}`];

    // Wait, with a check every minute (no traffic towards the server).
    let last = session.openServices.join(',');
    const t0 = Date.now();
    for (let m = 1; m <= MINUTES; m++) {
      await new Promise(r => setTimeout(r, 60_000));
      const now = session.openServices.join(',');
      if (now !== last) {
        log.push(`  t=${m} min: open ${now || 'none'} (before: ${last})`);
        last = now;
      }
    }
    log.push(`  t=${Math.round((Date.now() - t0) / 60_000)} min, end of the wait: open ${session.openServices.join(', ') || 'none'}`);

    // Reuse: each service must work, reopened or not.
    const results: string[] = [];
    let failures = 0;
    for (const s of ALL) {
      const t = Date.now();
      try {
        const after = await use(s);
        const how = after === before.get(s) ? 'same connection' : 'REOPENED';
        results.push(`  ${s}: ok, ${how} (${Date.now() - t} ms)`);
      } catch (err) {
        failures++;
        results.push(`  ${s}: ERROR after ${Date.now() - t} ms: ${(err as Error).message}`);
      }
    }
    const cmdJobAfter = (await session.commands().catch(() => null))?.jobName;
    results.push(`  commands job after: ${cmdJobAfter ?? '-'}${cmdJobAfter && cmdJobAfter !== cmdJob ? ' (new job: QTEMP and library list from scratch)' : ''}`);

    console.log(['IDLE SESSION', ...log, 'REUSE', ...results].join('\n'));
    expect(failures).toBe(0);
  }, (MINUTES + 10) * 60_000);
});
