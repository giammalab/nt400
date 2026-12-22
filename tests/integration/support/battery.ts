/**
 * Integration test battery: configuration and common functions.
 *
 * All the test objects live in a test library (default NT400, or
 * IBM_TEST_LIB). The globalSetup (tests/integration/support/global-setup.ts)
 * prepares it and the globalTeardown closes it; the suites read the name
 * with testLib().
 *
 * Environment variables:
 *   IBM_TEST_LIB   test library (default NT400)
 *   IBM_TEST_END   end of the run: ask (default with a terminal), keep
 *                  (default without a terminal: the library stays, emptied
 *                  of the objects created by the run), delete (library deleted)
 */

import * as readline from 'readline';
import { IBMiSession } from '../../../src/session/ibmi-session';
import { CommandResult } from '../../../src/command/messages';
import { CcsidError, getConverter } from '../../../src/ccsid/registry';

export const DEFAULT_TEST_LIB = 'NT400';

/** Journal and receiver of the battery (created if missing). */
export const BATTERY_JOURNAL  = 'NT4JRN';
export const BATTERY_RECEIVER = 'NT4RCV';

/**
 * Transaction tables, created by the globalSetup and journaled on the
 * journal of the battery (commitment control requires journaled tables,
 * otherwise SQL7008). One per suite: the suites run in parallel and
 * empty the table before their cases.
 */
export const TX_TABLE      = 'NT4TRN';    // transaction-with-journal.test.ts
export const TX_POOL_TABLE = 'NT4TRNP';   // integration-pool-transactions.test.ts
export const TX_TABLE_COLUMNS = '(ID INTEGER NOT NULL PRIMARY KEY, NAME VARCHAR(50))';

/**
 * Sample file shipped by IBM (library QIWS), read by several suites
 * (database, pool, session, keep alive, protocol). The globalSetup checks
 * that it exists before creating any object.
 */
export const SAMPLE_LIB  = 'QIWS';
export const SAMPLE_FILE = 'QCUSTCDT';

export function sampleFileMissingMessage(): string {
  return `[battery] ${SAMPLE_LIB}/${SAMPLE_FILE} not found: it is the sample file shipped by IBM with the ` +
    'operating system, read by several integration suites. It must be restored (e.g. from the ' +
    'installation media) or made accessible to the profile running the tests; no object was created.';
}

/**
 * Problem of the server CCSID (= CCSID of the profile running the tests)
 * for the battery; undefined if nt400 can convert it (also with a table
 * provided in the tables folder, src/ccsid/table-file.ts).
 */
export function serverCcsidProblem(ccsid: number): string | undefined {
  try {
    getConverter(ccsid);
    return undefined;
  } catch (err) {
    if (!(err instanceof CcsidError)) throw err;
    const head = `[battery] the server CCSID is ${ccsid} (it is the CCSID of the profile ${process.env.IBM_USER ?? 'running the tests'}): `;
    const tail = '\nNo object was created.';
    switch (err.code) {
      case 'BINARY_CCSID':
        return head + 'the profile has no CCSID and the system value QCCSID is 65535. ' +
          'Assign a CCSID to the profile, e.g. CHGUSRPRF USRPRF(<USER_NAME>) CCSID(37), or use another profile.' + tail;
      case 'DBCS_PACKAGE_MISSING':
        return head + 'double-byte and mixed CCSIDs are not supported by nt400 yet. ' +
          'Use a profile with a single-byte CCSID.' + tail;
      case 'TABLE_NOT_VALID':
        return head + 'the conversion table provided is not valid, it must be redone.\n' + err.message + tail;
      default:
        return head + 'nt400 does not include its conversion table.\n' + err.message + tail;
    }
  }
}

export type EndAction = 'ask' | 'keep' | 'delete';

/** State passed from the globalSetup to the globalTeardown (same process). */
export interface BatteryState {
  lib:              string;
  libCreatedByRun:  boolean;
  /** Objects created by the run, "TYPE NAME" (e.g. "*JRN NT4JRN", "*FILE NT4TIPI"), in creation order. */
  created:          string[];
  rpgCompiler:      boolean;
}

const STATE_KEY = '__NT400_TEST_BATTERY__';

export function setBatteryState(state: BatteryState): void {
  (globalThis as Record<string, unknown>)[STATE_KEY] = state;
}

export function getBatteryState(): BatteryState | undefined {
  return (globalThis as Record<string, unknown>)[STATE_KEY] as BatteryState | undefined;
}

export function haveCredentials(): boolean {
  return !!(process.env.IBM_HOST && process.env.IBM_USER && process.env.IBM_PASSWORD);
}

/** Test library chosen for this run (set by the globalSetup). */
export function testLib(): string {
  return (process.env.IBM_TEST_LIB || DEFAULT_TEST_LIB).toUpperCase();
}

/** true if the globalSetup found the RPG ILE compiler (CRTRPGMOD). */
export function rpgCompilerAvailable(): boolean {
  return process.env.IBM_TEST_RPG === '1';
}

/**
 * Check of the name of a test library: initial letter, then letters,
 * digits or _, at most 10 characters. Stricter than IBM i (no variant
 * characters # @ $, no quotes): enough for a test library, and it does not
 * depend on the CCSID. Returns the name in uppercase or an error message.
 */
export function checkTestLibName(name: string): { ok: true; name: string } | { ok: false; error: string } {
  const n = name.trim().toUpperCase();
  if (!/^[A-Z][A-Z0-9_]{0,9}$/.test(n)) {
    return { ok: false, error: `'${name.trim()}' is not valid: 1 to 10 characters, a letter first, then letters, digits or _` };
  }
  return { ok: true, name: n };
}

/** End-of-run action from IBM_TEST_END; without a value: ask if there is a terminal, otherwise keep. */
export function resolveEndAction(value: string | undefined, interactive: boolean): EndAction {
  const v = (value ?? '').trim().toLowerCase();
  if (v === 'keep' || v === 'delete') return v;
  if (v === 'ask') return interactive ? 'ask' : 'keep';
  if (v === '') return interactive ? 'ask' : 'keep';
  throw new Error(`IBM_TEST_END='${value}' not valid: use ask, keep or delete`);
}

/** Can the operator be asked a question? A terminal is needed for both input and output. */
export function isInteractive(): boolean {
  return !!(process.stdin.isTTY && process.stdout.isTTY);
}

/** Question to the operator; returns the answer without surrounding spaces. */
export function ask(question: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise(resolve => {
    rl.question(question, answer => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

/** Session for the preparation and the closing, from the environment variables. */
export function openBatterySession(): Promise<IBMiSession> {
  return IBMiSession.open({
    host:     process.env.IBM_HOST!,
    user:     process.env.IBM_USER!,
    password: process.env.IBM_PASSWORD!,
  });
}

/** Runs a CL command in the commands job of the session. */
export async function runCL(session: IBMiSession, command: string): Promise<CommandResult> {
  const commands = await session.commands();
  return commands.runCommand(command);
}

/** As runCL, but a failure becomes an error with the IBM i messages. */
export async function runCLOrThrow(session: IBMiSession, command: string): Promise<CommandResult> {
  const r = await runCL(session, command);
  if (!r.success) throw new Error(`${command}\n${formatMessages(r)}`);
  return r;
}

/**
 * As runCLOrThrow, for a compile command (CRTPF, CRTLF...): if it fails,
 * it adds to the error the lines of the compile listing with a message
 * (CPD..., CPF...), read with SYSTOOLS.SPOOLED_FILE_DATA from the spool of
 * the commands job. The listing has the name of the compiled object.
 */
export async function runCompileOrThrow(session: IBMiSession, command: string, listing: string): Promise<CommandResult> {
  const r = await runCL(session, command);
  if (r.success) return r;
  let detail: string;
  try {
    const lines = await compileListingMessages(session, listing);
    detail = lines.length ? lines.map(l => `  | ${l}`).join('\n')
      : `  (no spooled file ${listing} in the commands job; spooled files of the job: ${await jobSpoolNames(session)})`;
  } catch (err) {
    detail = `  (compile listing not readable: ${(err as Error).message})`;
  }
  throw new Error(`${command}\n${formatMessages(r)}\nlistato ${listing}:\n${detail}`);
}

/** Lines with a message id (otherwise the last 30) from the last spooled file named `listing` of the commands job. */
export async function compileListingMessages(session: IBMiSession, listing: string): Promise<string[]> {
  const job = (await session.commands()).jobName;
  const db  = await session.database();
  const r = await db.query(
    'SELECT SPOOLED_DATA FROM TABLE(SYSTOOLS.SPOOLED_FILE_DATA(JOB_NAME => ?, SPOOLED_FILE_NAME => ?)) X ORDER BY ORDINAL_POSITION',
    [job, listing]);
  const lines = r.rows.map(x => String(x.SPOOLED_DATA ?? '').trimEnd());
  const withId = lines.filter(l => /\b(CP[A-Z]|RNF|SQL)[0-9A-F]{4}\b/.test(l));
  return withId.length ? withId : lines.filter(l => l.trim()).slice(-30);   // no id: the last lines
}

/** Names of the spooled files of the commands job (diagnostics when the listing is not found). */
async function jobSpoolNames(session: IBMiSession): Promise<string> {
  try {
    const job = (await session.commands()).jobName;
    const r = await (await session.database()).query(
      'SELECT SPOOLED_FILE_NAME, FILE_NUMBER FROM QSYS2.OUTPUT_QUEUE_ENTRIES WHERE JOB_NAME = ? ORDER BY FILE_NUMBER', [job]);
    return r.rows.map(x => `${String(x.SPOOLED_FILE_NAME).trim()}(${x.FILE_NUMBER})`).join(', ') || 'none';
  } catch (err) {
    return `not readable (${(err as Error).message})`;
  }
}

export function formatMessages(r: CommandResult): string {
  return r.messages.map(m => `  [${m.id}] ${m.text}`).join('\n') || '  (no message)';
}

/** Does the object exist? (CHKOBJ; a lack of authority counts as "exists"). */
export async function objectExists(session: IBMiSession, lib: string, obj: string, type: string): Promise<boolean> {
  const r = await runCL(session, `CHKOBJ OBJ(${lib}/${obj}) OBJTYPE(${type})`);
  if (r.success) return true;
  // CPF9801 = object not found, CPF9810 = library not found
  if (r.messages.some(m => m.id === 'CPF9801' || m.id === 'CPF9810')) return false;
  return true;
}

export async function libraryExists(session: IBMiSession, lib: string): Promise<boolean> {
  return objectExists(session, 'QSYS', lib, '*LIB');
}
