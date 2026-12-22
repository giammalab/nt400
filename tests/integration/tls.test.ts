/**
 * TLS — REAL connection to the host servers on the 947x ports. Active
 * only with IBM_TLS=1 (besides IBM_HOST / IBM_USER / IBM_PASSWORD):
 *   IBM_TLS_CA=<.pem file>   certificate of the CA that issued the one
 *                            of the system → full verification;
 *   IBM_TLS_INSECURE=1       no verification of the certificate
 *                            (encrypted channel, server not
 *                            authenticated): only to try the transport;
 *   neither of the two       standard Node verification (public CAs).
 * Test objects: data queue <lib>/NT4TDQ and file /tmp/nt4tls.tmp,
 * created and deleted by the test.
 */
import * as fs from 'fs';
import * as tls from 'tls';
import { signonConnect } from '../../src/connection/socket';
import { SecureOption, IBM_I_TLS_PORTS } from '../../src/connection/transport';
import { IBMiSession } from '../../src/session/ibmi-session';
import { IBMiConnectionPool } from '../../src/pool/connection-pool';
import { StaticCredentialVault } from '../../src/pool/credential-vault';
import { runCommand } from '../../src/command/command-server';
import { testLib } from './support/battery';

const host     = process.env.IBM_HOST;
const user     = process.env.IBM_USER;
const password = process.env.IBM_PASSWORD;
const enabled  = host && user && password && process.env.IBM_TLS === '1';

const secure: SecureOption =
  process.env.IBM_TLS_CA ? { ca: fs.readFileSync(process.env.IBM_TLS_CA) }
  : process.env.IBM_TLS_INSECURE === '1' ? { rejectUnauthorized: false }
  : true;
const mode = process.env.IBM_TLS_CA ? `CA ${process.env.IBM_TLS_CA}`
  : process.env.IBM_TLS_INSECURE === '1' ? 'without certificate verification' : 'standard verification';

interface Inspection {
  ok: boolean; protocol: string | null; cipher: string; subject: string; issuer: string;
  validTo: string; altNames: string; authorized: boolean; error: string;
}

/**
 * Handshake without certificate verification and without sending
 * anything: it only shows what the server accepts and describes its
 * certificate. It never throws: a failed handshake returns ok = false and
 * the error.
 */
function inspect(port: number, connOptions: tls.ConnectionOptions = {}): Promise<Inspection> {
  const empty: Inspection = {
    ok: false, protocol: null, cipher: '', subject: '', issuer: '', validTo: '', altNames: '',
    authorized: false, error: '',
  };
  return new Promise((resolve) => {
    let s: tls.TLSSocket;
    try {
      s = tls.connect({ host: host!, port, rejectUnauthorized: false, ...connOptions }, () => {
        const c = s.getPeerCertificate();
        const label = (o: unknown): string => Object.entries((o ?? {}) as Record<string, unknown>)
          .map(([k, v]) => `${k}=${v}`).join(', ');
        resolve({
          ok: true, protocol: s.getProtocol(), cipher: s.getCipher().name,
          subject: label(c.subject), issuer: label(c.issuer), validTo: c.valid_to,
          altNames: c.subjectaltname ?? '(none)',
          authorized: s.authorized, error: String(s.authorizationError ?? ''),
        });
        s.destroy();
      });
    } catch (err) {
      resolve({ ...empty, error: `cannot be attempted by this Node: ${(err as Error).message}` });
      return;
    }
    s.setTimeout(10000, () => s.destroy(new Error('handshake timeout')));
    s.on('error', (err: NodeJS.ErrnoException) => {
      resolve({ ...empty, error: `${err.code ?? ''} ${err.message}`.trim() });
    });
  });
}

/** Handshake attempts, from the most modern to the oldest. */
const ATTEMPTS: [string, tls.ConnectionOptions][] = [
  ['Node default', {}],
  ['TLS 1.3 only', { minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3' }],
  ['TLS 1.2 only', { minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2' }],
  ['TLS 1.2 only, weak ciphers allowed',
    { minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2', ciphers: 'ALL:@SECLEVEL=0' }],
  ['TLS 1.1 only', { minVersion: 'TLSv1.1', maxVersion: 'TLSv1.1', ciphers: 'ALL:@SECLEVEL=0' }],
  ['TLS 1.0 only', { minVersion: 'TLSv1', maxVersion: 'TLSv1', ciphers: 'ALL:@SECLEVEL=0' }],
];

(enabled ? describe : describe.skip)(`TLS (${mode})`, () => {

  let trusted = false;

  it('handshake on all the TLS ports: protocol, cipher and certificate of the server', async () => {
    // What the signon server (9476) accepts, version by version.
    const results: [string, Inspection][] = [];
    for (const [label, connOptions] of ATTEMPTS) {
      results.push([label, await inspect(IBM_I_TLS_PORTS.SIGNON, connOptions)]);
    }
    console.log('  handshake on 9476:\n' + results.map(([label, e]) =>
      `    ${label.padEnd(40)} ${e.ok ? `OK  ${e.protocol} ${e.cipher}` : `NO  ${e.error}`}`).join('\n'));

    const succeeded = results.find(([, e]) => e.ok);
    if (!succeeded) {
      throw new Error(
        'No TLS handshake succeeded on 9476: the server closes the connection with every protocol ' +
        'version. The most likely cause is that no certificate is assigned to the host servers in ' +
        'DCM: the port is listening but TLS is not configured.'
      );
    }
    const info = succeeded[1];
    trusted = info.authorized;
    console.log(
      `  certificate: ${info.subject}\n  issued by:   ${info.issuer}\n` +
      `  expires:     ${info.validTo}\n  names:       ${info.altNames}\n` +
      `  trusted by Node without extra CAs: ${info.authorized}${info.error ? ` (${info.error})` : ''}`
    );
    for (const service of ['DATABASE', 'COMMAND', 'DATAQUEUE', 'FILE'] as const) {
      const other = await inspect(IBM_I_TLS_PORTS[service]);
      console.log(`  port ${IBM_I_TLS_PORTS[service]} (${service}): ` +
        (other.ok ? `${other.protocol} ${other.cipher}` : `NO  ${other.error}`));
    }
    // The Node default must be enough: otherwise minVersion / ciphers must be configured.
    expect(results[0][1].ok).toBe(true);
  }, 120000);

  it('without a CA an untrusted certificate is rejected before the signon', async () => {
    if (trusted) {
      console.log('  (certificate already trusted by Node: case not applicable)');
      return;
    }
    // The handshake fails before sending user and password: no signon attempt.
    await expect(signonConnect({ host: host!, user: user!, password: password!, secure: true }))
      .rejects.toThrow();
  }, 30000);

  it('signon over TLS', async () => {
    const signon = await signonConnect({ host: host!, user: user!, password: password!, secure });
    expect(signon.profileToken.length).toBeGreaterThan(0);
    console.log(`  signon job: ${signon.jobName}, CCSID ${signon.signonInfo.serverCCSID}`);

    // One-shot call to the Remote Command Server, over TLS as well.
    const r = await runCommand({
      host: host!, user: user!, profileToken: signon.profileToken,
      serverCCSID: signon.signonInfo.serverCCSID, secure,
    }, 'CHKOBJ OBJ(QSYS/QCMD) OBJTYPE(*PGM)');
    expect(r.success).toBe(true);
  }, 30000);

  it('session over TLS: database, commands, data queue and IFS', async () => {
    const s = await IBMiSession.open({ host: host!, user: user!, password: password!, secure });
    try {
      const db = await s.database();
      const q  = await db.query('SELECT CUSNUM, LSTNAM FROM QIWS.QCUSTCDT FETCH FIRST 5 ROWS ONLY');
      expect(q.rows).toHaveLength(5);

      const cmd = await s.commands();
      expect((await cmd.runCommand('CHKOBJ OBJ(QSYS/QCMD) OBJTYPE(*PGM)')).success).toBe(true);

      const dq = await s.dataQueue(testLib(), 'NT4TDQ');
      await dq.delete().catch(() => undefined);
      await dq.create({ maxEntryLength: 50 });
      await dq.write('over TLS');
      expect((await dq.read())!.getString()).toBe('over TLS');
      await dq.delete();

      const ifs  = await s.ifs();
      const data = Buffer.alloc(300000);
      for (let i = 0; i < data.length; i++) data[i] = (i * 13) % 251;
      await ifs.writeFile('/tmp/nt4tls.tmp', data);
      expect((await ifs.readFile('/tmp/nt4tls.tmp')).equals(data)).toBe(true);
      await ifs.deleteFile('/tmp/nt4tls.tmp');

      expect(s.openServices).toEqual(['database', 'commands', 'dataQueue', 'ifs']);
      console.log(`  job: commands ${cmd.jobName}, data queue ${(await s.dataQueues()).jobName}, IFS ${ifs.jobName}`);
    } finally {
      s.close();
    }
  }, 60000);

  it('pool over TLS: encrypted vault and sessions, cursor over many rows', async () => {
    const vault = new StaticCredentialVault({ host: host!, user: user!, password: password!, secure });
    const pool  = new IBMiConnectionPool({ host: host!, user: user!, vault, secure });
    try {
      const lines = await pool.withConnection(async (s) => {
        const db  = await s.database();
        const cur = await db.cursor('SELECT * FROM QIWS.QCUSTCDT');
        try { return (await cur.fetchAll()).length; } finally { await cur.close(); }
      });
      expect(lines).toBeGreaterThan(5);
      await pool.withConnection(async (s) => {
        expect(s.openServices).toEqual(['database']);        // same session, reused
      });
    } finally {
      await pool.close();
      vault.destroy();
    }
  }, 60000);
});
