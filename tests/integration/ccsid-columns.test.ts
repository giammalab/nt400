/**
 * Columns with CCSIDs different from the one of the job: what does the
 * server send, and what does nt400 return?
 *
 * Creates <lib>.NT4CCSID with one column per CCSID, fills it with literals
 * (the server converts them, from the UTF-16 text of the statement to the
 * CCSID of the column), then reads it back and prints for each column:
 *   - type and CCSID declared in the descriptor;
 *   - stored bytes (HEX() computed by the server);
 *   - bytes received (intercepted in EbcdicConverter.ebcdicToString);
 *   - value returned by nt400.
 * The assertions are minimal: the purpose is the log.
 */

import { IBMiDatabase } from '../../src/database/db-connection';
import { signonConnect } from '../../src/connection/socket';
import { EbcdicConverter } from '../../src/signon/ebcdic';
import * as dbTypes from '../../src/database/db-types';
import { testLib } from './support/battery';

const host     = process.env.IBM_HOST;
const user     = process.env.IBM_USER;
const password = process.env.IBM_PASSWORD;
const haveCredentials = host && user && password;

const TABLE = `${testLib()}.NT4CCSID`;

/** Characters that change between 37, 280, 500, 1144 and Unicode. */
const S = '[]^#@£àè';

const COLUMNS: { name: string; ddl: string; value: string }[] = [
  { name: 'C37',    ddl: 'VARCHAR(30) CCSID 37',      value: `'A1${S}'` },
  { name: 'C280',   ddl: 'VARCHAR(30) CCSID 280',     value: `'A2${S}'` },
  { name: 'C1144',  ddl: 'VARCHAR(30) CCSID 1144',    value: `'A3${S}€'` },
  { name: 'C500',   ddl: 'VARCHAR(30) CCSID 500',     value: `'A4${S}'` },
  { name: 'F37',    ddl: 'CHAR(12) CCSID 37',         value: `'A5${S}'` },
  { name: 'C1208',  ddl: 'VARCHAR(40) CCSID 1208',    value: `'A6${S}€'` },
  { name: 'CBIN',   ddl: 'VARCHAR(30) FOR BIT DATA',  value: `X'C1F7C2C3'` },
  { name: 'G1200',  ddl: 'VARGRAPHIC(30) CCSID 1200', value: `'A8${S}€'` },
  { name: 'G13488', ddl: 'GRAPHIC(12) CCSID 13488',   value: `'A9${S}€'` },
];

describe('Columns with different CCSIDs', () => {
  let db: IBMiDatabase;
  let serverCCSID = 0;

  beforeAll(async () => {
    if (!haveCredentials) return;
    const signon = await signonConnect({ host: host!, user: user!, password: password! });
    serverCCSID = signon.signonInfo.serverCCSID;
    db = await IBMiDatabase.open({
      host: host!, user: user!, profileToken: signon.profileToken, serverCCSID,
    });
    try { await db.execute(`DROP TABLE ${TABLE}`); } catch { /* it did not exist */ }
    await db.execute(
      `CREATE TABLE ${TABLE} (ID INTEGER, ${COLUMNS.map(c => `${c.name} ${c.ddl}`).join(', ')})`
    );
    await db.execute(
      `INSERT INTO ${TABLE} VALUES (1, ${COLUMNS.map(c => c.value).join(', ')})`
    );
  });

  afterAll(async () => {
    if (!db) return;
    try { await db.execute(`DROP TABLE ${TABLE}`); } catch { /* already deleted */ }
    if (db.isConnected()) db.close();
  });

  (haveCredentials ? it : it.skip)('prints descriptor, stored bytes, received bytes and value', async () => {
    // Stored bytes: separate query, HEX() only (always decodable).
    const hexCols = COLUMNS.map(c => `HEX(${c.name}) AS H_${c.name}`).join(', ');
    const hexRow = (await db.query(`SELECT ${hexCols} FROM ${TABLE} WHERE ID = 1`)).rows[0];

    const sql = `SELECT ${COLUMNS.map(c => c.name).join(', ')} FROM ${TABLE} WHERE ID = 1`;
    const wire: { hex: string; ccsid: number; text: string }[] = [];
    const blocks: string[] = [];
    const parseErrors: string[] = [];
    const originalParse = dbTypes.parseRows;
    const spyParse = jest.spyOn(dbTypes, 'parseRows').mockImplementation((data, columns, ccsid) => {
      blocks.push(Buffer.from(data).toString('hex').toUpperCase());
      try {
        return originalParse(data, columns, ccsid);
      } catch (err) {
        parseErrors.push((err as Error).message);   // e.g. GRAPHIC: the row is printed anyway
        return [];
      }
    });
    const original = EbcdicConverter.ebcdicToString.bind(EbcdicConverter);
    const spy = jest.spyOn(EbcdicConverter, 'ebcdicToString').mockImplementation(
      (buf: Buffer, trim?: boolean, ccsid?: number) => {
        const text = original(buf, trim, ccsid);
        wire.push({ hex: Buffer.from(buf).toString('hex').toUpperCase(), ccsid: ccsid ?? 37, text });
        return text;
      }
    );
    const cur = await db.cursor(sql);
    let rows: Record<string, unknown>[];
    try {
      rows = await cur.fetchAll();
    } finally {
      spy.mockRestore();
      spyParse.mockRestore();
      await cur.close().catch(() => undefined);
    }

    const row = rows[0] ?? {};
    const lines: string[] = [`Server CCSID (signon): ${serverCCSID}`, ''];
    for (const c of COLUMNS) {
      const d = cur.columns.find(col => col.name === c.name);
      lines.push(`${c.name}  (${c.ddl})`);
      lines.push(`  descriptor: ${d ? `sqlType ${d.sqlType}, length ${d.length}, ccsid ${d.ccsid}` : 'missing'}`);
      lines.push(`  stored (HEX): ${String(hexRow[`H_${c.name}`]).trim()}`);
      const v = row[c.name];
      lines.push(`  nt400 value: ${Buffer.isBuffer(v) ? 'Buffer ' + v.toString('hex') : JSON.stringify(v)}`);
      lines.push(`  expected:     ${c.value}`);
    }
    lines.push('', `Decoding errors: ${parseErrors.length ? parseErrors.join(' | ') : 'none'}`);
    lines.push('', 'Raw row blocks passed to parseRows:');
    for (const b of blocks) lines.push(`  ${b}`);
    lines.push('', 'Calls to ebcdicToString during the query (bytes received, CCSID used, text):');
    for (const w of wire) lines.push(`  ${w.hex}  ccsid ${w.ccsid}  ${JSON.stringify(w.text)}`);
    console.log(lines.join('\n'));

    expect(blocks.length).toBeGreaterThan(0);
  });

  /**
   * Writing with `?` parameters: which descriptor the server declares for
   * each column (type, length, CCSID) and what is stored of the bytes we
   * send. Row 2, values as row 1 but with 'B'.
   */
  (haveCredentials ? it : it.skip)('prints parameter descriptors, bytes sent and bytes stored', async () => {
    const values: Record<string, string | Buffer> = {
      C37: `B1${S}`, C280: `B2${S}`, C1144: `B3${S}€`, C500: `B4${S}`, F37: `B5${S}`,
      C1208: `B6${S}€`, CBIN: Buffer.from('C2F7C2C3', 'hex'), G1200: `B8${S}€`, G13488: `B9${S}€`,
    };

    const sent: { sqlType: number; length: number; ccsid: number; hex: string }[] = [];
    const proto = IBMiDatabase.prototype as unknown as Record<string, (...a: unknown[]) => Buffer>;
    const originalEncode = proto._encodeOneParam;
    const spy = jest.spyOn(proto, '_encodeOneParam').mockImplementation(function (this: unknown, val: unknown, desc: unknown) {
      const out = originalEncode.call(this, val, desc);
      const d = desc as { sqlType: number; length: number; ccsid: number };
      sent.push({ sqlType: d.sqlType, length: d.length, ccsid: d.ccsid, hex: out.toString('hex').toUpperCase() });
      return out;
    });
    let insertError = '';
    try {
      await db.execute(
        `INSERT INTO ${TABLE} (ID, ${COLUMNS.map(c => c.name).join(', ')}) VALUES (2, ${COLUMNS.map(() => '?').join(', ')})`,
        COLUMNS.map(c => values[c.name])
      );
    } catch (err) {
      insertError = (err as Error).message;
    } finally {
      spy.mockRestore();
    }

    const lines: string[] = ['WRITING WITH PARAMETERS', `INSERT error: ${insertError || 'none'}`, ''];
    const hexCols = COLUMNS.map(c => `HEX(${c.name}) AS H_${c.name}`).join(', ');
    const stored = insertError ? [] : (await db.query(`SELECT ID, ${hexCols} FROM ${TABLE} ORDER BY ID`)).rows;
    const back = insertError ? undefined : (await db.query(`SELECT ${COLUMNS.map(c => c.name).join(', ')} FROM ${TABLE} WHERE ID = 2`)).rows[0];
    COLUMNS.forEach((c, i) => {
      const p = sent[i];   // ID is a literal: the parameters are only the columns
      lines.push(`${c.name}  (${c.ddl})`);
      lines.push(`  parameter descriptor: ${p ? `sqlType ${p.sqlType}, length ${p.length}, ccsid ${p.ccsid}` : 'missing'}`);
      lines.push(`  sent:             ${p ? p.hex : '-'}`);
      for (const r of stored) lines.push(`  stored ID ${r.ID}: ${String(r[`H_${c.name}`]).trim()}`);
      const v = back?.[c.name];
      const expectedValue = values[c.name];
      const ok = Buffer.isBuffer(expectedValue) ? Buffer.isBuffer(v) || v === 'B7BC' : v === expectedValue;
      lines.push(`  read back: ${Buffer.isBuffer(v) ? 'Buffer ' + v.toString('hex') : JSON.stringify(v)}  ${ok ? 'OK' : 'DIFFERENT from ' + JSON.stringify(Buffer.isBuffer(expectedValue) ? expectedValue.toString('hex') : expectedValue)}`);
    });
    console.log(lines.join('\n'));

    expect(sent.length).toBeGreaterThan(0);
  });
});
