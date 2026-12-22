/**
 * Password change on the real system, with a DEDICATED test user (e.g.
 * NT4USR, initial menu *SIGNOFF, created by hand and to be deleted when
 * the tests are over).
 *
 * Environment variables (never in files):
 *   IBM_HOST
 *   IBM_PWD_USER, IBM_PWD_PASSWORD   the test user and its initial
 *                                    password
 * Without the three variables the test is skipped.
 *
 * BEFORE each run the user must have the initial password EXPIRED. The
 * reset is done by hand (it needs *SECADM, which the profile of the tests
 * usually does not have: CPF2292), for example from a 5250 session:
 *   CHGUSRPRF USRPRF(NT4USR) PASSWORD(<initial>) PWDEXP(*YES)
 *
 * Flow:
 *   1. signon with the initial password → PASSWORD_EXPIRED (if not, the
 *      test stops here and step 2 tries nothing)
 *   2. changePassword(initial → new random) → succeeded, then signon with
 *      the new password
 * It NEVER tries wrong passwords (QMAXSIGN). The new password is random and
 * is not printed: after the run the user must be reset by hand.
 */

import { signonConnect } from '../../src/connection/socket';
import { changePassword } from '../../src/signon/change-password';
import { SignonError } from '../../src/signon/signon-converter';

const host    = process.env.IBM_HOST;
const user    = process.env.IBM_PWD_USER;
const initial = process.env.IBM_PWD_PASSWORD;
const enabled = Boolean(host && user && initial);

/**
 * New random password: 'N' (or 'P') + 6 letters all different + a digit
 * (8 characters), no character in the same position as in the initial
 * one, to stay within the most common rules (QPWDLMTREP, QPWDLMTAJC,
 * QPWDPOSDIF, QPWDRQDDGT, at most 10 at QPWDLVL 0).
 */
function randomPassword(old: string): string {
  const letters = 'ABCDEFGHJKLMNPRSTUVWXYZ'.split('');
  const pick = (pos: number, used: Set<string>, pool: string[]): string => {
    const ok = pool.filter(c => !used.has(c) && c !== old[pos]?.toUpperCase());
    return ok[Math.floor(Math.random() * ok.length)];
  };
  let pwd = old[0]?.toUpperCase() === 'N' ? 'P' : 'N';
  const used = new Set<string>([pwd]);
  for (let i = 1; i <= 6; i++) { const c = pick(i, used, letters); used.add(c); pwd += c; }
  pwd += pick(7, new Set(), '23456789'.split(''));
  return pwd;
}

(enabled ? describe : describe.skip)('Password change on the real system (test user)', () => {
  let expired = false;
  let changed = false;

  afterAll(() => {
    if (changed) {
      console.log(`  ${user} now has a random password. For the next run, from a profile with *SECADM:\n` +
        `    CHGUSRPRF USRPRF(${user}) PASSWORD(<initial>) PWDEXP(*YES)`);
    }
  });

  it('1. initial password expired: the signon gives PASSWORD_EXPIRED', async () => {
    const err = await signonConnect({ host: host!, user: user!, password: initial! })
      .then(() => null, (e: unknown) => e as SignonError);
    if (err === null) {
      throw new Error(`${user}: the signon with the initial password SUCCEEDED, the password is not expired. ` +
        `Set it expired again: CHGUSRPRF USRPRF(${user}) PASSWORD(<initial>) PWDEXP(*YES)`);
    }
    console.log(`  signon with expired password: code=${err.code} serverRC=0x${err.serverRC?.toString(16)} ` +
      `messages=${err.messages.length}\n  ${err.message}`);
    for (const m of err.messages) console.log(`  message ${m.id}: declared CCSID ${m.ccsid}`);
    expect(err).toBeInstanceOf(SignonError);
    expect(err.message).not.toContain(initial!);
    expect(err.code).toBe('PASSWORD_EXPIRED');
    // The server declares 65535 but the text is in the CCSID of the system:
    // with the estimate from the language of the client (e.g. it → 280) an
    // Italian "è" (0xD0 in 280) must not come out as "}" (0xD0 in 37).
    expect(err.messages[0]?.text ?? '').not.toContain('}');
    expired = true;
  }, 20000);

  it('2. password change from expired, then signon with the new one', async () => {
    // Without step 1 succeeded nothing is tried: the old password might not
    // be the right one and the attempt would count towards QMAXSIGN.
    if (!expired) throw new Error('step 1 failed: password change not tried');
    const newPassword = randomPassword(initial!);
    try {
      await changePassword({ host: host!, user: user!, oldPassword: initial!, newPassword });
    } catch (e) {
      const err = e as SignonError;
      console.log(`  password change rejected: code=${err.code} serverRC=0x${err.serverRC?.toString(16)} ` +
        `messages=${err.messages?.length}\n  ${err.message}`);
      throw e;
    }
    changed = true;
    const s = await signonConnect({ host: host!, user: user!, password: newPassword });
    console.log(`  password change succeeded; signon with the new one: job ${s.jobName}, password level ${s.passwordLevel}, ` +
      `expiration ${s.signonInfo.expirationDate?.toISOString() ?? '-'}`);
    expect(s.profileToken.length).toBe(32);
  }, 30000);
});
