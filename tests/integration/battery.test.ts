/**
 * Integration test battery: did the preparation (global-setup.ts) leave
 * library and journal ready? It also prints the capabilities detected.
 */

import { IBMiSession } from '../../src/session/ibmi-session';
import {
  BATTERY_JOURNAL, haveCredentials, libraryExists, objectExists,
  openBatterySession, rpgCompilerAvailable, testLib,
} from './support/battery';

(haveCredentials() ? describe : describe.skip)('Battery: preparation', () => {
  let session: IBMiSession;

  beforeAll(async () => { session = await openBatterySession(); }, 30000);
  afterAll(() => { session?.close(); });

  it('test library and journal exist', async () => {
    const lib = testLib();
    console.log(`  library ${lib}, journal ${lib}/${BATTERY_JOURNAL}, ` +
      `RPG compiler: ${rpgCompilerAvailable() ? 'present' : 'missing'}`);
    expect(await libraryExists(session, lib)).toBe(true);
    expect(await objectExists(session, lib, BATTERY_JOURNAL, '*JRN')).toBe(true);
  }, 30000);

  it('the library chosen by the preparation reaches the suites', () => {
    expect(process.env.IBM_TEST_LIB).toBe(testLib());
    expect(['0', '1']).toContain(process.env.IBM_TEST_RPG);
  });
});
