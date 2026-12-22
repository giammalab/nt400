import { SecureOption, hostServerPort } from '../connection/transport';
import { startHostServer, HostSession } from '../connection/host-server';
import {
  FILE_SERVER_ID, IFS_DATASTREAM_LEVEL, IFS_REPLY, IFS_RC, IFS_ACCESS, IFS_OPEN_OPTION, IFS_OBJECT_TYPE,
  IFSExchangeAttrReq, IFSListAttrsReq, IFSCreateDirReq, IFSDeleteDirReq, IFSDeleteFileReq,
  IFSRenameReq, IFSCopyReq, IFSOpenReq, IFSReadReq, IFSWriteReq, IFSCloseReq,
  IFSReply, IFSReturnCodeRep, IFSExchangeAttrRep, IFSListAttrsRep, IFSOpenRep, IFSReadRep,
  IFSWriteRep, IFSCloseRep, ifsName, ifsNameToString, ifsIsLastReply, ifsReturnCodeName,
} from './datastream';

export interface IFSConnectionOptions {
  host:         string;
  user:         string;
  profileToken: Buffer;
  /** Timeout (ms) for opening the connection. Default 15000. */
  timeout?:     number;
  /** Timeout (ms) waiting for the reply to the requests. Default -1 = disabled. */
  callTimeout?: number;
  /**
   * Bytes per single read/write request in readFile() and
   * writeFile(). Default 1048576 (1 MiB).
   */
  chunkSize?:   number;
  /** TLS connection (ports 947x) instead of plain text — see SecureOption. Default false. */
  secure?:      SecureOption;
  /** TCP keepalive: delay in ms, -1 = disabled (default) — see KEEP_ALIVE_DISABLED. */
  keepAlive?:   number;
}

/** An IFS entry: file, directory or other object. */
export interface IFSEntry {
  /** Name without path. */
  name:            string;
  type:            'file' | 'directory' | 'symlink' | 'other';
  /** Size in bytes (for directories it is the size of the directory object). */
  size:            number;
  created:         Date;
  modified:        Date;
  accessed:        Date;
  readOnly:        boolean;
  hidden:          boolean;
  /** Raw fixed attributes: 0x01 read only, 0x02 hidden, 0x04 system, 0x10 directory, 0x20 archive. */
  fixedAttributes: number;
}

export interface IFSOpenOptions {
  /** Default 'read'. */
  access?:   'read' | 'write' | 'readwrite';
  /**
   * What to do if the file exists or is missing. Default 'open'.
   *  - 'open':         opens; error if missing
   *  - 'openOrCreate': opens; creates it if missing
   *  - 'replace':      truncates it if it exists; creates it if missing
   *  - 'createNew':    creates it; error if it exists
   */
  ifExists?: 'open' | 'openOrCreate' | 'replace' | 'createNew';
  /**
   * CCSID the file is tagged with if it is created. Default 1208
   * (UTF-8). JT400 without an indication uses the CCSID of the names (1200,
   * UTF-16), which describes badly both a UTF-8 text and a binary file.
   * It is only a tag: the data are never converted, the bytes are read
   * and written as they are. An existing file keeps its
   * CCSID.
   */
  ccsid?:    number;
}

export interface IFSWriteFileOptions {
  /**
   * Default 'replace'.
   *  - 'replace':   replaces the content (creates the file if missing)
   *  - 'append':    appends (creates the file if missing)
   *  - 'createNew': creates the file; error if it exists
   */
  mode?:  'replace' | 'append' | 'createNew';
  /** CCSID the file is tagged with if it is created (see IFSOpenOptions.ccsid). */
  ccsid?: number;
}

export interface IFSReadFileOptions {
  /** Starting offset. Default 0. */
  offset?: number;
  /** Bytes to read. Default -1 = up to the end of the file. */
  length?: number;
}

/** Error returned by the File Server. */
export class IFSError extends Error {
  constructor(
    message: string,
    /** Return code of the File Server (e.g. 2), -1 if the reply was unexpected. */
    readonly rc: number,
    /** Name of the return code, e.g. 'FILE_NOT_FOUND'. */
    readonly code: string
  ) {
    super(message);
    this.name = 'IFSError';
  }
}

const OPEN_OPTION = {
  open:         IFS_OPEN_OPTION.FAIL_OPEN,
  openOrCreate: IFS_OPEN_OPTION.CREATE_OPEN,
  replace:      IFS_OPEN_OPTION.CREATE_REPLACE,
  createNew:    IFS_OPEN_OPTION.CREATE_FAIL,
} as const;

const ACCESS = {
  read:      IFS_ACCESS.READ,
  write:     IFS_ACCESS.WRITE,
  readwrite: IFS_ACCESS.READ_WRITE,
} as const;

/** CCSID a created file is tagged with, if not given: UTF-8. */
export const IFS_DEFAULT_FILE_CCSID = 1208;

/** UTF-16 big endian CCSIDs accepted for names. */
const UTF16_CCSIDS = [1200, 13488, 61952];

/**
 * Connection to the File Server (IFS, port 8473). Requests go one at a
 * time (see HostSession). Paths are absolute, with '/'
 * (e.g. '/home/user/file.txt', '/QSYS.LIB/MYLIB.LIB').
 *
 * Usage:
 *   const ifs = await IFSConnection.open({ host, user, profileToken });
 *   await ifs.writeFile('/tmp/test.txt', Buffer.from('hello', 'utf8'), { ccsid: 1208 });
 *   const data = await ifs.readFile('/tmp/test.txt');
 *   const entries = await ifs.list('/tmp');
 *   ifs.close();
 */
export class IFSConnection {
  private readonly _openFiles = new Set<IFSFile>();

  private constructor(
    private readonly _session: HostSession,
    /** Server job, e.g. '123456/QUSER/QPWFSERVSO'. */
    readonly jobName: string,
    /** Datastream level declared by the server. */
    readonly serverDataStreamLevel: number,
    /** Negotiated CCSID of the names (UTF-16 big endian). */
    readonly nameCCSID: number,
    private readonly _chunkSize: number
  ) {}

  static async open(options: IFSConnectionOptions): Promise<IFSConnection> {
    const { host, user, profileToken, timeout = 15000, callTimeout = -1, chunkSize = 1048576, secure, keepAlive } = options;
    if (!Number.isInteger(chunkSize) || chunkSize <= 0) {
      throw new Error(`IFS: chunkSize not valid (${chunkSize})`);
    }

    const { socket, jobName } = await startHostServer({
      host, port: hostServerPort('FILE', secure), serverId: FILE_SERVER_ID, user, profileToken,
      timeout, secure, keepAlive,
    });
    const session = new HostSession(socket, callTimeout);

    try {
      const rep = new IFSReply(await session.sendAndReceive(new IFSExchangeAttrReq().data, timeout));
      if (rep.getReplyId() !== IFS_REPLY.EXCHANGE_ATTRIBUTES) {
        throw replyError(rep, 'exchange attributes');
      }
      const attrs = new IFSExchangeAttrRep(rep.data);
      const level = attrs.getDataStreamLevel();
      if (level < IFS_DATASTREAM_LEVEL) {
        throw new Error(
          `IFS: datastream level ${level} of the server not supported (minimum ${IFS_DATASTREAM_LEVEL})`
        );
      }
      const ccsid = attrs.getPreferredCCSIDs()[0];
      if (!UTF16_CCSIDS.includes(ccsid)) {
        throw new Error(`IFS: name CCSID ${ccsid} proposed by the server not supported`);
      }
      return new IFSConnection(session, jobName, level, ccsid, chunkSize);
    } catch (err) {
      session.close();
      throw err;
    }
  }

  close(): void { this._session.close(); }

  isConnected(): boolean { return this._session.isOpen(); }

  /** true if a request is in progress. */
  isBusy(): boolean { return this._session.isBusy(); }

  /** Files opened with openFile() and not closed yet. */
  get openFileCount(): number { return this._openFiles.size; }

  /** Closes all the files left open (used by the pool when the session is released). */
  async closeOpenFiles(): Promise<void> {
    for (const file of [...this._openFiles]) await file.close();
  }

  /** @internal */
  _forget(file: IFSFile): void { this._openFiles.delete(file); }

  // ── Attributes and lists ────────────────────────────────────

  /** Attributes of a file or directory; null if the path does not exist. */
  async stat(path: string): Promise<IFSEntry | null> {
    const entries = await this._listAttrs(normalize(path), 'stat', true);
    return entries.length > 0 ? entries[0] : null;
  }

  async exists(path: string): Promise<boolean> {
    return (await this.stat(path)) !== null;
  }

  /**
   * Content of a directory. `pattern` filters the names with wildcards
   * (e.g. '*.txt'); default '*'. Error if the directory does not exist.
   */
  async list(directory: string, pattern: string = '*'): Promise<IFSEntry[]> {
    const dir     = normalize(directory);
    const entries = await this._listAttrs(dir === '/' ? `/${pattern}` : `${dir}/${pattern}`, 'list', true);
    if (entries.length === 0 && dir !== '/') {
      // No entries: empty directory (or no name matches), or the
      // directory does not exist. A check on the directory tells.
      const self = await this.stat(dir);
      if (!self) {
        throw new IFSError(`IFS list ${directory}: FILE_NOT_FOUND (RC ${IFS_RC.FILE_NOT_FOUND})`,
          IFS_RC.FILE_NOT_FOUND, 'FILE_NOT_FOUND');
      }
      if (self.type !== 'directory') {
        throw new IFSError(`IFS list ${directory}: not a directory`, -1, 'NOT_A_DIRECTORY');
      }
    }
    return entries;
  }

  // ── Directories and files ───────────────────────────────────

  /** Creates a directory. Error (DUPLICATE_DIR_ENTRY_NAME) if it already exists. */
  async mkdir(path: string): Promise<void> {
    await this._simple(new IFSCreateDirReq(ifsName(normalize(path)), this.nameCCSID).data, `mkdir ${path}`);
  }

  /** Deletes an empty directory. Error (DIR_IS_NOT_EMPTY) if it contains something. */
  async rmdir(path: string): Promise<void> {
    await this._simple(new IFSDeleteDirReq(ifsName(normalize(path)), this.nameCCSID).data, `rmdir ${path}`);
  }

  /** Deletes a file. Error (FILE_NOT_FOUND) if it does not exist. */
  async deleteFile(path: string): Promise<void> {
    await this._simple(new IFSDeleteFileReq(ifsName(normalize(path)), this.nameCCSID).data, `delete ${path}`);
  }

  /** Renames or moves a file or directory. `replace`: replaces the target if it exists (default false). */
  async rename(from: string, to: string, options: { replace?: boolean } = {}): Promise<void> {
    await this._simple(new IFSRenameReq(
      ifsName(normalize(from)), ifsName(normalize(to)), this.nameCCSID, options.replace ?? false
    ).data, `rename ${from} → ${to}`);
  }

  /** Copies a file on the server. `replace`: replaces the target if it exists (default false). */
  async copy(from: string, to: string, options: { replace?: boolean } = {}): Promise<void> {
    await this._simple(new IFSCopyReq(
      ifsName(normalize(from)), ifsName(normalize(to)), options.replace ?? false
    ).data, `copy ${from} → ${to}`);
  }

  // ── File content ────────────────────────────────────────────

  /** Opens a file for reads/writes at explicit offsets. Close it with close(). */
  async openFile(path: string, options: IFSOpenOptions = {}): Promise<IFSFile> {
    const rep = await this._request(new IFSOpenReq(ifsName(normalize(path)), {
      nameCCSID:  this.nameCCSID,
      // The field matters only if the file is created; for opening only
      // it keeps the value JT400 sends (CCSID of the names).
      dataCCSID:  (options.ifExists ?? 'open') === 'open'
        ? this.nameCCSID : (options.ccsid ?? IFS_DEFAULT_FILE_CCSID),
      access:     ACCESS[options.access ?? 'read'],
      openOption: OPEN_OPTION[options.ifExists ?? 'open'],
    }).data);
    if (rep.getReplyId() !== IFS_REPLY.OPEN) throw replyError(rep, `open ${path}`);
    const open = new IFSOpenRep(rep.data);
    const file = new IFSFile(this, path, open.getFileHandle(), open.getFileSize(), open.getActionTaken() === 4);
    this._openFiles.add(file);
    return file;
  }

  /** Reads a file (all of it, or the given part) as raw bytes. */
  async readFile(path: string, options: IFSReadFileOptions = {}): Promise<Buffer> {
    const offset = options.offset ?? 0;
    const file   = await this.openFile(path, { access: 'read', ifExists: 'open' });
    try {
      const available = Math.max(0, file.size - offset);
      const wanted    = options.length === undefined || options.length < 0
        ? available : Math.min(options.length, available);
      const parts: Buffer[] = [];
      let got = 0;
      while (got < wanted) {
        const part = await file.read(offset + got, Math.min(this._chunkSize, wanted - got));
        if (part.length === 0) break;        // the file got shorter in the meantime
        parts.push(part);
        got += part.length;
      }
      return Buffer.concat(parts);
    } finally {
      await file.close();
    }
  }

  /** Writes a file with the given bytes (see IFSWriteFileOptions.mode). */
  async writeFile(path: string, data: Buffer, options: IFSWriteFileOptions = {}): Promise<void> {
    const mode = options.mode ?? 'replace';
    const file = await this.openFile(path, {
      access:   'write',
      ifExists: mode === 'append' ? 'openOrCreate' : mode,
      ccsid:    options.ccsid,
    });
    try {
      const start = mode === 'append' ? file.size : 0;
      for (let done = 0; done < data.length; done += this._chunkSize) {
        await file.write(start + done, data.subarray(done, done + this._chunkSize));
      }
    } finally {
      await file.close();
    }
  }

  // ── internal use ────────────────────────────────────────────

  /** @internal */
  async _request(request: Buffer): Promise<IFSReply> {
    return new IFSReply(await this._session.sendAndReceive(request));
  }

  /** Request whose reply is just the return code. */
  private async _simple(request: Buffer, operation: string): Promise<void> {
    const rep = await this._request(request);
    if (rep.getReplyId() !== IFS_REPLY.RETURN_CODE || new IFSReturnCodeRep(rep.data).getRC() !== IFS_RC.SUCCESS) {
      throw replyError(rep, operation);
    }
  }

  /**
   * List attributes: one reply per entry, ended by a return code
   * (NO_MORE_FILES). `missingIsEmpty`: missing path → empty list
   * instead of the error.
   */
  private async _listAttrs(path: string, operation: string, missingIsEmpty: boolean): Promise<IFSEntry[]> {
    const msgs = await this._session.sendAndReceiveAll(
      new IFSListAttrsReq(ifsName(path), this.nameCCSID).data, ifsIsLastReply
    );
    const entries: IFSEntry[] = [];
    for (const msg of msgs) {
      const rep = new IFSReply(msg);
      if (rep.getReplyId() === IFS_REPLY.LIST_ATTRIBUTES) {
        entries.push(toEntry(new IFSListAttrsRep(msg)));
        continue;
      }
      if (rep.getReplyId() === IFS_REPLY.RETURN_CODE) {
        const rc = new IFSReturnCodeRep(msg).getRC();
        if (rc === IFS_RC.NO_MORE_FILES || rc === IFS_RC.SUCCESS) continue;
        if (missingIsEmpty && (rc === IFS_RC.FILE_NOT_FOUND || rc === IFS_RC.PATH_NOT_FOUND)) continue;
      }
      throw replyError(rep, `${operation} ${path}`);
    }
    return entries;
  }
}

/** A file open on the server. */
export class IFSFile {
  private _closed = false;

  /** @internal */
  constructor(
    private readonly conn: IFSConnection,
    readonly path: string,
    private readonly handle: number,
    /** Size of the file when it was opened. */
    readonly size: number,
    /** true if opening created the file. */
    readonly created: boolean
  ) {}

  /** Reads up to `length` bytes from `offset`; empty buffer at end of file. */
  async read(offset: number, length: number): Promise<Buffer> {
    const rep = await this.conn._request(new IFSReadReq(this.handle, offset, length).data);
    if (rep.getReplyId() === IFS_REPLY.READ) return Buffer.from(new IFSReadRep(rep.data).getReadData());
    if (rep.getReplyId() === IFS_REPLY.RETURN_CODE
        && new IFSReturnCodeRep(rep.data).getRC() === IFS_RC.NO_MORE_DATA) {
      return Buffer.alloc(0);
    }
    throw replyError(rep, `read ${this.path}`);
  }

  /** Writes `data` starting at `offset`, in a single message. */
  async write(offset: number, data: Buffer): Promise<void> {
    const rep = await this.conn._request(new IFSWriteReq(this.handle, offset, data).data);
    if (rep.getReplyId() !== IFS_REPLY.WRITE) throw replyError(rep, `write ${this.path}`);
    const w = new IFSWriteRep(rep.data);
    if (w.getRC() !== IFS_RC.SUCCESS) {
      throw new IFSError(
        `IFS write ${this.path}: ${ifsReturnCodeName(w.getRC())} (RC ${w.getRC()})`,
        w.getRC(), ifsReturnCodeName(w.getRC())
      );
    }
    if (w.getLengthNotWritten() !== 0) {
      throw new IFSError(
        `IFS write ${this.path}: ${w.getLengthNotWritten()} bytes not written`, -1, 'INCOMPLETE_WRITE'
      );
    }
  }

  /** Closes the file (no effect if already closed). */
  async close(): Promise<void> {
    if (this._closed) return;
    this._closed = true;
    this.conn._forget(this);
    const rep = await this.conn._request(new IFSCloseReq(this.handle).data);
    if (rep.getReplyId() === IFS_REPLY.CLOSE && new IFSCloseRep(rep.data).getRC() === IFS_RC.SUCCESS) return;
    if (rep.getReplyId() === IFS_REPLY.CLOSE) {
      const rc = new IFSCloseRep(rep.data).getRC();
      throw new IFSError(`IFS close ${this.path}: ${ifsReturnCodeName(rc)} (RC ${rc})`, rc, ifsReturnCodeName(rc));
    }
    throw replyError(rep, `close ${this.path}`);
  }
}

/** Absolute path without trailing '/'. */
function normalize(path: string): string {
  if (!path.startsWith('/')) throw new Error(`IFS: the path must be absolute: '${path}'`);
  return path.length > 1 && path.endsWith('/') ? path.replace(/\/+$/, '') || '/' : path;
}

function toEntry(rep: IFSListAttrsRep): IFSEntry {
  const name  = rep.getNameBytes();
  const type  = rep.getObjectType();
  const fixed = rep.getFixedAttributes();
  return {
    name:     name ? ifsNameToString(name) : '',
    type:     type === IFS_OBJECT_TYPE.FILE ? 'file'
            : type === IFS_OBJECT_TYPE.DIRECTORY ? 'directory'
            : type === IFS_OBJECT_TYPE.SYMBOLIC_LINK ? 'symlink' : 'other',
    size:     rep.getSize(),
    created:  rep.getCreationDate(),
    modified: rep.getModificationDate(),
    accessed: rep.getAccessDate(),
    readOnly: (fixed & 0x01) !== 0,
    hidden:   (fixed & 0x02) !== 0,
    fixedAttributes: fixed,
  };
}

/** Error from a reply with an error return code or of an unexpected type. */
function replyError(rep: IFSReply, operation: string): IFSError {
  if (rep.getReplyId() === IFS_REPLY.RETURN_CODE) {
    const rc = new IFSReturnCodeRep(rep.data).getRC();
    return new IFSError(`IFS ${operation}: ${ifsReturnCodeName(rc)} (RC ${rc})`, rc, ifsReturnCodeName(rc));
  }
  return new IFSError(`IFS ${operation}: unexpected reply 0x${rep.getReplyId().toString(16)}`, -1, 'UNEXPECTED_REPLY');
}
