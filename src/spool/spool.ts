import { SecureOption, hostServerPort } from '../connection/transport';
import { startHostServer, HostSession } from '../connection/host-server';
import { checkObjectName } from '../ccsid/object-name';
import {
  NP_SERVER_ID, NP_OBJECT, NP_ACTION, NP_CP, NP_RC, NP_TYPE, NP_ATTR, NPValue, NPAttrEntry, NPReply, NPMessage,
  buildNPRequest, encodeAttrValues, encodeAttrIdList, decodeAttrValues, extractNPMessage, npIsLastReply,
  npReturnCodeName,
} from './datastream';

/**
 * Spooled files through the Network Print Server (port 8474). Flows and
 * requests as JT400 (SpooledFile, SpooledFileList, SpooledFileOutputStream,
 * PrintObject*InputStream).
 */

export interface SpoolConnectionOptions {
  host:         string;
  user:         string;
  profileToken: Buffer;
  /** Timeout (ms) for opening the connection. Default 15000. */
  timeout?:     number;
  /** Timeout (ms) waiting for the reply to the requests. Default -1 = disabled. */
  callTimeout?: number;
  /**
   * NLV (language) of the server messages, e.g. '2932' Italian. Default:
   * none requested, the server uses its own (JT400 always sends the one
   * of the client).
   */
  nlv?:         string;
  /** Bytes per single read/write request of the content. Default 65536. */
  chunkSize?:   number;
  /** TLS connection (ports 947x) instead of plain text — see SecureOption. Default false. */
  secure?:      SecureOption;
  /** TCP keepalive: delay in ms, -1 = disabled (default) — see KEEP_ALIVE_DISABLED. */
  keepAlive?:   number;
}

/** Identity of a spooled file. The objects returned by list/getAttributes/create already contain it. */
export interface SpooledFileId {
  name:       string;
  number:     number;
  jobName:    string;
  jobUser:    string;
  jobNumber:  string;
  /** System of the job (spooled files of several systems in the same ASP). Optional. */
  jobSystem?:  string;
  /** Creation date CYYMMDD (e.g. '1261118'). Optional. */
  createDate?: string;
  /** Creation time HHMMSS. Optional. */
  createTime?: string;
}

/** A spooled file with its attributes. */
export interface SpooledFile extends SpooledFileId {
  /** Status, e.g. '*READY', '*HELD', '*WRITING', '*SAVED'. */
  status?:      string;
  /** Number of pages. */
  pages?:       number;
  userData?:    string;
  formType?:    string;
  /** Output queue 'LIBRARY/QUEUE'. */
  outputQueue?: string;
  /** Printer file 'LIBRARY/FILE'. */
  printerFile?: string;
  copies?:      number;
  /** Data type, e.g. '*SCS', '*AFPDS', '*USERASCII'. */
  deviceType?:  string;
  /** Creation date and time (local time of the client), if present. */
  created?:     Date;
  /** All the attributes received: ID (PrintObject.ATTR_*, see NP_ATTR) → value. */
  attributes:   Map<number, NPValue>;
}

export interface SpoolListFilter {
  /** Output queue: 'LIBRARY/QUEUE' or '/QSYS.LIB/LIB.LIB/QUEUE.OUTQ'. Default: all. */
  queue?:     string;
  /** Owner user: a profile, '*CURRENT' or '*ALL'. Default '*CURRENT'. */
  user?:      string;
  /** User data (USRDTA), equality. */
  userData?:  string;
  formType?:  string;
  /**
   * IDs of the attributes to receive for each spooled file. Default: the
   * JT400 list for a SpooledFileList (SPLF_LIST_DEFAULT_ATTRS), which does
   * NOT include user data (116): to get it, ask for it here.
   */
  attributes?: number[];
}

/** Attributes that can be changed with changeAttributes (subset of CHGSPLFA). */
export interface SpoolAttributeChanges {
  copies?:         number;
  formType?:       string;
  userData?:       string;
  /** Output priority '1'..'9'. */
  outputPriority?: string;
  /** '*YES' o '*NO'. */
  save?:           string;
  startPage?:      number;
  /** Last page; 0 = up to the end. */
  endPage?:        number;
}

export interface SpoolCreateOptions {
  /** Printer file 'LIBRARY/FILE' (or path '/QSYS.LIB/...FILE'). */
  printerFile: string;
  /** Output queue; default the one of the printer file. */
  queue?:      string;
  userData?:   string;
  formType?:   string;
  copies?:     number;
  /** Type of the data written. Default '*SCS' (as JT400). */
  deviceType?: string;
}

/** Error returned by the Network Print Server. */
export class SpoolError extends Error {
  constructor(
    message: string,
    /** Return code of the server (e.g. 9 = CPF message), -1 if the reply was unexpected. */
    readonly rc: number,
    /** Name of the return code, e.g. 'CPF_MESSAGE'. */
    readonly code: string,
    /** Attached IBM i message (RC 9), e.g. id 'CPF3C40'. */
    readonly hostMessage: NPMessage | null = null
  ) {
    super(message);
    this.name = 'SpoolError';
  }

  /** Id of the IBM i message (e.g. 'CPF3C40'), '' if absent. */
  get messageId(): string { return this.hostMessage?.id ?? ''; }
}

/**
 * Attributes requested by JT400 for a SpooledFileList (order included).
 * Note: the JT400 constant contains 86 IDs but declares 80
 * (SPLF_LIST_DEFAULT_DECLARED); the server reads only the first 80,
 * so user data (116) and the following ones do not arrive.
 * Reproduced as it is, to send the same request as JT400.
 */
export const SPLF_LIST_DEFAULT_ATTRS: readonly number[] = [
  11, 282, 17, 18, 19, 20, 21, 22, 23, 24, 26, 28, 29, 30, 34, 253, 153, 154, 155, 156, 157, 36, 43, 44, 45,
  46, 183, 182, 47, 48, 49, 50, 51, 52, 54, 53, 55, 56, 57, 59, 60, 251, 62, 63, 64, 66, 78, 81, 79, 72, 73,
  74, 76, 82, 83, 84, 85, 86, 88, 90, 91, 92, 95, 97, 98, 99, 100, 102, 104, 105, 106, 107, 108, 110, 254,
  111, 245, 246, 114, 115, 116, 162, 163, 165, 164, 166,
];
const SPLF_LIST_DEFAULT_DECLARED = 80;

/** Attributes requested by JT400 for SpooledFile.update(). */
export const SPLF_ALL_ATTRS: readonly number[] = [
  10, 11, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 28, 29, 30, 34, 36, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52,
  53, 54, 55, 56, 57, 59, 60, 62, 63, 64, 66, 72, 73, 74, 76, 78, 79, 81, 82, 83, 84, 85, 86, 88, 89, 90, 91,
  92, 95, 97, 98, 99, 100, 102, 104, 105, 106, 107, 108, 110, 111, 114, 115, 116, 153, 154, 155, 156, 157,
  162, 163, 164, 165, 166, 174, 175, 176, 182, 183, 186, 188, 189, 192, 194, 195, 196, 198, 217, 218, 225,
  226, 227, 228, 229, 230, 231, 232, 233, 234, 235, 236, 237, 238, 239, 240, 242, 243, 245, 246, 247, 248,
  249, 250, 251, 252, 265, 266, 267, 268, 269, 270, 271, 272, 273, 274, 275, 276, 277, 278, 279, 280, 281,
  282, 283, 284, 285, 286, 287, 288, 289, 290, 291, 292, 293, 294, 295, 296, 297, 298, 299, 300, 301, 302,
  303, 304, 306, 307, 308, 309, 310, 311, 312, 313, 314, 316, 321, 322, 323, 324, 325, 326, 327, 328, 329,
  330, 331, 332, 333, 334,
];

/** Explanation of the return codes that arrive without a message. */
const RC_HINTS = new Map<number, string>([
  [NP_RC.INV_DATA_TYPE,     'the data type of the spooled file does not allow this transformation (e.g. IPDS, *USERASCII)'],
  [NP_RC.PAGE_OUT_OF_RANGE, 'reading by pages is not available for this spooled file (e.g. *USERASCII)'],
]);

/** CCSID JT400 declares to the server (ExecutionEnvironment.getCcsid()). */
const CLIENT_CCSID = 13488;

/** Code point ID received from the server, sent back unchanged (as JT400). */
const rawIds = new WeakMap<object, Buffer>();

/**
 * Connection to the Network Print Server (spooled files, port 8474).
 * Requests go one at a time (see HostSession).
 *
 * Usage:
 *   const sp = await SpoolConnection.open({ host, user, profileToken });
 *   const files = await sp.list({ queue: 'QGPL/QPRINT', user: '*ALL' });
 *   const text = await sp.readTransformed(files[0]);
 *   await sp.delete(files[0]);
 *   sp.close();
 */
export class SpoolConnection {
  private readonly _openReaders = new Set<SpoolPageReader>();

  private constructor(
    private readonly _session: HostSession,
    /** Server job, e.g. '396748/QUSER/QNPSERVS'. */
    readonly jobName: string,
    /** CCSID of the server, used for the texts of the attributes (e.g. 280). */
    readonly ccsid: number,
    /** Level of the server, e.g. 'V7R3M0'. */
    readonly serverLevel: string,
    private readonly _chunkSize: number
  ) {}

  static async open(options: SpoolConnectionOptions): Promise<SpoolConnection> {
    const { host, user, profileToken, timeout = 15000, callTimeout = -1, chunkSize = 65536, nlv, secure, keepAlive } = options;
    if (!Number.isInteger(chunkSize) || chunkSize <= 0) {
      throw new Error(`Spool: chunkSize not valid (${chunkSize})`);
    }

    const started = await startHostServer({
      host, port: hostServerPort('PRINT', secure), serverId: NP_SERVER_ID, user, profileToken, timeout, secure, keepAlive,
    });
    // Replies paired by correlation id: the server may send an extra
    // reply (see readAfp and HostSessionOptions.correlation).
    const session = new HostSession(started.socket, callTimeout, { correlation: true });
    return SpoolConnection._start(session, { timeout, nlv, chunkSize, jobName: started.jobName });
  }

  /**
   * @internal Initial exchanges on a session already started (StartServer
   * done): CCSID, NLV, server job. Separate from open() for the tests.
   */
  static async _start(
    session: HostSession,
    options: { timeout?: number; nlv?: string; chunkSize?: number; jobName?: string } = {}
  ): Promise<SpoolConnection> {
    const { timeout = 15000, nlv, chunkSize = 65536 } = options;
    try {
      const exchange = async (action: number, cps: Map<number, Buffer>, what: string): Promise<Map<number, NPValue>> => {
        const rep = new NPReply(await session.sendAndReceive(buildNPRequest(NP_OBJECT.NP_SERVER, action, cps), timeout));
        if (rep.getRC() !== NP_RC.OK) {
          throw new SpoolError(`Spool ${what}: ${npReturnCodeName(rep.getRC())} (RC ${rep.getRC()})`,
            rep.getRC(), npReturnCodeName(rep.getRC()));
        }
        const values = rep.getCodePoint(NP_CP.ATTRIBUTE_VALUE);
        return values ? decodeAttrValues(values, ccsid) : new Map();
      };

      // 1. CCSID: the client declares its own, the server answers with its own.
      let ccsid = 37;
      const ccsidAttrs = await exchange(NP_ACTION.RETRIEVE_ATTRIBUTES, new Map([
        [NP_CP.ATTRIBUTE_LIST,  encodeAttrIdList([NP_ATTR.NPS_CCSID])],
        [NP_CP.ATTRIBUTE_VALUE, encodeAttrValues([{ id: NP_ATTR.NPS_CCSID, type: NP_TYPE.INT, value: CLIENT_CCSID }], 37)],
      ]), 'server CCSID');
      ccsid = Number(ccsidAttrs.get(NP_ATTR.NPS_CCSID) ?? 37);

      // 2. NLV of the messages, only if requested.
      if (nlv !== undefined) {
        await exchange(NP_ACTION.CHANGE_ATTRIBUTES, new Map([
          [NP_CP.ATTRIBUTE_LIST,  encodeAttrIdList([NP_ATTR.NLV_ID])],
          [NP_CP.ATTRIBUTE_VALUE, encodeAttrValues([{ id: NP_ATTR.NLV_ID, type: NP_TYPE.STRING, value: nlv }], ccsid)],
        ]), `NLV ${nlv}`);
      }

      // 3. Server job and level.
      const info = await exchange(NP_ACTION.RETRIEVE_ATTRIBUTES, new Map([
        [NP_CP.ATTRIBUTE_LIST, encodeAttrIdList([NP_ATTR.JOB_NAME, NP_ATTR.JOB_NUMBER, NP_ATTR.JOB_USER, NP_ATTR.NPS_LEVEL])],
      ]), 'server attributes');
      const jobName = info.has(NP_ATTR.JOB_NUMBER)
        ? `${info.get(NP_ATTR.JOB_NUMBER)}/${info.get(NP_ATTR.JOB_USER)}/${info.get(NP_ATTR.JOB_NAME)}`
        : options.jobName ?? '';

      return new SpoolConnection(session, jobName, ccsid, String(info.get(NP_ATTR.NPS_LEVEL) ?? ''), chunkSize);
    } catch (err) {
      session.close();
      throw err;
    }
  }

  close(): void { this._session.close(); }

  isConnected(): boolean { return this._session.isOpen(); }

  /** true if a request is in progress. */
  isBusy(): boolean { return this._session.isBusy(); }

  /** Page readers opened with openPages() and not closed yet. */
  get openReaderCount(): number { return this._openReaders.size; }

  /** Closes all the page readers left open (used by the pool when the session is released). */
  async closeOpenReaders(): Promise<void> {
    for (const reader of [...this._openReaders]) await reader.close();
  }

  /** @internal */
  _forget(reader: SpoolPageReader): void { this._openReaders.delete(reader); }

  // ── Lists and attributes ─────────────────────────────────────

  /** Spooled files that match the filter. Empty list if none. */
  async list(filter: SpoolListFilter = {}): Promise<SpooledFile[]> {
    const sel: NPAttrEntry[] = [];
    // Insertion order as SpooledFileList: user, queue, user data, form type
    sel.push({ id: NP_ATTR.JOB_USER, type: NP_TYPE.STRING, value: filter.user ?? '*CURRENT' });
    if (filter.queue !== undefined) {
      const q = qualifiedName(filter.queue, 'OUTQ', this.ccsid);
      sel.push({ id: NP_ATTR.OUTQ, type: NP_TYPE.STRING, value: q.name });
      sel.push({ id: NP_ATTR.OUTQ_LIBRARY, type: NP_TYPE.STRING, value: q.library });
    }
    if (filter.userData !== undefined) sel.push({ id: NP_ATTR.USER_DATA, type: NP_TYPE.STRING, value: filter.userData });
    if (filter.formType !== undefined) sel.push({ id: NP_ATTR.FORM_TYPE, type: NP_TYPE.STRING, value: filter.formType });

    const request = buildNPRequest(NP_OBJECT.SPOOLED_FILE, NP_ACTION.LIST, new Map([
      [NP_CP.SELECTION,      encodeAttrValues(sel, this.ccsid)],
      [NP_CP.ATTRIBUTE_LIST, filter.attributes
        ? encodeAttrIdList(filter.attributes)
        : encodeAttrIdList(SPLF_LIST_DEFAULT_ATTRS, SPLF_LIST_DEFAULT_DECLARED)],
    ]));
    const msgs = await this._session.sendAndReceiveAll(request, npIsLastReply);
    const files: SpooledFile[] = [];
    for (const msg of msgs) {
      const rep = new NPReply(msg);
      if (rep.getRC() === NP_RC.EMPTY_LIST) continue;
      if (rep.getRC() !== NP_RC.OK) throw this._error(rep, 'list');
      const id = rep.getCodePoint(NP_CP.SPOOLED_FILE_ID);
      if (!id) continue;
      files.push(this._toSpooledFile(id, rep.getCodePoint(NP_CP.ATTRIBUTE_VALUE)));
    }
    return files;
  }

  /** All the attributes of a spooled file (as JT400 SpooledFile.update()). */
  async getAttributes(id: SpooledFileId): Promise<SpooledFile> {
    const idCP = this._idCodePoint(id);
    const rep = await this._request(NP_ACTION.RETRIEVE_ATTRIBUTES, new Map([
      [NP_CP.SPOOLED_FILE_ID, idCP],
      [NP_CP.ATTRIBUTE_LIST,  encodeAttrIdList(SPLF_ALL_ATTRS)],
    ]), `attributes ${describe(id)}`);
    return this._toSpooledFile(idCP, rep.getCodePoint(NP_CP.ATTRIBUTE_VALUE));
  }

  // ── Content ──────────────────────────────────────────────────

  /** Raw content (e.g. SCS, AFPDS), as JT400 PrintObjectInputStream. */
  async read(id: SpooledFileId): Promise<Buffer> {
    const handle = await this._open(NP_ACTION.OPEN, id, [
      { id: NP_ATTR.PRECOMPUTE_NUMBYTES, type: NP_TYPE.STRING, value: '*YES' },
    ]);
    try {
      return await this._readAll(handle, NP_RC.READ_EOF, `read ${describe(id)}`);
    } finally {
      await this._close(handle);
    }
  }

  /**
   * Content transformed by the server (Host Print Transform), as
   * JT400 PrintObjectTransformedInputStream:
   *  - `wscst`: customization object 'LIBRARY/OBJECT'
   *    (default 'QSYS/QWPDEFAULT': ASCII text with CR LF at end of line and
   *    FF at end of page; 'QSYS/QCTXPDF': PDF, see readPdf);
   *  - `mfgType`: alternatively, the printer type, e.g. '*HP4'
   *    (PCL), without a WSCST object.
   * SCS and AFPDS can be transformed; IPDS and *USERASCII cannot (RC 31
   * for text and PCL, CPF6DF8 for PDF).
   */
  async readTransformed(id: SpooledFileId, options: { wscst?: string; mfgType?: string } = {}): Promise<Buffer> {
    let selection: NPAttrEntry[];
    if (options.mfgType !== undefined && options.wscst === undefined) {
      selection = [{ id: NP_ATTR.MFG_TYPE, type: NP_TYPE.STRING, value: options.mfgType }];
    } else {
      if (options.mfgType !== undefined && options.mfgType.toUpperCase() !== '*WSCST') {
        throw new Error(`Spool: with wscst the printer type is '*WSCST' (received '${options.mfgType}')`);
      }
      const w = qualifiedName(options.wscst ?? 'QSYS/QWPDEFAULT', 'WSCST', this.ccsid);
      selection = [
        // insertion order as JT400: WSCST object, library, type
        { id: NP_ATTR.WSCST_LIBRARY, type: NP_TYPE.STRING, value: w.library },
        { id: NP_ATTR.WSCST_OBJECT,  type: NP_TYPE.STRING, value: w.name },
        { id: NP_ATTR.MFG_TYPE,      type: NP_TYPE.STRING, value: '*WSCST' },
      ];
    }
    const handle = await this._open(NP_ACTION.OPEN_MODIFIED_SPLF, id, selection);
    try {
      return await this._readAll(handle, NP_RC.READ_EOF, `read ${describe(id)}`);
    } finally {
      await this._close(handle);
    }
  }

  /**
   * The spooled file converted to PDF by the server (WSCST QSYS/QCTXPDF).
   * Requires IBM Transform Services (5770-TS1). Works on SCS and AFPDS;
   * IPDS and *USERASCII give CPF6DF8.
   */
  async readPdf(id: SpooledFileId): Promise<Buffer> {
    return this.readTransformed(id, { wscst: 'QSYS/QCTXPDF' });
  }

  /**
   * AFP stream of an *AFPDS spooled file, as JT400 getAFPInputStream /
   * getInputACIFMergedStream (attribute 315 ACIF in the open):
   * `mergeResources` (default true) embeds the AFP resources (fonts,
   * overlays…) in the stream; false = the data as they are in the spool.
   *
   * Only for *AFPDS spooled files: for the other types the server answers
   * with CPF3394 and THEN with a second reply that opens the spooled file
   * anyway, leaving a handle open. For this reason the type is checked
   * first (from the attributes of the object, if present, otherwise with a
   * request) and the request is not sent.
   */
  async readAfp(id: SpooledFileId, options: { mergeResources?: boolean } = {}): Promise<Buffer> {
    let deviceType = (id as Partial<SpooledFile>).deviceType;
    if (deviceType === undefined) {
      const rep = await this._request(NP_ACTION.RETRIEVE_ATTRIBUTES, new Map([
        [NP_CP.SPOOLED_FILE_ID, this._idCodePoint(id)],
        [NP_CP.ATTRIBUTE_LIST,  encodeAttrIdList([NP_ATTR.PRINTER_DEVTYPE])],
      ]), `attributes ${describe(id)}`);
      const a = decodeAttrValues(rep.getCodePoint(NP_CP.ATTRIBUTE_VALUE) ?? Buffer.alloc(0), this.ccsid);
      deviceType = String(a.get(NP_ATTR.PRINTER_DEVTYPE) ?? '');
    }
    if (deviceType !== '*AFPDS') {
      throw new SpoolError(
        `Spool AFP ${describe(id)}: the spooled file is of type ${deviceType || '?'}, the AFP stream exists only for *AFPDS`,
        -1, 'NOT_AFPDS'
      );
    }
    const handle = await this._open(NP_ACTION.OPEN, id, [
      // insertion order as JT400: ACIF, then number of bytes
      { id: NP_ATTR.ACIF,                type: NP_TYPE.STRING, value: options.mergeResources === false ? 'N' : 'Y' },
      { id: NP_ATTR.PRECOMPUTE_NUMBYTES, type: NP_TYPE.STRING, value: '*YES' },
    ]);
    try {
      return await this._readAll(handle, NP_RC.READ_EOF, `read AFP ${describe(id)}`);
    } finally {
      await this._close(handle);
    }
  }

  /**
   * Opens the spooled file by pages (JT400 PrintObjectPageInputStream,
   * without transformation: the bytes of the page as they are in the
   * spool). Close it with close().
   */
  async openPages(id: SpooledFileId): Promise<SpoolPageReader> {
    const handle = await this._open(NP_ACTION.OPEN_MODIFIED_SPLF, id, [
      { id: NP_ATTR.PAGE_AT_A_TIME, type: NP_TYPE.STRING, value: '*YES' },
    ]);
    try {
      const rep = await this._request(NP_ACTION.TELL, new Map([
        [NP_CP.ATTRIBUTE_LIST,      encodeAttrIdList([NP_ATTR.PAGES, NP_ATTR.NUM_BYTES, NP_ATTR.PAGES_ESTIMATED])],
        [NP_CP.SPOOLED_FILE_HANDLE, handle],
      ]), `pages of ${describe(id)}`);
      const a = decodeAttrValues(rep.getCodePoint(NP_CP.ATTRIBUTE_VALUE) ?? Buffer.alloc(0), this.ccsid);
      const reader = new SpoolPageReader(this, handle, Number(a.get(NP_ATTR.PAGES) ?? 0),
        a.get(NP_ATTR.PAGES_ESTIMATED) === '*YES', describe(id));
      this._openReaders.add(reader);
      return reader;
    } catch (err) {
      await this._close(handle).catch(() => undefined);
      throw err;
    }
  }

  /** A page (1-based) of the raw content. */
  async readPage(id: SpooledFileId, page: number): Promise<Buffer> {
    const reader = await this.openPages(id);
    try {
      return await reader.read(page);
    } finally {
      await reader.close();
    }
  }

  // ── Operations ───────────────────────────────────────────────

  /** HLDSPLF: `immediate` (default true) = *IMMED, false = *PAGEEND. */
  async hold(id: SpooledFileId, options: { immediate?: boolean } = {}): Promise<void> {
    await this._request(NP_ACTION.HOLD, new Map([
      [NP_CP.SPOOLED_FILE_ID, this._idCodePoint(id)],
      [NP_CP.ATTRIBUTE_VALUE, encodeAttrValues([{
        id: NP_ATTR.HOLD_TYPE, type: NP_TYPE.STRING, value: options.immediate === false ? '*PAGEEND' : '*IMMED',
      }], this.ccsid)],
    ]), `hold ${describe(id)}`);
  }

  /** RLSSPLF. */
  async release(id: SpooledFileId): Promise<void> {
    await this._request(NP_ACTION.RELEASE, new Map([[NP_CP.SPOOLED_FILE_ID, this._idCodePoint(id)]]),
      `release ${describe(id)}`);
  }

  /** DLTSPLF. */
  async delete(id: SpooledFileId): Promise<void> {
    await this._request(NP_ACTION.DELETE, new Map([[NP_CP.SPOOLED_FILE_ID, this._idCodePoint(id)]]),
      `delete ${describe(id)}`);
  }

  /** Moves the spooled file to another output queue ('LIBRARY/QUEUE'). */
  async move(id: SpooledFileId, queue: string): Promise<void> {
    const q = qualifiedName(queue, 'OUTQ', this.ccsid);
    await this._request(NP_ACTION.MOVE, new Map([
      [NP_CP.SPOOLED_FILE_ID, this._idCodePoint(id)],
      [NP_CP.OUTPUT_QUEUE_ID, encodeAttrValues([
        { id: NP_ATTR.OUTQ_LIBRARY, type: NP_TYPE.STRING, value: q.library },
        { id: NP_ATTR.OUTQ,         type: NP_TYPE.STRING, value: q.name },
      ], this.ccsid)],
    ]), `move ${describe(id)} → ${queue}`);
  }

  /** CHGSPLFA for the given attributes. */
  async changeAttributes(id: SpooledFileId, changes: SpoolAttributeChanges): Promise<void> {
    const entries = changeEntries(changes);
    if (entries.length === 0) return;
    await this._request(NP_ACTION.CHANGE_ATTRIBUTES, new Map([
      [NP_CP.SPOOLED_FILE_ID, this._idCodePoint(id)],
      [NP_CP.ATTRIBUTE_VALUE, encodeAttrValues(entries, this.ccsid)],
    ]), `change ${describe(id)}`);
  }

  /**
   * Creates a spooled file with the given data (in the format of
   * `deviceType`, default SCS), as JT400 SpooledFileOutputStream.
   * Returns the spooled file created (identity; `attributes` empty:
   * the complete attributes with getAttributes).
   */
  async create(data: Buffer, options: SpoolCreateOptions): Promise<SpooledFile> {
    const prtf = qualifiedName(options.printerFile, 'FILE', this.ccsid);
    const cps = new Map<number, Buffer>([
      [NP_CP.PRINTER_FILE_ID, encodeAttrValues([
        { id: NP_ATTR.PRTF_LIBRARY, type: NP_TYPE.STRING, value: prtf.library },
        { id: NP_ATTR.PRTF,         type: NP_TYPE.STRING, value: prtf.name },
      ], this.ccsid)],
    ]);
    if (options.queue !== undefined) {
      const q = qualifiedName(options.queue, 'OUTQ', this.ccsid);
      cps.set(NP_CP.OUTPUT_QUEUE_ID, encodeAttrValues([
        { id: NP_ATTR.OUTQ_LIBRARY, type: NP_TYPE.STRING, value: q.library },
        { id: NP_ATTR.OUTQ,         type: NP_TYPE.STRING, value: q.name },
      ], this.ccsid));
    }
    const attrs: NPAttrEntry[] = changeEntries({
      userData: options.userData, formType: options.formType, copies: options.copies,
    });
    attrs.push({ id: NP_ATTR.PRINTER_DEVTYPE, type: NP_TYPE.STRING, value: options.deviceType ?? '*SCS' });
    cps.set(NP_CP.ATTRIBUTE_VALUE, encodeAttrValues(attrs, this.ccsid));

    const rep = await this._request(NP_ACTION.CREATE, cps, `create (${options.printerFile})`);
    const idCP   = rep.getCodePoint(NP_CP.SPOOLED_FILE_ID);
    const handle = rep.getCodePoint(NP_CP.SPOOLED_FILE_HANDLE);
    if (!idCP || !handle) throw new SpoolError('Spool create: reply without identity or handle', -1, 'UNEXPECTED_REPLY');
    const id = this._toSpooledFile(idCP, undefined);

    let closed = false;
    try {
      for (let done = 0; done < data.length; done += this._chunkSize) {
        await this._request(NP_ACTION.WRITE, new Map([
          [NP_CP.DATA,                data.subarray(done, done + this._chunkSize)],
          [NP_CP.SPOOLED_FILE_HANDLE, handle],
        ]), `write ${describe(id)}`);
      }
      closed = true;
      await this._close(handle);
    } finally {
      if (!closed) await this._close(handle).catch(() => undefined);
    }
    return id;
  }

  // ── internal use ────────────────────────────────────────────

  /** @internal Request on a spooled file with a single reply; error if RC ≠ 0. */
  async _request(action: number, cps: Map<number, Buffer>, operation: string): Promise<NPReply> {
    const rep = await this._send(action, cps);
    if (rep.getRC() !== NP_RC.OK) throw this._error(rep, operation);
    return rep;
  }

  /** @internal */
  async _send(action: number, cps: Map<number, Buffer>): Promise<NPReply> {
    return new NPReply(await this._session.sendAndReceive(buildNPRequest(NP_OBJECT.SPOOLED_FILE, action, cps)));
  }

  /** @internal Reads up to the ending return code (19 end of file, 32 end of page). */
  async _readAll(handle: Buffer, endRC: number, operation: string): Promise<Buffer> {
    const parts: Buffer[] = [];
    for (;;) {
      const rep = await this._send(NP_ACTION.READ, new Map([
        [NP_CP.ATTRIBUTE_VALUE,     encodeAttrValues([{ id: NP_ATTR.NUM_BYTES, type: NP_TYPE.INT, value: this._chunkSize }], this.ccsid)],
        [NP_CP.SPOOLED_FILE_HANDLE, handle],
      ]));
      const data = rep.getCodePoint(NP_CP.DATA);
      if (data && data.length > 0) parts.push(data);
      if (rep.getRC() === endRC) break;
      if (rep.getRC() !== NP_RC.OK) throw this._error(rep, operation);
      if (!data || data.length === 0) break;   // defensive: no data and no declared end
    }
    return Buffer.concat(parts);
  }

  /** @internal */
  async _close(handle: Buffer): Promise<void> {
    await this._request(NP_ACTION.CLOSE, new Map([[NP_CP.SPOOLED_FILE_HANDLE, handle]]), 'close');
  }

  private async _open(action: number, id: SpooledFileId, selection: NPAttrEntry[]): Promise<Buffer> {
    const rep = await this._request(action, new Map([
      [NP_CP.SPOOLED_FILE_ID, this._idCodePoint(id)],
      [NP_CP.SELECTION,       encodeAttrValues(selection, this.ccsid)],
    ]), `open ${describe(id)}`);
    const handle = rep.getCodePoint(NP_CP.SPOOLED_FILE_HANDLE);
    if (!handle) throw new SpoolError(`Spool open ${describe(id)}: reply without handle`, -1, 'UNEXPECTED_REPLY');
    return handle;
  }

  /**
   * Code point ID of the spooled file: the one received from the server, if
   * the object comes from list/getAttributes/create (JT400 sends it back
   * unchanged), otherwise built from the fields.
   */
  private _idCodePoint(id: SpooledFileId): Buffer {
    const raw = rawIds.get(id);
    if (raw) return raw;
    const e: NPAttrEntry[] = [
      { id: NP_ATTR.JOB_NAME,         type: NP_TYPE.STRING, value: id.jobName },
      { id: NP_ATTR.JOB_NUMBER,       type: NP_TYPE.STRING, value: id.jobNumber },
      { id: NP_ATTR.JOB_USER,         type: NP_TYPE.STRING, value: id.jobUser },
      { id: NP_ATTR.SPOOLED_FILE,     type: NP_TYPE.STRING, value: id.name },
      { id: NP_ATTR.SPOOLED_FILE_NUM, type: NP_TYPE.INT,    value: id.number },
    ];
    if (id.jobSystem)  e.push({ id: NP_ATTR.JOB_SYSTEM, type: NP_TYPE.STRING, value: id.jobSystem });
    if (id.createDate) e.push({ id: NP_ATTR.DATE,       type: NP_TYPE.STRING, value: id.createDate });
    if (id.createTime) e.push({ id: NP_ATTR.TIME,       type: NP_TYPE.STRING, value: id.createTime });
    return encodeAttrValues(e, this.ccsid);
  }

  private _toSpooledFile(idCP: Buffer, attrCP: Buffer | undefined): SpooledFile {
    const ids   = decodeAttrValues(idCP, this.ccsid);
    const attrs = attrCP ? decodeAttrValues(attrCP, this.ccsid) : new Map<number, NPValue>();
    const pick  = (k: number): NPValue | undefined => ids.get(k) ?? attrs.get(k);
    const str   = (k: number): string | undefined => { const v = attrs.get(k); return v === undefined ? undefined : String(v); };
    const num   = (k: number): number | undefined => { const v = attrs.get(k); return v === undefined ? undefined : Number(v); };
    const qual  = (lib: number, obj: number): string | undefined =>
      attrs.has(obj) ? `${attrs.get(lib) ?? ''}/${attrs.get(obj)}` : undefined;

    const f: SpooledFile = {
      name:        String(pick(NP_ATTR.SPOOLED_FILE) ?? ''),
      number:      Number(pick(NP_ATTR.SPOOLED_FILE_NUM) ?? 0),
      jobName:     String(pick(NP_ATTR.JOB_NAME) ?? ''),
      jobUser:     String(pick(NP_ATTR.JOB_USER) ?? ''),
      jobNumber:   String(pick(NP_ATTR.JOB_NUMBER) ?? ''),
      attributes:  attrs,
    };
    const sys = pick(NP_ATTR.JOB_SYSTEM), date = pick(NP_ATTR.DATE), time = pick(NP_ATTR.TIME);
    if (sys !== undefined)  f.jobSystem  = String(sys);
    if (date !== undefined) f.createDate = String(date);
    if (time !== undefined) f.createTime = String(time);
    const created = parseCYYMMDD(f.createDate, f.createTime);
    if (created) f.created = created;

    const optional: Partial<SpooledFile> = {
      status:      str(NP_ATTR.STATUS),
      pages:       num(NP_ATTR.PAGES),
      userData:    str(NP_ATTR.USER_DATA),
      formType:    str(NP_ATTR.FORM_TYPE),
      outputQueue: qual(NP_ATTR.OUTQ_LIBRARY, NP_ATTR.OUTQ),
      printerFile: qual(NP_ATTR.PRTF_LIBRARY, NP_ATTR.PRTF),
      copies:      num(NP_ATTR.COPIES),
      deviceType:  str(NP_ATTR.PRINTER_DEVTYPE),
    };
    for (const [k, v] of Object.entries(optional)) {
      if (v !== undefined) (f as unknown as Record<string, unknown>)[k] = v;
    }
    rawIds.set(f, idCP);
    return f;
  }

  private _error(rep: NPReply, operation: string): SpoolError {
    const rc  = rep.getRC();
    const msg = rc === NP_RC.CPF_MESSAGE ? extractNPMessage(rep, this.ccsid) : null;
    const hint = RC_HINTS.get(rc);
    const detail = msg ? `${msg.id}: ${msg.text}`
      : `${npReturnCodeName(rc)} (RC ${rc})${hint ? ` — ${hint}` : ''}`;
    return new SpoolError(`Spool ${operation}: ${detail}`, rc, npReturnCodeName(rc), msg);
  }
}

/** A spooled file opened by pages (see SpoolConnection.openPages). */
export class SpoolPageReader {
  private _closed = false;

  /** @internal */
  constructor(
    private readonly conn: SpoolConnection,
    private readonly handle: Buffer,
    /** Number of pages. */
    readonly pages: number,
    /** true if the number of pages is an estimate (spooled file still open). */
    readonly pagesEstimated: boolean,
    private readonly what: string
  ) {}

  /** Bytes of the given page (1-based). */
  async read(page: number): Promise<Buffer> {
    if (this._closed) throw new Error('Spool: page reader already closed');
    if (!Number.isInteger(page) || page < 1) throw new Error(`Spool: page number not valid (${page})`);
    await this.conn._request(NP_ACTION.SELECT_PAGE, new Map([
      [NP_CP.ATTRIBUTE_VALUE,     encodeAttrValues([{ id: NP_ATTR.PAGE_NUMBER, type: NP_TYPE.INT, value: page }], this.conn.ccsid)],
      [NP_CP.SPOOLED_FILE_HANDLE, this.handle],
    ]), `page ${page} of ${this.what}`);
    // end of the page = RC 32 (READ_OUT_OF_RANGE)
    return this.conn._readAll(this.handle, NP_RC.READ_OUT_OF_RANGE, `page ${page} of ${this.what}`);
  }

  async close(): Promise<void> {
    if (this._closed) return;
    this._closed = true;
    this.conn._forget(this);
    await this.conn._close(this.handle);
  }
}

const OBJECT_KIND: Record<string, string> = {
  OUTQ: 'output queue', FILE: 'printer file', WSCST: 'WSCST object',
};

/**
 * 'LIB/NAME' or '/QSYS.LIB/LIB.LIB/NAME.TYPE' → { library, name }, upper
 * case as JT400. Empty names, longer than 10 characters or (with `ccsid`)
 * with `# @ $` in the wrong spelling for the CCSID of the server →
 * ObjectNameError (src/ccsid/object-name.ts). The names then travel in the
 * attribute lists, encoded in the CCSID of the server by encodeAttrValues.
 */
export function qualifiedName(value: string, type: string, ccsid?: number): { library: string; name: string } {
  const v = value.trim();
  const what = OBJECT_KIND[type] ?? `*${type} object`;
  const checked = (library: string, name: string) =>
    ({ library: checkObjectName(library, 'library', ccsid), name: checkObjectName(name, what, ccsid) });
  const ifs = v.match(/^\/QSYS\.LIB\/(?:([^/]+)\.LIB\/)?([^/.]+)\.([A-Z]+)$/i);
  if (ifs) {
    if (ifs[3].toUpperCase() !== type) throw new Error(`Spool: '${value}' is not a *${type} object`);
    return checked(ifs[1] ?? 'QSYS', ifs[2]);
  }
  const parts = v.split('/');
  if (parts.length === 2 && parts[0] && parts[1]) return checked(parts[0], parts[1]);
  throw new Error(`Spool: name '${value}' not qualified (expected 'LIBRARY/NAME')`);
}

function changeEntries(c: SpoolAttributeChanges): NPAttrEntry[] {
  const e: NPAttrEntry[] = [];
  if (c.copies !== undefined)         e.push({ id: NP_ATTR.COPIES,          type: NP_TYPE.INT,    value: c.copies });
  if (c.formType !== undefined)       e.push({ id: NP_ATTR.FORM_TYPE,       type: NP_TYPE.STRING, value: c.formType });
  if (c.userData !== undefined)       e.push({ id: NP_ATTR.USER_DATA,       type: NP_TYPE.STRING, value: c.userData });
  if (c.outputPriority !== undefined) e.push({ id: NP_ATTR.OUTPUT_PRIORITY, type: NP_TYPE.STRING, value: c.outputPriority });
  if (c.save !== undefined)           e.push({ id: NP_ATTR.SAVE,            type: NP_TYPE.STRING, value: c.save });
  if (c.startPage !== undefined)      e.push({ id: NP_ATTR.START_PAGE,      type: NP_TYPE.INT,    value: c.startPage });
  if (c.endPage !== undefined)        e.push({ id: NP_ATTR.END_PAGE,        type: NP_TYPE.INT,    value: c.endPage });
  return e;
}

/** CYYMMDD + HHMMSS → local Date; undefined if the format does not match. */
function parseCYYMMDD(date?: string, time?: string): Date | undefined {
  if (!date || !/^\d{7}$/.test(date)) return undefined;
  const year = 1900 + Number(date[0]) * 100 + Number(date.slice(1, 3));
  const t = time && /^\d{6}$/.test(time) ? time : '000000';
  return new Date(year, Number(date.slice(3, 5)) - 1, Number(date.slice(5, 7)),
    Number(t.slice(0, 2)), Number(t.slice(2, 4)), Number(t.slice(4, 6)));
}

function describe(id: SpooledFileId): string {
  return `${id.name} #${id.number} (${id.jobNumber}/${id.jobUser}/${id.jobName})`;
}
