/**
 * Spooled files (Network Print Server) — REAL connection (port 8474).
 * It works only in the output queues <lib>/NT4SPQ, <lib>/NT4SPQ2 and
 * <lib>/NT4SPQF and with the printer file <lib>/NT4SPF, which it creates
 * and deletes (commands through the Remote Command Server).
 */
import { signonConnect } from '../../src/connection/socket';
import { CommandConnection } from '../../src/command/command-connection';
import { SpoolConnection, SpoolError, SpooledFile } from '../../src/spool/spool';
import { NP_ATTR } from '../../src/spool/datastream';
import { EbcdicConverter } from '../../src/signon/ebcdic';
import { testLib } from './support/battery';

const host     = process.env.IBM_HOST;
const user     = process.env.IBM_USER;
const password = process.env.IBM_PASSWORD;
const haveCredentials = host && user && password;

const LIB  = testLib();
const Q1   = `${LIB}/NT4SPQ`;
const Q2   = `${LIB}/NT4SPQ2`;
/** Output queue of the spooled files of different formats (AFPDS, IPDS, *USERASCII). */
const QF   = `${LIB}/NT4SPQF`;
const PRTF = `${LIB}/NT4SPF`;

/**
 * Two-page SCS document as JT400's SCS5256Writer writes it: the control
 * 2B C8 01 at the start of each page, EBCDIC 280 lines ended by NL (0x15),
 * the first page ended by FF (0x0C).
 */
const SMALL_PAGES = [['NT400 SPOOL TEST - PAGE 1', "second line of page 1: it's fine"], ['NT400 SPOOL TEST - PAGE 2']];
const ebcdic280 = (s: string): Buffer => EbcdicConverter.encodeString(s, 280);

function scsTwoPages(): Buffer {
  const pageStart = Buffer.from('2bc801', 'hex');
  const NL = Buffer.from([0x15]);
  const FF = Buffer.from([0x0c]);
  return Buffer.concat([
    pageStart, ebcdic280(SMALL_PAGES[0][0]), NL, ebcdic280(SMALL_PAGES[0][1]), NL, FF,
    pageStart, ebcdic280(SMALL_PAGES[1][0]), NL,
  ]);
}

/** Position after each line of `lines` found in `buf` in order, -1 if one is missing. */
function linesInOrder(buf: Buffer, lines: string[]): number {
  let pos = 0;
  for (const l of lines) {
    const at = buf.indexOf(ebcdic280(l), pos);
    if (at < 0) return -1;
    pos = at + l.length;
  }
  return pos;
}

/** Minimal SCS: EBCDIC 280 lines ended by NL (0x15), pages ended by FF (0x0C). */
function scs(pageLines: string[][]): Buffer {
  const parts: Buffer[] = [];
  for (const lines of pageLines) {
    for (const r of lines) parts.push(EbcdicConverter.encodeString(r, 280), Buffer.from([0x15]));
    parts.push(Buffer.from([0x0c]));
  }
  return Buffer.concat(parts);
}

(haveCredentials ? describe : describe.skip)('Spooled files', () => {

  let sp: SpoolConnection;
  let cmd: CommandConnection;
  let smallFile: SpooledFile;

  async function command(c: string, tolerate = false): Promise<void> {
    const r = await cmd.runCommand(c);
    if (!r.success && !tolerate) {
      throw new Error(`${c}: ${r.messages.map(m => `${m.id} ${m.text}`).join(' | ')}`);
    }
  }

  async function cleanup(): Promise<void> {
    for (const q of [Q1, Q2, QF]) {
      await command(`CLROUTQ OUTQ(${q})`, true);
      await command(`DLTOUTQ OUTQ(${q})`, true);
    }
    await command(`DLTF FILE(${PRTF})`, true);
  }

  const expectError = (p: Promise<unknown>): Promise<SpoolError> => p.then(
    () => { throw new Error('a SpoolError was expected'); },
    (e) => { expect(e).toBeInstanceOf(SpoolError); return e as SpoolError; }
  );

  beforeAll(async () => {
    const signon = await signonConnect({ host: host!, user: user!, password: password! });
    const opts = { host: host!, user: user!, profileToken: signon.profileToken };
    cmd = await CommandConnection.open(opts);
    sp  = await SpoolConnection.open(opts);    // without NLV: the server uses its own
    console.log(`  Job: ${sp.jobName} — ${sp.serverLevel}, CCSID ${sp.ccsid}`);
    await cleanup();
    await command(`CRTOUTQ OUTQ(${Q1}) TEXT('nt400 test spool')`);
    await command(`CRTOUTQ OUTQ(${Q2}) TEXT('nt400 test spool')`);
    await command(`CRTOUTQ OUTQ(${QF}) TEXT('nt400 test spool')`);
    await command(`CRTPRTF FILE(${PRTF}) TEXT('nt400 test spool')`);
  }, 60000);

  afterAll(async () => {
    if (cmd) await cleanup();
    sp?.close();
    cmd?.close();
  }, 60000);

  it('connection: QNPSERVS job, level and CCSID of the server', () => {
    expect(sp.jobName).toMatch(/^\d{6}\/\w+\/QNPSERVS$/);
    expect(sp.serverLevel).toMatch(/^V\dR\dM\d$/);
    expect(sp.ccsid).toBeGreaterThan(0);
  });

  it('create with JT400-style SCS data → list (default and with user data) → attributes', async () => {
    smallFile = await sp.create(scsTwoPages(), { printerFile: PRTF, queue: Q1, userData: 'NT4TEST' });
    expect(smallFile.name).toBe('NT4SPF');
    expect(smallFile.number).toBeGreaterThan(0);
    expect(smallFile.created).toBeInstanceOf(Date);

    const all = await sp.list({ user: '*ALL', queue: Q1 });
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({
      name: 'NT4SPF', number: smallFile.number, jobNumber: smallFile.jobNumber, status: '*READY', pages: 2,
      outputQueue: Q1, printerFile: PRTF, deviceType: '*SCS', copies: 1,
    });
    expect(all[0].userData).toBeUndefined();     // not among the 80 default attributes

    const withUserData = await sp.list({
      user: '*CURRENT', queue: Q1, userData: 'NT4TEST', attributes: [104, 105, 111, 116],
    });
    expect(withUserData.map(f => [f.name, f.userData, f.pages])).toEqual([['NT4SPF', 'NT4TEST', 2]]);
    expect(await sp.list({ user: '*ALL', queue: Q1, userData: 'OTHER' })).toEqual([]);

    const a = await sp.getAttributes({
      name: smallFile.name, number: smallFile.number, jobName: smallFile.jobName,
      jobUser: smallFile.jobUser, jobNumber: smallFile.jobNumber,
    });
    expect(a).toMatchObject({ status: '*READY', pages: 2, userData: 'NT4TEST', outputQueue: Q1 });
    expect(a.attributes.get(NP_ATTR.PAGE_LENGTH)).toBe(66);
    expect(a.attributes.get(NP_ATTR.JOB_SYSTEM)).toBe(smallFile.jobSystem);
  }, 30000);

  it('raw read, readTransformed (text) and readPage', async () => {
    const raw = await sp.read(smallFile);
    // The server puts its own SCS controls in front and may rewrite the
    // controls between the lines: the test checks the lines, in order.
    console.log(`  raw (${raw.length} bytes, written ${scsTwoPages().length}): ${raw.toString('hex')}`);
    expect(linesInOrder(raw, SMALL_PAGES.flat())).toBeGreaterThan(0);

    const text = (await sp.readTransformed(smallFile)).toString('latin1');
    expect(text).toContain('NT400 SPOOL TEST - PAGE 1\r\n');
    expect(text).toContain('NT400 SPOOL TEST - PAGE 2\r\n');

    const reader = await sp.openPages(smallFile);
    expect(reader.pages).toBe(2);
    const p1 = await reader.read(1);
    const p2 = await reader.read(2);
    await reader.close();
    console.log(`  page 1: ${p1.toString('hex')}\n  page 2: ${p2.toString('hex')}`);
    expect(linesInOrder(p1, SMALL_PAGES[0])).toBeGreaterThan(0);
    expect(linesInOrder(p2, SMALL_PAGES[1])).toBeGreaterThan(0);
    expect(p2.includes(ebcdic280(SMALL_PAGES[0][0]))).toBe(false);
    expect(p1.length).toBeGreaterThan(p2.length);
    expect(await sp.readPage(smallFile, 2)).toEqual(p2);
  }, 30000);

  it('large spooled file: minimal SCS, reads in blocks of 64 KB', async () => {
    const lines = Array.from({ length: 3000 }, (_, i) => `line ${String(i + 1).padStart(5, '0')} ` + 'x'.repeat(90));
    const pageLines: string[][] = [];
    for (let i = 0; i < lines.length; i += 60) pageLines.push(lines.slice(i, i + 60));
    const data = scs(pageLines);
    expect(data.length).toBeGreaterThan(200000);

    const large = await sp.create(data, { printerFile: PRTF, queue: Q1, userData: 'NT4BIG' });
    try {
      const a = await sp.getAttributes(large);
      console.log(`  large spool: ${data.length} bytes written, pages=${a.pages}, status=${a.status}`);
      expect(a.status).toBe('*READY');
      expect(a.pages).toBe(50);

      // The server does not return the minimal SCS as it was written: the
      // test checks that every line is there, in order.
      const raw = await sp.read(large);
      const ebc = (s: string): Buffer => EbcdicConverter.encodeString(s, 280);
      let pos = 0;
      for (const r of lines) {
        const at = raw.indexOf(ebc(r), pos);
        expect(at).toBeGreaterThanOrEqual(pos);
        pos = at + r.length;
      }
      // diagnostics: what the server puts before the first line, between two
      // lines, at the page break and at the end
      const r1 = raw.indexOf(ebc(lines[0])), r2 = raw.indexOf(ebc(lines[1]));
      const r61 = raw.indexOf(ebc(lines[60]));
      const end60 = raw.indexOf(ebc(lines[59])) + lines[59].length;
      console.log(`  raw: ${raw.length} bytes\n` +
        `    before line 1:      ${raw.subarray(0, r1).toString('hex')}\n` +
        `    between lines 1-2:  ${raw.subarray(r1 + lines[0].length, r2).toString('hex')}\n` +
        `    between lines 60-61: ${raw.subarray(end60, r61).toString('hex')}\n` +
        `    last 32 bytes:      ${raw.subarray(raw.length - 32).toString('hex')}`);

      const text = (await sp.readTransformed(large)).toString('latin1');
      expect(text).toContain('line 00001 ');
      expect(text).toContain('line 03000 ');
    } finally {
      await sp.delete(large);
    }
  }, 60000);

  it('hold, release, change attributes, move', async () => {
    await sp.hold(smallFile);
    expect((await sp.getAttributes(smallFile)).status).toBe('*HELD');
    await sp.release(smallFile);
    expect((await sp.getAttributes(smallFile)).status).toBe('*READY');

    await sp.changeAttributes(smallFile, { copies: 2, formType: 'NT4FORM', userData: 'NT4MOD' });
    expect(await sp.getAttributes(smallFile)).toMatchObject({ copies: 2, formType: 'NT4FORM', userData: 'NT4MOD' });

    await sp.move(smallFile, Q2);
    expect((await sp.getAttributes(smallFile)).outputQueue).toBe(Q2);
    expect(await sp.list({ user: '*ALL', queue: Q1 })).toEqual([]);
    expect((await sp.list({ user: '*ALL', queue: Q2 })).map(f => f.number)).toEqual([smallFile.number]);
  }, 30000);

  it('errors: nonexistent spooled file, nonexistent queue, unqualified name', async () => {
    const e1 = await expectError(sp.getAttributes({ ...smallFile, name: 'NOSUCHSPLF', number: 9999 }));
    console.log(`  nonexistent: ${e1.message}`);
    expect(e1.messageId).toBe('CPF3C40');

    const e2 = await expectError(sp.list({ user: '*ALL', queue: `${LIB}/NOSUCHOUTQ` }));
    expect(e2.messageId).toBe('CPF9801');

    await expect(sp.list({ queue: 'NT4SPQ' })).rejects.toThrow(/not qualified/);
  }, 30000);

  it('delete; empty queue list', async () => {
    await sp.delete(smallFile);
    expect(await sp.list({ user: '*ALL', queue: Q2 })).toEqual([]);
    // deleted spooled file: CPF3344 (no longer in the system), different
    // from CPF3C40 of one that never existed
    const e = await expectError(sp.getAttributes(smallFile));
    console.log(`  after the delete: ${e.message}`);
    expect(e.messageId).toBe('CPF3344');
  }, 30000);

  describe('formats: SCS, AFPDS, IPDS, *USERASCII', () => {
    const files: Record<string, SpooledFile> = {};
    const userAsciiData = Buffer.from("NT400 USERASCII - PAGE 1\r\nASCII line: it's fine\r\n\fNT400 USERASCII - PAGE 2\r\n\f", 'latin1');

    /** QPDSPLIB spooled file of the given type, produced by the system (DSPLIB with OVRPRTF). */
    async function fromSystem(devtype: string, userData: string): Promise<void> {
      await command(`OVRPRTF FILE(QPDSPLIB) DEVTYPE(${devtype}) OUTQ(${QF}) USRDTA(${userData}) OVRSCOPE(*JOB)`);
      try {
        await command(`DSPLIB LIB(${LIB}) OUTPUT(*PRINT)`);
      } finally {
        await command('DLTOVR FILE(QPDSPLIB) LVL(*JOB)');
      }
    }

    beforeAll(async () => {
      await fromSystem('*SCS', 'NT4SCS');
      await fromSystem('*AFPDS', 'NT4AFP');
      await fromSystem('*IPDS', 'NT4IPDS');
      await sp.create(userAsciiData, { printerFile: PRTF, queue: QF, userData: 'NT4UASC', deviceType: '*USERASCII' });
      for (const f of await sp.list({ user: '*ALL', queue: QF })) files[f.deviceType ?? '?'] = f;
      console.log(`  formats: ${Object.keys(files).join(', ')}`);
    }, 60000);

    it('one spooled file per type', () => {
      expect(Object.keys(files).sort()).toEqual(['*AFPDS', '*IPDS', '*SCS', '*USERASCII']);
    });

    it('SCS: PDF (Transform Services) and PCL (*HP4); no AFP stream', async () => {
      const pdf = await sp.readPdf(files['*SCS']);
      expect(pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
      const pcl = await sp.readTransformed(files['*SCS'], { mfgType: '*HP4' });
      expect(pcl.subarray(0, 2).toString('latin1')).toBe('\u001bE');
      expect((await expectError(sp.readAfp(files['*SCS']))).code).toBe('NOT_AFPDS');
    }, 30000);

    it('AFPDS: raw, text, PDF, AFP stream with and without resources', async () => {
      const f = files['*AFPDS'];
      const raw = await sp.read(f);
      expect(raw[0]).toBe(0x5a);
      expect((await sp.readTransformed(f)).toString('latin1')).toContain(LIB);
      expect((await sp.readPdf(f)).subarray(0, 5).toString('latin1')).toBe('%PDF-');
      const afp = await sp.readAfp(f);
      expect(afp[0]).toBe(0x5a);
      expect(afp.length).toBeGreaterThan(raw.length);                   // resources embedded
      expect(await sp.readAfp(f, { mergeResources: false })).toEqual(raw);
      // id without type: readAfp asks the server for attribute 90
      const bare = { name: f.name, number: f.number, jobName: f.jobName, jobUser: f.jobUser, jobNumber: f.jobNumber };
      expect((await sp.readAfp(bare)).length).toBe(afp.length);
    }, 30000);

    it('IPDS: raw only; text and PCL → RC 31, PDF → CPF6DF8, AFP → NOT_AFPDS', async () => {
      const f = files['*IPDS'];
      expect((await sp.read(f)).length).toBeGreaterThan(0);
      expect((await expectError(sp.readTransformed(f))).rc).toBe(31);
      expect((await expectError(sp.readTransformed(f, { mfgType: '*HP4' }))).rc).toBe(31);
      expect((await expectError(sp.readPdf(f))).messageId).toBe('CPF6DF8');
      const bare = { name: f.name, number: f.number, jobName: f.jobName, jobUser: f.jobUser, jobNumber: f.jobNumber };
      expect((await expectError(sp.readAfp(bare))).code).toBe('NOT_AFPDS');
    }, 30000);

    it('*USERASCII: the bytes written come back identical; pages → RC 33, text → RC 31', async () => {
      const f = files['*USERASCII'];
      expect(await sp.read(f)).toEqual(userAsciiData);
      expect((await expectError(sp.openPages(f))).rc).toBe(33);
      expect((await expectError(sp.readTransformed(f))).rc).toBe(31);
    }, 30000);

    it('after all the errors the connection still answers correctly', async () => {
      expect((await sp.list({ user: '*ALL', queue: QF })).length).toBe(4);
    }, 30000);
  });

  it('nlv option: CHANGE ATTRIBUTES 180 like JT400', async () => {
    const signon = await signonConnect({ host: host!, user: user!, password: password! });
    const sp2 = await SpoolConnection.open({ host: host!, user: user!, profileToken: signon.profileToken, nlv: '2932' });
    try {
      expect(await sp2.list({ user: '*ALL', queue: Q1 })).toEqual([]);
    } finally {
      sp2.close();
    }
  }, 30000);
});
