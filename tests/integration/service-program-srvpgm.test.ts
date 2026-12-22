/**
 * Functional test of callServiceProgram (QSYS/QZRUCLSP) — REAL
 * connection, all in the same job: login → library list prepared with a
 * CL command → calls of the subprocedures.
 *
 * The test service program NT4TSTSRV (source tests/ibmi/nt4tstsrv.rpgle)
 * and the data area NT4DTA are created by the globalSetup in the test
 * library (support/rpg.ts), only if the RPG ILE compiler is there;
 * without it, these tests are skipped.
 *   NT4ADD(a, b)                    → integer a + b
 *   NT4ECHO(name, amount, greeting) → no return value; INOUT and OUTPUT
 *   NT4RDDTA(value)                 → reads the data area NT4DTA via *LIBL;
 *                                     -1 and errno 3025 if not found
 *   NT4FAIL()                       → ends with escape CPF9898
 *
 * At the end the external stored procedure NT4PECHO (LANGUAGE RPGLE) on
 * the procedure NT4ECHO, called with callProcedure from the database.
 */
import { IBMiSession } from '../../src/session/ibmi-session';
import { IBMiDatabase } from '../../src/database/db-connection';
import { rpgCompilerAvailable, testLib } from './support/battery';
import { RPG_DTAARA, RPG_DTAARA_VALUE, RPG_PROC_ECHO, RPG_SRVPGM } from './support/rpg';
import { CommandConnection } from '../../src/command/command-connection';
import { ProgramParameter } from '../../src/program/parameter';
import { ReturnValueFormat } from '../../src/program/service-program-call';
import { EbcdicConverter } from '../../src/signon/ebcdic';
import { toBin4, toPacked, fromPacked, toChar } from '../../src/types/ibmi-types';

const host     = process.env.IBM_HOST;
const user     = process.env.IBM_USER;
const password = process.env.IBM_PASSWORD;
const haveCredentials = host && user && password;
const runRpg = !!haveCredentials && rpgCompilerAvailable();
if (haveCredentials && !runRpg) {
  console.log('[battery] RPG ILE compiler missing: service program and external procedure tests skipped');
}

const LIB    = testLib();
const SRVPGM = RPG_SRVPGM;
const DTAARA_VALUE = RPG_DTAARA_VALUE;
const ENOENT = 3025;

(runRpg ? describe : describe.skip)(`Service program ${LIB}/${SRVPGM} (QZRUCLSP)`, () => {

  let session: IBMiSession;
  let conn: CommandConnection;

  /** Runs a command and requires it to succeed. */
  async function cmd(command: string): Promise<void> {
    const r = await conn.runCommand(command);
    if (!r.success) {
      throw new Error(`${command} → ${r.messages.map(m => `[${m.id}] ${m.text}`).join(' | ')}`);
    }
  }

  /** Runs a command tolerating the given message ids (e.g. "already exists"). */
  async function cmdTolerating(command: string, ...ids: string[]): Promise<void> {
    const r = await conn.runCommand(command);
    if (!r.success && !r.messages.some(m => ids.includes(m.id))) {
      throw new Error(`${command} → ${r.messages.map(m => `[${m.id}] ${m.text}`).join(' | ')}`);
    }
  }

  const call = (procedure: string, format: number, params: ProgramParameter[]) =>
    conn.callServiceProgram(LIB, SRVPGM, procedure, format, params);

  const asText = (buf: Buffer | null): string =>
    buf ? EbcdicConverter.ebcdicToString(buf, true, conn.serverCCSID) : '';

  beforeAll(async () => {
    session = await IBMiSession.open({ host: host!, user: user!, password: password! });
    conn    = await session.commands();
    console.log(`  Job: ${conn.jobName}`);

    // Service program and data area were created by the globalSetup (support/rpg.ts).
    const chk = await conn.runCommand(`CHKOBJ OBJ(${LIB}/${RPG_DTAARA}) OBJTYPE(*DTAARA)`);
    if (!chk.success) throw new Error(`data area ${LIB}/${RPG_DTAARA} missing: it is created by the globalSetup (support/rpg.ts)`);

    // Start with the test library outside the library list (CPF2104 = it was not there).
    await cmdTolerating(`RMVLIBLE LIB(${LIB})`, 'CPF2104');
  }, 30000);

  afterAll(() => {
    session?.close();
  });

  it('NT4ADD: integer return value', async () => {
    const r = await call('NT4ADD', ReturnValueFormat.RETURN_INTEGER, [
      ProgramParameter.input(toBin4(2)),
      ProgramParameter.input(toBin4(40)),
    ]);
    console.log(`  NT4ADD → ${r.returnValue} (errno ${r.errno})`);
    expect(r.success).toBe(true);
    expect(r.returnValue).toBe(42);
  }, 20000);

  it('NT4ADD: negative and zero values (all-zero input, truncated in the request)', async () => {
    const r = await call('NT4ADD', ReturnValueFormat.RETURN_INTEGER, [
      ProgramParameter.input(toBin4(0)),
      ProgramParameter.input(toBin4(-7)),
    ]);
    expect(r.success).toBe(true);
    expect(r.returnValue).toBe(-7);
  }, 20000);

  it('NT4ECHO: no return value, INOUT (packed) and OUTPUT parameters', async () => {
    const params = [
      ProgramParameter.input(toChar('NT4', 10)),
      ProgramParameter.inout(toPacked(123.45, 9, 2), 5),
      ProgramParameter.output(30),
    ];
    const r = await call('NT4ECHO', ReturnValueFormat.NO_RETURN_VALUE, params);
    expect(r.success).toBe(true);
    expect(r.returnValue).toBeNull();
    expect(r.parameters).toHaveLength(3);
    expect(fromPacked(params[1].outputData!, 2)).toBeCloseTo(246.90, 2);
    expect(asText(params[2].outputData)).toBe('HELLO NT4');
  }, 20000);

  it('library list: NT4RDDTA fails without the test library in the list (return -1, errno 3025)', async () => {
    const params = [ProgramParameter.output(50)];
    const r = await call('NT4RDDTA', ReturnValueFormat.RETURN_INTEGER, params);
    console.log(`  NT4RDDTA without library → ${r.returnValue} (errno ${r.errno})`);
    expect(r.success).toBe(true);
    expect(r.returnValue).toBe(-1);
    expect(r.errno).toBe(ENOENT);
    expect(asText(params[0].outputData)).toBe('');
  }, 20000);

  it('library list: after ADDLIBLE in the same job NT4RDDTA reads the data area', async () => {
    await cmd(`ADDLIBLE LIB(${LIB})`);
    const params = [ProgramParameter.output(50)];
    const r = await call('NT4RDDTA', ReturnValueFormat.RETURN_INTEGER, params);
    console.log(`  NT4RDDTA with library → ${r.returnValue} (errno ${r.errno}) '${asText(params[0].outputData)}'`);
    expect(r.success).toBe(true);
    expect(r.returnValue).toBe(0);
    expect(asText(params[0].outputData)).toBe(DTAARA_VALUE);
  }, 20000);

  it('NT4FAIL: the procedure ends with an escape → failure and messages', async () => {
    const r = await call('NT4FAIL', ReturnValueFormat.RETURN_INTEGER, []);
    console.log(`  NT4FAIL → RC 0x${r.rc.toString(16)}`);
    r.messages.forEach(m => console.log(`    [${m.id}] ${m.text}`));
    expect(r.success).toBe(false);
    expect(r.returnValue).toBeNull();
    expect(r.messages.some(m => m.id === 'CPF9898' && m.text.includes('NT4FAIL'))).toBe(true);
  }, 20000);

  it('nonexistent procedure → failure and messages', async () => {
    const r = await call('NT4NOPROC', ReturnValueFormat.RETURN_INTEGER, []);
    console.log(`  NT4NOPROC → RC 0x${r.rc.toString(16)}`);
    r.messages.forEach(m => console.log(`    [${m.id}] ${m.text}`));
    expect(r.success).toBe(false);
    expect(r.messages.length).toBeGreaterThan(0);
  }, 20000);

  it('after the errors the connection (and the job) stay usable', async () => {
    const r = await call('NT4ADD', ReturnValueFormat.RETURN_INTEGER, [
      ProgramParameter.input(toBin4(20)),
      ProgramParameter.input(toBin4(22)),
    ]);
    expect(r.success).toBe(true);
    expect(r.returnValue).toBe(42);
  }, 20000);
});

(runRpg ? describe : describe.skip)(`External RPG stored procedure ${LIB}.${RPG_PROC_ECHO}`, () => {

  let session: IBMiSession;
  let db: IBMiDatabase;

  beforeAll(async () => {
    session = await IBMiSession.open({ host: host!, user: user!, password: password! });
    db      = await session.database();
  }, 30000);

  afterAll(() => {
    session?.close();
  });

  it('IN CHAR, INOUT DECIMAL and OUT CHAR to the RPG procedure (PARAMETER STYLE GENERAL)', async () => {
    const result = await db.callProcedure(`CALL ${LIB}.${RPG_PROC_ECHO}(?, ?, ?)`, ['NT400', 123.45, null]);
    expect(result.paramDescriptor.map(p => p.name)).toEqual(['NAME', 'AMOUNT', 'GREETING']);
    expect(result.paramDescriptor.map(p => p.direction)).toEqual(['IN', 'INOUT', 'OUT']);
    expect(result.params).toMatchObject({ AMOUNT: 246.9, GREETING: 'HELLO NT400' });
  }, 30000);

  it('negative and zero amount, repeated calls in the same job', async () => {
    for (const [amount, expectedValue] of [[-10.25, -20.5], [0, 0], [3500000.01, 7000000.02]] as const) {
      const result = await db.callProcedure(`CALL ${LIB}.${RPG_PROC_ECHO}(?, ?, ?)`, ['X', amount, null]);
      expect(result.params).toMatchObject({ AMOUNT: expectedValue, GREETING: 'HELLO X' });
    }
  }, 30000);
});
