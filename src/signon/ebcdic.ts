/**
 * EbcdicConverter — compatible facade over the CCSID registry
 * (src/ccsid). The tables are generated from an IBM i system
 * (scripts/gen-ccsid-tables.ts) and loaded on first use.
 *
 * A CCSID that is not available throws CcsidError: there is no silent
 * fallback to 37.
 */

import { getConverter, registerSingleByte, supportedCCSIDs } from '../ccsid/registry';
import { encodeSignonUserId } from './signon-converter';

const EBCDIC_SUB   = 0x3f;
const EBCDIC_QMARK = 0x6f;

export class EbcdicConverter {

  /**
   * Converts an EBCDIC Buffer to a Unicode string.
   *
   * @param buf    buffer to convert
   * @param trim   if true, removes trailing spaces
   * @param ccsid  CCSID of the bytes (default 37)
   */
  static ebcdicToString(buf: Buffer, trim = false, ccsid: number = 37): string {
    return getConverter(ccsid).decode(buf, trim);
  }

  /**
   * Converts a Unicode string to EBCDIC CCSID 37.
   * Characters that cannot be represented → 0x3F.
   */
  static stringToEbcdic(str: string): Buffer {
    return getConverter(37).encode(str, EBCDIC_SUB);
  }

  /**
   * User ID for the signon and the start server: 10 bytes with the JT400
   * signon table (not CCSID 37: `£ § Ä…` go to the variant bytes),
   * upper case, padded with blanks. More than 10 characters or characters
   * that are not allowed → SignonError, never truncated: see
   * src/signon/signon-converter.ts.
   */
  static userIdToEbcdic(userId: string): Buffer {
    return encodeSignonUserId(userId);
  }

  /**
   * Converts a Unicode string to the given CCSID. Characters that cannot
   * be represented in a single-byte CCSID → 0x6F ('?' in EBCDIC). Used
   * for user data (CHAR/VARCHAR parameters, CLOB, data queue entries,
   * spool), where national characters matter: in CCSID 280 '@', '#',
   * 'à', 'é'... differ from 37.
   */
  static encodeString(str: string, ccsid: number): Buffer {
    return getConverter(ccsid).encode(str, EBCDIC_QMARK);
  }

  static stringToEbcdicCCSID(str: string, _ccsid: number): Buffer {
    // Always CCSID 37, the parameter is ignored (kept for compatibility).
    // Object names are encoded by encodeObjectName (src/ccsid/object-name.ts).
    return EbcdicConverter.stringToEbcdic(str);
  }

  /**
   * Adds (or replaces) a single-byte table: 256 characters,
   * index = EBCDIC byte.
   */
  static registerCCSID(ccsid: number, toUnicodeTable: string): void {
    registerSingleByte(ccsid, toUnicodeTable);
  }

  /** Available CCSIDs. */
  static supportedCCSIDs(): number[] {
    return supportedCCSIDs();
  }
}
