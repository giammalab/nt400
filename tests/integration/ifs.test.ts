/**
 * IFS (File Server) — REAL connection (port 8473). It works only in the
 * folder /tmp/nt4ifs, which it creates and deletes.
 */
import { signonConnect } from '../../src/connection/socket';
import { IFSConnection, IFSError } from '../../src/ifs/ifs';
import { BATTERY_JOURNAL, testLib } from './support/battery';

const host     = process.env.IBM_HOST;
const user     = process.env.IBM_USER;
const password = process.env.IBM_PASSWORD;
const haveCredentials = host && user && password;

const DIR = '/tmp/nt4ifs';

(haveCredentials ? describe : describe.skip)('IFS', () => {

  let ifs: IFSConnection;

  /** Deletes the test folder with all its content (two levels). */
  async function cleanup(): Promise<void> {
    if (!(await ifs.exists(DIR))) return;
    for (const entry of await ifs.list(DIR)) {
      if (entry.type === 'directory') {
        for (const inside of await ifs.list(`${DIR}/${entry.name}`)) {
          await ifs.deleteFile(`${DIR}/${entry.name}/${inside.name}`);
        }
        await ifs.rmdir(`${DIR}/${entry.name}`);
      } else {
        await ifs.deleteFile(`${DIR}/${entry.name}`);
      }
    }
    await ifs.rmdir(DIR);
  }

  const expectError = (p: Promise<unknown>): Promise<IFSError> => p.then(
    () => { throw new Error('an IFSError was expected'); },
    (e) => { expect(e).toBeInstanceOf(IFSError); return e as IFSError; }
  );

  beforeAll(async () => {
    const signon = await signonConnect({ host: host!, user: user!, password: password! });
    ifs = await IFSConnection.open({ host: host!, user: user!, profileToken: signon.profileToken });
    console.log(`  Job: ${ifs.jobName} — datastream level ${ifs.serverDataStreamLevel}, name CCSID ${ifs.nameCCSID}`);
    await cleanup();
  }, 30000);

  afterAll(async () => {
    if (ifs?.isConnected()) {
      await cleanup();
      ifs.close();
    }
  }, 30000);

  it('mkdir; empty folder → empty list; mkdir of an existing folder → error', async () => {
    expect(await ifs.exists(DIR)).toBe(false);
    await ifs.mkdir(DIR);
    const d = await ifs.stat(DIR);
    expect(d).toMatchObject({ name: 'nt4ifs', type: 'directory' });
    expect(await ifs.list(DIR)).toEqual([]);

    const err = await expectError(ifs.mkdir(DIR));
    console.log(`  existing mkdir: ${err.message}`);
    expect(err.code).toBe('DUPLICATE_DIR_ENTRY_NAME');
  }, 20000);

  it('writeFile + stat + readFile', async () => {
    const data = Buffer.from('0102030405060708090a', 'hex');
    const before = Date.now();
    await ifs.writeFile(`${DIR}/small.bin`, data);

    const s = await ifs.stat(`${DIR}/small.bin`);
    expect(s).toMatchObject({ name: 'small.bin', type: 'file', size: 10, readOnly: false });
    // The clocks of server and client can differ: wide tolerance.
    expect(Math.abs(s!.modified.getTime() - before)).toBeLessThan(24 * 3600 * 1000);

    expect((await ifs.readFile(`${DIR}/small.bin`)).equals(data)).toBe(true);
  }, 20000);

  it('append, partial read, replacement', async () => {
    const file = `${DIR}/small.bin`;
    await ifs.writeFile(file, Buffer.from('0b0c0d0e0f', 'hex'), { mode: 'append' });
    expect((await ifs.readFile(file)).toString('hex')).toBe('0102030405060708090a0b0c0d0e0f');
    expect((await ifs.readFile(file, { offset: 8, length: 4 })).toString('hex')).toBe('090a0b0c');
    expect((await ifs.readFile(file, { offset: 12 })).toString('hex')).toBe('0d0e0f');
    expect((await ifs.readFile(file, { offset: 100 })).length).toBe(0);

    await ifs.writeFile(file, Buffer.from('ff', 'hex'));
    expect((await ifs.readFile(file)).toString('hex')).toBe('ff');
    await ifs.writeFile(file, Buffer.alloc(0));
    expect((await ifs.stat(file))!.size).toBe(0);
  }, 20000);

  it('append to a nonexistent file creates it; createNew fails if it exists', async () => {
    const file = `${DIR}/new.bin`;
    await ifs.writeFile(file, Buffer.from('aa', 'hex'), { mode: 'append' });
    expect((await ifs.readFile(file)).toString('hex')).toBe('aa');

    const err = await expectError(ifs.writeFile(file, Buffer.from('bb', 'hex'), { mode: 'createNew' }));
    console.log(`  createNew on an existing file: ${err.message}`);
    expect((await ifs.readFile(file)).toString('hex')).toBe('aa');

    await ifs.writeFile(`${DIR}/new2.bin`, Buffer.from('cc', 'hex'), { mode: 'createNew' });
    expect((await ifs.readFile(`${DIR}/new2.bin`)).toString('hex')).toBe('cc');
    await ifs.deleteFile(file);
    await ifs.deleteFile(`${DIR}/new2.bin`);
  }, 20000);

  it('UTF-8 text in a file with CCSID 1208', async () => {
    const text = 'perché così è più chiaro\n';
    await ifs.writeFile(`${DIR}/text.txt`, Buffer.from(text, 'utf8'), { ccsid: 1208 });
    expect((await ifs.readFile(`${DIR}/text.txt`)).toString('utf8')).toBe(text);
  }, 20000);

  it('large file: 3 MB in blocks of 1 MiB, read back identical', async () => {
    const data = Buffer.alloc(3 * 1000 * 1000 + 123);
    for (let i = 0; i < data.length; i++) data[i] = (i * 7 + (i >> 8)) % 251;
    await ifs.writeFile(`${DIR}/large.bin`, data);
    expect((await ifs.stat(`${DIR}/large.bin`))!.size).toBe(data.length);
    const readBack = await ifs.readFile(`${DIR}/large.bin`);
    expect(readBack.length).toBe(data.length);
    expect(readBack.equals(data)).toBe(true);
  }, 120000);

  it('small blocks (chunkSize 1000) on another connection', async () => {
    const signon = await signonConnect({ host: host!, user: user!, password: password! });
    const other = await IFSConnection.open({
      host: host!, user: user!, profileToken: signon.profileToken, chunkSize: 1000,
    });
    try {
      const data = Buffer.alloc(5432);
      for (let i = 0; i < data.length; i++) data[i] = i % 253;
      await other.writeFile(`${DIR}/blocks.bin`, data);
      expect((await other.readFile(`${DIR}/blocks.bin`)).equals(data)).toBe(true);
      expect((await other.readFile(`${DIR}/blocks.bin`, { offset: 999, length: 2002 }))
        .equals(data.subarray(999, 3001))).toBe(true);
      await other.deleteFile(`${DIR}/blocks.bin`);
    } finally {
      other.close();
    }
  }, 60000);

  it('openFile: reads and writes at explicit offsets', async () => {
    const f = await ifs.openFile(`${DIR}/large.bin`, { access: 'readwrite' });
    try {
      expect(f.size).toBe(3000123);
      expect(f.created).toBe(false);
      const before = await f.read(1000, 16);
      expect(before.length).toBe(16);
      await f.write(1004, Buffer.from('aabb', 'hex'));
      const after = await f.read(1000, 16);
      expect(after.subarray(4, 6).toString('hex')).toBe('aabb');
      expect(after.subarray(0, 4).equals(before.subarray(0, 4))).toBe(true);
      expect(after.subarray(6).equals(before.subarray(6))).toBe(true);
      expect((await f.read(f.size, 10)).length).toBe(0);          // end of file
      expect((await f.read(f.size - 3, 10)).length).toBe(3);      // read across the end
    } finally {
      await f.close();
    }
    await f.close();                                               // second close: no effect
  }, 30000);

  it('list: all the entries and filter', async () => {
    const entries = await ifs.list(DIR);
    expect(entries.map(v => v.name).sort()).toEqual(['large.bin', 'small.bin', 'text.txt']);
    expect(entries.find(v => v.name === 'large.bin')).toMatchObject({ type: 'file', size: 3000123 });
    expect((await ifs.list(DIR, '*.txt')).map(v => v.name)).toEqual(['text.txt']);
    expect(await ifs.list(DIR, '*.none')).toEqual([]);
    expect((await ifs.list(`${DIR}/`)).length).toBe(3);            // trailing '/' tolerated
  }, 20000);

  it('subfolder, rename, copy (with and without replace)', async () => {
    await ifs.mkdir(`${DIR}/sub`);
    await ifs.writeFile(`${DIR}/sub/inside.bin`, Buffer.from('414243', 'hex'));
    await ifs.rename(`${DIR}/sub/inside.bin`, `${DIR}/sub/renamed.bin`);
    expect(await ifs.exists(`${DIR}/sub/inside.bin`)).toBe(false);
    expect((await ifs.readFile(`${DIR}/sub/renamed.bin`)).toString('hex')).toBe('414243');

    await ifs.copy(`${DIR}/text.txt`, `${DIR}/copy.txt`);
    expect((await ifs.readFile(`${DIR}/copy.txt`)).toString('utf8')).toBe('perché così è più chiaro\n');

    // The target exists: without replace an error, with replace it is replaced.
    const err = await expectError(ifs.copy(`${DIR}/sub/renamed.bin`, `${DIR}/copy.txt`));
    console.log(`  copy onto an existing file without replace: ${err.message}`);
    expect((await ifs.readFile(`${DIR}/copy.txt`)).length).toBe(29);
    await ifs.copy(`${DIR}/sub/renamed.bin`, `${DIR}/copy.txt`, { replace: true });
    expect((await ifs.readFile(`${DIR}/copy.txt`)).toString('hex')).toBe('414243');

    const err2 = await expectError(ifs.rename(`${DIR}/text.txt`, `${DIR}/copy.txt`));
    console.log(`  rename onto an existing file without replace: ${err2.message}`);
    await ifs.rename(`${DIR}/copy.txt`, `${DIR}/sub/moved.txt`);       // move between folders
    expect((await ifs.list(`${DIR}/sub`)).map(v => v.name).sort()).toEqual(['moved.txt', 'renamed.bin']);

    const dir = await ifs.list(DIR, 'sub');
    expect(dir).toHaveLength(1);
    expect(dir[0].type).toBe('directory');
  }, 30000);

  it('errors: nonexistent files and folders, folder not empty', async () => {
    expect(await ifs.stat(`${DIR}/missing.bin`)).toBeNull();
    expect((await expectError(ifs.readFile(`${DIR}/missing.bin`))).code).toBe('FILE_NOT_FOUND');
    expect((await expectError(ifs.deleteFile(`${DIR}/missing.bin`))).code).toBe('FILE_NOT_FOUND');
    expect((await expectError(ifs.rmdir(`${DIR}/sub`))).code).toBe('DIR_IS_NOT_EMPTY');

    const listErr = await expectError(ifs.list(`${DIR}/missing`));
    console.log(`  list of a nonexistent folder: ${listErr.message}`);
    const file = await expectError(ifs.list(`${DIR}/text.txt`));
    console.log(`  list of a file: ${file.message}`);
    const writeErr = await expectError(ifs.writeFile(`${DIR}/missing/x.bin`, Buffer.from('00', 'hex')));
    console.log(`  write into a nonexistent folder: ${writeErr.message}`);
    await expect(ifs.stat('relative/x')).rejects.toThrow(/absolute/);
  }, 20000);

  it('QSYS.LIB: objects of a library as IFS entries', async () => {
    const file = await ifs.list(`/QSYS.LIB/${testLib()}.LIB`, '*.JRN');
    console.log(`  /QSYS.LIB/${testLib()}.LIB *.JRN: ${file.map(v => v.name).join(', ')}`);
    expect(file.map(v => v.name)).toContain(`${BATTERY_JOURNAL}.JRN`);
  }, 20000);

  it('cleanup: after the deletion the folder no longer exists', async () => {
    await cleanup();
    expect(await ifs.exists(DIR)).toBe(false);
  }, 30000);
});
