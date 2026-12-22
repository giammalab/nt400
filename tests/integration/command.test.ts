import { runCommand } from '../../src/command/command-server';
import { signonConnect } from '../../src/connection/socket';

const host     = process.env.IBM_HOST;
const user     = process.env.IBM_USER;
const password = process.env.IBM_PASSWORD;

const haveCredentials = host && user && password;

describe('Command Server integration', () => {

  let profileToken: Buffer;
  let serverCCSID:  number;

  beforeAll(async () => {
    if (!haveCredentials) return;
    const result = await signonConnect({
      host: host!, user: user!, password: password!
    });
    profileToken = result.profileToken;
    serverCCSID  = result.signonInfo.serverCCSID;
    console.log(`  Server CCSID:  ${serverCCSID}`);
  });

  (haveCredentials ? it : it.skip)(
    'should return error messages for invalid command', async () => {
      const result = await runCommand(
        { host: host!, user: user!, profileToken, serverCCSID },
        'COMANDOINESISTENTE'
      );
      console.log(`  RC:       ${result.rc}`);
      result.messages.forEach(m =>
        console.log(`    [${m.id}] ${m.text}`)
      );
      expect(result.success).toBe(false);
      expect(result.messages.length).toBeGreaterThan(0);
    }, 20000
  );

  (haveCredentials ? it : it.skip)(
  'should run a valid CL command successfully', async () => {
    const result = await runCommand(
      { host: host!, user: user!, profileToken, serverCCSID },
      'CRTDTAARA DTAARA(QTEMP/TESTNT400) TYPE(*CHAR) LEN(10) TEXT(\'V01R01\')'
    );
    console.log(`  RC:       ${result.rc}`);
    console.log(`  Success:  ${result.success}`);
    console.log(`  Job:      ${result.jobName}`);
    result.messages.forEach(m =>
      console.log(`    [${m.id}] sev=${m.severity} text=${m.text}`)
    );

    expect(result.success).toBe(true);
  }, 20000
);

});