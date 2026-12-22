/**
 * Converters between JavaScript strings (UTF-16) and the bytes of an IBM i CCSID.
 */

export type ConverterKind = 'single' | 'unicode';

export interface CcsidConverter {
  readonly ccsid: number;
  readonly kind:  ConverterKind;
  /**
   * Bytes → string.
   * @param trim  removes trailing spaces (0x40 for EBCDIC, U+0020 for Unicode)
   */
  decode(buf: Buffer, trim?: boolean): string;
  /**
   * String → bytes.
   * @param substitute  byte used for characters that cannot be represented
   *                    (single-byte only; default 0x3F, the EBCDIC SUB)
   */
  encode(str: string, substitute?: number): Buffer;
}

const EBCDIC_SPACE = 0x40;
const EBCDIC_SUB   = 0x3f;

/** Single-byte CCSID: a 256-character table, index = byte. */
export class SingleByteConverter implements CcsidConverter {
  readonly kind = 'single' as const;
  private _inverse: Map<number, number> | null = null;

  constructor(readonly ccsid: number, private readonly table: string) {
    if (table.length !== 256) {
      throw new Error(`CCSID ${ccsid}: the table must have 256 characters (it has ${table.length})`);
    }
  }

  decode(buf: Buffer, trim = false): string {
    let end = buf.length;
    if (trim) {
      while (end > 0 && buf[end - 1] === EBCDIC_SPACE) end--;
    }
    let result = '';
    for (let i = 0; i < end; i++) result += this.table[buf[i]];
    return result;
  }

  encode(str: string, substitute = EBCDIC_SUB): Buffer {
    const inverse = this._inverseTable();
    const buf = Buffer.alloc(str.length);
    for (let i = 0; i < str.length; i++) {
      buf[i] = inverse.get(str.charCodeAt(i)) ?? substitute;
    }
    return buf;
  }

  /** Unicode → byte, built on first use (when two bytes map to the same character, the lower byte wins). */
  private _inverseTable(): Map<number, number> {
    if (!this._inverse) {
      const map = new Map<number, number>();
      for (let b = 0; b < 256; b++) {
        const code = this.table.charCodeAt(b);
        if (!map.has(code)) map.set(code, b);
      }
      this._inverse = map;
    }
    return this._inverse;
  }
}
