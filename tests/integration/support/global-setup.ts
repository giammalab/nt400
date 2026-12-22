/**
 * Preparation of the integration test battery: it runs once, before
 * all the integration suites ("integration" project of jest.config.js:
 * it does not start when only the unit tests are run).
 *
 * 0. QIWS/QCUSTCDT (sample file shipped by IBM, read by several suites):
 *    if it is missing the preparation stops immediately, before creating anything.
 * 1. Test library (IBM_TEST_LIB, default NT400): if it does not exist it
 *    is created with CRTLIB; if it exists the operator is asked whether to
 *    use it or give another name (without a terminal it is used).
 * 2. Receiver NT4RCV and journal NT4JRN, if missing.
 * 3. System capabilities: is the RPG ILE compiler there?
 * 4. Types table NT4TIPI (support/types-table.ts), created and filled.
 * 5. Transaction tables NT4TRN and NT4TRNP, journaled on NT4JRN.
 * 6. SQL procedures (support/procedures.ts) on the types table.
 * 7. LOB tables NT4LOB (three fixed rows) and NT4LOBW (support/lob-tables.ts).
 * 8. Physical and logical file from DDS (support/dds-file.ts), filled from NT4TIPI.
 * 9. Only with the RPG compiler: service program NT4TSTSRV, data area NT4DTA,
 *    external stored procedure NT4PECHO and program NT4CUST (support/rpg.ts).
 *
 * The chosen library goes to the suites in IBM_TEST_LIB (the test
 * processes start later and inherit the environment), the state goes to
 * the globalTeardown in globalThis.
 */

import {
  BATTERY_JOURNAL, BATTERY_RECEIVER, BatteryState, SAMPLE_FILE, SAMPLE_LIB, sampleFileMissingMessage, TX_POOL_TABLE, TX_TABLE, TX_TABLE_COLUMNS,
  ask, checkTestLibName, formatMessages, haveCredentials, isInteractive,
  libraryExists, objectExists, openBatterySession, runCL, runCLOrThrow, runCompileOrThrow,
  serverCcsidProblem, setBatteryState, testLib,
} from './battery';
import { signonConnect } from '../../../src/connection/socket';
import { TYPES_ROWS, TYPES_TABLE, createTypesTableSQL, insertTypesRowsSQL } from './types-table';
import { createProceduresSQL } from './procedures';
import { createLobTablesSQL, insertLobRowSQL, lobRows } from './lob-tables';
import { DDS_LEFTOVERS, DDS_LF, DDS_PF, ddsSetupSteps } from './dds-file';
import { RPG_CUST_PGM, RPG_DTAARA, RPG_PROC_ECHO, RPG_SRVPGM, SetupStep, rpgLeftoverCommands, rpgSetupSteps } from './rpg';

export default async function globalSetup(): Promise<void> {
  if (!haveCredentials()) return;   // without credentials the integration tests are skipped

  // Server CCSID first: if nt400 cannot convert it, every following step
  // would fail at some point with an unclear error.
  const signon = await signonConnect({
    host: process.env.IBM_HOST!, user: process.env.IBM_USER!, password: process.env.IBM_PASSWORD!,
  });
  const ccsidProblem = serverCcsidProblem(signon.signonInfo.serverCCSID);
  if (ccsidProblem) throw new Error(ccsidProblem);

  const session = await openBatterySession();
  try {
    if (!(await objectExists(session, SAMPLE_LIB, SAMPLE_FILE, '*FILE'))) {
      throw new Error(sampleFileMissingMessage());
    }

    const interactive = isInteractive();
    let lib = testLib();
    let libCreatedByRun = false;

    console.log(`\n[battery] test library: ${lib}`);
    for (;;) {
      if (!(await libraryExists(session, lib))) {
        await runCLOrThrow(session, `CRTLIB LIB(${lib}) TEXT('nt400: test battery')`);
        libCreatedByRun = true;
        console.log(`[battery] ${lib} created`);
        break;
      }
      if (!interactive) {
        console.log(`[battery] ${lib} already exists: using it (no terminal to ask; another library with IBM_TEST_LIB)`);
        break;
      }
      const answer = await ask(
        `[battery] Library ${lib} already exists. Enter = use it, or type the name of another library: `);
      if (answer === '') break;
      const check = checkTestLibName(answer);
      if (!check.ok) { console.log(`[battery] ${check.error}`); continue; }
      lib = check.name;
    }
    process.env.IBM_TEST_LIB = lib;

    // An existing journal is used with its receivers; the receiver
    // NT4RCV is needed only by a new journal.
    const created: string[] = [];
    if (!(await objectExists(session, lib, BATTERY_JOURNAL, '*JRN'))) {
      if (!(await objectExists(session, lib, BATTERY_RECEIVER, '*JRNRCV'))) {
        await runCLOrThrow(session,
          `CRTJRNRCV JRNRCV(${lib}/${BATTERY_RECEIVER}) TEXT('nt400: test battery')`);
        created.push(`*JRNRCV ${BATTERY_RECEIVER}`);
      }
      await runCLOrThrow(session,
        `CRTJRN JRN(${lib}/${BATTERY_JOURNAL}) JRNRCV(${lib}/${BATTERY_RECEIVER}) TEXT('nt400: test battery')`);
      created.push(`*JRN ${BATTERY_JOURNAL}`);
    }
    console.log(`[battery] journal ${lib}/${BATTERY_JOURNAL}: ` +
      (created.length ? `created (${created.join(', ')})` : 'already existed, using it'));

    const rpg = await runCL(session, 'CHKOBJ OBJ(QSYS/CRTRPGMOD) OBJTYPE(*CMD)');
    const rpgCompiler = rpg.success;
    process.env.IBM_TEST_RPG = rpgCompiler ? '1' : '0';
    console.log(`[battery] RPG ILE compiler: ${rpgCompiler ? 'present' : 'missing (RPG tests skipped)\n' + formatMessages(rpg)}`);

    // Types table: a copy left by an interrupted run is deleted first
    // (DLTF, CPF2105 if it is not there): CREATE OR REPLACE TABLE alone
    // keeps its rows (-803 on the key while filling).
    await runCL(session, `DLTF FILE(${lib}/${TYPES_TABLE})`);
    const started = Date.now();
    const db = await session.database();
    await db.execute(createTypesTableSQL(lib));
    created.push(`*FILE ${TYPES_TABLE}`);
    for (const sql of insertTypesRowsSQL(lib)) await db.execute(sql);
    console.log(`[battery] table ${lib}.${TYPES_TABLE}: ${TYPES_ROWS} rows (${Date.now() - started} ms)`);

    // Transaction tables: a copy left by an interrupted run is deleted
    // (DLTF, CPF2105 if it is not there) and recreated, so STRJRNPF
    // always starts from a table not yet journaled.
    for (const table of [TX_TABLE, TX_POOL_TABLE]) {
      await runCL(session, `DLTF FILE(${lib}/${table})`);
      await db.execute(`CREATE TABLE ${lib}.${table} ${TX_TABLE_COLUMNS}`);
      created.push(`*FILE ${table}`);
      await runCLOrThrow(session,
        `STRJRNPF FILE(${lib}/${table}) JRN(${lib}/${BATTERY_JOURNAL}) IMAGES(*BOTH)`);
    }
    console.log(`[battery] transaction tables ${TX_TABLE}, ${TX_POOL_TABLE}: journaled on ${BATTERY_JOURNAL}`);

    // SQL procedures: CREATE OR REPLACE, a copy left by an interrupted
    // run is replaced. Recorded as "*PROC": the cleanup uses DROP
    // PROCEDURE (which also removes the catalog entry).
    const procedures = createProceduresSQL(lib);
    for (const p of procedures) {
      await db.execute(p.sql);
      created.push(`*PROC ${p.name}`);
    }
    console.log(`[battery] procedure SQL: ${procedures.map(p => p.name).join(', ')}`);

    // LOB tables: deleted and recreated as the types table; the rows of
    // NT4LOB with real parameters (the LOBs go through LOB_WRITE).
    const lobTables = createLobTablesSQL(lib);
    for (const t of lobTables) {
      await runCL(session, `DLTF FILE(${lib}/${t.name})`);
      await db.execute(t.sql);
      created.push(`*FILE ${t.name}`);
    }
    const rows = lobRows();
    for (const row of rows) await db.execute(insertLobRowSQL(lib), [row.ID, row.NOTE, row.DOC]);
    console.log(`[battery] LOB tables: ${lobTables.map(t => t.name).join(', ')} (${rows.length} rows in ${lobTables[0].name})`);

    // Files from DDS: the leftovers of an interrupted run are deleted
    // (DLTF, CPF2105 if they are not there), then sources, CRTPF, rows, CRTLF.
    for (const name of DDS_LEFTOVERS) await runCL(session, `DLTF FILE(${lib}/${name})`);
    const runStep = async (step: SetupStep) => {
      if (step.cl && step.listing) await runCompileOrThrow(session, step.cl, step.listing);
      else if (step.cl && step.optional) await runCL(session, step.cl);
      else if (step.cl) await runCLOrThrow(session, step.cl);
      if (step.sql) await db.execute(step.sql);
      if (step.created) created.push(step.created);
    };
    for (const step of ddsSetupSteps(lib)) await runStep(step);
    console.log(`[battery] files from DDS: physical ${DDS_PF}, logical ${DDS_LF}`);

    // RPG ILE: leftovers deleted, then source, module, service program,
    // data area, external stored procedure and program. Without the
    // compiler: nothing, RPG tests skipped.
    if (rpgCompiler) {
      for (const cl of rpgLeftoverCommands(lib)) await runCL(session, cl);
      for (const step of rpgSetupSteps(lib)) await runStep(step);
      console.log(`[battery] RPG: service program ${RPG_SRVPGM}, data area ${RPG_DTAARA}, external procedure ${RPG_PROC_ECHO}, program ${RPG_CUST_PGM}`);
    }

    const state: BatteryState = { lib, libCreatedByRun, created, rpgCompiler };
    setBatteryState(state);
  } finally {
    session.close();
  }
}
