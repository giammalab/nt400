/**
 * Object names with the variant characters.
 *
 * In IBM i object names the special characters are three BYTES: 0x5B,
 * 0x7B, 0x7C. The character depends on the CCSID: $ # @ in 37, $ £ § in
 * 280, $ £ à in 297... nt400 encodes the names in the CCSID of the server,
 * as JT400, and before sending it rejects the 37 spelling where that CCSID
 * does not allow it. Data Queue, Program Call and service program compare
 * the bytes of the name without converting them, and CL accepts only the
 * national spelling.
 *
 * Objects: only in the test library, names 'N4' + 4 random letters +
 * index + character, created in CL (text converted by the server, so in
 * the national spelling). No preventive deletions: afterAll deletes only
 * the objects THIS run created. The sources are in QTEMP.
 */

import { signonConnect } from '../../src/connection/socket';
import { CommandConnection } from '../../src/command/command-connection';
import { callProgram } from '../../src/program/program-call';
import { callServiceProgram, ReturnValueFormat } from '../../src/program/service-program-call';
import { DataQueueConnection } from '../../src/dataqueue/data-queue';
import { SpoolConnection } from '../../src/spool/spool';
import { IBMiDatabase } from '../../src/database/db-connection';
import { getConverter, ObjectNameError } from '../../src/ccsid';
import { testLib } from './support/battery';

const host     = process.env.IBM_HOST;
const user     = process.env.IBM_USER;
const password = process.env.IBM_PASSWORD;
const haveCredentials = host && user && password;

const LIB = testLib();
const VARIANT_BYTES = [0x5b, 0x7b, 0x7c];
const RND = Array.from({ length: 4 }, () => String.fromCharCode(65 + Math.floor(Math.random() * 26))).join('');

(haveCredentials ? describe : describe.skip)('Object names with variant characters', () => {
  let cmd: CommandConnection;
  let dq: DataQueueConnection;
  let spool: SpoolConnection;
  let db: IBMiDatabase;
  let profileToken: Buffer;
  let ccsid = 0;
  /** Spelling of the three bytes in the CCSID of the server and in 37. */
  let national = '';
  let in37 = '';
  /** Delete commands for the objects created by this run only. */
  const cleanup: string[] = [];
  let haveModule = false;

  const base = () => ({ host: host!, user: user!, profileToken });

  /** CL command (UTF-16 text: the server converts it); if it succeeds and there is `undo`, it records it. */
  async function run(command: string, undo?: string): Promise<void> {
    const r = await cmd.runCommand(command);
    if (!r.success) throw new Error(`${command}: ${r.messages.map(m => `${m.id} ${m.text}`).join(' | ')}`);
    if (undo) cleanup.push(undo);
  }

  beforeAll(async () => {
    const signon = await signonConnect({ host: host!, user: user!, password: password! });
    profileToken = signon.profileToken;
    ccsid = signon.signonInfo.serverCCSID;
    cmd   = await CommandConnection.open({ ...base(), serverCCSID: ccsid });
    dq    = await DataQueueConnection.open({ ...base(), serverCCSID: ccsid });
    spool = await SpoolConnection.open(base());
    db    = await IBMiDatabase.open({ ...base(), serverCCSID: ccsid });
    national = getConverter(ccsid).decode(Buffer.from(VARIANT_BYTES));
    in37     = getConverter(37).decode(Buffer.from(VARIANT_BYTES));
    console.log(`  CCSID signon ${ccsid}, Command Server ${cmd.serverCCSID}, spool ${spool.ccsid}; ` +
                `bytes 5B 7B 7C = "${national}" (in 37 "${in37}"); objects N4${RND}*`);

    await run('CRTSRCPF FILE(QTEMP/QCLSRC) RCDLEN(112) MBR(*FILE)');
    await run("RUNSQL SQL('INSERT INTO QTEMP/QCLSRC (SRCSEQ, SRCDTA) VALUES(1, ''PGM''), (2, ''ENDPGM'')') COMMIT(*NONE)");
    await run('CRTCLMOD MODULE(QTEMP/NT4MOD) SRCFILE(QTEMP/QCLSRC) SRCMBR(QCLSRC)');
    haveModule = true;
  }, 60000);

  afterAll(async () => {
    const failed: string[] = [];
    for (const c of cleanup.reverse()) {
      const r = await cmd.runCommand(c).catch((e: Error) => ({ success: false, messages: [{ id: '', text: e.message }] }));
      if (!r.success) failed.push(`${c}: ${r.messages.map(m => `${m.id} ${m.text}`).join(' | ')}`);
    }
    console.log(`  cleanup: ${cleanup.length - failed.length}/${cleanup.length} objects deleted` +
                (failed.length ? `\n  ${failed.join('\n  ')}` : ''));
    cmd?.close();
    dq?.close();
    spool?.close();
    if (db?.isConnected()) db.close();
  }, 60000);

  for (let i = 0; i < VARIANT_BYTES.length; i++) {
    const byteHex = VARIANT_BYTES[i].toString(16).toUpperCase();

    it(`byte 0x${byteHex}: each service finds the object with the spelling of the CCSID of the server`, async () => {
      expect(haveModule).toBe(true);
      const name = `N4${RND}${i}${national[i]}`;
      const q    = `${LIB}/${name}`;
      await run(`CRTDTAQ DTAQ(${q}) MAXLEN(10)`,                                     `DLTDTAQ DTAQ(${q})`);
      await run(`CRTCLPGM PGM(${q}) SRCFILE(QTEMP/QCLSRC) SRCMBR(QCLSRC)`,            `DLTPGM PGM(${q})`);
      await run(`CRTSRVPGM SRVPGM(${q}) MODULE(QTEMP/NT4MOD) EXPORT(*ALL)`,           `DLTSRVPGM SRVPGM(${q})`);
      await run(`CRTOUTQ OUTQ(${q})`,                                                 `DLTOUTQ OUTQ(${q})`);

      expect((await dq.queue(LIB, name).getAttributes()).maxEntryLength).toBe(10);
      expect((await cmd.callProgram(LIB, name, [])).success).toBe(true);
      expect((await cmd.callServiceProgram(LIB, name, 'NT4MOD', ReturnValueFormat.NO_RETURN_VALUE, [])).success).toBe(true);
      expect(Array.isArray(await spool.list({ queue: q, user: '*ALL' }))).toBe(true);
      // one-shot: the name is encoded with the CCSID of the Exchange Attributes reply
      expect((await callProgram(base(), LIB, name, [])).success).toBe(true);
      expect((await callServiceProgram(base(), LIB, name, 'NT4MOD', ReturnValueFormat.NO_RETURN_VALUE, [])).success)
        .toBe(true);
    }, 60000);

    it(`byte 0x${byteHex}: the 37 spelling, if different, gives ObjectNameError before sending`, async () => {
      if (national[i] === in37[i]) return;            // e.g. $ in 280: same byte, nothing to reject
      const alias = `N4${RND}${i}${in37[i]}`;
      const expectedValue = { code: 'VARIANT_SPELLING' };
      const all = [
        dq.queue(LIB, alias).getAttributes(),
        cmd.callProgram(LIB, alias, []),
        cmd.callServiceProgram(LIB, alias, 'NT4MOD', ReturnValueFormat.NO_RETURN_VALUE, []),
        spool.list({ queue: `${LIB}/${alias}`, user: '*ALL' }),
        callProgram(base(), LIB, alias, []),
        callServiceProgram(base(), LIB, alias, 'NT4MOD', ReturnValueFormat.NO_RETURN_VALUE, []),
      ];
      for (const p of all) {
        const err = await p.then(() => null, (e: unknown) => e);
        expect(err).toBeInstanceOf(ObjectNameError);
        expect(err).toMatchObject(expectedValue);
        expect((err as Error).message).toContain(`is written '${national[i]}'`);
      }
      console.log(`  ${((await dq.queue(LIB, alias).getAttributes().catch((e: Error) => e)) as Error).message}`);
      // CL rejects the same spelling (CPD0078): nt400 behaves as CL
      const cl = await cmd.runCommand(`CRTDTAQ DTAQ(${LIB}/N4${RND}${i + 5}${in37[i]}) MAXLEN(10)`);
      if (cl.success) cleanup.push(`DLTDTAQ DTAQ(${LIB}/N4${RND}${i + 5}${in37[i]})`);
      expect(cl.success).toBe(false);
    }, 60000);
  }

  it('Data Queue: create and delete via the protocol with a variant character in the name', async () => {
    const name = `N4${RND}9${national[1]}`;
    const queueObj = dq.queue(LIB, name);
    await queueObj.create({ maxEntryLength: 10 });
    cleanup.push(`DLTDTAQ DTAQ(${LIB}/${name})`);         // safety net if the delete fails
    try {
      const r = await db.query(
        `SELECT HEX(OBJNAME) AS H FROM TABLE(QSYS2.OBJECT_STATISTICS('${LIB}', '*DTAQ')) X ` +
        `WHERE OBJNAME LIKE 'N4${RND}9%'`
      );
      expect(r.rows.map(x => String(x.H).trim())).toEqual([getConverter(ccsid).encode(name).toString('hex').toUpperCase()]);
      expect(String(r.rows[0].H).trim().endsWith('7B')).toBe(true);
    } finally {
      await queueObj.delete();
      cleanup.pop();
    }
    const err = await queueObj.getAttributes().catch((e: Error) => e);
    expect((err as Error).message).toMatch(/CPF9801/);
  }, 60000);
});
