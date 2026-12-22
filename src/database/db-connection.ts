import * as net from 'net';
import { SecureOption, hostServerPort, openSocket, onSocketReady } from '../connection/transport';
import { sendEndJobAndClose } from '../connection/end-job';
import { EbcdicConverter } from '../signon/ebcdic';
import { signonServerError } from '../signon/signon-rc';
import {
  StartServerReq,
  StartServerRep,
} from '../command/datastream';
import {
  DB_SERVER_ID,
  ORS,
  ORS_NO_RLE,
  FUNC,
  FETCH_NEXT,
  CURSOR_FORWARD_ONLY,
  CURSOR_SCROLL_SENSITIVE,
  CURSOR_SCROLL_INSENSITIVE,
  DBRequest,
  DBReply,
  ColumnDescriptor,
  SQLCA,
  ParamDescriptor,
  ProcedureParamDescriptor,
  DATE_FORMAT_CODES,
  TIME_FORMAT_CODES,
  DateFormatName,
  TimeFormatName,
  DateTimeFormatInfo,
  dateFormatName,
  timeFormatName,
} from './db-datastream';
import { IBMiCursor } from './db-cursor';
import { toZoned, toPacked } from '../types/ibmi-types';
import { ParamValue, parseRows, isLobType, isBlobType, BinaryCharsMode, RowDecodeOptions } from './db-types';

// ── Date/time formats of the parameters, as JT400 ─────────────────
// JS Date → components in LOCAL time (toISOString would use UTC and
// could shift the day).
const pad = (n: number, w = 2): string => String(n).padStart(w, '0');

/** 'yyyy-mm-dd' */
function formatDateIso(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** 'hh.mm.ss' */
function formatTimeIso(d: Date): string {
  return `${pad(d.getHours())}.${pad(d.getMinutes())}.${pad(d.getSeconds())}`;
}

/** 'yyyy-mm-dd-hh.mm.ss.ffffff' (microseconds = milliseconds * 1000) */
function formatTimestampIso(d: Date): string {
  return `${formatDateIso(d)}-${formatTimeIso(d)}.${pad(d.getMilliseconds() * 1000, 6)}`;
}

/**
 * Normalizes a timestamp string ('2026-11-11 13:45:30.123',
 * '2026-11-11T13:45:30', '2026-11-11-13.45.30.123456', …) to the IBM i
 * format 'yyyy-mm-dd-hh.mm.ss.ffffff'. If not recognized, it is left unchanged.
 */
function normalizeTimestamp(s: string): string {
  const m = s.trim().match(/^(\d{4}-\d{2}-\d{2})[ T-](\d{2})[:.](\d{2})[:.](\d{2})(?:\.(\d{1,6}))?$/);
  if (!m) return s;
  return `${m[1]}-${m[2]}.${m[3]}.${m[4]}.${(m[5] ?? '').padEnd(6, '0')}`;
}

/**
 * Placeholder value of an OUT-only parameter of a CALL, encoded as a
 * real value (indicator 0): the server checks the data of the OUT
 * parameters too. JT400 sends the initial value of its SQLData:
 * DATE 0000-01-00, TIMESTAMP 0000-01-00-00.00.00.000000 (the
 * SQLDate of JT400 starts from year, month and day 0 and writes month + 1:
 * not a valid date, but the server accepts it; 0x00 bytes it does not).
 * Numbers 0, empty text.
 * undefined = zero bytes (LOB and other types not covered).
 * Exported for the tests.
 */
export function outPlaceholder(sqlType: number): ParamValue | undefined {
  switch (sqlType & 0xFFFE) {
    case 384: return '0000-01-00';                    // DATE
    case 388: return '00.00.00';                      // TIME
    case 392: return '0000-01-00-00.00.00.000000';    // TIMESTAMP
    case 484: case 488: case 492: case 496: case 500: case 480:   // DECIMAL, NUMERIC, BIGINT, INTEGER, SMALLINT, FLOAT
      return 0;
    case 452: case 448: case 456: case 468: case 464: case 472:   // CHAR, VARCHAR, GRAPHIC, VARGRAPHIC
      return '';
    case 912: case 908:                                  // BINARY, VARBINARY
      return Buffer.alloc(0);
    default:
      return undefined;
  }
}

export interface CursorOptions {
  /**
   * If true, the cursor supports bidirectional navigation
   * (first()/last()/previous()/relative()/absolute()), besides the
   * normal forward fetch(). Off by default: a scrollable cursor
   * costs more on the IBM i side (it must track or materialize the
   * whole result set) — it must be requested explicitly by whoever
   * really needs it.
   */
  scrollable?: boolean;

  /**
   * Only if scrollable=true. If true, the cursor sees the changes
   * made to the data after the opening (SENSITIVE); if false (default),
   * it sees a fixed snapshot taken at OPEN time (INSENSITIVE) — less
   * expensive for the system, and almost always what is really
   * needed.
   */
  sensitive?: boolean;
}

export interface DBConnectionOptions {
  host:         string;
  user:         string;
  profileToken: Buffer;
  serverCCSID:  number;
  autoCommit?:  boolean;
  timeout?:     number;
  /** TLS connection (ports 947x) instead of plain text — see SecureOption. Default false. */
  secure?:      SecureOption;
  /** TCP keepalive: delay in ms, -1 = disabled (default) — see KEEP_ALIVE_DISABLED. */
  keepAlive?:   number;
  /**
   * Extended descriptor formats (SET_ATTRIBUTES CP 0x3821=0xF2,
   * "Super Extended"). Default true, as JT400 on servers >= V5R4
   * (which does not even offer a property to turn it off).
   * Required to read LOB columns (with the original format the
   * PREPARE fails with -101). false = original format (V4R3),
   * kept for very old servers or for diagnostics.
   */
  extendedFormats?: boolean;
  /**
   * Format of the DATE columns in the rows read. Same choices as the
   * "date format" property of JT400:
   *   'julian' yy/ddd · 'mdy' mm/dd/yy · 'dmy' dd/mm/yy · 'ymd' yy/mm/dd
   *   'usa' mm/dd/yyyy · 'iso' yyyy-mm-dd · 'eur' dd.mm.yyyy · 'jis' yyyy-mm-dd
   * Default 'job' (as JT400): CP 0x3807 is not sent and the server
   * uses the format of the job that serves the connection; the actual
   * format is read from cursor.dateTimeFormat.
   * The formats with a 2-digit year cover only 1940-2039.
   */
  dateFormat?: DateFormatName | 'job';
  /**
   * Format of the TIME columns. Same choices as the "time
   * format" property of JT400: 'hms' hh:mm:ss · 'usa' hh:mm AM/PM · 'iso'
   * hh.mm.ss · 'eur' hh.mm.ss · 'jis' hh:mm:ss.
   * Default 'job' (CP 0x3809 not sent). TIMESTAMP is always
   * 'yyyy-mm-dd-hh.mm.ss.ffffff'.
   */
  timeFormat?: TimeFormatName | 'job';
  /**
   * CHAR/VARCHAR columns with CCSID 65535 (FOR BIT DATA). Default
   * 'text': text in the CCSID of the job — in real data they are almost
   * always text tagged as binary (JT400 instead returns hexadecimal
   * unless "translate binary=true").
   * 'buffer': raw bytes. BINARY, VARBINARY and BLOB are always Buffer.
   */
  binaryChars?: BinaryCharsMode;
}

export interface QueryResult {
  rows:    Record<string, unknown>[];
  columns: ColumnDescriptor[];
  sqlca:   SQLCA | null;
}

export interface ExecuteResult {
  rowCount: number;
  sqlca:    SQLCA | null;
}

export interface ProcedureCallResult {
  /**
   * Final values of each parameter, indexed by name — the IN/INOUT
   * parameters are the "echo" of what was passed, the OUT/INOUT
   * ones are filled by the server after the execution.
   */
  params: Record<string, unknown>;

  /**
   * Full descriptor of the parameters as read from the server
   * (name, type, direction IN/OUT/INOUT) — useful to know which
   * positions of `params` are really meaningful to read.
   */
  paramDescriptor: ProcedureParamDescriptor[];

  sqlca: SQLCA | null;

  /**
   * Present only if the procedure returned a result set
   * (sqlca.sqlCode===466). Use it as a normal cursor — fetch(),
   * fetchAll(), for await — and remember to close it when you are
   * done (it also closes the underlying RPB).
   */
  cursor?: IBMiCursor;
}

/**
 * Connection to the IBM i Database Server (port 8471).
 *
 * Example:
 *   const db = await IBMiDatabase.open({ host, user, profileToken, serverCCSID });
 *   const result = await db.query('SELECT * FROM MYLIB.MYTABLE WHERE ID = ?', [42]);
 *   const cursor = await db.cursor('SELECT * FROM MYLIB.MYTABLE');
 *   for await (const row of cursor) { console.log(row); }
 *   db.close();
 */
export class IBMiDatabase {

  private socket:       net.Socket;
  readonly serverCCSID: number;
  private _stmtSeq:     number = 0;
  private _rpbSeq:      number = 0;
  private _corrSeq:     number = 0;
  private _inTransaction:      boolean = false;
  private _transactionStartedAt: number = -1;
  private _autoCommitDefault:  boolean;

  /**
   * Job of the database server that serves this connection (e.g.
   * `123456/QUSER/QZDASOINIT`), from the StartServer reply (CP 0x111F).
   */
  readonly jobName: string;

  private constructor(socket: net.Socket, serverCCSID: number, autoCommitDefault: boolean, jobName: string) {
    this.socket             = socket;
    this.serverCCSID        = serverCCSID;
    this._autoCommitDefault = autoCommitDefault;
    this.jobName            = jobName;
  }

  /** Formats requested with dateFormat/timeFormat; -1 = not set (format of the job). */
  private _dateFormatCode = -1;
  private _timeFormatCode = -1;
  /** Row decoding options (binaryChars). */
  private _rowOptions: RowDecodeOptions = { binaryChars: 'text' };

  /**
   * Actual DATE/TIME format of a result set: the one requested by the
   * connection if set, otherwise the one declared by the server in the
   * descriptor (= format of the job). The requested format takes
   * precedence because in the "simple" PREPARE without RPB the server
   * applies the format to the data but in the header keeps declaring
   * the one of the job (with the RPB flow the header is correct — see
   * DBReply.getDateTimeFormatInfo).
   */
  private _dateTimeFormatOf(rep: DBReply): DateTimeFormatInfo | null {
    const declared = rep.getDateTimeFormatInfo();
    if (!declared && this._dateFormatCode === -1 && this._timeFormatCode === -1) return null;
    const dateFormatCode = this._dateFormatCode !== -1
      ? this._dateFormatCode : (declared?.dateFormatCode ?? -1);
    const timeFormatCode = this._timeFormatCode !== -1
      ? this._timeFormatCode : (declared?.timeFormatCode ?? -1);
    return {
      dateFormat: dateFormatName(dateFormatCode),
      timeFormat: timeFormatName(timeFormatCode),
      dateFormatCode,
      timeFormatCode,
    };
  }

  // ── Factory ───────────────────────────────────────────────────

  static async open(options: DBConnectionOptions): Promise<IBMiDatabase> {
    const {
      host,
      user,
      profileToken,
      serverCCSID,
      autoCommit      = true,
      timeout         = 15000,
      extendedFormats = true,
      dateFormat      = 'job',
      timeFormat      = 'job',
      binaryChars     = 'text',
      secure,
      keepAlive,
    } = options;
    if (binaryChars !== 'text' && binaryChars !== 'buffer') {
      throw new Error(`binaryChars not valid: ${binaryChars}`);
    }

    // -1 = not set → the CP is not sent (format of the job).
    const dateFormatCode = dateFormat === 'job' ? -1 : DATE_FORMAT_CODES[dateFormat];
    const timeFormatCode = timeFormat === 'job' ? -1 : TIME_FORMAT_CODES[timeFormat];
    if (dateFormatCode === undefined) throw new Error(`dateFormat not valid: ${dateFormat}`);
    if (timeFormatCode === undefined) throw new Error(`timeFormat not valid: ${timeFormat}`);

    const { socket, jobName } = await IBMiDatabase._connect(
      host, user, profileToken, serverCCSID, autoCommit, timeout, extendedFormats,
      dateFormatCode, timeFormatCode, secure, keepAlive
    );

    const db = new IBMiDatabase(socket, serverCCSID, autoCommit, jobName);
    db._dateFormatCode = dateFormatCode;
    db._timeFormatCode = timeFormatCode;
    db._rowOptions = { binaryChars };
    return db;
  }

  // ── Public API ────────────────────────────────────────────────

  /**
   * Shortcut — prepares, executes and returns all the rows.
   * Internally it uses cursor().fetchAll().
   */
  async query(sql: string, params?: ParamValue[]): Promise<QueryResult> {
    const cur = await this.cursor(sql, params);
    try {
      const rows = await cur.fetchAll();
      return { rows, columns: cur.columns, sqlca: cur.lastSqlca };
    } finally {
      await cur.close();
    }
  }

  /**
   * Creates and opens a DB2 cursor.
   *
   * Equivalent of DECLARE + OPEN in RPG ILE:
   *   EXEC SQL DECLARE c1 CURSOR FOR SELECT ...
   *   EXEC SQL OPEN c1
   *
   * The cursor must be closed with cursor.close() or by using
   * for await, which closes it automatically.
   *
   * For queries with parameters (params not empty) the RPB flow is
   * used: CREATE_RPB → PREPARE_DESCRIBE → CHANGE_DESCRIPTOR → OPEN_DESCRIBE_FETCH,
   * in the descriptor format chosen with extendedFormats (default Super
   * Extended, as JT400; false = original format V4R3).
   *
   * For queries without parameters the direct PREPARE + OPEN flow is
   * used, which is simpler.
   */
  /**
   * Opening flow based on the RPB — always used when there are real
   * parameters, and as the automatic fallback from cursor() when
   * the "simple" flow (explicit statement name, see below) fails
   * with sqlCode=-101.
   *
   * JT400 ALWAYS uses this flow, even for a SELECT without
   * parameters — the "simple" flow has a documented limit (SQL0101,
   * reason 3: sum of the non-LOB column lengths over 32740 bytes when
   * the definition includes LOB/XML columns) that the RPB flow does
   * not have.
   */
  private async _cursorViaRpb(
    sql: string, params: ParamValue[], scrollType: number
  ): Promise<{
    rpbId: number; prepareRep: DBReply; openRep: DBReply;
    stmtName: string; cursorName: string;
  }> {
    const stmtName   = this._nextParamStmtName();
    const cursorName = `CR${stmtName.slice(2)}`;
    const rpbId      = this._nextRpbId();

    // 1. CREATE_RPB — with a reply for confirmation. The "light" ORS
    //    (0x00040000) that JT400 uses for the case without parameters
    //    is not used: on its own it returns ec=7/rc=-101, and the
    //    following RPB calls sometimes get no reply (timeout). JT400's
    //    success with that ORS evidently depends on some other session
    //    state, not identified — it cannot be reproduced by copying
    //    these bytes alone.
    const createRpbReq = new DBRequest(
      FUNC.CREATE_RPB, ORS.RETURN_DATA | ORS.SQLCA, rpbId
    );
    createRpbReq.addParamStringEbcdicCCSID(0x3806, stmtName,   280);
    createRpbReq.addParamStringEbcdicCCSID(0x380B, cursorName, 280);
    if (params.length > 0) {
      createRpbReq.addParamByte(0x380F, 0x01); // cursor
    }
    // Without real parameters, JT400 does not send this CP.
    const rpbRep = new DBReply(await this._sendAndReceive(createRpbReq.finalize()));
    if (rpbRep.getErrorClass() >= 2) {
      throw new Error(`CREATE_RPB failed ec=${rpbRep.getErrorClass()} rc=${rpbRep.getReturnCode()}`);
    }

    // 2. PREPARE — no 0x3806 (stmtName comes from the RPB),
    //    extended CP 0x3831 for the SQL text (UTF-16BE, CCSID 13488)
    //
    // Different ORS depending on whether there are real parameters:
    // PARAMETER_MARKER_FORMAT makes sense only if the query really has
    // "?" to describe. For the fallback without parameters (a LOB
    // query without "?", routed here only because the "simple" flow
    // gave sqlCode=-101), the ORS used by JT400 is different:
    // 0x8a040000. The bit 0x00040000 is REPLY_RLE_COMPRESSION
    // (DBBaseRequestDS) and the server really compresses the large
    // replies (CP 0x3832): excluded.
    const prepOrs = params.length > 0
      ? ORS.RETURN_DATA | ORS.SQLCA | ORS.DATA_FORMAT | ORS.PARAMETER_MARKER_FORMAT
      : ORS.RETURN_DATA | ORS.SQLCA | ORS.DATA_FORMAT;
    const prepReq = new DBRequest(FUNC.PREPARE_DESCRIBE, prepOrs, rpbId);
    prepReq.addParamStringExtended(0x3831, sql);
    prepReq.addParamShort(0x3812, 0x0002);  // statement type = SELECT
    prepReq.addParamByte(0x3808,  0x00);
    const prepBuf = prepReq.finalize();
    const prepareRep = new DBReply(await this._sendAndReceive(prepBuf));
    this._checkError(prepareRep, sql);

    // Parameter descriptor: Super Extended (CP 0x3813) if the session
    // uses extendedFormats, otherwise ORIGINAL format (CP 0x3808).
    // The Super Extended flow follows JT400: CHANGE_DESCRIPTOR CP 0x381E
    // + data CP 0x381F.
    const superExtParams = prepareRep.getParamMarkerDescriptorSuperExtended(this.serverCCSID);
    const useExtended    = superExtParams.length > 0;
    const paramDescriptor: Array<ParamDescriptor & { precision?: number }> = useExtended
      ? superExtParams
      : prepareRep.getParamMarkerDescriptor();

    // 3. CHANGE_DESCRIPTOR — CP 0x381E (extended) or 0x3801 (original).
    // With zero real parameters, JT400 skips this step entirely: no
    // CHANGE_DESCRIPTOR for a SELECT without "?".
    if (params.length > 0) {
      const changeDescReq = new DBRequest(
        FUNC.CHANGE_DESCRIPTOR,
        ORS.RETURN_DATA | ORS.SQLCA,
        rpbId, rpbId
      );
      if (useExtended) {
        changeDescReq.addParamDescriptorFormatExtended(paramDescriptor);
      } else {
        changeDescReq.addParamDescriptorFormatOriginal(paramDescriptor);
      }
      const changeDescRep = new DBReply(await this._sendAndReceive(changeDescReq.finalize()));
      if (changeDescRep.getErrorClass() >= 2) {
        throw new Error(`CHANGE_DESCRIPTOR failed ec=${changeDescRep.getErrorClass()} rc=${changeDescRep.getReturnCode()}`);
      }
    }

    // 4. OPEN_DESCRIBE_FETCH — parameter data in CP 0x381F (extended,
    //    20-byte header) or CP 0x3811 (original), encoded according to
    //    the exact SQL type of each parameter.
    // ORS as JT400 (0x86048000) minus the REPLY_RLE_COMPRESSION bit.
    const openReq = new DBRequest(
      FUNC.OPEN_DESCRIBE_FETCH,
      ORS_NO_RLE(0x86048000),
      rpbId, rpbId
    );
    openReq.addParamByte(0x3809,  0x80);
    openReq.addParamShort(0x380D, scrollType);
    openReq.addParamByte(0x3830,  0xE8);
    openReq.addParamByte(0x380F,  0x01);  // Hold Indicator: keep the cursor open after commit
    // With zero real parameters, JT400 does not send CP 0x3811
    // (parameter data) nor CP 0x3814 at all: sending them anyway, even
    // empty, seems to contribute to the same sqlCode=-101 of the "simple" flow.
    if (params.length > 0) {
      const encodedBufs = await this._encodeParamValues(params, paramDescriptor, rpbId);
      const nulls       = params.map(v => v === null || v === undefined);
      if (useExtended) {
        openReq.addParamMarkerDataExtended(encodedBufs, nulls);
      } else {
        openReq.addParamMarkerDataEncoded(encodedBufs, nulls);
      }
      openReq.addParamShort(0x3814, 0x0000);
    }
    const openRep = new DBReply(await this._sendAndReceive(openReq.finalize()));

    return { rpbId, prepareRep, openRep, stmtName, cursorName };
  }

  async cursor(
    sql: string, params?: ParamValue[], options?: CursorOptions
  ): Promise<IBMiCursor> {
    const hasParams   = params && params.length > 0;
    const blockFactor = 100;
    const scrollable  = options?.scrollable ?? false;
    const scrollType  = !scrollable
      ? CURSOR_FORWARD_ONLY
      : (options?.sensitive ? CURSOR_SCROLL_SENSITIVE : CURSOR_SCROLL_INSENSITIVE);

    let stmtName:   string;
    let cursorName: string;
    let rpbId = 0;
    let prepareRep: DBReply;
    let openRep:    DBReply;
    let noParamColumns: ColumnDescriptor[] | undefined;

    if (hasParams) {
      const r = await this._cursorViaRpb(sql, params!, scrollType);
      rpbId = r.rpbId; prepareRep = r.prepareRep; openRep = r.openRep;
      stmtName = r.stmtName; cursorName = r.cursorName;

    } else {
      // ── Flow without parameters: direct PREPARE + OPEN ───────────
      stmtName   = this._nextStmtName();
      cursorName = `CUR${stmtName}`;

      const prepReq = new DBRequest(
        FUNC.PREPARE_DESCRIBE,
        ORS.RETURN_DATA | ORS.SQLCA | ORS.DATA_FORMAT
      );
      prepReq.addParamString(0x3806, stmtName);
      // SQL text in the extended CP 0x3831 (4-byte length), as JT400
      // with servers >= V5R4 (DBSQLRequestDS.setStatementText): CP 0x3807
      // has a 2-byte length and over 65535 bytes (~32K UTF-16 characters)
      // it would truncate the statement (SQL0010 / SQL0104 on the server).
      prepReq.addParamStringExtended(0x3831, sql);
      prepReq.addParamByte(0x3808,   0x00);
      prepReq.addParamByte(0x3805,   0x01);
      prepareRep = new DBReply(await this._sendAndReceive(prepReq.finalize()));

      if (prepareRep.getSQLCA()?.sqlCode === -101) {
        // The "simple" flow (explicit statement name) has a
        // documented limit (SQL0101 reason 3) on the sum of the column
        // lengths when the query touches LOB/XML columns. JT400 itself
        // always uses the RPB flow, even without parameters — the same
        // behaviour is used here as the automatic fallback.
        const r = await this._cursorViaRpb(sql, [], scrollType);
        rpbId = r.rpbId; prepareRep = r.prepareRep; openRep = r.openRep;
        stmtName = r.stmtName; cursorName = r.cursorName;

      } else {
        this._checkError(prepareRep, sql);

        // Computed here (not only after the OPEN) because it is needed
        // IMMEDIATELY: if the query touches LOB columns, the
        // OPEN_DESCRIBE_FETCH must negotiate LOB support explicitly
        // (CP 0x3833/0x3834). In practice it happens rarely (the -101
        // branch above catches most LOB cases before getting here),
        // but it is kept to be safe.
        const columnsForOpen = prepareRep.getColumnDescriptorsAuto(this.serverCCSID);
        noParamColumns = columnsForOpen;
        const hasLob = columnsForOpen.some(c => isLobType(c.sqlType));

        const openReq = new DBRequest(
          FUNC.OPEN_DESCRIBE_FETCH,
          ORS.RETURN_DATA | ORS.SQLCA | ORS.DATA_FORMAT | ORS.RESULT_DATA
        );
        openReq.addParamString(0x3806, stmtName);
        openReq.addParamString(0x380B, cursorName);
        openReq.addParamInt(0x380C,    blockFactor);
        openReq.addParamByte(0x3805,   0x01);
        if (hasLob) {
          openReq.addParamByte(0x3833, 0xE8);
          openReq.addParamInt(0x3834,  0x00008000);
        }
        openReq.addParamShort(0x380D,  scrollType);
        openReq.addParamByte(0x3830,   0xE8); // WITH HOLD always, consistent with the flow with parameters
        openReq.addParamShort(0x380E,  FETCH_NEXT);
        openRep = new DBReply(await this._sendAndReceive(openReq.finalize()));
      }
    }

    // Success: ec<2, or ec=2 with a positive rc (e.g. rc=700 = "info", not an error)
    if (openRep!.getErrorClass() >= 2 && openRep!.getReturnCode() < 0) {
      this._checkError(openRep!, sql);
    }

    const cur = new IBMiCursor(
      cursorName,
      stmtName,
      this.serverCCSID,
      blockFactor,
      this._sendAndReceive.bind(this),
      rpbId,
      scrollable
    );
    // rpbId>0 covers both the "with parameters" case and the -101
    // fallback of the case without parameters (which goes through the RPB anyway).
    cur.columns = rpbId > 0
      ? prepareRep!.getColumnDescriptorsAuto(this.serverCCSID)
      : noParamColumns!;
    cur.dateTimeFormat = this._dateTimeFormatOf(prepareRep!);
    cur.rowOptions = this._rowOptions;
    cur._loadInitialData(openRep!.getResultData(), openRep!.getSQLCA());

    return cur;
  }

  /**
   * Calls an SQL stored procedure (CALL name(?, ?, ...)).
   *
   * Unlike query()/cursor(), the direction of each parameter
   * (IN/OUT/INOUT) is NOT declared: the server knows it from the
   * IBM i catalog of the procedure and returns it in the descriptor
   * after the PREPARE. Pass a value for EVERY position (also for the
   * OUT-only ones, where it is ignored -- use null).
   *
   * If the procedure also returns a result set (sqlCode=466),
   * result.cursor is set -- use it as a normal cursor
   * (fetch()/fetchAll()/for await) and close it when you are
   * done. If there is no result set, result.cursor is undefined
   * and the OUT/INOUT values are already in result.params.
   *
   * Protocol flow (as JT400): CREATE_RPB -> PREPARE_DESCRIBE
   * (CP 0x3812=3, statement type CALL) -> CHANGE_DESCRIPTOR (extended
   * format 0x381E) -> EXECUTE (parameters in extended format 0x381F) ->
   * if sqlCode=466, OPEN_DESCRIBE (real columns, Super Extended
   * format 0x3812) + FETCH via IBMiCursor; otherwise the OUT/INOUT
   * values are read from the EXECUTE reply (CP 0x380E, same layout
   * as a normal result set, reused with parseRows()) and the RPB is
   * closed immediately with DELETE_RPB.
   */
  async callProcedure(
    sql: string,
    params: ParamValue[] = []
  ): Promise<ProcedureCallResult> {
    const rpbId       = this._nextRpbId();
    const stmtName    = this._nextParamStmtName();
    const cursorName  = `CR${stmtName.slice(2)}`;

    // 1. CREATE_RPB
    const createRpbReq = new DBRequest(
      FUNC.CREATE_RPB, ORS.RETURN_DATA | ORS.SQLCA, rpbId
    );
    createRpbReq.addParamStringEbcdicCCSID(0x3806, stmtName,   280);
    createRpbReq.addParamStringEbcdicCCSID(0x380B, cursorName, 280);
    createRpbReq.addParamByte(0x380F, 0x01);
    const rpbRep = new DBReply(await this._sendAndReceive(createRpbReq.finalize()));
    if (rpbRep.getErrorClass() >= 2) {
      throw new Error(`CREATE_RPB failed ec=${rpbRep.getErrorClass()} rc=${rpbRep.getReturnCode()}`);
    }

    // 2. PREPARE_DESCRIBE -- CP 0x3812=3 (statement type CALL)
    const prepReq = new DBRequest(FUNC.PREPARE_DESCRIBE, ORS_NO_RLE(0x8a860000), rpbId);
    prepReq.addParamStringExtended(0x3831, sql);
    prepReq.addParamShort(0x3812, 0x0003);
    prepReq.addParamByte(0x3808,  0x00);
    const prepareRep = new DBReply(await this._sendAndReceive(prepReq.finalize()));
    this._checkError(prepareRep, sql);

    // The server can answer in two different formats depending on
    // how the session negotiates (Super Extended, as JT400, or
    // original with direction, with extendedFormats=false). The Super
    // Extended one is tried first, otherwise the original one.
    let paramDescriptor = prepareRep.getParamMarkerDescriptorSuperExtended(this.serverCCSID);
    const useOriginalFormat = paramDescriptor.length === 0;
    if (useOriginalFormat) {
      paramDescriptor = prepareRep.getParamMarkerDescriptorOriginalWithDirection(this.serverCCSID);
    }

    // 3. CHANGE_DESCRIPTOR -- format consistent with what was just
    //    detected (original CP 0x3801, or extended CP 0x381E).
    const changeDescReq = new DBRequest(
      FUNC.CHANGE_DESCRIPTOR, ORS.RETURN_DATA | ORS.SQLCA, rpbId, rpbId
    );
    if (useOriginalFormat) {
      changeDescReq.addParamDescriptorFormatOriginalForCall(paramDescriptor);
    } else {
      changeDescReq.addParamDescriptorFormatExtended(paramDescriptor);
    }
    const changeDescRep = new DBReply(await this._sendAndReceive(changeDescReq.finalize()));
    if (changeDescRep.getErrorClass() >= 2) {
      throw new Error(`CHANGE_DESCRIPTOR failed ec=${changeDescRep.getErrorClass()} rc=${changeDescRep.getReturnCode()}`);
    }

    // 4. EXECUTE -- IN/INOUT parameters encoded according to the exact
    //    type; the OUT-only positions have indicator 0 and a placeholder
    //    value VALID for the type: the server checks it (zero bytes in
    //    an OUT DATE/TIMESTAMP -> EXECUTE rejected with -180 / 22007).
    //    As JT400: DATE 0000-01-00, TIMESTAMP 0000-01-00-00.00.00.000000;
    //    see outPlaceholder.
    const encodedBufs = paramDescriptor.map((desc, i) => {
      if (desc.direction === 'OUT') {
        const placeholder = outPlaceholder(desc.sqlType);
        return placeholder === undefined
          ? Buffer.alloc(desc.length, 0)
          : this._encodeOneParam(placeholder, desc);
      }
      const val = params[i] ?? null;
      return this._encodeOneParam(val, desc);
    });
    const nulls = paramDescriptor.map((desc, i) =>
      desc.direction !== 'OUT' && (params[i] === null || params[i] === undefined)
    );

    const execReq = new DBRequest(FUNC.EXECUTE, ORS_NO_RLE(0x86068000), rpbId, rpbId);
    execReq.addParamByte(0x3829,  0xF1);
    execReq.addParamShort(0x380D, 0x0000);
    execReq.addParamByte(0x3830,  0xD5);
    execReq.addParamShort(0x3812, 0x0003);
    if (useOriginalFormat) {
      execReq.addParamMarkerDataEncoded(encodedBufs, nulls);
    } else {
      execReq.addParamMarkerDataExtended(encodedBufs, nulls);
    }
    execReq.addParamShort(0x3814, 0x0000);
    const execRep = new DBReply(await this._sendAndReceive(execReq.finalize()));
    this._checkError(execRep, sql);

    const sqlca        = execRep.getSQLCA();
    const hasResultSet = sqlca?.sqlCode === 466;

    // Final values of all the parameters (IN echoed, OUT/INOUT
    // filled) -- same layout as a row of a normal result set,
    // parseRows() is reused as it is. It makes sense only if there
    // is at least one OUT/INOUT to read back: if all the parameters
    // are IN (typical when there is also a result set), the buffer
    // that comes back here is not a real data row and trying to
    // interpret it can fail.
    const hasOutParams = paramDescriptor.some(d => d.direction !== 'IN');
    let paramRow: Record<string, unknown> = {};
    if (hasOutParams) {
      // Raw payload (header + indicators + row) as parseRows() wants it:
      // CP 0x3806 with the original format, CP 0x380E with extendedFormats.
      const resultData = execRep.getResultData();
      if (resultData) {
        paramRow = parseRows(resultData, paramDescriptor, this.serverCCSID, this._rowOptions)[0] ?? {};
      }
    }

    if (!hasResultSet) {
      // No result set -- the RPB is closed immediately.
      const delReq = new DBRequest(FUNC.DELETE_RPB, ORS.RETURN_DATA | ORS.SQLCA, rpbId);
      await this._sendAndReceive(delReq.finalize());
      return { params: paramRow, paramDescriptor, sqlca };
    }

    // There is a result set -- OPEN_DESCRIBE for the real column
    // descriptor (Super Extended format), then a normal IBMiCursor
    // for the fetch (the RPB is already there, the cursor also closes
    // it at the end with CLOSE + DELETE_RPB).
    const openDescReq = new DBRequest(
      FUNC.OPEN_DESCRIBE, ORS.RETURN_DATA | ORS.SQLCA | ORS.DATA_FORMAT, rpbId, rpbId
    );
    openDescReq.addParamByte(0x3809,  0x80);
    openDescReq.addParamShort(0x380D, 0x0000);
    const openDescRep = new DBReply(await this._sendAndReceive(openDescReq.finalize()));
    if (openDescRep.getErrorClass() >= 2 && openDescRep.getReturnCode() < 0) {
      this._checkError(openDescRep, sql);
    }

    const cursor = new IBMiCursor(
      cursorName, stmtName, this.serverCCSID, 100,
      this._sendAndReceive.bind(this), rpbId
    );
    cursor.columns = openDescRep.getColumnDescriptorsAuto(this.serverCCSID);
    cursor.rowOptions = this._rowOptions;
    cursor.dateTimeFormat = this._dateTimeFormatOf(openDescRep);
    // No data included in the OPEN_DESCRIBE (columns only) -- the
    // first fetch() of the caller does the first real FETCH.

    return { params: paramRow, paramDescriptor, sqlca, cursor };
  }


  /**
   * Executes INSERT, UPDATE, DELETE or DDL.
   *
   * - Without parameters: EXECUTE IMMEDIATE of the text (as JT400
   *   Statement.executeUpdate).
   * - With "?" parameters: flow with REAL parameters, as JT400
   *   PreparedStatement — the values never end up in the SQL text
   *   (no SQL injection, no quoting/format problems):
   *   CREATE_RPB → PREPARE_DESCRIBE (0x3812=1) → CHANGE_DESCRIPTOR →
   *   LOB_WRITE for each non-NULL LOB → EXECUTE (data in 0x381F) →
   *   DELETE_DESCRIPTOR + DELETE_RPB.
   *
   * LOB values: string for CLOB (converted to the CCSID of the column),
   * Buffer for BLOB. Requires extendedFormats (default).
   */
  async execute(sql: string, params?: ParamValue[]): Promise<ExecuteResult> {
    if (!params || params.length === 0) {
      const req = new DBRequest(
        FUNC.EXECUTE_IMMEDIATE,
        ORS.RETURN_DATA | ORS.SQLCA
      );
      req.addParamStringExtended(0x3831, sql);   // extended CP, see cursor()
      req.addParamByte(0x3805,   0x01);
      const rep   = new DBReply(await this._sendAndReceive(req.finalize()));
      this._checkError(rep, sql);
      const sqlca = rep.getSQLCA();
      return { rowCount: rep.getRowCount(), sqlca };
    }

    const rpbId      = this._nextRpbId();
    const stmtName   = this._nextParamStmtName();
    const cursorName = `CR${stmtName.slice(2)}`;

    // 1. CREATE_RPB (with a reply, as cursor()/callProcedure()).
    const createRpbReq = new DBRequest(FUNC.CREATE_RPB, ORS.RETURN_DATA | ORS.SQLCA, rpbId);
    createRpbReq.addParamStringEbcdicCCSID(0x3806, stmtName,   280);
    createRpbReq.addParamStringEbcdicCCSID(0x380B, cursorName, 280);
    const rpbRep = new DBReply(await this._sendAndReceive(createRpbReq.finalize()));
    if (rpbRep.getErrorClass() >= 2) {
      throw new Error(`CREATE_RPB failed ec=${rpbRep.getErrorClass()} rc=${rpbRep.getReturnCode()}`);
    }

    try {
      // 2. PREPARE_DESCRIBE — 0x3812=1 (non-SELECT statement, JT400).
      const prepReq = new DBRequest(
        FUNC.PREPARE_DESCRIBE,
        ORS.RETURN_DATA | ORS.SQLCA | ORS.DATA_FORMAT | ORS.PARAMETER_MARKER_FORMAT,
        rpbId
      );
      prepReq.addParamStringExtended(0x3831, sql);
      prepReq.addParamShort(0x3812, 0x0001);
      prepReq.addParamByte(0x3808,  0x00);
      const prepareRep = new DBReply(await this._sendAndReceive(prepReq.finalize()));
      this._checkError(prepareRep, sql);

      const superExtParams = prepareRep.getParamMarkerDescriptorSuperExtended(this.serverCCSID);
      const useExtended    = superExtParams.length > 0;
      const paramDescriptor: Array<ParamDescriptor & { precision?: number; lobLocator?: number }> =
        useExtended ? superExtParams : prepareRep.getParamMarkerDescriptor();
      if (paramDescriptor.length !== params.length) {
        throw new Error(
          `execute(): ${params.length} parameters passed, the server describes ${paramDescriptor.length}: ${sql}`
        );
      }

      // 3. CHANGE_DESCRIPTOR
      const changeDescReq = new DBRequest(
        FUNC.CHANGE_DESCRIPTOR, ORS.RETURN_DATA | ORS.SQLCA, rpbId, rpbId
      );
      if (useExtended) {
        changeDescReq.addParamDescriptorFormatExtended(paramDescriptor);
      } else {
        changeDescReq.addParamDescriptorFormatOriginal(paramDescriptor);
      }
      const changeDescRep = new DBReply(await this._sendAndReceive(changeDescReq.finalize()));
      if (changeDescRep.getErrorClass() >= 2) {
        throw new Error(`CHANGE_DESCRIPTOR failed ec=${changeDescRep.getErrorClass()} rc=${changeDescRep.getReturnCode()}`);
      }

      // 4. LOB_WRITE (inside _encodeParamValues) + encoding of the values.
      const encodedBufs = await this._encodeParamValues(params, paramDescriptor, rpbId);
      const nulls       = params.map(v => v === null || v === undefined);

      // 5. EXECUTE — JT400 ORS 0x82048000 without the RLE bit.
      const execReq = new DBRequest(FUNC.EXECUTE, ORS_NO_RLE(0x82048000), rpbId, rpbId);
      execReq.addParamShort(0x380D, 0x0000);
      execReq.addParamByte(0x3830,  0xE8);
      execReq.addParamShort(0x3812, 0x0001);
      if (useExtended) {
        execReq.addParamMarkerDataExtended(encodedBufs, nulls);
      } else {
        execReq.addParamMarkerDataEncoded(encodedBufs, nulls);
      }
      execReq.addParamShort(0x3814, 0x0000);
      const execRep = new DBReply(await this._sendAndReceive(execReq.finalize()));
      this._checkError(execRep, sql);
      const sqlca = execRep.getSQLCA();
      return { rowCount: execRep.getRowCount(), sqlca };

    } finally {
      // 6. Cleanup as JT400: DELETE_DESCRIPTOR without a reply (ORS 0,
      //    the server does not answer), then DELETE_RPB.
      const delDescReq = new DBRequest(FUNC.DELETE_DESCRIPTOR, 0, rpbId, rpbId);
      this._send(delDescReq.finalize());
      const delReq = new DBRequest(FUNC.DELETE_RPB, ORS.RETURN_DATA | ORS.SQLCA, rpbId);
      await this._sendAndReceive(delReq.finalize());
    }
  }

  /**
   * Encodes the parameter values according to the descriptor. For the
   * LOB locator parameters (Super Extended format) it first writes the
   * value on the server with a LOB_WRITE on the handle assigned by the
   * server (CP 0x3813 field +17) and uses the handle (4 bytes) as the
   * value of the parameter, as JT400. A NULL LOB is not written: NULL
   * indicator and 4 zero bytes.
   */
  private async _encodeParamValues(
    params: ParamValue[],
    descs: Array<ParamDescriptor & { lobLocator?: number }>,
    rpbId: number
  ): Promise<Buffer[]> {
    const out: Buffer[] = [];
    for (let i = 0; i < params.length; i++) {
      const val  = params[i] ?? null;
      const desc = descs[i];
      if (!isLobType(desc.sqlType)) {
        out.push(this._encodeOneParam(val, desc));
        continue;
      }
      if (val === null) {
        out.push(Buffer.alloc(4, 0));
        continue;
      }
      if (desc.lobLocator === undefined) {
        throw new Error('LOB parameters: they require extendedFormats (Super Extended format)');
      }
      const baseType = desc.sqlType & 0xFFFE;
      if (baseType === 968 || baseType === 412) {
        throw new Error('DBCLOB parameters not supported yet (encoding not verified)');
      }
      let data: Buffer;
      if (isBlobType(desc.sqlType)) {
        if (!Buffer.isBuffer(val)) throw new Error(`Parameter ${i + 1} BLOB: a Buffer was expected`);
        data = val;
      } else {
        const ccsid = desc.ccsid && desc.ccsid !== 0xFFFF ? desc.ccsid : this.serverCCSID;
        data = Buffer.isBuffer(val) ? val : EbcdicConverter.encodeString(String(val), ccsid);
      }
      if ((desc as any).lobMaxSize && data.length > (desc as any).lobMaxSize) {
        throw new Error(`Parameter ${i + 1}: LOB of ${data.length} bytes over the maximum of the column (${(desc as any).lobMaxSize})`);
      }
      const writeReq = new DBRequest(FUNC.LOB_WRITE, ORS.RETURN_DATA | ORS.RESULT_DATA, rpbId);
      writeReq.addParamLobWrite(desc.lobLocator, data);
      const writeRep = new DBReply(await this._sendAndReceive(writeReq.finalize()));
      if (writeRep.getErrorClass() >= 2 && writeRep.getReturnCode() < 0) {
        throw new Error(`LOB_WRITE parameter ${i + 1} failed ec=${writeRep.getErrorClass()} rc=${writeRep.getReturnCode()}`);
      }
      const handle = Buffer.alloc(4);
      handle.writeUInt32BE(desc.lobLocator, 0);
      out.push(handle);
    }
    return out;
  }

  /**
   * true if an explicit transaction is open on the connection
   * (beginTransaction() called and not yet ended by commit()
   * or rollback()). Read-only — used by the connection pool
   * for the defensive rollback on release().
   */
  get inTransaction(): boolean {
    return this._inTransaction;
  }

  /**
   * Time (epoch ms) of the last beginTransaction() still in
   * progress. -1 if no transaction is open (not 0: 0 would be a
   * theoretically valid epoch ms, -1 never is — consistent with the
   * "-1 = not set" convention used elsewhere in PoolProperties).
   * Read-only — used by the pool for the abandonedTransactionTimeoutMs
   * threshold (transaction open for too long).
   */
  get transactionStartedAt(): number {
    return this._transactionStartedAt;
  }

  /**
   * Opens an explicit transaction: it renegotiates mid-session, with
   * a second SET_ATTRIBUTES, both autocommit (CP 0x3824) and the
   * commitment control level (CP 0x380E = 0x0002, *CS/READ COMMITTED,
   * as JT400). CP 0x3830 (holdability) is left out of this session
   * package: declaring it again here conflicts with the holdability
   * already set per statement in the OPEN (ec=7/rc=-601) — the
   * holdability stays handled there, not here.
   * From here on no statement is committed by itself until
   * commit() or rollback() is called.
   *
   * Note: cursor() always declares the cursors WITH HOLD (CP
   * 0x3830 in the OPEN, plus CP 0x380F in the flow with parameters),
   * explicit transaction or not — so a commit/rollback done by other
   * code on the same connection does not close them unexpectedly.
   *
   * On IBM i real commitment control requires the tables involved to
   * be journaled (STRJRNPF): COMMIT and ROLLBACK act on the changes
   * recorded in the journal. A change under commitment control to a
   * table without a journal fails with SQL7008.
   *
   * Throws if a transaction is already in progress — no nested
   * transactions.
   */
  async beginTransaction(): Promise<void> {
    if (this._inTransaction) {
      throw new Error('A transaction is already in progress on this connection');
    }
    await this._setAutoCommitAttribute(false);
    this._inTransaction      = true;
    this._transactionStartedAt = Date.now();
  }

  /**
   * Commits all the changes made since the last beginTransaction()
   * and restores autocommit at protocol level to the value the
   * connection was opened with (see DBConnectionOptions.autoCommit).
   */
  async commit(): Promise<void> {
    await this._executeCommitOrRollback('COMMIT');
    await this._setAutoCommitAttribute(this._autoCommitDefault);
    this._inTransaction        = false;
    this._transactionStartedAt = -1;
  }

  /**
   * Rolls back all the changes made since the last beginTransaction()
   * and restores autocommit at protocol level to the value the
   * connection was opened with (see DBConnectionOptions.autoCommit).
   */
  async rollback(): Promise<void> {
    await this._executeCommitOrRollback('ROLLBACK');
    await this._setAutoCommitAttribute(this._autoCommitDefault);
    this._inTransaction        = false;
    this._transactionStartedAt = -1;
  }

  /**
   * Closes the connection to the database, first sending the end job to
   * the server as JT400 (`AS400EndJobDS`, reqRepID 0x1FFF).
   */
  close(): void {
    sendEndJobAndClose(this.socket, DB_SERVER_ID);
  }

  isConnected(): boolean {
    return !this.socket.destroyed;
  }

  // ── Internals ─────────────────────────────────────────────────

  /**
   * Renegotiates autocommit (CP 0x3824) on a connection already open.
   *
   * It sends the minimal mid-session package built by
   * _buildAttributesRequest() (autocommit + commitment control level).
   */
  private async _setAutoCommitAttribute(autoCommit: boolean): Promise<void> {
    const req = IBMiDatabase._buildAttributesRequest(autoCommit);
    const rep = new DBReply(await this._sendAndReceive(req.finalize()));
    if (rep.getErrorClass() >= 2) {
      throw new Error(
        `SET_ATTRIBUTES (autocommit=${autoCommit}) failed ec=${rep.getErrorClass()} rc=${rep.getReturnCode()}`
      );
    }
  }

  /**
   * Builds the mid-session renegotiation SET_ATTRIBUTES, used by
   * beginTransaction()/commit()/rollback(). When the application calls
   * setAutoCommit(false) + setTransactionIsolation(READ_COMMITTED), JT400
   * sends a second SET_ATTRIBUTES with three parameters (0x3824, 0x380E,
   * 0x3830); with all three the server answers ec=7/rc=-601: CP 0x3830
   * (holdability) conflicts with the holdability already set per
   * statement in the OPEN (CP 0x3830/0x380F, see cursor()). The
   * package therefore has only two parameters:
   *   0x3824 = autocommit
   *   0x380E = commitment control level (0x0002 = *CS/READ COMMITTED;
   *            the system default never negotiated is 0x0000 = *CHG,
   *            which would make COMMIT/ROLLBACK silent no-ops)
   *
   * Note also: real commitment control on IBM i requires the tables
   * involved to be journaled (STRJRNPF) — without a journal, SQL7008
   * at the first write under commitment control.
   */
  private static _buildAttributesRequest(autoCommit: boolean): DBRequest {
    const attrReq = new DBRequest(
      FUNC.SET_ATTRIBUTES,
      ORS.RETURN_DATA | ORS.SERVER_ATTRIBUTES
    );
    attrReq.addParamByte(0x3824, autoCommit ? 0xE8 : 0xD5);
    attrReq.addParamShort(0x380E, 0x0002); // *CS / READ COMMITTED
    // 0x3830 (holdability) intentionally left out — see the doc comment above.
    return attrReq;
  }

  /**
   * Initial SET_ATTRIBUTES package, used only at connection time
   * (_connect()). Same CPs in the same order as the SET_ATTRIBUTES of
   * JT400, with two exceptions:
   *  - CP 0x3821=0xF2 (Super Extended formats) only if extendedFormats;
   *  - ORS without the bit 0x00040000 (REPLY_RLE_COMPRESSION).
   * Names of the CPs from the methods of JT400 DBSQLAttributesDS.
   * Commitment control *CS (0x0002) is set only by the SECOND
   * SET_ATTRIBUTES mid-session — see _buildAttributesRequest().
   */
  private static _buildInitialAttributesRequest(
    autoCommit: boolean, extendedFormats = false, dateFormatCode = -1, timeFormatCode = -1
  ): DBRequest {
    const attrReq = new DBRequest(
      FUNC.SET_ATTRIBUTES,
      ORS.RETURN_DATA | ORS.SERVER_ATTRIBUTES
    );
    attrReq.addParamShort(0x3801, 0x34B0);  // client CCSID 13488 (UTF-16BE)
    attrReq.addParamBytes(0x3802, Buffer.from('0025f2f9f3f2', 'hex'));                   // language feature code '2932'
    attrReq.addParamBytes(0x3803, Buffer.from('0025e5f7d9f2d4f0f14040400000', 'hex'));   // client functional level 'V7R2M01   '
    attrReq.addParamByte(0x3805,  0xF0);    // translate indicator
    attrReq.addParamShort(0x3806, 0x0001);  // DRDA package size
    attrReq.addParamByte(0x3824,  autoCommit ? 0xE8 : 0xD5);  // autocommit
    attrReq.addParamShort(0x380E, 0x0000);  // commitment control level: default (*CHG)
    // Date/time formats: same CPs and same position as JT400 when the
    // "date format"/"time format" properties are set (e.g. iso →
    // 0x3807=5, 0x3809=2). -1 = not set: the CP is not sent (JT400
    // default) and the format of the job applies.
    if (dateFormatCode !== -1) {
      attrReq.addParamShort(0x3807, dateFormatCode);  // date format
    }
    if (timeFormatCode !== -1) {
      attrReq.addParamShort(0x3809, timeFormatCode);  // time format
    }
    attrReq.addParamShort(0x380C, 0x0001);  // naming convention
    attrReq.addParamShort(0x3823, 0x0000);  // data compression option: none
    attrReq.addParamShort(0x3812, 0x0001);  // package add statement allowed
    // 0x3821 = use extended formats indicator (JT400
    // DBSQLAttributesDS.setUseExtendedFormatsIndicator: F2 if server
    // >= V5R4, F1 if >= V4R4). It is NOT RLE (RLE = ORS 0x00040000).
    if (extendedFormats) {
      attrReq.addParamByte(0x3821, 0xF2);
    }
    attrReq.addParamInt(0x3822,   0x00008000);  // LOB field threshold (32768)
    attrReq.addParamShort(0x3811, 0x0001);  // ambiguous select option
    attrReq.addParamBytes(0x3825, Buffer.from('f2000000', 'hex'));        // client support information
    attrReq.addParamBytes(0x3827, Buffer.from('001f001f0000', 'hex'));    // decimal precision indicators
    attrReq.addParamByte(0x3828,  0x00);    // hex constant parser option
    attrReq.addParamShort(0x3830, 0x0001);  // locator persistence
    attrReq.addParamBytes(0x383C, Buffer.from('00250004d1c4c2c3', 'hex'));                                   // interface type 'JDBC'
    attrReq.addParamBytes(0x383D, Buffer.from('00250014c9c2d440e39696938296a74086969940d181a581', 'hex'));   // interface name 'IBM Toolbox for Java'
    attrReq.addParamBytes(0x383E, Buffer.from('00250008f0f7f0f6f0f0f0f3', 'hex'));                           // interface level '07060003'
    attrReq.addParamByte(0x383F,  0xE8);    // close on EOF
    return attrReq;
  }

  /**
   * Sends the real COMMIT (0x1807) or ROLLBACK (0x1808) protocol
   * function — not an SQL text 'COMMIT'/'ROLLBACK' via
   * EXECUTE_IMMEDIATE. The latter was accepted by the server
   * without errors (sqlCode>=0) but did NOT really commit the data:
   * a second, independent connection opened after the "commit"
   * still did not see the row just inserted.
   */
  private async _executeCommitOrRollback(kind: 'COMMIT' | 'ROLLBACK'): Promise<void> {
    const req = new DBRequest(
      kind === 'COMMIT' ? FUNC.COMMIT : FUNC.ROLLBACK,
      ORS.RETURN_DATA | ORS.SQLCA
    );
    const rep = new DBReply(await this._sendAndReceive(req.finalize()));
    this._checkError(rep, kind);
  }

  private _nextStmtName(): string {
    return `S${(++this._stmtSeq).toString().padStart(6, '0')}`;
  }

  /** Unique statement name for parameterized queries (max 8 chars, EBCDIC-safe). */
  private _nextParamStmtName(): string {
    const uid = Math.random().toString(36).slice(2, 8).toUpperCase();
    return `ST${uid}`;
  }

  private _nextRpbId(): number {
    return ++this._rpbSeq;
  }

  private _checkError(rep: DBReply, sql: string): void {
    const sqlca = rep.getSQLCA();
    if (sqlca && sqlca.sqlCode < 0) {
      const msgId = rep.getMessageId();
      const text  = rep.getFirstLevelText(this.serverCCSID);
      throw new Error(`DB Error [${msgId}] sqlCode=${sqlca.sqlCode} sqlState=${sqlca.sqlState}: ${text || sql}`);
    }
  }

  /**
   * Persistent receive buffer on the connection (not local to each
   * call): if two replies arrive in the same TCP packet (e.g. after
   * a COMMIT immediately followed by a SET_ATTRIBUTES), a buffer
   * local to the call would throw away the bytes of the second reply
   * after extracting the first, silently misaligning all the
   * following requests.
   */
  private _recvBuffer: Buffer = Buffer.alloc(0);
  private _pending: Array<{
    resolve: (buf: Buffer) => void;
    reject:  (err: Error) => void;
  }> = [];
  private _ioReady = false;

  /** Attaches the 'data'/'error' listeners only once for the whole life of the connection. */
  private _ensureIO(): void {
    if (this._ioReady) return;
    this._ioReady = true;

    this.socket.on('data', (chunk: Buffer) => {
      this._recvBuffer = Buffer.concat([this._recvBuffer, chunk]);

      // A chunk can contain several complete messages in a row —
      // extract them all, one by one, while there are any.
      while (this._recvBuffer.length >= 4) {
        const totalLen = this._recvBuffer.readUInt32BE(0);
        if (this._recvBuffer.length < totalLen) break; // message still incomplete

        const msgBuf = this._recvBuffer.slice(0, totalLen);
        this._recvBuffer = this._recvBuffer.slice(totalLen);

        const waiter = this._pending.shift();
        if (waiter) waiter.resolve(msgBuf);
        // If nobody is waiting (it should not happen with the
        // current protocol), the message is silently discarded —
        // there is no way to match it to a request.
      }
    });

    this.socket.on('error', (err: Error) => {
      const pending = this._pending.splice(0);
      for (const waiter of pending) {
        waiter.reject(new Error(`DB socket error: ${err.message}`));
      }
    });

    // Close without an error (FIN from the server, e.g. ENDJOB): the
    // pending requests would never get a reply.
    this.socket.on('close', () => {
      const pending = this._pending.splice(0);
      for (const waiter of pending) {
        waiter.reject(new Error('DB: connection closed by the server'));
      }
    });
  }

  private _sendAndReceive(request: Buffer): Promise<Buffer> {
    this._ensureIO();
    request.writeUInt32BE(++this._corrSeq, 12);
    return new Promise((resolve, reject) => {
      this._pending.push({ resolve, reject });
      this.socket.write(request);
    });
  }

  private _send(request: Buffer): void {
    this._ensureIO();
    request.writeUInt32BE(++this._corrSeq, 12);
    this.socket.write(request);
  }

  /**
   * Encodes a parameter value according to the exact SQL type
   * declared in the descriptor (CHAR/VARCHAR/NUMERIC/DECIMAL/
   * INTEGER/SMALLINT/BIGINT/FLOAT/DATE/TIME/TIMESTAMP).
   *
   * Each value takes EXACTLY desc.length bytes: the parameter row
   * (CP 0x381F/0x3811) is a fixed record (e.g. VARCHAR(20) always
   * takes 22 bytes).
   * Date/time formats as JT400: DATE 'yyyy-mm-dd', TIME 'hh.mm.ss',
   * TIMESTAMP 'yyyy-mm-dd-hh.mm.ss.ffffff'; JS Dates in LOCAL time.
   */
  private _encodeOneParam(val: ParamValue, desc: ParamDescriptor): Buffer {
    if (val === null || val === undefined) return Buffer.alloc(desc.length, 0x00);

    const baseType = desc.sqlType & 0xFFFE;
    const textCcsid = desc.ccsid && desc.ccsid !== 0xFFFF ? desc.ccsid : this.serverCCSID;
    // Padding with the space of the CCSID of the column: 0x40 EBCDIC,
    // 0x20 UTF-8 (1208), 0x0020 UTF-16 (GRAPHIC 1200/13488): the
    // parameter descriptor carries the CCSID of the column.
    const fixedText = (str: string): Buffer => {
      const buf = Buffer.alloc(desc.length);
      const pad = EbcdicConverter.encodeString(' ', textCcsid);
      for (let i = 0; i + pad.length <= buf.length; i += pad.length) pad.copy(buf, i);
      const enc = EbcdicConverter.encodeString(str, textCcsid);
      const n   = Math.min(enc.length, desc.length);
      enc.copy(buf, 0, 0, n - (n % pad.length));   // never half a UTF-16 character
      return buf;
    };

    // CHAR / BINARY — fixed length (CHAR padded with spaces)
    if (baseType === 452 || baseType === 912) {
      if (Buffer.isBuffer(val)) {
        const buf = Buffer.alloc(desc.length, baseType === 912 ? 0x00 : 0x40);
        val.copy(buf, 0, 0, Math.min(val.length, desc.length));
        return buf;
      }
      return fixedText(String(val));
    }

    // VARCHAR / VARBINARY — 2-byte prefix + data, full-length record
    if (baseType === 448 || baseType === 908) {
      const data = Buffer.isBuffer(val) ? val : EbcdicConverter.encodeString(String(val), textCcsid);
      const n    = Math.min(data.length, desc.length - 2);
      const buf  = Buffer.alloc(desc.length, 0x00);
      buf.writeUInt16BE(n, 0);
      data.copy(buf, 2, 0, n);
      return buf;
    }

    // VARGRAPHIC / LONG VARGRAPHIC — prefix in 2-byte CHARACTERS, as
    // when reading (without it the server reads the data as the length
    // → -311/22501). Fixed GRAPHIC: last branch, padded with U+0020.
    if (baseType === 464 || baseType === 472) {
      const data   = Buffer.isBuffer(val) ? val : EbcdicConverter.encodeString(String(val), textCcsid);
      const nBytes = Math.min(data.length, desc.length - 2) & ~1;
      const buf    = Buffer.alloc(desc.length, 0x00);
      buf.writeUInt16BE(nBytes / 2, 0);
      data.copy(buf, 2, 0, nBytes);
      return buf;
    }

    // NUMERIC (zoned)
    if (baseType === 488) {
      return toZoned(Number(val), desc.length, desc.scale);
    }

    // DECIMAL (packed)
    if (baseType === 484) {
      return toPacked(Number(val), desc.length * 2 - 1, desc.scale);
    }

    // INTEGER
    if (baseType === 496) {
      const buf = Buffer.alloc(4);
      buf.writeInt32BE(Number(val), 0);
      return buf;
    }

    // SMALLINT
    if (baseType === 500) {
      const buf = Buffer.alloc(2);
      buf.writeInt16BE(Number(val), 0);
      return buf;
    }

    // BIGINT
    if (baseType === 492) {
      const buf = Buffer.alloc(8);
      buf.writeBigInt64BE(BigInt(String(val)), 0);
      return buf;
    }

    // FLOAT / DOUBLE
    if (baseType === 480) {
      const buf = Buffer.alloc(desc.length === 4 ? 4 : 8);
      if (desc.length === 4) buf.writeFloatBE(Number(val), 0);
      else buf.writeDoubleBE(Number(val), 0);
      return buf;
    }

    // DATE — 'yyyy-mm-dd' (ISO, as JT400)
    if (baseType === 384) {
      return fixedText(val instanceof Date ? formatDateIso(val) : String(val));
    }

    // TIME — 'hh.mm.ss' (JT400 uses the dot, not the colon)
    if (baseType === 388) {
      const str = val instanceof Date ? formatTimeIso(val) : String(val).replace(/:/g, '.');
      return fixedText(str);
    }

    // TIMESTAMP — 'yyyy-mm-dd-hh.mm.ss.ffffff' (26 characters)
    if (baseType === 392) {
      return fixedText(val instanceof Date ? formatTimestampIso(val) : normalizeTimestamp(String(val)));
    }

    // Fallback — text in the CCSID of the column, fixed length
    return fixedText(String(val));
  }

  // ── Connection setup ───────────────────────────────────────────

  private static async _connect(
    host:         string,
    user:         string,
    profileToken: Buffer,
    serverCCSID:  number,
    autoCommit:   boolean,
    timeout:      number,
    extendedFormats: boolean,
    dateFormatCode: number,
    timeFormatCode: number,
    secure?: SecureOption,
    keepAlive?: number
  ): Promise<{ socket: net.Socket; jobName: string }> {

    const port = hostServerPort('DATABASE', secure);
    return new Promise((resolve, reject) => {
      // Before opening the socket: an invalid user ID (SignonError) rejects
      // the promise here, instead of blowing up in the connection callback.
      const userIdEbcdic = EbcdicConverter.userIdToEbcdic(user);
      const socket = openSocket(host, port, secure, keepAlive);
      socket.setTimeout(timeout);

      let recvBuf = Buffer.alloc(0);
      let phase: 'startServer' | 'setAttributes' = 'startServer';
      let jobName = '';

      socket.on('error', (err) => {
        reject(new Error(`DB connect error: ${err.message}`));
      });

      socket.on('timeout', () => {
        socket.destroy();
        reject(new Error(`Timeout DB connect ${host}:${port}`));
      });

      onSocketReady(socket, () => {
        const req = new StartServerReq(
          DB_SERVER_ID, userIdEbcdic, profileToken, 'token'
        );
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
          if (phase === 'startServer') {
            const rep = new StartServerRep(msgBuf);
            if (rep.getRC() !== 0) {
              socket.destroy();
              reject(signonServerError(rep.getRC(), user, 'Database server start'));
              return;
            }
            jobName = EbcdicConverter.ebcdicToString(rep.getJobNameBytes(), true);

            const attrReq = IBMiDatabase._buildInitialAttributesRequest(autoCommit, extendedFormats, dateFormatCode, timeFormatCode);

            phase = 'setAttributes';
            socket.write(attrReq.finalize());

          } else {
            const rep = new DBReply(msgBuf);
            if (!rep.isOk()) {
              socket.destroy();
              reject(new Error(
                `DB SetAttributes failed EC=${rep.getErrorClass()} ` +
                `RC=${rep.getReturnCode()}`
              ));
              return;
            }

            socket.removeAllListeners('data');
            socket.removeAllListeners('timeout');
            socket.setTimeout(0);
            resolve({ socket, jobName });
          }
        } catch (err) {
          socket.destroy();
          reject(err);
        }
      });
    });
  }
}