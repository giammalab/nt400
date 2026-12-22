import { callProgram } from '../../src/program/program-call';
import { ProgramParameter } from '../../src/program/parameter';
import { signonConnect } from '../../src/connection/socket';
import { EbcdicConverter } from '../../src/signon/ebcdic';

const host     = process.env.IBM_HOST;
const user     = process.env.IBM_USER;
const password = process.env.IBM_PASSWORD;

const haveCredentials = host && user && password;

(haveCredentials ? describe : describe.skip)('Program Call integration', () => {

  let profileToken: Buffer;
  let serverCCSID:  number;

  beforeAll(async () => {
    const result = await signonConnect({
      host: host!, user: user!, password: password!
    });
    profileToken = result.profileToken;
    serverCCSID  = result.signonInfo.serverCCSID;
  });

  const options = () => ({ host: host!, user: user!, profileToken, serverCCSID });

  /** Parameters of QCMDEXC: command CHAR(*) and length PACKED(15,5). */
  function qcmdexcParams(command: string): ProgramParameter[] {
    const cmdBuffer = EbcdicConverter.stringToEbcdic(command.toUpperCase());
    return [
      ProgramParameter.input(cmdBuffer),
      ProgramParameter.input(packed15_5(command.length)),
    ];
  }

  /**
   * Calls QWCRSVAL for QDATE with a receiver of the given size and
   * returns the receiver. Parameters: receiver (output), receiver length
   * BIN(4), number of values BIN(4), names CHAR(10)*n, error code.
   */
  async function qwcrsval(receiverLen: number) {
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeInt32BE(receiverLen, 0);
    const numValBuf = Buffer.alloc(4);
    numValBuf.writeInt32BE(1, 0);
    const sysValName = Buffer.alloc(10, 0x40);
    EbcdicConverter.stringToEbcdic('QDATE').copy(sysValName);

    const params = [
      ProgramParameter.output(receiverLen),
      ProgramParameter.input(lenBuf),
      ProgramParameter.input(numValBuf),
      ProgramParameter.input(sysValName),
      ProgramParameter.inout(Buffer.alloc(8, 0x00), 8),
    ];
    const result = await callProgram(options(), 'QSYS', 'QWCRSVAL', params);
    return { result, receiver: params[0].outputData };
  }

  /**
   * Checks the receiver of QWCRSVAL: number of values BIN(4) at 0, offset
   * of the first value BIN(4) at 4; at the entry: name CHAR(10), type
   * CHAR(1), status CHAR(1), data length BIN(4), data. QDATE = 6 digits.
   */
  function checkQdate(receiver: Buffer | null, receiverLen: number): void {
    expect(receiver).not.toBeNull();
    expect(receiver!.length).toBe(receiverLen);
    expect(receiver!.readInt32BE(0)).toBe(1);
    const off = receiver!.readInt32BE(4);
    expect(off).toBeGreaterThanOrEqual(8);
    const entryName = EbcdicConverter.ebcdicToString(receiver!.subarray(off, off + 10), true, serverCCSID);
    expect(entryName).toBe('QDATE');
    const len = receiver!.readInt32BE(off + 12);
    const value = EbcdicConverter.ebcdicToString(
      receiver!.subarray(off + 16, off + 16 + len), true, serverCCSID
    );
    console.log(`  QDATE = ${value}`);
    expect(value).toMatch(/^\d{5,7}$/);
  }

  it('QCMDEXC: runs a valid CL command', async () => {
    const result = await callProgram(
      options(), 'QSYS', 'QCMDEXC',
      qcmdexcParams('CRTDTAARA DTAARA(QTEMP/NT400TEST) TYPE(*CHAR) LEN(10)')
    );
    console.log(`  RC: ${result.rc}  Job: ${result.jobName}`);
    expect(result.success).toBe(true);
    expect(result.rc).toBe(0);
    expect(result.messages).toEqual([]);
  }, 20000);

  it('QWCRSVAL: small output parameter (QDATE)', async () => {
    const { result, receiver } = await qwcrsval(64);
    expect(result.success).toBe(true);
    checkQdate(receiver, 64);
  }, 20000);

  // With a 4000-byte receiver the reply is 85 bytes long, the parameter
  // comes back with usage 22 (RLE compressed): 8 header bytes, ESC 4040
  // x 1984 (3968 padding blanks), then the QDATE entry at the end of the
  // receiver.
  it('QWCRSVAL: large output, returned RLE compressed by the server', async () => {
    const { result, receiver } = await qwcrsval(4000);
    expect(result.success).toBe(true);
    checkQdate(receiver, 4000);
    // Between the header and the entry (put at the end) only EBCDIC
    // blanks: it proves that the RLE sequence was expanded entirely.
    const off = receiver!.readInt32BE(4);
    expect(off).toBeGreaterThan(3000);
    expect(receiver!.subarray(8, off).every(b => b === 0x40)).toBe(true);
  }, 20000);

  it('nonexistent program: RC 0x0500 and messages', async () => {
    const result = await callProgram(options(), 'QSYS', 'NT4NOPGM', []);
    console.log(`  RC: 0x${result.rc.toString(16)}`);
    result.messages.forEach(m => console.log(`    [${m.id}] ${m.text}`));
    expect(result.success).toBe(false);
    expect(result.rc).toBe(0x0500);
    expect(result.messages.length).toBeGreaterThan(0);
    expect(result.messages.every(m => /^[A-Z][A-Z0-9]{2}[0-9A-F]{4}$/.test(m.id))).toBe(true);
  }, 20000);

  it('program ending in error (QCMDEXC with a nonexistent command): RC 0x0501 and messages', async () => {
    const params = qcmdexcParams('NT4BADCMD');
    const result = await callProgram(options(), 'QSYS', 'QCMDEXC', params);
    console.log(`  RC: 0x${result.rc.toString(16)}`);
    result.messages.forEach(m => console.log(`    [${m.id}] ${m.text}`));
    expect(result.success).toBe(false);
    expect(result.rc).toBe(0x0501);
    expect(result.messages.length).toBeGreaterThan(0);
    expect(result.messages.some(m => /^CP[DF]/.test(m.id))).toBe(true);
    expect(result.messages.every(m => m.text.length > 0)).toBe(true);
  }, 20000);

});

/** PACKED(15,5): 8 bytes, 15 digits + sign F. */
function packed15_5(value: number): Buffer {
  const digits = value.toFixed(5).replace('.', '').padStart(15, '0');
  const buf = Buffer.alloc(8);
  for (let i = 0; i < 7; i++) {
    buf[i] = (parseInt(digits[i * 2], 10) << 4) | parseInt(digits[i * 2 + 1], 10);
  }
  buf[7] = (parseInt(digits[14], 10) << 4) | 0x0F;
  return buf;
}
