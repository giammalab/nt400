/**
 * How long does the profile token received from the signon really last?
 *
 * nt400 asks the server for a token of 3600 seconds (GenAuthTokenReq, CP
 * 0x1117, as the default of JT400 ProfileTokenCredential) and the vault of
 * the pool renews it at that lifetime minus a margin (credential-vault.ts).
 * The reply of the server does not say the lifetime granted: JT400 asks
 * the system API QSYS/QSYGETPT (Get Profile Token Time to Expiration) with
 * a Program Call. The same is done here and the result is printed.
 *
 * Parameters of QSYGETPT (order of JT400 ProfileTokenImplRemote):
 *   1. seconds to expiration   BIN(4), output
 *   2. profile token           CHAR(32), input
 *   3. error code              BIN(4) zero = errors as messages
 * No change on the system. The count goes down even if the token is not used.
 */

import { signonConnect } from '../../src/connection/socket';
import { callProgram } from '../../src/program/program-call';
import { ProgramParameter } from '../../src/program/parameter';
import { PROFILE_TOKEN_LIFETIME_SECONDS } from '../../src/signon/gen-auth-token';

const host     = process.env.IBM_HOST;
const user     = process.env.IBM_USER;
const password = process.env.IBM_PASSWORD;
const haveCredentials = host && user && password;

(haveCredentials ? describe : describe.skip)('Profile token lifetime', () => {

  async function secondsToExpiration(profileToken: Buffer, serverCCSID: number): Promise<number> {
    const params = [
      ProgramParameter.output(4),
      ProgramParameter.input(profileToken),
      ProgramParameter.input(Buffer.alloc(4)),
    ];
    const r = await callProgram({ host: host!, user: user!, profileToken, serverCCSID }, 'QSYS', 'QSYGETPT', params);
    if (!r.success) {
      throw new Error(`QSYGETPT: RC 0x${r.rc.toString(16)} ${r.messages.map(m => `${m.id} ${m.text}`).join(' | ')}`);
    }
    return params[0].outputData!.readInt32BE(0);
  }

  it('the server tells how many seconds a token just generated has before it expires', async () => {
    const t0 = Date.now();
    const signon = await signonConnect({ host: host!, user: user!, password: password! });
    const first = await secondsToExpiration(signon.profileToken, signon.signonInfo.serverCCSID);
    await new Promise(r => setTimeout(r, 5000));
    const later = await secondsToExpiration(signon.profileToken, signon.signonInfo.serverCCSID);
    const elapsed = Math.round((Date.now() - t0) / 1000);
    console.log(
      `  token just generated: expires in ${first} s (${(first / 60).toFixed(1)} min); ` +
      `requested ${PROFILE_TOKEN_LIFETIME_SECONDS} s (the vault renews at that lifetime minus the margin)\n` +
      `  ${elapsed} s after the signon: expires in ${later} s (the count goes down: ${first - later} s in ~5 s)`
    );
    // The server grants the requested lifetime (minus the elapsed time, with 5 s of tolerance):
    // if one day it granted less, the vault would renew too late.
    expect(first).toBeLessThanOrEqual(PROFILE_TOKEN_LIFETIME_SECONDS);
    expect(first).toBeGreaterThanOrEqual(PROFILE_TOKEN_LIFETIME_SECONDS - elapsed - 5);
    expect(later).toBeLessThan(first);
  }, 60000);
});
