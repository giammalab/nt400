import { IBM_I_PORTS, SecureOption, hostServerPort, openSocket, onSocketReady } from './transport';
import { SignonExchangeAttributeReq, SignonExchangeAttributeRep } from '../signon/exchange-attr';
import { SignonInfoReq, SignonInfoRep, SignonInfo } from '../signon/signon-info';
import { GenAuthTokenReq, GenAuthTokenRep } from '../signon/gen-auth-token';
import { SignonCrypto } from '../signon/crypto';
import { EbcdicConverter } from '../signon/ebcdic';
import { signonServerError, parseSignonMessages } from '../signon/signon-rc';
import { resolveMessageCCSID } from '../ccsid/locale-ccsid';
import { SIGNON_SERVER_ID, sendEndJobAndClose } from './end-job';

export { IBM_I_PORTS };

export interface ConnectionOptions {
  host:     string;
  user:     string;
  password: string;
  /** Port of the signon server. Default 8476, or 9476 with `secure`. */
  port?:    number;
  timeout?: number;
  /** TLS connection instead of plain text — see SecureOption. Default false. */
  secure?:  SecureOption;
  /**
   * CCSID of the IBM i messages in the signon error replies (e.g. expired
   * password), which the server declares as 65535. Default: guess from the
   * client language, as in JT400 (it → 280, de → 273, ...); a CCSID not
   * available in nt400 → CcsidError before connecting.
   */
  messageCCSID?: number;
}

export interface SignonResult {
  signonInfo:    SignonInfo;
  passwordLevel: number;
  serverVersion: number;
  serverLevel:   number;
  jobName:       string;
  profileToken:  Buffer;
}

export async function signonConnect(
  options: ConnectionOptions
): Promise<SignonResult> {
  const {
    host,
    user,
    password,
    secure,
    port    = hostServerPort('SIGNON', secure),
    timeout = 10000,
  } = options;

  return new Promise((resolve, reject) => {
    // Before connecting: an invalid user ID (SignonError) must not become
    // a failed signon that counts towards QMAXSIGN. The password is
    // checked after the exchange (the rules depend on the password level),
    // but always before sending it.
    const userIdEbcdic = EbcdicConverter.userIdToEbcdic(user);
    const messageCCSID = resolveMessageCCSID(options.messageCCSID);
    const socket = openSocket(host, port, secure);
    socket.setTimeout(timeout);

    let recvBuf      = Buffer.alloc(0);
    let clientSeed:  Buffer;
    let serverSeed:  Buffer;
    let passwordLevel: number;
    let serverVersion: number;
    let serverLevel:   number;
    let jobNameBytes:  Buffer = Buffer.alloc(0);
    let encryptedPwd:  Buffer = Buffer.alloc(0);
    let savedSignonInfo: SignonInfo;
    let phase: 'exchange' | 'signon' | 'genToken' = 'exchange';
    // After a successful exchange JT400 always closes with the end job
    // (0x7006), even after an error: the same `forceDisconnect` path as
    // the password change.
    let exchanged = false;
    const closeSignon = (): void => {
      if (exchanged) sendEndJobAndClose(socket, SIGNON_SERVER_ID);
      else socket.destroy();
    };

    socket.on('error', (err) => {
      reject(new Error(`Connection failed: ${err.message}`));
    });

    socket.on('timeout', () => {
      socket.destroy();
      reject(new Error(`Connection timeout to ${host}:${port}`));
    });

    onSocketReady(socket, () => {
      clientSeed = SignonCrypto.buildClientSeed();
      const req  = new SignonExchangeAttributeReq(clientSeed);
      socket.write(req.data);
    });

    socket.on('data', (chunk: Buffer) => {
      recvBuf = Buffer.concat([recvBuf, chunk]);
      if (recvBuf.length < 4) return;
      const totalLen = recvBuf.readUInt32BE(0);
      if (recvBuf.length < totalLen) return;

      const msgBuf = recvBuf.slice(0, totalLen);
      recvBuf = recvBuf.slice(totalLen);

      try {
        if (phase === 'exchange') {
          const rep = new SignonExchangeAttributeRep(msgBuf);

          if (rep.getRC() !== 0) {
            socket.destroy();
            reject(signonServerError(rep.getRC(), user, 'Signon (exchange attributes)'));
            return;
          }
          exchanged = true;

          serverVersion = rep.getServerVersion();
          serverLevel   = rep.getServerLevel();
          passwordLevel = rep.getPasswordLevel();
          serverSeed    = rep.getServerSeed()!;
          jobNameBytes  = rep.getJobNameBytes();

          encryptedPwd = SignonCrypto.encryptPassword(
            user, password, clientSeed, serverSeed, passwordLevel
          );
          const signonReq    = new SignonInfoReq(
            userIdEbcdic, encryptedPwd, 'password', serverLevel
          );
          phase = 'signon';
          socket.write(signonReq.data);

        } else if (phase === 'signon') {
          const rep = new SignonInfoRep(msgBuf);

          if (rep.getRC() !== 0) {
            closeSignon();
            reject(signonServerError(rep.getRC(), user, 'Signon', parseSignonMessages(msgBuf, messageCCSID)));
            return;
          }

          // Save the session information
          savedSignonInfo = {
            currentSignonDate:    rep.getCurrentSignonDate(),
            lastSignonDate:       rep.getLastSignonDate(),
            expirationDate:       rep.getExpirationDate(),
            pwdExpirationWarning: rep.getPWDExpirationWarning(),
            serverCCSID:          rep.getServerCCSID(),
            userId:               user.toUpperCase(),
          };

          // Generate the profile token for the following services
          const genTknReq    = new GenAuthTokenReq(
            userIdEbcdic, encryptedPwd, passwordLevel, serverLevel
          );
          phase = 'genToken';
          socket.write(genTknReq.data);

        } else if (phase === 'genToken') {
          const rep = new GenAuthTokenRep(msgBuf);
          closeSignon();

          if (rep.getRC() !== 0) {
            reject(signonServerError(rep.getRC(), user, 'Profile token generation', parseSignonMessages(msgBuf, messageCCSID)));
            return;
          }

          resolve({
            signonInfo:    savedSignonInfo,
            passwordLevel,
            serverVersion,
            serverLevel,
            jobName:       EbcdicConverter.ebcdicToString(jobNameBytes, true),
            profileToken:  rep.getProfileToken(),
          });
        }
      } catch (err) {
        closeSignon();
        reject(err);
      }
    });
  });
}