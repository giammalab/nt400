/**
 * DataStream — reading and writing big-endian binary buffers.
 *
 * Modelled on JT400 ClientAccessDataStream.
 * All multi-byte values are big-endian, as required
 * by the IBM i host server protocol.
 *
 * Header layout (20 fixed bytes):
 *   offset 0  (4 bytes) — total length of the message
 *   offset 4  (2 bytes) — header ID (always 0x0000)
 *   offset 6  (2 bytes) — server ID (e.g. 0xE009 for Signon)
 *   offset 8  (4 bytes) — CS instance (always 0x00000000)
 *   offset 12 (4 bytes) — correlation ID
 *   offset 16 (2 bytes) — template length
 *   offset 18 (2 bytes) — ReqRep ID (identifies the message type)
 */
export class DataStream {
  public data: Buffer;

  constructor(data: Buffer) {
    this.data = data;
  }

  // ── write ────────────────────────────────────────────────────

  set32bit(value: number, offset: number): void {
    this.data.writeUInt32BE(value >>> 0, offset);
  }

  set16bit(value: number, offset: number): void {
    this.data.writeUInt16BE(value & 0xFFFF, offset);
  }

  set8bit(value: number, offset: number): void {
    this.data.writeUInt8(value & 0xFF, offset);
  }

  copyBytes(src: Buffer, offset: number): void {
    src.copy(this.data, offset);
  }

  // ── read ─────────────────────────────────────────────────────

  get32bit(offset: number): number {
    return this.data.readUInt32BE(offset);
  }

  get16bit(offset: number): number {
    return this.data.readUInt16BE(offset);
  }

  get8bit(offset: number): number {
    return this.data.readUInt8(offset);
  }

  // ── header helpers ───────────────────────────────────────────

  setLength(value: number): void       { this.set32bit(value, 0); }
  getLength(): number                  { return this.get32bit(0); }

  setServerID(value: number): void     { this.set16bit(value, 6); }
  getServerID(): number                { return this.get16bit(6); }

  setReqRepID(value: number): void     { this.set16bit(value, 18); }
  getReqRepID(): number                { return this.get16bit(18); }

  setTemplateLen(value: number): void  { this.set16bit(value, 16); }
  getTemplateLen(): number             { return this.get16bit(16); }

  setCorrelation(value: number): void  { this.set32bit(value, 12); }
  getCorrelation(): number             { return this.get32bit(12); }

  // ── LL-CP parameter scanning ─────────────────────────────────

  /**
   * Looks for a parameter by CP (code point) starting at startOffset.
   * Each parameter has the structure:
   *   [LL: 4 byte][CP: 2 byte][data: LL-6 byte]
   *
   * @returns offset of the parameter found, or -1
   */
  findCP(cp: number, startOffset: number): number {
    let offset = startOffset;
    while (offset < this.data.length - 1) {
      const ll = this.get32bit(offset);
      if (ll < 6) break; // guard against malformed buffers
      if (this.get16bit(offset + 4) === cp) return offset;
      offset += ll;
    }
    return -1;
  }

  /**
   * Reads the bytes of an LL-CP parameter found at `offset`.
   * Returns only the data part (LL and CP excluded).
   */
  getParamData(offset: number): Buffer {
    const ll = this.get32bit(offset);
    return this.data.slice(offset + 6, offset + ll);
  }
}