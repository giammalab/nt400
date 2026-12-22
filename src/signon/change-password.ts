import * as crypto from 'crypto';
import { DataStream } from './datastream';
import { SignonCrypto } from './crypto';
import { SignonExchangeAttributeReq, SignonExchangeAttributeRep } from './exchange-attr';
import { signonServerError, parseSignonMessages } from './signon-rc';
import { resolveMessageCCSID } from '../ccsid/locale-ccsid';
import { SecureOption, hostServerPort, openSocket, onSocketReady } from '../connection/transport';
import { SIGNON_SERVER_ID, sendEndJobAndClose } from '../connection/end-job';
import {
  SignonError, decodeSignonUserId, encodeSignonPasswordDES, encodeSignonPasswordSHA1,
  encodeSignonUserId, trimSignonPassword, utf16be,
} from './signon-converter';

/**
 * Password change on the Signon Server (port 8476), as in JT400
 * AS400ImplRemote.changePassword + ChangePasswordReq.
 *
 * Flow: exchange attributes (0x7003, as for the signon, for the seeds and the
 * password level) → request 0x7005. A signon with the old password is NOT
 * needed: it would fail with an expired password.
 *
 * Request 0x7005 (server ID 0xE009, template 1):
 *   @20 scheme: 1 DES (levels 0-1), 3 SHA-1 (2-3), 7 SHA-512 (4)
 *   CP 0x1104 user ID (10 bytes)
 *   CP 0x1105 old password encrypted with the seed (= the signon one)
 *   CP 0x110C old password protected with the token of the NEW one
 *   CP 0x110D new password protected with the token of the OLD one
 *   CP 0x111C / 0x111D / 0x111E (SHA only): UTF-16 bytes of the old and
 *     new password, CCSID 13488
 *   CP 0x1128 = 1 (return error messages) if the server level is >= 5
 *   (CP 0x112F, additional authentication factor, level >= 18: not used)
 */

export const CHANGE_PASSWORD_REQ_ID = 0x7005;

/** The computed fields of the request (independent of the network). */
export interface ChangePasswordFields {
  scheme:         1 | 3 | 7;
  userIdEbcdic:   Buffer;
  encrypted:      Buffer;
  protectedOld:   Buffer;
  protectedNew:   Buffer;
  /** UTF-16 bytes of the passwords (CP 0x111C / 0x111D); 0 with DES. */
  oldLength:      number;
  newLength:      number;
}

const SEQUENCE_START = (): Buffer => Buffer.from([0, 0, 0, 0, 0, 0, 0, 1]);

/** Increments an 8-byte big endian integer by 1 (JT400 incrementString). */
function increment(seq: Buffer): void {
  for (let i = seq.length - 1; i >= 0; i--) {
    seq[i] = (seq[i] + 1) & 0xff;
    if (seq[i] !== 0) break;
  }
}

/**
 * Computes the encrypted fields of the password change. The local errors are
 * the JT400 ones, raised before sending: DES old password over 10 characters
 * → 10, new one → 16; SHA empty or with a leading `*` → 63; character not
 * allowed → 63.
 */
export function computeChangePassword(
  user: string, oldPassword: string, newPassword: string,
  clientSeed: Buffer, serverSeed: Buffer, passwordLevel: number
): ChangePasswordFields {
  const userIdEbcdic = encodeSignonUserId(user);

  if (passwordLevel <= 1) {
    const oldBytes = encodeSignonPasswordDES(oldPassword);
    let newBytes: Buffer;
    try {
      newBytes = encodeSignonPasswordDES(newPassword);
    } catch (e) {
      if (e instanceof SignonError && e.code === 'PASSWORD_LENGTH_NOT_VALID') {
        throw new SignonError('PASSWORD_NEW_NOT_VALID', 16,
          'New password too long for the password level of the system (0 or 1): maximum 10 characters');
      }
      throw e;
    }
    const { encrypted, protectedOld, protectedNew } = SignonCrypto.protectChangePasswordDES(
      userIdEbcdic, oldBytes, newBytes, clientSeed, serverSeed);
    return { scheme: 1, userIdEbcdic, encrypted, protectedOld, protectedNew, oldLength: 0, newLength: 0 };
  }

  // Levels 2-4: same checks as the signon; trailing spaces are removed at
  // level 4 too (JT400 removes them in the password change, not in the signon).
  encodeSignonPasswordSHA1(oldPassword);
  encodeSignonPasswordSHA1(newPassword);
  const oldTrim = trimSignonPassword(oldPassword);
  const newTrim = trimSignonPassword(newPassword);
  const oldBytes = utf16be(oldTrim);
  const newBytes = utf16be(newTrim);
  const seq = SEQUENCE_START();

  if (passwordLevel <= 3) {
    const uid = utf16be(decodeSignonUserId(userIdEbcdic));
    const token = (pwd: Buffer): Buffer => crypto.createHash('sha1').update(uid).update(pwd).digest();
    const substitute = (tok: Buffer): Buffer => crypto.createHash('sha1')
      .update(tok).update(serverSeed).update(clientSeed).update(uid).update(seq).digest();
    const oldToken = token(oldBytes);
    const encrypted = substitute(oldToken);
    const protectedNew = protect(newBytes, 20, () => substitute(oldToken), seq);
    const protectedOld = protect(oldBytes, 20, () => substitute(token(newBytes)), seq);
    return { scheme: 3, userIdEbcdic, encrypted, protectedOld, protectedNew,
             oldLength: oldBytes.length, newLength: newBytes.length };
  }

  const uid10 = utf16be((user.toUpperCase() + '          ').substring(0, 10));
  const substitute = (tok: Buffer): Buffer => crypto.createHash('sha512')
    .update(tok).update(serverSeed).update(clientSeed).update(uid10).update(seq).digest();
  const oldToken = SignonCrypto.passwordTokenLevel4(user, oldTrim);
  const encrypted = substitute(oldToken);
  const protectedNew = protect(newBytes, 64, () => substitute(oldToken), seq);
  const newToken = SignonCrypto.passwordTokenLevel4(user, newTrim);
  const protectedOld = protect(oldBytes, 64, () => substitute(newToken), seq);
  return { scheme: 7, userIdEbcdic, encrypted, protectedOld, protectedNew,
           oldLength: oldBytes.length, newLength: newBytes.length };
}

/**
 * JT400 generateShaProtected / generateSha512Protected: for each block of
 * `size` bytes the sequence (shared between calls) is incremented and the
 * data is XORed with a new substitute; past the end of the data the
 * substitute stays. Length = multiple of `size`, at least one block.
 */
function protect(data: Buffer, size: number, nextSubstitute: () => Buffer, seq: Buffer): Buffer {
  const total = (Math.trunc((data.length - 1) / size) + 1) * size;
  const out = Buffer.alloc(total);
  for (let off = 0; off < total; off += size) {
    increment(seq);
    const block = nextSubstitute();
    for (let i = 0; i < size; i++) {
      out[off + i] = off + i < data.length ? block[i] ^ data[off + i] : block[i];
    }
  }
  return out;
}

/** The 0x7005 request, laid out as JT400 ChangePasswordReq. */
export class ChangePasswordReq extends DataStream {
  constructor(f: ChangePasswordFields, serverLevel: number) {
    const sha = f.scheme !== 1;
    const len = 21 + 16 + 6 + f.encrypted.length + 6 + f.protectedOld.length + 6 + f.protectedNew.length
      + (sha ? 30 : 0) + (serverLevel >= 5 ? 7 : 0);
    super(Buffer.alloc(len));
    this.setLength(len);
    this.setServerID(0xE009);
    this.setCorrelation(1);            // JT400: second message of the connection, after the exchange (0)
    this.setTemplateLen(1);
    this.setReqRepID(CHANGE_PASSWORD_REQ_ID);
    this.set8bit(f.scheme, 20);

    let off = 21;
    const cp = (code: number, data: Buffer): void => {
      this.set32bit(6 + data.length, off);
      this.set16bit(code, off + 4);
      data.copy(this.data, off + 6);
      off += 6 + data.length;
    };
    const int4 = (n: number): Buffer => { const b = Buffer.alloc(4); b.writeUInt32BE(n >>> 0); return b; };

    cp(0x1104, f.userIdEbcdic);
    cp(0x1105, f.encrypted);
    cp(0x110C, f.protectedOld);
    cp(0x110D, f.protectedNew);
    if (sha) {
      cp(0x111C, int4(f.oldLength));
      cp(0x111D, int4(f.newLength));
      cp(0x111E, int4(13488));
    }
    if (serverLevel >= 5) cp(0x1128, Buffer.from([1]));
  }
}

export interface ChangePasswordOptions {
  host:        string;
  user:        string;
  oldPassword: string;
  newPassword: string;
  /** Port of the signon server. Default 8476, or 9476 with `secure`. */
  port?:       number;
  /** Timeout (ms) of the whole operation. Default 10000. */
  timeout?:    number;
  /** TLS connection instead of plain text — see SecureOption. Default false. */
  secure?:     SecureOption;
  /** CCSID of the IBM i messages in the errors — see ConnectionOptions.messageCCSID. */
  messageCCSID?: number;
}

/**
 * Changes the password of a profile, even an EXPIRED one (no signon with the
 * old password is needed). On success it resolves with no value: open the
 * session with the new password afterwards. Errors: SignonError with the
 * JT400 `code`, e.g. PASSWORD_OLD_NOT_VALID, PASSWORD_NEW_TOO_SHORT,
 * PASSWORD_NEW_PREVIOUSLY_USED, and the IBM i messages of the reply in
 * `messages`. Passwords never appear in the messages.
 *
 * Warning: a wrong old password counts as a failed signon (QMAXSIGN), as at
 * login.
 */
export function changePassword(options: ChangePasswordOptions): Promise<void> {
  const { host, user, oldPassword, newPassword, secure, timeout = 10000 } = options;
  const port = options.port ?? hostServerPort('SIGNON', secure);

  return new Promise((resolve, reject) => {
    // The user ID is checked before connecting; the passwords after the
    // exchange (the rules depend on the password level), before sending them.
    encodeSignonUserId(user);
    const messageCCSID = resolveMessageCCSID(options.messageCCSID);
    const socket = openSocket(host, port, secure);
    socket.setTimeout(timeout);

    let recvBuf = Buffer.alloc(0);
    let phase: 'exchange' | 'change' | 'done' = 'exchange';
    let clientSeed: Buffer;
    // After a successful exchange JT400 always closes with the end job
    // (0x7006), even after a local or server error (sequences
    // 7003,7005,7006 and 7003,7006).
    let exchanged = false;

    const finish = (err?: Error): void => {
      if (phase === 'done') return;
      phase = 'done';
      if (exchanged) sendEndJobAndClose(socket, SIGNON_SERVER_ID);
      else socket.destroy();
      if (err) reject(err); else resolve();
    };

    socket.on('error',   (err) => finish(new Error(`Connection to the signon server failed: ${err.message}`)));
    socket.on('timeout', ()    => finish(new Error(`Password change timeout on ${host}:${port}`)));
    socket.on('close',   ()    => finish(new Error('The signon server closed the connection during the password change')));

    onSocketReady(socket, () => {
      clientSeed = SignonCrypto.buildClientSeed();
      socket.write(new SignonExchangeAttributeReq(clientSeed).data);
    });

    socket.on('data', (chunk: Buffer) => {
      recvBuf = Buffer.concat([recvBuf, chunk]);
      if (recvBuf.length < 4) return;
      const totalLen = recvBuf.readUInt32BE(0);
      if (recvBuf.length < totalLen) return;
      const msg = recvBuf.subarray(0, totalLen);
      recvBuf = recvBuf.subarray(totalLen);

      try {
        if (phase === 'exchange') {
          const rep = new SignonExchangeAttributeRep(msg);
          if (rep.getRC() !== 0) {
            finish(signonServerError(rep.getRC(), user, 'Password change (exchange attributes)'));
            return;
          }
          exchanged = true;
          const fields = computeChangePassword(user, oldPassword, newPassword,
            clientSeed, rep.getServerSeed()!, rep.getPasswordLevel());
          phase = 'change';
          socket.write(new ChangePasswordReq(fields, rep.getServerLevel()).data);
        } else if (phase === 'change') {
          const rc = msg.readUInt32BE(20);
          if (rc !== 0) finish(signonServerError(rc, user, 'Password change', parseSignonMessages(msg, messageCCSID)));
          else finish();
        }
      } catch (err) {
        finish(err as Error);
      }
    });
  });
}
