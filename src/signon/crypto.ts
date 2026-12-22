import * as crypto from 'crypto';
import { desEncryptBlock } from './des';
import {
  checkSignonPasswordLevel4, decodeSignonUserId, encodeSignonPasswordDES, encodeSignonPasswordSHA1,
  encodeSignonUserId, utf16be,
} from './signon-converter';

/**
 * SignonCrypto — password encryption for the IBM i signon protocol.
 *
 * Implements the 3 algorithms used by JT400 in AS400ImplRemote,
 * selected by the passwordLevel returned by the server:
 *
 *   level 0-1 → DES    (encryptPasswordDES)
 *   level 2-3 → SHA-1  (encryptPasswordSHA1)
 *   level 4   → PBKDF2 + SHA-512 (encryptPasswordSHA512)
 */
export class SignonCrypto {

  // ── client seed ───────────────────────────────────────────────

  /**
   * Generates the client seed as an 8-byte big-endian timestamp.
   * Corresponds to:
   *   BinaryConverter.longToByteArray(System.currentTimeMillis())
   */
  static buildClientSeed(): Buffer {
    const buf = Buffer.alloc(8);
    const now = BigInt(Date.now());
    buf.writeBigUInt64BE(now);
    return buf;
  }

  // ── DES (password level 0-1) ──────────────────────────────────

  /**
   * DES algorithm — used when passwordLevel is 0 or 1.
   *
   * Corresponds to encryptPassword() + generateToken() +
   * generatePasswordSubstitute() in AS400ImplRemote.
   *
   * Steps:
   *   1. token = DES_encrypt(userIdEbcdic XOR pwdEbcdic)
   *      using the first 8 bytes of userIdEbcdic as the key
   *   2. substitute = DES_encrypt(token XOR sequence)
   *      using clientSeed XOR serverSeed as the key
   *
   * @param userIdEbcdic   user ID in EBCDIC, 10 padded bytes
   * @param passwordEbcdic password in upper-case EBCDIC, max 10 bytes
   * @param clientSeed     8 bytes
   * @param serverSeed     8 bytes
   * @returns              8 bytes — the encrypted password to send
   */
  // ── DES (password level 0-1) ──────────────────────────────────

static encryptPasswordDES(
  userIdEbcdic: Buffer,
  passwordEbcdic: Buffer,
  clientSeed: Buffer,
  serverSeed: Buffer
): Buffer {
  const sequence    = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01]);
  const verifyToken = Buffer.alloc(8);
  const token       = SignonCrypto._generateToken(userIdEbcdic, passwordEbcdic);
  return SignonCrypto._generatePasswordSubstitute(
    userIdEbcdic, token, verifyToken, sequence, clientSeed, serverSeed
  );
}

/**
 * DES password change (JT400 encryptNewPassword): old password encrypted
 * with the seed (as in the signon), new one protected with the token of the
 * old one, old one protected with the token of the new one. Each substitute
 * uses the next sequence; a second block only for passwords longer than 8
 * characters (bytes 8 and 9 other than 0x40), with the two extra characters
 * left-aligned on 0x40.
 * @param oldPassword / newPassword 10 signon bytes (encodeSignonPasswordDES)
 */
static protectChangePasswordDES(
  userIdEbcdic: Buffer, oldPassword: Buffer, newPassword: Buffer, clientSeed: Buffer, serverSeed: Buffer
): { encrypted: Buffer; protectedOld: Buffer; protectedNew: Buffer } {
  const seq    = Buffer.from([0, 0, 0, 0, 0, 0, 0, 1]);
  const verify = Buffer.alloc(8);
  const incr = (): void => {
    for (let i = 7; i >= 0; i--) { seq[i] = (seq[i] + 1) & 0xff; if (seq[i] !== 0) break; }
  };
  const subst = (token: Buffer): Buffer =>
    SignonCrypto._generatePasswordSubstitute(userIdEbcdic, token, verify, seq, clientSeed, serverSeed);
  const protect = (data: Buffer, token: Buffer): Buffer => {
    const long = data[8] !== 0x40 || data[9] !== 0x40;
    const out  = Buffer.alloc(long ? 16 : 8);
    incr();
    let s = subst(token);
    for (let i = 0; i < 8; i++) out[i] = s[i] ^ data[i];
    if (long) {
      incr();
      s = subst(token);
      const tail = Buffer.alloc(8, 0x40);
      tail[0] = data[8];
      tail[1] = data[9];
      for (let i = 0; i < 8; i++) out[8 + i] = s[i] ^ tail[i];
    }
    return out;
  };

  const oldToken     = SignonCrypto._generateToken(userIdEbcdic, oldPassword);
  const encrypted    = subst(oldToken);
  const protectedNew = protect(newPassword, oldToken);
  const protectedOld = protect(oldPassword, SignonCrypto._generateToken(userIdEbcdic, newPassword));
  return { encrypted, protectedOld, protectedNew };
}

private static _generateToken(userId: Buffer, password: Buffer): Buffer {
  const workBuffer1 = Buffer.alloc(10, 0x40);
  const workBuffer2 = Buffer.alloc(10, 0x40);
  const workBuffer3 = Buffer.alloc(10, 0x40);

  userId.copy(workBuffer1, 0, 0, 10);

  // fold userId if > 8 characters
  const uidLen = SignonCrypto._ebcdicStrLen(workBuffer1, 10);
  if (uidLen > 8) {
    workBuffer1[0] ^= (workBuffer1[8] & 0xC0);
    workBuffer1[1] ^= (workBuffer1[8] & 0x30) << 2;
    workBuffer1[2] ^= (workBuffer1[8] & 0x0C) << 4;
    workBuffer1[3] ^= (workBuffer1[8] & 0x03) << 6;
    workBuffer1[4] ^= (workBuffer1[9] & 0xC0);
    workBuffer1[5] ^= (workBuffer1[9] & 0x30) << 2;
    workBuffer1[6] ^= (workBuffer1[9] & 0x0C) << 4;
    workBuffer1[7] ^= (workBuffer1[9] & 0x03) << 6;
  }

  const pwdLen = SignonCrypto._ebcdicStrLen(password, password.length);

if (pwdLen > 8) {
  password.copy(workBuffer2, 0, 0, 8);
  password.copy(workBuffer3, 0, 8, Math.min(pwdLen, password.length));

  SignonCrypto._xorWith0x55andLshift(workBuffer2);
  const token1 = SignonCrypto._encDes(
    workBuffer2.slice(0, 8) as Buffer,
    workBuffer1.slice(0, 8) as Buffer
  ) as Buffer;

  SignonCrypto._xorWith0x55andLshift(workBuffer3);
  const token2 = SignonCrypto._encDes(
    workBuffer3.slice(0, 8) as Buffer,
    workBuffer1.slice(0, 8) as Buffer
  ) as Buffer;

  const token = Buffer.alloc(8);
  for (let i = 0; i < 8; i++) token[i] = token1[i] ^ token2[i];
  return token;
} else {
  password.copy(workBuffer2, 0, 0, pwdLen);
  SignonCrypto._xorWith0x55andLshift(workBuffer2);
  return SignonCrypto._encDes(
    workBuffer2.slice(0, 8) as Buffer,
    workBuffer1.slice(0, 8) as Buffer
  ) as Buffer;
}
}

private static _generatePasswordSubstitute(
  userId: Buffer,
  token: Buffer,
  verifyToken: Buffer,
  sequence: Buffer,
  clientSeed: Buffer,
  serverSeed: Buffer
): Buffer {
  const RDrSEQ = Buffer.alloc(8);
  let nextData = Buffer.alloc(8);
  // eslint-disable-next-line prefer-const
  let nextEncryptedData: Buffer;

  // RDrSEQ = sequence + serverSeed (arithmetic sum)
  SignonCrypto._addArray(sequence, serverSeed, RDrSEQ, 8);

  // first encrypted = DES(token, RDrSEQ)
  nextEncryptedData = SignonCrypto._encDes(token, RDrSEQ) as Buffer;

  // second data = first encrypted ^ clientSeed
  for (let i = 0; i < 8; i++) nextData[i] = nextEncryptedData[i] ^ clientSeed[i];

  // second encrypted (verifier) = DES(token, second data)
  nextEncryptedData = SignonCrypto._encDes(token, nextData) as Buffer;
  nextEncryptedData.copy(verifyToken);

  // third data = RDrSEQ ^ userId[0..7] ^ second encrypted
  for (let i = 0; i < 8; i++)
    nextData[i] = userId[i] ^ RDrSEQ[i] ^ nextEncryptedData[i];

  // third encrypted = DES(token, third data)
  nextEncryptedData = SignonCrypto._encDes(token, nextData) as Buffer;

  // fourth data: second half of userId (left justified) ^ RDrSEQ ^ third encrypted
  nextData = Buffer.alloc(8, 0x40);
  nextData[0] = userId[8];
  nextData[1] = userId[9];
  for (let i = 0; i < 8; i++)
    nextData[i] = nextData[i] ^ RDrSEQ[i] ^ nextEncryptedData[i];

  // fourth encrypted = DES(token, fourth data)
  nextEncryptedData = SignonCrypto._encDes(token, nextData) as Buffer;

  // fifth data = fourth encrypted ^ sequence
  for (let i = 0; i < 8; i++) nextData[i] = nextEncryptedData[i] ^ sequence[i];

  // fifth encrypted = DES(token, fifth data) → password substitute
  return SignonCrypto._encDes(token, nextData) as Buffer;
}

private static _ebcdicStrLen(buf: Buffer, max: number): number {
  let i = 0;
  while (i < max && buf[i] !== 0x40 && buf[i] !== 0x00) i++;
  return i;
}

private static _xorWith0x55andLshift(bytes: Buffer): void {
  for (let i = 0; i < 8; i++) bytes[i] ^= 0x55;
  // 1-bit left shift over the whole buffer
  for (let i = 0; i < 7; i++)
    bytes[i] = ((bytes[i] << 1) | ((bytes[i + 1] & 0x80) >>> 7)) & 0xFF;
  bytes[7] = (bytes[7] << 1) & 0xFF;
}

private static _addArray(a: Buffer, b: Buffer, result: Buffer, len: number): void {
  let carry = 0;
  for (let i = len - 1; i >= 0; i--) {
    const sum = (a[i] & 0xFF) + (b[i] & 0xFF) + carry;
    carry     = sum >>> 8;
    result[i] = sum & 0xFF;
  }
}

private static _encDes(key: Buffer, data: Buffer): Buffer {
  const k = Buffer.alloc(8);
  key.copy(k);
  SignonCrypto._setParity(k);
  return SignonCrypto._desEcb(k, data) as Buffer;
}

  // ── SHA-1 (password level 2-3) ────────────────────────────────

  /**
   * SHA-1 algorithm — used when passwordLevel is 2 or 3.
   *
   * Corresponds to generateShaToken() + generateShaSubstitute()
   * in AS400ImplRemote.
   *
   * Steps:
   *   1. userIdBytes = UTF-16BE of the converted EBCDIC userId
   *   2. passwordBytes = UTF-16BE of the password (trimmed)
   *   3. token = SHA1(userIdBytes + passwordBytes)
   *   4. substitute = SHA1(token + serverSeed + clientSeed +
   *                        userIdBytes + sequence)
   *
   * @returns 20 bytes
   */
  static encryptPasswordSHA1(
    userId: string,
    password: string,
    clientSeed: Buffer,
    serverSeed: Buffer
  ): Buffer {
    const sequence = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01]);

    // userId: signon bytes converted back to characters (10, with the
    // spaces), then UTF-16BE of the CHARACTERS — JT400 getPassword:
    // BinaryConverter.charArrayToByteArray(SignonConverter.byteArrayToCharArray(...))
    const userIdBytes   = utf16be(decodeSignonUserId(encodeSignonUserId(userId)));

    // password: trailing spaces removed, leading ones kept, UTF-16BE (trimUnicodeSpace)
    const passwordBytes = encodeSignonPasswordSHA1(password);

    // token = SHA1(userId + password)
    const token = crypto.createHash('sha1')
      .update(userIdBytes)
      .update(passwordBytes)
      .digest();

    // substitute = SHA1(token + serverSeed + clientSeed + userId + seq)
    return crypto.createHash('sha1')
      .update(token)
      .update(serverSeed)
      .update(clientSeed)
      .update(userIdBytes)
      .update(sequence)
      .digest();
  }

  // ── PBKDF2 + SHA-512 (password level 4) ──────────────────────

  /**
   * PBKDF2/SHA-512 algorithm — used when passwordLevel is 4.
   *
   * Corresponds to generatePwdTokenForPasswordLevel4() +
   * generateSha512Substitute() in AS400ImplRemote.
   *
   * Steps:
   *   1. salt = SHA256(userId_utf16[0..20] + password_utf16[-4..])
   *      over a 28-byte buffer (14 chars × 2)
   *   2. token = PBKDF2(password_utf16, salt, 10022 iter, 64 bytes, SHA-512)
   *   3. substitute = SHA512(token + serverSeed + clientSeed +
   *                          userId_utf16_padded + sequence)
   *
   * @returns 64 bytes
   */
  static encryptPasswordSHA512(
    userId: string,
    password: string,
    clientSeed: Buffer,
    serverSeed: Buffer
  ): Buffer {
    const sequence = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01]);
    encodeSignonUserId(userId);                 // same checks as the signon user ID
    checkSignonPasswordLevel4(password);

    const token = SignonCrypto._generatePwdTokenLevel4(userId, password);
    return crypto.createHash('sha512')
      .update(token)
      .update(serverSeed)
      .update(clientSeed)
      .update(utf16be(SignonCrypto._userId10(userId)))
      .update(sequence)
      .digest();
  }

  /** Level 4 token (PBKDF2), also used by the password change. */
  static passwordTokenLevel4(userId: string, password: string): Buffer {
    return SignonCrypto._generatePwdTokenLevel4(userId, password);
  }

  /** (userId + 10 spaces).substring(0, 10), upper case like JT400 userId_. */
  private static _userId10(userId: string): string {
    return (userId.toUpperCase() + '          ').substring(0, 10);
  }

  /**
   * PBKDF2WithHmacSHA512, 10022 iterations, 512 bits. Java encodes the
   * password (char[] of PBEKeySpec) in UTF-8.
   */
  private static _generatePwdTokenLevel4(userId: string, password: string): Buffer {
    return crypto.pbkdf2Sync(
      Buffer.from(password, 'utf8'),
      SignonCrypto._generateSaltLevel4(userId, password),
      10022,        // iterations
      64,           // 512 bits
      'sha512'
    );
  }

  /**
   * SHA-256 of 14 characters in UTF-16BE: user ID brought to 10, then the
   * last 4 characters of the password, padded with spaces if it is shorter
   * (JT400 generateSaltForPasswordLevel4).
   */
  private static _generateSaltLevel4(userId: string, password: string): Buffer {
    const tail = password.substring(Math.max(password.length - 4, 0));
    const salt = SignonCrypto._userId10(userId) + tail + ' '.repeat(4 - tail.length);
    return crypto.createHash('sha256').update(utf16be(salt)).digest();
  }

  // ── dispatch ──────────────────────────────────────────────────

  /**
   * Selects the right algorithm from the passwordLevel
   * received from the server in SignonExchangeAttributeRep.
   */
  static encryptPassword(
    userId: string,
    password: string,
    clientSeed: Buffer,
    serverSeed: Buffer,
    passwordLevel: number
  ): Buffer {
    if (passwordLevel <= 1) {
      const userIdEbcdic   = encodeSignonUserId(userId);
      const passwordEbcdic = encodeSignonPasswordDES(password);
      return SignonCrypto.encryptPasswordDES(
        userIdEbcdic, passwordEbcdic, clientSeed, serverSeed
      );
    } else if (passwordLevel <= 3) {
      return SignonCrypto.encryptPasswordSHA1(
        userId, password, clientSeed, serverSeed
      );
    } else {
      return SignonCrypto.encryptPasswordSHA512(
        userId, password, clientSeed, serverSeed
      );
    }
  }

  /**
   * DES of an 8-byte block (src/signon/des.ts, written from FIPS 46-3):
   * not OpenSSL, which since OpenSSL 3 requires the legacy provider. JT400
   * does the same (AS400ImplRemote.enc_des).
   */
  private static _desEcb(key: Buffer, data: Buffer): Buffer {
    const data8 = Buffer.alloc(8);
    data.copy(data8, 0, 0, 8);
    return desEncryptBlock(key, data8);
  }

private static _setParity(key: Buffer): void {
  for (let i = 0; i < key.length; i++) {
    let b = key[i] & 0xFE;
    let bits = 0;
    let tmp = b >> 1;
    while (tmp) { bits += tmp & 1; tmp >>= 1; }
    key[i] = bits % 2 === 0 ? b | 1 : b;
  }
}
}