import { DataStream } from './datastream';

// Profile token types
export const TOKEN_TYPE_SINGLE   = 1; // *SINGLE
export const TOKEN_TYPE_MULTIPLE = 2; // *MULTIPLE — the one nt400 uses

/**
 * Lifetime of the profile token requested from the server (CP 0x1117), in
 * seconds: 3600, the JT400 default (ProfileTokenCredential). On a real
 * system QSYS/QSYGETPT reports that a token just generated expires in
 * 3599 s (tests/integration/profile-token.test.ts). The pool vault uses
 * the same constant to know when to renew it.
 */
export const PROFILE_TOKEN_LIFETIME_SECONDS = 3600;

/**
 * AS400GenAuthTknDS — profile token generation request.
 *
 * Sent to the Signon Server (0xE009) after SignonInfoReq.
 * Returns a 32-byte token reusable for all the services.
 */
export class GenAuthTokenReq extends DataStream {
  constructor(
    userIdEbcdic:  Buffer,
    authBytes:     Buffer,
    passwordLevel: number,
    serverLevel:   number,
    tokenType:     number = TOKEN_TYPE_MULTIPLE,
    timeoutSecs:   number = PROFILE_TOKEN_LIFETIME_SECONDS
  ) {
    const hasUserId = userIdEbcdic !== null;
    const totalLen  = 45
      + authBytes.length
      + (hasUserId ? 16 : 0)
      + (serverLevel >= 5 ? 7 : 0);

    super(Buffer.alloc(totalLen));

    this.setLength(totalLen);
    this.setServerID(0xE009);
    this.setTemplateLen(0x0002);
    this.setReqRepID(0x7007);

    // auth type byte
    this.set8bit(GenAuthTokenReq._authTypeByte(authBytes.length, passwordLevel), 20);
    // return type = 0x01 (profile token)
    this.set8bit(0x01, 21);

    // CP 0x1116 — token type (LL=7: 4+2+1)
    this.set32bit(7,      22);
    this.set16bit(0x1116, 26);
    this.set8bit(0xF0 | tokenType, 28);

    // CP 0x1117 — expiration timeout (LL=10: 4+2+4)
    this.set32bit(10,     29);
    this.set16bit(0x1117, 33);
    this.set32bit(timeoutSecs, 35);

    // CP 0x1105 — encrypted password (LL = 6 + authLen)
    this.set32bit(6 + authBytes.length, 39);
    this.set16bit(0x1105, 43);
    authBytes.copy(this.data, 45);

    let offset = 45 + authBytes.length;

    // CP 0x1104 — user ID EBCDIC (LL=16: 4+2+10)
    if (hasUserId) {
      this.set32bit(16,     offset);
      this.set16bit(0x1104, offset + 4);
      userIdEbcdic.copy(this.data, offset + 6);
      offset += 16;
    }

    // CP 0x1128 — return error messages (LL=7: 4+2+1)
    if (serverLevel >= 5) {
      this.set32bit(7,      offset);
      this.set16bit(0x1128, offset + 4);
      this.set8bit(0x01,    offset + 6);
    }
  }

  private static _authTypeByte(authLen: number, passwordLevel: number): number {
    if (passwordLevel <= 1) return 0x01; // DES  8 bytes
    if (passwordLevel <= 3) return 0x03; // SHA1 20 bytes
    return 0x07;                          // SHA512 64 bytes
  }
}

/**
 * AS400GenAuthTknReplyDS — reply with the profile token.
 *
 * The token is 32 fixed bytes at offset 30.
 */
export class GenAuthTokenRep extends DataStream {
  constructor(data: Buffer) { super(data); }

  getRC(): number { return this.get32bit(20); }

  getProfileToken(): Buffer {
    return this.data.slice(30, 62); // 32 bytes
  }
}