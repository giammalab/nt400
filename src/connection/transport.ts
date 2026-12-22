import * as net from 'net';
import * as tls from 'tls';

/** Ports of the IBM i host servers, plain text. */
export const IBM_I_PORTS = {
  SIGNON:    8476,
  COMMAND:   8475,
  DATABASE:  8471,
  DATAQUEUE: 8472,
  FILE:      8473,
  PRINT:     8474,
  CENTRAL:   8470,
} as const;

/**
 * Ports of the same host servers over TLS: the protocol is the same,
 * inside an encrypted channel. From the IBM documentation (plain port
 * + 1000).
 */
export const IBM_I_TLS_PORTS = {
  SIGNON:    9476,
  COMMAND:   9475,
  DATABASE:  9471,
  DATAQUEUE: 9472,
  FILE:      9473,
  PRINT:     9474,
  CENTRAL:   9470,
} as const;

export type HostService = keyof typeof IBM_I_PORTS;

/** TLS options passed to Node tls.connect(). */
export type TlsOptions = Pick<tls.ConnectionOptions,
  'ca' | 'cert' | 'key' | 'pfx' | 'passphrase' | 'rejectUnauthorized' | 'servername' |
  'checkServerIdentity' | 'minVersion' | 'maxVersion' | 'ciphers'>;

/**
 * Encrypted connection to the host servers.
 *   false / absent — plain text (default), ports 847x;
 *   true           — TLS on ports 947x, with the standard Node
 *                    verification: certificate issued by a known CA and
 *                    matching host name;
 *   { ... }        — TLS with the given options: typically `ca` with
 *                    the certificate of the internal CA that issued the
 *                    one of the system. `rejectUnauthorized: false`
 *                    disables the verification: the traffic is encrypted
 *                    but the server is not authenticated (tests only).
 */
export type SecureOption = boolean | TlsOptions;

/** Port of a host server, plain text or TLS. */
export function hostServerPort(service: HostService, secure?: SecureOption): number {
  return secure ? IBM_I_TLS_PORTS[service] : IBM_I_PORTS[service];
}

/**
 * TCP keepalive of the connections that stay open (database, commands,
 * data queues, IFS, spool): milliseconds of inactivity after which the
 * operating system starts sending probes; -1 = disabled (default, as in
 * JT400, which enables it only with the `keep alive` property).
 *
 * It serves two purposes: keeping the connection alive through firewalls
 * and NAT devices that close idle ones (the delay must be below their idle
 * timeout), and noticing a connection that vanished without notice: the
 * socket fails and the session reopens it on first use. Interval and
 * number of probes are those of the operating system (Linux: 75 s × 9,
 * Windows: 1 s × 10).
 */
export const KEEP_ALIVE_DISABLED = -1;

/**
 * Opens the socket to a host server, plain text or TLS. The connection
 * starts right away: register the listeners in the same tick and use
 * onSocketReady() to know when writing is possible.
 * `keepAlive`: TCP keepalive delay in ms, -1 = disabled.
 */
export function openSocket(
  host: string, port: number, secure?: SecureOption, keepAlive: number = KEEP_ALIVE_DISABLED
): net.Socket {
  let socket: net.Socket;
  if (!secure) {
    socket = new net.Socket();
    socket.connect(port, host);
  } else {
    socket = tls.connect({ host, port, ...(secure === true ? {} : secure) });
  }
  if (keepAlive >= 0) socket.setKeepAlive(true, keepAlive);
  return socket;
}

/**
 * Calls `fn` when the socket is ready for data: on the TCP connection
 * in plain text, once the handshake is complete (and the certificate
 * verified) with TLS — before that moment no application data is
 * sent.
 */
export function onSocketReady(socket: net.Socket, fn: () => void): void {
  socket.once(socket instanceof tls.TLSSocket ? 'secureConnect' : 'connect', fn);
}
