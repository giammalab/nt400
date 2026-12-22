/**
 * RLE decompression of the output parameters of the Command Server
 * (Program Call), as JT400 DataStreamCompression.decompressRLE
 * (escape 0x1B):
 *   - byte other than the escape      → literal;
 *   - ESC ESC                         → one literal ESC byte;
 *   - ESC p0 p1 nHi nLo               → the pair (p0,p1) repeated n times
 *                                       (2*n bytes).
 * The server compresses an output parameter when the request declares it
 * with usage 22 (OUTPUT) or 33 (INOUT) and compression pays off; the
 * reply flags it with usage 22 or 23.
 *
 * Note: it is the same scheme as the compression of the Database Server
 * replies (CP 0x3832), which nt400 never requests.
 *
 * @param src                source buffer
 * @param offset             start of the compressed data
 * @param length             length of the compressed data
 * @param decompressedLength expected length of the result
 */
export function decompressRLE(
  src: Buffer, offset: number, length: number, decompressedLength: number, escape = 0x1B
): Buffer {
  const out = Buffer.alloc(decompressedLength);
  const end = Math.min(offset + length, src.length);
  let i = offset;
  let o = 0;

  while (i < end && o < decompressedLength) {
    const b = src[i];
    if (b !== escape) {
      out[o++] = b;
      i++;
      continue;
    }
    if (i + 1 < end && src[i + 1] === escape) {
      out[o++] = escape;
      i += 2;
      continue;
    }
    if (i + 4 >= end) {
      throw new Error(`RLE: truncated escape sequence at offset ${i - offset}`);
    }
    const p0 = src[i + 1];
    const p1 = src[i + 2];
    const n  = src.readUInt16BE(i + 3);
    if (o + n * 2 > decompressedLength) {
      throw new Error(
        `RLE: the result exceeds the expected length (${decompressedLength} bytes)`
      );
    }
    for (let k = 0; k < n; k++) {
      out[o++] = p0;
      out[o++] = p1;
    }
    i += 5;
  }
  return out;
}
