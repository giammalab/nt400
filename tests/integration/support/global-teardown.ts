/**
 * Closing of the integration test battery: it runs once, after all the
 * integration suites.
 *
 * IBM_TEST_END (see battery.ts):
 *   keep    the library stays, emptied of the objects created by the run
 *           (default without a terminal);
 *   delete  the library is deleted, journals and receivers included;
 *   ask     the operator is asked (default with a terminal; Enter = keep).
 *
 * Errors do not interrupt the closing: they are printed, so whoever ran
 * the tests sees what is left on the system.
 */

import { IBMiSession } from '../../../src/session/ibmi-session';
import {
  EndAction, ask, formatMessages, getBatteryState, isInteractive,
  openBatterySession, resolveEndAction, runCL,
} from './battery';

export default async function globalTeardown(): Promise<void> {
  const state = getBatteryState();
  if (!state) return;   // preparation not run (no credentials)

  let action: EndAction = resolveEndAction(process.env.IBM_TEST_END, isInteractive());
  if (action === 'ask') {
    const origin = state.libCreatedByRun ? 'created by this run' : 'already existed before the run';
    const answer = await ask(
      `\n[battery] Library ${state.lib} (${origin}). ` +
      `Enter or K = keep it, emptied of the objects of the run; D = delete it: `);
    action = /^d/i.test(answer) ? 'delete' : 'keep';
  }

  const session = await openBatterySession();
  try {
    if (action === 'delete') await deleteLibrary(session, state.lib);
    else await deleteCreatedObjects(session, state.lib, state.created);
  } finally {
    session.close();
  }
}

/** Runs a cleanup command; an error is printed, not thrown. */
async function cleanup(session: IBMiSession, command: string): Promise<boolean> {
  const r = await runCL(session, command);
  if (!r.success) console.log(`[battery] FAILED: ${command}\n${formatMessages(r)}`);
  return r.success;
}

/** keep: deletes, in reverse order, only the objects created by the run. */
async function deleteCreatedObjects(session: IBMiSession, lib: string, created: string[]): Promise<void> {
  for (const entry of [...created].reverse()) {
    const [type, name] = entry.split(' ');
    switch (type) {
      case '*JRN':
        await runCL(session, `ENDJRNPF FILE(*ALL) JRN(${lib}/${name})`);   // no journaled file: expected error, ignored
        await cleanup(session, `DLTJRN JRN(${lib}/${name})`);
        break;
      case '*JRNRCV':
        await cleanup(session, `DLTJRNRCV JRNRCV(${lib}/${name}) DLTOPT(*IGNINQMSG)`);
        break;
      case '*FILE':
        await cleanup(session, `DLTF FILE(${lib}/${name})`);
        break;
      case '*PROC':   // SQL procedure: DROP also removes it from the catalog
        await dropProcedure(session, lib, name);
        break;
      default:
        await cleanup(session, `DLTOBJ OBJ(${lib}/${name}) OBJTYPE(${type})`);
    }
  }
  console.log(`[battery] ${lib} kept; objects of the run deleted: ${created.length ? created.join(', ') : 'none'}`);
}

/** DROP PROCEDURE; an error is printed, not thrown. */
async function dropProcedure(session: IBMiSession, lib: string, name: string): Promise<void> {
  try {
    const db = await session.database();
    await db.execute(`DROP PROCEDURE ${lib}.${name}`);
  } catch (err) {
    console.log(`[battery] FAILED: DROP PROCEDURE ${lib}.${name}\n  ${(err as Error).message}`);
  }
}

/**
 * delete: first journals and receivers (a receiver never saved would
 * stop DLTLIB on an inquiry message), then the library.
 */
async function deleteLibrary(session: IBMiSession, lib: string): Promise<void> {
  const db = await session.database();
  const r = await db.query(
    `SELECT OBJNAME AS NAME, OBJTYPE AS TYPE FROM TABLE(QSYS2.OBJECT_STATISTICS('${lib}', '*JRN *JRNRCV')) X`);
  const rows = r.rows as Array<{ NAME: string; TYPE: string }>;
  for (const row of rows.filter(x => x.TYPE.trim() === '*JRN')) {
    const name = row.NAME.trim();
    await runCL(session, `ENDJRNPF FILE(*ALL) JRN(${lib}/${name})`);
    await cleanup(session, `DLTJRN JRN(${lib}/${name})`);
  }
  for (const row of rows.filter(x => x.TYPE.trim() === '*JRNRCV')) {
    await cleanup(session, `DLTJRNRCV JRNRCV(${lib}/${row.NAME.trim()}) DLTOPT(*IGNINQMSG)`);
  }
  if (await cleanup(session, `DLTLIB LIB(${lib})`)) console.log(`[battery] ${lib} deleted`);
}
