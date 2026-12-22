/**
 * Program Call of a USER program — REAL connection.
 *
 * The RPG program NT4CUST (tests/ibmi/nt4cust.rpgle) is created by the
 * globalSetup in the test library (support/rpg.ts), only if the RPG ILE
 * compiler is there; without it, these tests are skipped.
 *
 * It is the typical case of an application: a *PGM outside QSYS that reads
 * with native I/O files found through the library list (the physical file
 * NT4DDSF by ID, the logical file NT4DDSL by code, which excludes the rows
 * with C_SMALL <= 0), with zoned, char and packed parameters, called after
 * an ADDLIBLE in the same job. The system APIs (QCMDEXC, QWCRSVAL) are in
 * program-call.test.ts.
 */
import { IBMiSession } from '../../src/session/ibmi-session';
import { CommandConnection } from '../../src/command/command-connection';
import { ProgramParameter } from '../../src/program/parameter';
import { fromChar, fromPacked, toChar, toZoned } from '../../src/types/ibmi-types';
import { haveCredentials, rpgCompilerAvailable, testLib } from './support/battery';
import { RPG_CUST_PGM } from './support/rpg';
import { TYPES_ROWS, expectedTypesRow } from './support/types-table';
import { ddsLogicalSelects } from './support/dds-file';

const runRpg = haveCredentials() && rpgCompilerAvailable();
const LIB = testLib();

interface CustResult { success: boolean; outcome: string; amount: number; text: string; data: string }

/** First row (by ID) the logical file includes / excludes. */
const firstRow = (included: boolean) => {
  for (let n = 1; n <= TYPES_ROWS; n++) {
    if (ddsLogicalSelects(expectedTypesRow(n)) === included) return n;
  }
  throw new Error('no suitable row in the types table');
};

(runRpg ? describe : describe.skip)(`User program ${LIB}/${RPG_CUST_PGM} (Program Call, library list)`, () => {

  let session: IBMiSession;
  let conn: CommandConnection;

  async function call(kind: '1' | '2', id: number, code: string): Promise<CustResult> {
    const ccsid = conn.serverCCSID;
    const params = [
      ProgramParameter.input(toChar(kind, 1, ccsid)),
      ProgramParameter.input(toZoned(id, 7)),
      ProgramParameter.input(toChar(code, 10, ccsid)),
      ProgramParameter.output(6),    // PACKED(11, 2)
      ProgramParameter.output(40),   // CHAR(40)
      ProgramParameter.output(10),   // CHAR(10)
      ProgramParameter.output(1),    // CHAR(1)
    ];
    const r = await conn.callProgram(LIB, RPG_CUST_PGM, params);
    if (!r.success) r.messages.forEach(m => console.log(`    [${m.id}] ${m.text}`));
    return {
      success: r.success,
      amount: params[3].outputData ? fromPacked(params[3].outputData, 2) : NaN,
      text:   params[4].outputData ? fromChar(params[4].outputData, true, ccsid) : '',
      data:    params[5].outputData ? fromChar(params[5].outputData, true, ccsid) : '',
      outcome:   params[6].outputData ? fromChar(params[6].outputData, true, ccsid) : '',
    };
  }

  beforeAll(async () => {
    session = await IBMiSession.open({
      host: process.env.IBM_HOST!, user: process.env.IBM_USER!, password: process.env.IBM_PASSWORD!,
    });
    conn = await session.commands();
    // Start with the test library outside the library list (CPF2104 = it was not there).
    const r = await conn.runCommand(`RMVLIBLE LIB(${LIB})`);
    if (!r.success && !r.messages.some(m => m.id === 'CPF2104')) {
      throw new Error(`RMVLIBLE LIB(${LIB}) → ${r.messages.map(m => `[${m.id}] ${m.text}`).join(' | ')}`);
    }
  }, 30000);

  afterAll(() => {
    session?.close();
  });

  it('without the library in the list the files do not open: outcome E, program ended normally', async () => {
    const r = await call('1', 3, '');
    expect(r.success).toBe(true);
    expect(r.outcome).toBe('E');
  }, 20000);

  it('after ADDLIBLE in the same job: search by ID in the physical file, exact values', async () => {
    const add = await conn.runCommand(`ADDLIBLE LIB(${LIB})`);
    expect(add.success).toBe(true);

    for (const n of [1, 3, 1432, TYPES_ROWS]) {
      const e = expectedTypesRow(n);
      const r = await call('1', n, '');
      expect(r).toEqual({
        success: true, outcome: '1', amount: e.C_DEC,
        text: e.C_VARCHAR.trimEnd(),   // CHAR(40): the trailing spaces of the VARCHAR cannot be told from the padding
        data: e.C_DATE,
      });
    }
  }, 30000);

  it('nonexistent ID: outcome 0, outputs cleared', async () => {
    const r = await call('1', TYPES_ROWS + 1, '');
    expect(r).toEqual({ success: true, outcome: '0', amount: 0, text: '', data: '' });
  }, 20000);

  it('search by code in the logical file: found if the selection includes it, otherwise not', async () => {
    const inside = firstRow(true);
    const outside  = firstRow(false);
    const e = expectedTypesRow(inside);

    const r1 = await call('2', 0, e.C_CHAR);
    expect(r1).toEqual({ success: true, outcome: '1', amount: e.C_DEC, text: e.C_VARCHAR.trimEnd(), data: e.C_DATE });

    // the row exists in the physical file but the logical file excludes it (C_SMALL <= 0)
    const r2 = await call('2', 0, expectedTypesRow(outside).C_CHAR);
    expect(r2.outcome).toBe('0');
    const r3 = await call('1', outside, '');
    expect(r3.outcome).toBe('1');
  }, 30000);
});
