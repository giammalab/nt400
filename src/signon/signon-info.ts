import { DataStream } from './datastream';

/**
 * Authentication type — determines the byte at offset 20
 * and the CP used for the payload (0x1105 for a password, 0x1115 for a token).
 */
export type AuthScheme = 'password' | 'token' | 'gss';

/**
 * SignonInfoReq
 *
 * Second request of the signon flow — sends the encrypted credentials
 * to the server and requests the session information.
 *
 * Corresponds to SignonInfoReq.java in JT400.
 *
 * Layout:
 *   [header 20 bytes]
 *   [template 1 byte  — authentication type         ] offset 20
 *   [CP 0x1113        — client CCSID = 1200          ]
 *   [CP 0x1105/0x1115 — encrypted password/token     ]
 *   [CP 0x1104        — user ID in EBCDIC, 10 bytes  ]
 *   [CP 0x1128        — enables extended error messages] only if serverLevel >= 5
 */
export class SignonInfoReq extends DataStream {

  constructor(
    userIdEbcdic:    Buffer,
    authBytes:       Buffer,
    scheme:          AuthScheme,
    serverLevel:     number
  ) {
    const extraLen = serverLevel >= 5 ? 7 : 0;
    const totalLen = 37 + authBytes.length + 16 + extraLen;
    super(Buffer.alloc(totalLen));

    this.setLength(totalLen);
    this.setServerID(0xE009);
    this.setTemplateLen(0x0001);
    this.setReqRepID(0x7004);

    // byte 20 — authentication type
    this.set8bit(SignonInfoReq._authTypeByte(scheme, authBytes.length), 20);

    // CP 0x1113 — client CCSID = 1200 (UTF-16)
    // LL=10: 4+2+4
    this.set32bit(10,     21);
    this.set16bit(0x1113, 25);
    this.set32bit(1200,   27);

    // CP 0x1105 (password) or 0x1115 (token) — encrypted payload
    // LL = 6 + authBytes.length
    const authCP = scheme === 'password' ? 0x1105 : 0x1115;
    this.set32bit(6 + authBytes.length, 31);
    this.set16bit(authCP,               35);
    authBytes.copy(this.data,           37);

    // CP 0x1104 — EBCDIC user ID (10 bytes)
    // LL=16: 4+2+10
    const uidOffset = 37 + authBytes.length;
    this.set32bit(16,     uidOffset);
    this.set16bit(0x1104, uidOffset + 4);
    userIdEbcdic.copy(this.data, uidOffset + 6);

    // CP 0x1128 — return error messages (only if serverLevel >= 5)
    // LL=7: 4+2+1
    if (serverLevel >= 5) {
      const errOffset = uidOffset + 16;
      this.set32bit(7,      errOffset);
      this.set16bit(0x1128, errOffset + 4);
      this.set8bit(0x01,    errOffset + 6);
    }
  }

  private static _authTypeByte(scheme: AuthScheme, len: number): number {
    if (scheme === 'gss')   return 0x05;
    if (scheme === 'token') return 0x02;
    // password — the type depends on the length (= algorithm used)
    if (len === 8)  return 0x01; // DES
    if (len === 20) return 0x03; // SHA-1
    return 0x07;                 // SHA-512 / PBKDF2
  }
}

/**
 * Session information returned by the server after authentication.
 */
export interface SignonInfo {
  currentSignonDate:    Date | null;
  lastSignonDate:       Date | null;
  expirationDate:       Date | null;
  pwdExpirationWarning: number;
  serverCCSID:          number;
  userId:               string;
}

/**
 * SignonInfoRep
 *
 * Server reply to SignonInfoReq.
 * Contains the outcome of the authentication and the session information.
 *
 * Corresponds to SignonInfoRep.java in JT400.
 *
 * Fixed fields:
 *   offset 20 (4 bytes) — return code (0 = success)
 *
 * Variable parameters (looked up with findCP from offset 24):
 *   CP 0x1106 — current signon date/time
 *   CP 0x1107 — last signon date/time
 *   CP 0x1108 — password expiration date
 *   CP 0x112C — password expiration warning (int32)
 *   CP 0x1114 — server CCSID (int32)
 *   CP 0x1104 — user ID in EBCDIC
 */
export class SignonInfoRep extends DataStream {

  constructor(data: Buffer) {
    super(data);
  }

  getRC(): number {
    return this.get32bit(20);
  }

  getServerCCSID(): number {
    const offset = this.findCP(0x1114, 24);
    if (offset === -1) return 0;
    return this.get32bit(offset + 6);
  }

  getPWDExpirationWarning(): number {
    const offset = this.findCP(0x112C, 24);
    if (offset === -1) return -1;
    return this.get32bit(offset + 6);
  }

  getCurrentSignonDate(): Date | null {
    return this._parseDate(0x1106);
  }

  getLastSignonDate(): Date | null {
    return this._parseDate(0x1107);
  }

  getExpirationDate(): Date | null {
    return this._parseDate(0x1108);
  }

  private _parseDate(cp: number): Date | null {
    const offset = this.findCP(cp, 24);
    if (offset === -1) return null;

    const year   = this.get16bit(offset + 6);
    const month  = this.get8bit(offset + 8) - 1; // JS months are 0-based
    const day    = this.get8bit(offset + 9);
    const hour   = this.get8bit(offset + 10);
    const minute = this.get8bit(offset + 11);
    const second = this.get8bit(offset + 12);

    return new Date(year, month, day, hour, minute, second);
  }
}