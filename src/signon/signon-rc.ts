import { IBMiMessage } from '../command/messages';
import { parseMessageFormat6 } from '../command/datastream';
import { isSupported } from '../ccsid/registry';
import { SignonError } from './signon-converter';

/**
 * Return codes of the Signon Server (and of the StartServer of the other host
 * servers): 4 bytes, class in the high half (1 request, 2 user, 3 password,
 * 4 server, 5 exit point, 6 token/Kerberos, 7 token generation).
 *
 * Same table as JT400 AS400ImplRemote.returnSecurityException (84 cases),
 * used by JT400 for signon, profile token generation, server start
 * (getConnection) and password change. For each RC: name of the JT400
 * constant, its numeric value and exception class (AS400SecurityException or
 * ServerStartupException). An RC not in the table is UNKNOWN (27), as in
 * JT400. The repeated entry (0x0006000B) is repeated in JT400 too.
 */
export const SIGNON_SERVER_RC = {
  0x00010001: ['RANDOM_SEED_EXCHANGE_INVALID', 5, 'startup'],
  0x00010002: ['SERVER_ID_NOT_VALID', 16, 'startup'],
  0x00010003: ['REQUEST_ID_NOT_VALID', 6, 'startup'],
  0x00010004: ['RANDOM_SEED_INVALID', 7, 'startup'],
  0x00010005: ['RANDOM_SEED_REQUIRED', 8, 'startup'],
  0x00010006: ['PASSWORD_ENCRYPT_INVALID', 9, 'startup'],
  0x00010007: ['USERID_LENGTH_NOT_VALID', 29, 'security'],
  0x00010008: ['PASSWORD_LENGTH_NOT_VALID', 10, 'security'],
  0x00010009: ['REQUEST_DATA_ERROR', 14, 'startup'],
  0x0001000A: ['REQUEST_DATA_ERROR', 14, 'startup'],
  0x0001000B: ['SIGNON_REQUEST_NOT_VALID', 26, 'security'],
  0x0001000C: ['PASSWORD_CHANGE_REQUEST_NOT_VALID', 5, 'security'],
  0x0001000D: ['PASSWORD_OLD_NOT_VALID', 23, 'security'],
  0x0001000E: ['PASSWORD_NEW_NOT_VALID', 16, 'security'],
  0x0001000F: ['TOKEN_TYPE_NOT_VALID', 41, 'security'],
  0x00010010: ['GENERATE_TOKEN_REQUEST_NOT_VALID', 42, 'security'],
  0x00010011: ['TOKEN_LENGTH_NOT_VALID', 43, 'security'],
  0x00010012: ['GENERATE_TOKEN_REQUEST_NOT_VALID', 42, 'security'],
  0x00020001: ['USERID_UNKNOWN', 32, 'security'],
  0x00020002: ['USERID_DISABLE', 31, 'security'],
  0x00020003: ['USERID_MISMATCH', 64, 'security'],
  0x00030001: ['PASSWORD_NEW_TOO_LONG', 19, 'security'],
  0x00030002: ['PASSWORD_NEW_TOO_SHORT', 20, 'security'],
  0x00030003: ['PASSWORD_NEW_REPEAT_CHARACTER', 18, 'security'],
  0x00030004: ['PASSWORD_NEW_ADJACENT_DIGITS', 11, 'security'],
  0x00030005: ['PASSWORD_NEW_CONSECUTIVE_REPEAT_CHARACTER', 12, 'security'],
  0x00030006: ['PASSWORD_NEW_PREVIOUSLY_USED', 17, 'security'],
  0x00030007: ['PASSWORD_NEW_NO_NUMERIC', 15, 'security'],
  0x00030008: ['PASSWORD_NEW_CHARACTER_NOT_VALID', 44, 'security'],
  0x00030009: ['PASSWORD_NEW_DISALLOWED', 13, 'security'],
  0x0003000A: ['PASSWORD_NEW_USERID', 21, 'security'],
  0x0003000B: ['PASSWORD_INCORRECT', 8, 'security'],
  0x0003000C: ['PASSWORD_INCORRECT_USERID_DISABLE', 9, 'security'],
  0x0003000D: ['PASSWORD_EXPIRED', 7, 'security'],
  0x0003000E: ['PASSWORD_PRE_V2R2', 45, 'security'],
  0x0003000F: ['PASSWORD_NEW_SAME_POSITION', 39, 'security'],
  0x00030010: ['PASSWORD_NONE', 46, 'security'],
  0x00030011: ['PASSWORD_NEW_VALIDATION_PROGRAM', 65, 'security'],
  0x00030012: ['PASSWORD_CHANGE_NOT_ALLOWED', 77, 'security'],
  0x00030013: ['PASSWORD_VALUE_NOT_VALID', 78, 'security'],
  0x00040000: ['SECURITY_GENERAL', 24, 'security'],
  0x00040001: ['CONNECTION_NOT_PASSED_LENGTH', 17, 'startup'],
  0x00040002: ['CONNECTION_NOT_PASSED_TIMEOUT', 18, 'startup'],
  0x00040003: ['CONNECTION_NOT_PASSED_SERVER_NOT_STARTED', 19, 'startup'],
  0x00040004: ['CONNECTION_NOT_PASSED_PRESTART_NOT_STARTED', 20, 'startup'],
  0x00040005: ['CONNECTION_NOT_PASSED_SUBSYSTEM', 21, 'startup'],
  0x00040006: ['CONNECTION_NOT_PASSED_SERVER_ENDING', 22, 'startup'],
  0x00040007: ['CONNECTION_NOT_PASSED_RECEIVER_AREA', 23, 'startup'],
  0x00040008: ['CONNECTION_NOT_PASSED_UNKNOWN', 24, 'startup'],
  0x00040009: ['CONNECTION_NOT_PASSED_PROFILE', 25, 'startup'],
  0x0004000A: ['CONNECTION_NOT_PASSED_AUTHORITY', 26, 'startup'],
  0x0004000B: ['CONNECTION_NOT_PASSED_PROGRAM_NOT_FOUND', 27, 'startup'],
  0x0004000C: ['CONNECTION_NOT_PASSED_LIBRARY_AUTHORITY', 28, 'startup'],
  0x0004000D: ['CONNECTION_NOT_PASSED_PROGRAM_AUTHORITY', 29, 'startup'],
  0x0004000E: ['GENERATE_TOKEN_AUTHORITY_INSUFFICIENT', 66, 'security'],
  0x0004000F: ['SERVER_NO_MEMORY', 71, 'security'],
  0x00040010: ['SERVER_CONVERSION_ERROR', 72, 'security'],
  0x00040011: ['SERVER_EIM_ERROR', 73, 'security'],
  0x00040012: ['SERVER_CRYPTO_ERROR', 74, 'security'],
  0x00040013: ['SERVER_TOKEN_VERSION', 75, 'security'],
  0x00040014: ['SERVER_KEY_NOT_FOUND', 76, 'security'],
  0x00050001: ['EXIT_POINT_PROCESSING_ERROR', 33, 'security'],
  0x00050002: ['EXIT_PROGRAM_RESOLVE_ERROR', 34, 'security'],
  0x00050003: ['EXIT_PROGRAM_CALL_ERROR', 36, 'security'],
  0x00050004: ['EXIT_PROGRAM_DENIED_REQUEST', 35, 'security'],
  0x00060001: ['PROFILE_TOKEN_NOT_VALID', 47, 'security'],
  0x00060002: ['PROFILE_TOKEN_NOT_VALID_MAXIMUM', 48, 'security'],
  0x00060003: ['PROFILE_TOKEN_NOT_VALID_TIMEOUT_NOT_VALID', 49, 'security'],
  0x00060004: ['PROFILE_TOKEN_NOT_VALID_TYPE_NOT_VALID', 50, 'security'],
  0x00060005: ['PROFILE_TOKEN_NOT_VALID_NOT_REGENERABLE', 51, 'security'],
  0x00060006: ['KERBEROS_TICKET_NOT_VALID_CONSISTENCY', 52, 'security'],
  0x00060007: ['KERBEROS_TICKET_NOT_VALID_MECHANISM', 53, 'security'],
  0x00060008: ['KERBEROS_TICKET_NOT_VALID_CREDENTIAL_NOT_VALID', 54, 'security'],
  0x00060009: ['KERBEROS_TICKET_NOT_VALID_SIGNATURE', 55, 'security'],
  0x0006000A: ['KERBEROS_TICKET_NOT_VALID_CREDENTIAL_NO_LONGER_VALID', 56, 'security'],
  0x0006000B: ['KERBEROS_TICKET_NOT_VALID_CONSISTENCY', 52, 'security'],
  0x0006000C: ['KERBEROS_TICKET_NOT_VALID_VERIFICATION', 58, 'security'],
  0x0006000D: ['KERBEROS_TICKET_NOT_VALID_EIM', 59, 'security'],
  0x0006000E: ['KERBEROS_TICKET_NOT_VALID_SYSTEM_PROFILE', 60, 'security'],
  0x0006000F: ['KERBEROS_TICKET_NOT_VALID_MULTIPLE_PROFILES', 61, 'security'],
  0x00070001: ['GENERATE_TOKEN_CAN_NOT_CONNECT', 67, 'security'],
  0x00070002: ['GENERATE_TOKEN_CAN_NOT_CHANGE_CCSID', 68, 'security'],
  0x00070003: ['GENERATE_TOKEN_CAN_NOT_OBTAIN_NAME', 69, 'security'],
  0x00070004: ['GENERATE_TOKEN_NO_MAPPING', 70, 'security'],
} as const;

type RcTable = typeof SIGNON_SERVER_RC;
/** JT400 name of an error returned by the server. */
export type SignonServerCode = RcTable[keyof RcTable][0] | 'UNKNOWN';

/** Texts for the cases an application must be able to tell apart. */
const TEXT: Partial<Record<SignonServerCode, (user: string) => string>> = {
  USERID_UNKNOWN:                    u => `User ${u} unknown`,
  USERID_DISABLE:                    u => `User ${u} is disabled`,
  PASSWORD_INCORRECT:                u => `Incorrect password for user ${u}`,
  PASSWORD_INCORRECT_USERID_DISABLE: u => `Incorrect password: user ${u} has been disabled (too many attempts, QMAXSIGN)`,
  PASSWORD_EXPIRED:                  u => `The password of user ${u} has expired and must be changed`,
  PASSWORD_NONE:                     u => `User ${u} has no password (*NONE)`,
  PASSWORD_OLD_NOT_VALID:            () => 'The current password is not correct',
  PASSWORD_NEW_NOT_VALID:            () => 'The new password is not valid',
  PASSWORD_NEW_TOO_LONG:             () => 'The new password is too long (QPWDMAXLEN)',
  PASSWORD_NEW_TOO_SHORT:            () => 'The new password is too short (QPWDMINLEN)',
  PASSWORD_NEW_REPEAT_CHARACTER:     () => 'The new password contains a repeated character (QPWDLMTREP)',
  PASSWORD_NEW_ADJACENT_DIGITS:      () => 'The new password contains adjacent digits (QPWDLMTAJC)',
  PASSWORD_NEW_CONSECUTIVE_REPEAT_CHARACTER: () => 'The new password contains a consecutively repeated character (QPWDLMTREP)',
  PASSWORD_NEW_PREVIOUSLY_USED:      () => 'The new password has already been used (QPWDRQDDIF)',
  PASSWORD_NEW_NO_NUMERIC:           () => 'The new password must contain at least one digit (QPWDRQDDGT)',
  PASSWORD_NEW_CHARACTER_NOT_VALID:  () => 'The new password contains a character that is not valid',
  PASSWORD_NEW_DISALLOWED:           () => 'The new password contains a character that is not allowed (QPWDLMTCHR)',
  PASSWORD_NEW_USERID:               () => 'The new password cannot be the same as the user name',
  PASSWORD_NEW_SAME_POSITION:        () => 'The new password has a character in the same position as the previous one (QPWDPOSDIF)',
  PASSWORD_NEW_VALIDATION_PROGRAM:   () => 'The new password was rejected by the validation program (QPWDVLDPGM)',
  PASSWORD_CHANGE_NOT_ALLOWED:       u => `Password change is not allowed for user ${u}`,
  PROFILE_TOKEN_NOT_VALID:           () => 'Profile token not valid or expired',
};

/**
 * Error returned by the server → SignonError with `code` = JT400 name,
 * `rc` = value of the JT400 constant, `serverRC` = 4-byte RC of the
 * server, `messages` = IBM i messages of the reply (if any).
 */
export function signonServerError(
  serverRC: number, user: string, operation: string, messages: IBMiMessage[] = []
): SignonError {
  const entry = (SIGNON_SERVER_RC as Record<number, readonly [string, number, string]>)[serverRC];
  const code  = (entry?.[0] ?? 'UNKNOWN') as SignonServerCode;
  const rc    = entry?.[1] ?? 27;
  const hex   = `0x${serverRC.toString(16).padStart(8, '0')}`;
  const text  = TEXT[code]?.(user.toUpperCase()) ?? `${operation} rejected by the server: ${code}`;
  const first = messages[0];
  const msg   = `${text} (RC ${hex})` + (first ? ` — ${first.id}: ${first.text}` : '');
  return new SignonError(code, rc, msg, { serverRC, messages });
}

/**
 * IBM i messages of a Signon Server reply (signon, token generation,
 * password change), as in JT400 AS400ImplRemote.parseMessages(data, 24, ...):
 * from 24, CP 0x112A (number of messages, BIN(2) at +6) and then one CP
 * 0x112B per message, in the format of parseMessage (0x06). The server
 * always declares 65535 as the CCSID of the text, but the text is in the
 * CCSID of the system: `messageCCSID` is used (an application option or a
 * guess from the client language, as JT400 getBestGuessAS400Ccsid). The
 * declared CCSID is used only if it is usable.
 */
export function parseSignonMessages(data: Buffer, messageCCSID: number): IBMiMessage[] {
  const items: Array<[number, number]> = [];   // [offset, cp]
  for (let off = 24; off + 6 <= data.length;) {
    const ll = data.readUInt32BE(off);
    if (ll < 6 || off + ll > data.length) break;
    items.push([off, data.readUInt16BE(off + 4)]);
    off += ll;
  }
  const countItem = items.find(([, cp]) => cp === 0x112a);
  if (!countItem) return [];
  const count = data.readUInt16BE(countItem[0] + 6);
  const out: IBMiMessage[] = [];
  for (const [off, cp] of items) {
    if (cp !== 0x112b || out.length >= count) continue;
    const ccsid = data.readUInt32BE(off + 6);
    out.push(parseMessageFormat6(data, off + 6, isSupported(ccsid) ? ccsid : messageCCSID));
  }
  return out;
}
