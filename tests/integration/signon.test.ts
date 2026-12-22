import { signonConnect } from '../../src/connection/socket';
import { SignonError } from '../../src/signon/signon-converter';

/**
 * Integration test — requires a real IBM i system.
 *
 * Set the environment variables before running (PowerShell):
 *
 *   $env:IBM_HOST     = "system-address"
 *   $env:IBM_USER     = "user"
 *   $env:IBM_PASSWORD = "password"
 *
 * The test is skipped automatically if the variables are not set.
 */

const host     = process.env.IBM_HOST;
const user     = process.env.IBM_USER;
const password = process.env.IBM_PASSWORD;

const haveCredentials = host && user && password;

describe('Signon integration', () => {

  (haveCredentials ? it : it.skip)(
    'should authenticate successfully to IBM i', async () => {
      const result = await signonConnect({ host: host!, user: user!, password: password! });

      expect(result.signonInfo).toBeDefined();
      expect(result.signonInfo.serverCCSID).toBeGreaterThan(0);
      expect(result.serverVersion).toBeGreaterThan(0);
      expect(result.passwordLevel).toBeGreaterThanOrEqual(0);
      expect(result.passwordLevel).toBeLessThanOrEqual(4);
      expect(result.jobName.length).toBeGreaterThan(0);

      console.log('✓ Connection succeeded');
      console.log(`  Server version:  0x${result.serverVersion.toString(16)}`);
      console.log(`  Server level:    ${result.serverLevel}`);
      console.log(`  Password level:  ${result.passwordLevel}`);
      console.log(`  Server CCSID:    ${result.signonInfo.serverCCSID}`);
      console.log(`  Last signon:     ${result.signonInfo.lastSignonDate}`);
      console.log(`  Job name:        ${result.jobName}`);
    },
    15000 // 15-second timeout for the real connection
  );

  (haveCredentials ? it : it.skip)(
    'should fail with wrong password', async () => {
      // 10-character password (valid at levels 0-1 too): the error must
      // come from the server, not from the local check.
      const err = await signonConnect({ host: host!, user: user!, password: 'WRONGPWD12' })
        .then(() => null, (e: unknown) => e as SignonError);
      expect(err).toBeInstanceOf(SignonError);
      console.log(`  wrong password: code=${err!.code} serverRC=0x${err!.serverRC?.toString(16)} ` +
        `messages=${err!.messages.length}\n  ${err!.message}`);
      for (const m of err!.messages) console.log(`  message ${m.id}: declared CCSID ${m.ccsid}`);
      expect(err!.code).toBe('PASSWORD_INCORRECT');
      expect(err!.serverRC).toBe(0x0003000b);
      expect(err!.message).not.toContain('WRONGPWD12');
    },
    15000
  );

  (haveCredentials ? it : it.skip)(
    'should fail with wrong host', async () => {
      await expect(
        signonConnect({ host: '192.0.2.1', user: user!, password: password!, timeout: 3000 })
      ).rejects.toThrow();
    },
    10000
  );

});