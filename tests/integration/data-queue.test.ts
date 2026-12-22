/**
 * Data Queue — REAL connection (port 8472). Creates and deletes two test
 * queues in the test library: NT4DQ (FIFO) and NT4KDQ (keyed).
 */
import { signonConnect } from '../../src/connection/socket';
import { DataQueueConnection, DataQueue, DataQueueError } from '../../src/dataqueue/data-queue';
import { ObjectNameError } from '../../src/ccsid';
import { testLib } from './support/battery';

const host     = process.env.IBM_HOST;
const user     = process.env.IBM_USER;
const password = process.env.IBM_PASSWORD;
const haveCredentials = host && user && password;

const LIB = testLib();

(haveCredentials ? describe : describe.skip)('Data Queue', () => {

  let conn: DataQueueConnection;
  let fifo: DataQueue;
  let keyed: DataQueue;

  /** Deletes the queue if it exists (leftover of an interrupted run). */
  async function deleteIfExists(dq: DataQueue): Promise<void> {
    try {
      await dq.delete();
    } catch (err) {
      if (!(err instanceof DataQueueError)) throw err;
      console.log(`  (pulizia ${dq.name}: ${err.message})`);
    }
  }

  beforeAll(async () => {
    const signon = await signonConnect({ host: host!, user: user!, password: password! });
    conn = await DataQueueConnection.open({
      host: host!, user: user!,
      profileToken: signon.profileToken,
      serverCCSID:  signon.signonInfo.serverCCSID,
    });
    console.log(`  Job: ${conn.jobName}`);
    fifo  = conn.queue(LIB, 'NT4DQ');
    keyed = conn.queue(LIB, 'NT4KDQ');
    await deleteIfExists(fifo);
    await deleteIfExists(keyed);
  }, 30000);

  afterAll(async () => {
    if (conn?.isConnected()) {
      await deleteIfExists(fifo);
      await deleteIfExists(keyed);
      conn.close();
    }
  }, 30000);

  it('create + attributes (FIFO, with sender information)', async () => {
    await fifo.create({ maxEntryLength: 100, saveSenderInfo: true, description: 'nt400 test fifo' });
    expect(await fifo.getAttributes()).toEqual({
      maxEntryLength: 100, saveSenderInfo: true, type: 'fifo', keyLength: 0,
      forceToAuxStorage: false, description: 'nt400 test fifo',
    });
  }, 20000);

  it('create of a queue that already exists → DataQueueError with message id', async () => {
    const err = await fifo.create({ maxEntryLength: 100 }).catch(e => e);
    console.log(`  duplicate create: ${err.message}`);
    expect(err).toBeInstanceOf(DataQueueError);
    expect(err.messageId).toMatch(/^CPF/);
  }, 20000);

  it('empty queue: read and peek without wait → null', async () => {
    expect(await fifo.read()).toBeNull();
    expect(await fifo.peek()).toBeNull();
  }, 20000);

  it('write + peek (stays in the queue) + read (removed), FIFO order', async () => {
    await fifo.write('first entry');
    await fifo.write(Buffer.from('0102030405', 'hex'));

    const p = await fifo.peek();
    expect(p!.getString()).toBe('first entry');

    const a = await fifo.read();
    expect(a!.getString()).toBe('first entry');
    expect(a!.key).toBeNull();
    console.log(`  mittente: '${a!.senderInfo}'`);
    expect(a!.senderInfo).not.toBeNull();
    expect(a!.senderInfo!.length).toBe(36);

    const b = await fifo.read();
    expect(b!.data.toString('hex')).toBe('0102030405');
    expect(await fifo.read()).toBeNull();
  }, 20000);

  it('read with wait: expires after about wait seconds if the queue stays empty', async () => {
    const t0 = Date.now();
    expect(await fifo.read({ wait: 2 })).toBeNull();
    const ms = Date.now() - t0;
    console.log(`  actual wait: ${ms} ms`);
    expect(ms).toBeGreaterThanOrEqual(1500);
    expect(ms).toBeLessThan(10000);
  }, 20000);

  it('read with wait: receives the entry written meanwhile by another connection', async () => {
    const signon = await signonConnect({ host: host!, user: user!, password: password! });
    const other = await DataQueueConnection.open({
      host: host!, user: user!,
      profileToken: signon.profileToken, serverCCSID: signon.signonInfo.serverCCSID,
    });
    try {
      const pending = fifo.read({ wait: 10 });
      await new Promise(r => setTimeout(r, 500));
      await other.queue(LIB, 'NT4DQ').write('arrived');
      const e = await pending;
      expect(e!.getString()).toBe('arrived');
    } finally {
      other.close();
    }
  }, 30000);

  it('clear empties the queue', async () => {
    await fifo.write('one');
    await fifo.write('two');
    await fifo.clear();
    expect(await fifo.read()).toBeNull();
  }, 20000);

  it('keyed queue: create, write with key, read EQ / GE, clear by key', async () => {
    await keyed.create({ maxEntryLength: 50, keyLength: 5, description: 'nt400 test keyed' });
    expect(await keyed.getAttributes()).toMatchObject({ type: 'keyed', keyLength: 5 });

    await keyed.write('value A', '00010');
    await keyed.write('value B', '00020');
    await keyed.write('value C', '00030');

    const eq = await keyed.read({ key: '00020' });
    expect(eq!.getString()).toBe('value B');
    expect(eq!.getKeyString()).toBe('00020');

    expect(await keyed.read({ key: '00020' })).toBeNull();          // already removed

    const ge = await keyed.peek({ key: '00015', search: 'GE' });
    expect(ge!.getKeyString()).toBe('00030');     // 00010 and 00030 remain: only 00030 is >= 00015
    console.log(`  peek GE 00015 → key ${ge!.getKeyString()} '${ge!.getString()}'`);

    await keyed.clear('00010');
    expect(await keyed.read({ key: '00010' })).toBeNull();
    expect((await keyed.read({ key: '00030' }))!.getString()).toBe('value C');
  }, 30000);

  it('nonexistent queue → DataQueueError', async () => {
    const err = await conn.queue(LIB, 'NT4NODQ').read().catch(e => e);
    console.log(`  nonexistent queue: ${err.message}`);
    expect(err).toBeInstanceOf(DataQueueError);
    expect(err.messageId).toMatch(/^CPF/);
  }, 20000);

  it('name over 10 characters: error, the queue with the truncated name is not touched', async () => {
    // A truncating client would delete NT4LNG0000 with a delete of NT4LNG0000X.
    const shortQueue = conn.queue(LIB, 'NT4LNG0000');
    await deleteIfExists(shortQueue);
    await shortQueue.create({ maxEntryLength: 10 });
    try {
      const err = await conn.queue(LIB, 'NT4LNG0000X').delete().catch(e => e);
      console.log(`  long name: ${err.message}`);
      expect(err).toBeInstanceOf(ObjectNameError);
      expect(err.code).toBe('TOO_LONG');
      expect((await shortQueue.getAttributes()).maxEntryLength).toBe(10);   // still there
    } finally {
      await deleteIfExists(shortQueue);
    }
  }, 20000);

  it('delete: after the deletion the queue no longer exists', async () => {
    await fifo.delete();
    const err = await fifo.getAttributes().catch(e => e);
    expect(err).toBeInstanceOf(DataQueueError);
  }, 20000);
});
