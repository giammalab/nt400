/**
 * End job at disconnection, as in JT400 (`AS400EndJobDS`, sent by
 * `AS400ThreadedServer.forceDisconnect` / `AS400NoThreadServer`).
 *
 * Only some host servers expect it; for the others (file server, print
 * server, data queue: jobs shared by all the connections) JT400 just closes
 * the socket. The server does not reply: the message is the last one
 * before closing.
 *
 * Sizes: database 40 bytes (template 20, reqRepID 0x1FFF), remote command
 * 20 bytes (0x1004), signon 20 bytes (0x7006); correlation id and
 * everything else always zero.
 */
import * as net from 'net';

/** End job reqRepID by server ID (as in `AS400EndJobDS`). */
export const END_JOB_REQ_REP_ID: Readonly<Record<number, number>> = Object.freeze({
  0xE000: 0x1400,   // central server
  0xE004: 0x1FFF,   // database
  0xE008: 0x1004,   // remote command
  0xE009: 0x7006,   // signon
  0xE00B: 0x7108,   // (JT400: hostcnn)
});

/** Server ID of the Signon Server. */
export const SIGNON_SERVER_ID = 0xE009;

/** Maximum time (ms) allowed for delivery before closing anyway. */
export const END_JOB_FLUSH_TIMEOUT_MS = 2000;

/**
 * End job message for `serverId`, or null if JT400 does not send one
 * for that server.
 */
export function endJobRequest(serverId: number): Buffer | null {
  const reqRepId = END_JOB_REQ_REP_ID[serverId];
  if (reqRepId === undefined) return null;
  const isDatabase = serverId === 0xE004;
  const buf = Buffer.alloc(isDatabase ? 40 : 20);
  buf.writeUInt32BE(buf.length, 0);
  buf.writeUInt16BE(serverId, 6);
  if (isDatabase) buf.writeUInt16BE(20, 16);
  buf.writeUInt16BE(reqRepId, 18);
  return buf;
}

/**
 * Sends the end job (if the server expects it and the socket is writable),
 * then closes the socket. It waits for nothing: the socket is destroyed once
 * delivered or after `END_JOB_FLUSH_TIMEOUT_MS`. Never an error: a socket
 * already closed or broken is just destroyed.
 */
export function sendEndJobAndClose(socket: net.Socket, serverId: number): void {
  const request = endJobRequest(serverId);
  if (!request || socket.destroyed || !socket.writable || socket.connecting) {
    socket.destroy();
    return;
  }
  const timer = setTimeout(() => socket.destroy(), END_JOB_FLUSH_TIMEOUT_MS);
  timer.unref?.();
  socket.once('close', () => clearTimeout(timer));
  // Errors after the logical close: nothing to report to anyone.
  socket.on('error', () => { /* ignorato */ });
  try {
    socket.end(request, () => {
      clearTimeout(timer);
      socket.destroy();
    });
  } catch {
    clearTimeout(timer);
    socket.destroy();
  }
}
