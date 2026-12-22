import {
  ORS,
  FUNC,
  FETCH_NEXT,
  FETCH_FIRST,
  FETCH_RELATIVE,
  FETCH_ABSOLUTE,
  DBRequest,
  DBReply,
  ColumnDescriptor,
  SQLCA,
} from './db-datastream';
import { parseRows, LobLocator, isBlobType, RowDecodeOptions } from './db-types';
import { DateTimeFormatInfo } from './db-datastream';
import { EbcdicConverter } from '../signon/ebcdic';

export const SQLSTATE_NO_DATA = '02000';

export interface CursorRow {
  row:   Record<string, unknown> | null;
  sqlca: SQLCA | null;
}

/**
 * IBM i DB2 cursor.
 *
 * Equivalent of the SQL cursor in RPG ILE:
 *   DECLARE c1 CURSOR FOR SELECT ...
 *   OPEN c1
 *   FETCH c1 INTO :ds
 *   CLOSE c1
 *
 * Usage:
 *   const cursor = await db.cursor('SELECT ...');
 *   let row = await cursor.fetch();
 *   while (row !== null) {
 *     // process row
 *     row = await cursor.fetch();
 *   }
 *   await cursor.close();
 *
 * Or with the async iterator:
 *   for await (const row of cursor) { ... }
 *
 * Or read everything:
 *   const rows = await cursor.fetchAll();
 *
 * Note on cursors with parameters (rpbId > 0): the IBM i server includes
 * in the OPEN reply all the rows that fit in a single network block.
 * If that block exhausts the result set, the server closes the cursor
 * by itself — a following FETCH therefore answers with
 * sqlCode=-501 ("cursor not open"), which here is treated as the
 * normal end of data (SQLSTATE_NO_DATA) and not as an error.
 */
export class IBMiCursor {

  /** Column descriptors — available after open() */
  columns:     ColumnDescriptor[] = [];

  /**
   * DATE/TIME formats of this result set: those requested with
   * dateFormat/timeFormat if set, otherwise those of the job declared
   * by the server in the Super Extended descriptor. Used to interpret
   * the strings when the format of the job applies. null if not
   * known (format of the job with extendedFormats=false).
   */
  dateTimeFormat: DateTimeFormatInfo | null = null;

  /** Row decoding options (binaryChars), set by the connection. */
  rowOptions: RowDecodeOptions = {};

  /** Last SQLCA received from the server */
  lastSqlca:   SQLCA | null = null;

  private _cursorName:  string;
  private _stmtName:    string;
  private _serverCCSID: number;
  private _blockFactor: number;
  private _closed:      boolean = false;
  private _exhausted:   boolean = false;

  // Buffer of rows already read from the server (the server sends blocks)
  private _buffer:      Record<string, unknown>[] = [];

  // I/O function injected by IBMiDatabase
  private _sendAndReceive: (req: Buffer) => Promise<Buffer>;

  private _rpbId: number = 0;

  /** true if opened with { scrollable: true } — enables first()/last()/previous()/relative()/absolute() */
  readonly scrollable: boolean;

  constructor(
    cursorName:     string,
    stmtName:       string,
    serverCCSID:    number,
    blockFactor:    number,
    sendAndReceive: (req: Buffer) => Promise<Buffer>,
    rpbId:          number = 0,
    scrollable:     boolean = false
  ) {
    this._cursorName     = cursorName;
    this._stmtName       = stmtName;
    this._serverCCSID    = serverCCSID;
    this._blockFactor    = blockFactor;
    this._sendAndReceive = sendAndReceive;
    this._rpbId          = rpbId;
    this.scrollable      = scrollable;
  }

  // ── Public API ──────────────────────────────────────────────

  /**
   * Reads the next row.
   * Returns null when there are no more rows (equivalent to sqlstate='02000').
   */
  async fetch(): Promise<Record<string, unknown> | null> {
    const result = await this._fetchWithSqlca();
    return result.row;
  }

  /**
   * Reads the next row together with the SQLCA.
   * Useful when sqlState or sqlCode are needed.
   */
  async fetchWithSqlca(): Promise<CursorRow> {
    return this._fetchWithSqlca();
  }

  /**
   * Reads at most n rows.
   */
  async fetchMany(n: number): Promise<Record<string, unknown>[]> {
    const rows: Record<string, unknown>[] = [];
    for (let i = 0; i < n; i++) {
      const row = await this.fetch();
      if (row === null) break;
      rows.push(row);
    }
    return rows;
  }

  /**
   * Reads all the remaining rows.
   */
  async fetchAll(): Promise<Record<string, unknown>[]> {
    const rows: Record<string, unknown>[] = [];
    let row = await this.fetch();
    while (row !== null) {
      rows.push(row);
      row = await this.fetch();
    }
    return rows;
  }

  // ── Navigation (scrollable=true cursors only) ────────────────

  /**
   * Goes to the first row. Requires scrollable=true.
   * FETCH layout as JT400.
   */
  async first(): Promise<Record<string, unknown> | null> {
    return this._fetchOne(FETCH_FIRST);
  }

  /**
   * Goes to the previous row. Requires scrollable=true.
   * Implemented as relative(-1) — no dedicated FETCH code
   * for PREVIOUS is used (see last()).
   */
  async previous(): Promise<Record<string, unknown> | null> {
    return this._fetchOne(FETCH_RELATIVE, -1);
  }

  /**
   * Moves by n rows from the current position (n can be
   * negative). Requires scrollable=true.
   */
  async relative(n: number): Promise<Record<string, unknown> | null> {
    return this._fetchOne(FETCH_RELATIVE, n);
  }

  /**
   * Goes to the row at absolute position n (1-based). Requires
   * scrollable=true.
   */
  async absolute(n: number): Promise<Record<string, unknown> | null> {
    return this._fetchOne(FETCH_ABSOLUTE, n);
  }

  /**
   * Goes to the last row. Requires scrollable=true.
   *
   * No dedicated FETCH code for LAST is used: as JT400, last()
   * drains the cursor with normal FETCH NEXT until the real end
   * (the last, smaller block is the real tail of the table).
   * For very large tables this means more network round trips,
   * not a direct jump.
   */
  async last(): Promise<Record<string, unknown> | null> {
    if (!this.scrollable) {
      throw new Error('last() requires a cursor opened with { scrollable: true }');
    }
    if (this._closed) return null;

    let lastRow: Record<string, unknown> | null = null;
    this._buffer = [];
    this._exhausted = false;

    let row = await this.fetch();
    while (row !== null) {
      lastRow = row;
      row = await this.fetch();
    }
    return lastRow;
  }

  // ── LOB ──────────────────────────────────────────────────────

  /**
   * Reads the real value of a LOB column, given the reference
   * taken from a row (e.g. row.NOTE — a LobLocator, NEVER the
   * real value: a CLOB/BLOB/DBCLOB column always carries only a
   * 4-byte handle in the normal row, not the content). Never
   * automatic: a LOB can be arbitrarily large, it is read explicitly
   * when it is really needed — consistent with how this library treats
   * every other potentially expensive operation (scrollable, sensitive, etc.).
   *
   * @param locator   the reference taken from the row
   * @param maxLength how many bytes/characters to read at most
   *                  (default 16MB). A value of 100KB comes back in
   *                  a single call when a generous maximum length
   *                  is declared — for really huge LOBs (hundreds of
   *                  MB) this "all at once" approach will need a
   *                  dedicated streaming, not implemented yet.
   */
  async readLob(
    locator: LobLocator, maxLength: number = 16 * 1024 * 1024
  ): Promise<string | Buffer | null> {
    // ORS as JT400 (0x84040000), without the bit 0x00040000
    // (REPLY_RLE_COMPRESSION). RESULT_DATA is essential: without it
    // the reply does not contain CP 0x3810/0x380F and the server
    // appends the "result" part to the NEXT reply (the following
    // OPEN would arrive with 0x3810 and without rows).
    const req = new DBRequest(
      FUNC.LOB_READ, ORS.RETURN_DATA | ORS.RESULT_DATA, this._rpbId
    );
    req.addParamLobRead(locator.handle, maxLength, locator.lobIndex);

    const repBuf = await this._sendAndReceive(req.finalize());
    const rep    = new DBReply(repBuf);
    this.lastSqlca = rep.getSQLCA();

    const lobValue = rep.getLobValue();
    if (!lobValue) return null;

    if (isBlobType(locator.sqlType)) { // BLOB / BLOB locator — raw data, no conversion
      return lobValue.data;
    }
    // CLOB/DBCLOB — EBCDIC for CLOB; DBCLOB (double byte) is not
    // verified yet and is treated the same way here.
    return EbcdicConverter.ebcdicToString(
      lobValue.data, false, lobValue.ccsid || this._serverCCSID
    );
  }

  /**
   * Closes the cursor on the server.
   * Always call it at the end — it avoids orphan cursors.
   */
  async close(): Promise<void> {
    if (this._closed) return;
    this._closed = true;
    try {
      const req = new DBRequest(
        FUNC.CLOSE,
        ORS.RETURN_DATA | ORS.SQLCA,
        this._rpbId
      );
      if (this._rpbId === 0) {
        req.addParamString(0x380B, this._cursorName);
      }
      await this._sendAndReceive(req.finalize());
      // rc=-501 here is normal if the server had already closed the
      // cursor by itself (all the rows were included in the OPEN).

      if (this._rpbId > 0) {
        const delReq = new DBRequest(
          FUNC.DELETE_RPB,
          ORS.RETURN_DATA | ORS.SQLCA,
          this._rpbId
        );
        await this._sendAndReceive(delReq.finalize());
      }
    } catch {
      // ignore cleanup errors — the connection may already be closed
    }
  }

  /**
   * Async iterator — allows use with for await.
   *
   * The cursor is closed automatically at the end of the loop
   * or on break/error (thanks to return()).
   *
   * Example:
   *   for await (const row of cursor) {
   *     console.log(row);
   *   }
   */
  [Symbol.asyncIterator](): AsyncIterator<Record<string, unknown>> {
    return {
      next: async () => {
        const row = await this.fetch();
        if (row === null) {
          await this.close();
          return { value: undefined as unknown as Record<string, unknown>, done: true };
        }
        return { value: row, done: false };
      },
      return: async () => {
        await this.close();
        return { value: undefined as unknown as Record<string, unknown>, done: true };
      },
    };
  }

  get isClosed(): boolean    { return this._closed; }
  get isExhausted(): boolean { return this._exhausted; }

  // ── Internals ───────────────────────────────────────────────

  private async _fetchWithSqlca(): Promise<CursorRow> {
    if (this._closed || this._exhausted) {
      return { row: null, sqlca: this.lastSqlca };
    }

    // If the buffer has rows, return immediately without network
    if (this._buffer.length > 0) {
      const row = this._buffer.shift()!;
      return { row, sqlca: this.lastSqlca };
    }

    // Empty buffer — ask the server for another block
    await this._fetchBlock();

    if (this._buffer.length === 0) {
      return { row: null, sqlca: this.lastSqlca };
    }

    const row = this._buffer.shift()!;
    return { row, sqlca: this.lastSqlca };
  }

  /**
   * FETCH with a specific orientation (FIRST/RELATIVE/ABSOLUTE) and
   * blockFactor=1 — a single row at a precise position, not a
   * sequential block. It replaces the buffer instead of appending
   * to it, because after a jump the rows buffered before
   * (sequential) are no longer contiguous with the new position.
   * blockFactor=1 as JT400 (CP 0x380C=1 for the FETCHes with
   * orientation FIRST/RELATIVE/ABSOLUTE, unlike the normal block fetch).
   */
  private async _fetchOne(
    orientation: number, value?: number
  ): Promise<Record<string, unknown> | null> {
    if (!this.scrollable) {
      throw new Error('This operation requires a cursor opened with { scrollable: true }');
    }
    if (this._closed) return null;

    const req = new DBRequest(
      FUNC.FETCH,
      ORS.RETURN_DATA | ORS.SQLCA | ORS.RESULT_DATA,
      this._rpbId
    );
    if (this._rpbId === 0) {
      req.addParamString(0x380B, this._cursorName);
    }
    req.addParamFetchOrientation(orientation, value);
    req.addParamInt(0x380C, 1);

    const repBuf = await this._sendAndReceive(req.finalize());
    const rep    = new DBReply(repBuf);
    this.lastSqlca = rep.getSQLCA();
    this._buffer   = [];

    // SQLSTATE '02000' is not checked here: with the real SQLCA
    // (CP 0x3807) it can come with a reply that still contains data;
    // "no row" is deduced from the absence of data, below.
    if (rep.getReturnCode() === -501) {
      if (this.lastSqlca) this.lastSqlca.sqlState = SQLSTATE_NO_DATA;
      return null;
    }

    const data = rep.getResultData();
    if (!data || data.length === 0) {
      if (this.lastSqlca) this.lastSqlca.sqlState = SQLSTATE_NO_DATA;
      return null;
    }

    const parsed = parseRows(data, this.columns, this._serverCCSID, this.rowOptions);
    if (parsed.length === 0) {
      if (this.lastSqlca) this.lastSqlca.sqlState = SQLSTATE_NO_DATA;
      return null;
    }

    // A valid jump brings back into play a cursor that was exhausted.
    this._exhausted = false;
    return parsed[0];
  }

  private async _fetchBlock(): Promise<void> {
    const req = new DBRequest(
      FUNC.FETCH,
      ORS.RETURN_DATA | ORS.SQLCA | ORS.RESULT_DATA,
      this._rpbId
    );
    if (this._rpbId === 0) {
      req.addParamString(0x380B, this._cursorName);
    }
    req.addParamInt(0x380C,    this._blockFactor);
    req.addParamShort(0x380E,  FETCH_NEXT);

    const repBuf = await this._sendAndReceive(req.finalize());
    const rep    = new DBReply(repBuf);
    this.lastSqlca = rep.getSQLCA();

    // rc=-501: the server had already closed the cursor because all the
    // rows had been included in the OPEN reply. Not an error —
    // it means "no other row available".
    if (rep.getReturnCode() === -501) {
      this._exhausted = true;
      if (this.lastSqlca) this.lastSqlca.sqlState = SQLSTATE_NO_DATA;
      return;
    }

    // SQLSTATE '02000' (SQLCODE 100) is not enough to stop: the last
    // block can arrive together with "end of data" and its rows must
    // still be delivered. Exhaustion is deduced from the absence of data
    // (or from the -501 of the following FETCH).
    const data = rep.getResultData();
    if (!data || data.length === 0) {
      this._exhausted = true;
      if (this.lastSqlca) this.lastSqlca.sqlState = SQLSTATE_NO_DATA;
      return;
    }

    const parsed = parseRows(data, this.columns, this._serverCCSID, this.rowOptions);
    if (parsed.length === 0) {
      this._exhausted = true;
      if (this.lastSqlca) this.lastSqlca.sqlState = SQLSTATE_NO_DATA;
      return;
    }

    this._buffer.push(...parsed);
  }

  /**
   * Loads the initial buffer from the result data of the OPEN reply.
   * Called by IBMiDatabase after OPEN_DESCRIBE_FETCH.
   */
  _loadInitialData(data: Buffer | null, sqlca: SQLCA | null): void {
    this.lastSqlca = sqlca;
    if (!data || data.length === 0) return;
    const parsed = parseRows(data, this.columns, this._serverCCSID, this.rowOptions);
    this._buffer.push(...parsed);
  }
}
