/**
 * TCP keepalive — REAL connection. Session with a keepAlive of 5 s: all
 * the services open, 20 s of inactivity (the operating system sends the
 * probes and IBM i answers), then each service reused on the SAME
 * connection. It does not simulate a vanished connection (that would need
 * a firewall in between): it checks that the probes do not disturb the
 * host servers. No object created.
 */
import { IBMiSession } from '../../src/session/ibmi-session';

const host     = process.env.IBM_HOST;
const user     = process.env.IBM_USER;
const password = process.env.IBM_PASSWORD;
const haveCredentials = host && user && password;

(haveCredentials ? describe : describe.skip)('TCP keepalive', () => {
  it('with keepAlive 5000 the services stay on the same connection after 20 s of inactivity', async () => {
    const s = await IBMiSession.open({ host: host!, user: user!, password: password!, keepAlive: 5000 });
    try {
      const [db, cmd, dq, ifs, spool] = await Promise.all([s.database(), s.commands(), s.dataQueues(), s.ifs(), s.spool()]);
      const jobs = [db.jobName, cmd.jobName, dq.jobName, ifs.jobName, spool.jobName];
      console.log(`jobs opened with keepAlive 5000:\n  ${jobs.join('\n  ')}`);

      await new Promise(r => setTimeout(r, 20000));

      const r = await db.query('SELECT CUSNUM FROM QIWS.QCUSTCDT FETCH FIRST 1 ROWS ONLY');
      expect(r.rows).toHaveLength(1);
      expect((await cmd.runCommand('CHKOBJ OBJ(QSYS/QCMDEXC) OBJTYPE(*PGM)')).success).toBe(true);
      expect(await ifs.exists('/tmp')).toBe(true);
      expect(await spool.list({ user: '*CURRENT', userData: 'NT4KANONE' })).toEqual([]);

      // Same connections: no service reopened.
      expect(await s.database()).toBe(db);
      expect(await s.commands()).toBe(cmd);
      expect(await s.dataQueues()).toBe(dq);
      expect(await s.ifs()).toBe(ifs);
      expect(await s.spool()).toBe(spool);
    } finally {
      s.close();
    }
  }, 60000);
});
