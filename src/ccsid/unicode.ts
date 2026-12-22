import { CcsidConverter } from './converter';

/**
 * Unicode CCSIDs: 1200 (UTF-16), 13488 (UCS-2) and 61952 (UCS-2, older
 * identifier) are all big endian on the system; 1208 is UTF-8.
 * Node converts them natively: no table needed.
 */

function trimSpaces(s: string): string {
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 0x20) end--;
  return s.slice(0, end);
}

export class Utf16BEConverter implements CcsidConverter {
  readonly kind = 'unicode' as const;
  constructor(readonly ccsid: number) {}

  decode(buf: Buffer, trim = false): string {
    const even = buf.length - (buf.length % 2);
    const s = Buffer.from(buf.subarray(0, even)).swap16().toString('utf16le');
    return trim ? trimSpaces(s) : s;
  }

  encode(str: string): Buffer {
    return Buffer.from(str, 'utf16le').swap16();
  }
}

export class Utf8Converter implements CcsidConverter {
  readonly kind = 'unicode' as const;
  constructor(readonly ccsid: number) {}

  decode(buf: Buffer, trim = false): string {
    const s = buf.toString('utf8');
    return trim ? trimSpaces(s) : s;
  }

  encode(str: string): Buffer {
    return Buffer.from(str, 'utf8');
  }
}
