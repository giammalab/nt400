/**
 * Generator of the single-byte conversion tables (EBCDIC → Unicode).
 *
 * The tables are NOT copied from other libraries: the IBM i system computes
 * them. For each CCSID the server receives the 256 bytes 0x00-0xFF tagged
 * with that CCSID and converts them to UTF-16 (CCSID 1200); then it converts
 * the result back to the original CCSID, to check the round trip.
 *
 * Usage (credentials ONLY from the environment variables IBM_HOST / IBM_USER /
 * IBM_PASSWORD):
 *   npm run gen:ccsid                         default CCSIDs, check only
 *   npm run gen:ccsid -- --write              and writes the table files
 *   npm run gen:ccsid -- 37 280 1144          only the given CCSIDs
 *   npm run gen:ccsid -- --out <folder>       target folder
 *                                             (default src/ccsid/tables/sbcs)
 *
 * For each CCSID it prints: SQL strategy used, bytes without a mapping
 * (converted to the substitution character U+001A), bytes that do not come
 * back unchanged in the round trip, differences from the tables already in
 * the registry (src/ccsid) for 37, 280, 1144: a check that the server still
 * gives the same tables.
 */

import * as fs from 'fs';
import * as path from 'path';
import { signonConnect } from '../src/connection/socket';
import { IBMiDatabase } from '../src/database/db-connection';
import { EbcdicConverter } from '../src/signon/ebcdic';

/** US + European, with and without the euro. */
const DEFAULT_CCSIDS = [
  37, 273, 277, 278, 280, 284, 285, 297, 500, 871,
  1140, 1141, 1142, 1143, 1144, 1145, 1146, 1147, 1148, 1149,
];

/** Comparison with the tables of the registry. */
const EXISTING_CCSIDS = new Set([37, 280, 1144]);

const ALL_BYTES_HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'))
  .join('').toUpperCase();

/**
 * Ways of telling the server "these bytes are in CCSID n, do not convert
 * them". The first is tried; if the server rejects it, the next one.
 */
const STRATEGIES: { name: string; tag: (ccsid: number) => string }[] = [
  {
    // FOR BIT DATA (CCSID 65535) → CCSID n: no conversion, tagging only.
    name: 'CAST via FOR BIT DATA',
    tag:  (n) => `CAST(CAST(X'${ALL_BYTES_HEX}' AS VARCHAR(256) FOR BIT DATA) AS VARCHAR(256) CCSID ${n})`,
  },
  {
    // INTERPRET: reinterprets the bytes as the given type (not on all releases).
    name: 'INTERPRET',
    tag:  (n) => `INTERPRET(BX'${ALL_BYTES_HEX}' AS VARCHAR(256) CCSID ${n})`,
  },
];

function buildSql(tagged: string, ccsid: number): string {
  // U = the 256 characters in UTF-16; B = U converted back to the original CCSID.
  return `WITH T(U) AS (SELECT CAST(${tagged} AS VARGRAPHIC(512) CCSID 1200) FROM SYSIBM.SYSDUMMY1) ` +
         `SELECT HEX(U) AS U, ` +
         `HEX(CAST(CAST(U AS VARCHAR(512) CCSID ${ccsid}) AS VARCHAR(512) FOR BIT DATA)) AS B FROM T`;
}

interface Generated {
  ccsid:     number;
  strategy:  string;
  table:     string;      // 256 characters, index = EBCDIC byte
  unmapped:  number[];    // bytes converted to U+001A (except 0x3F, which IS the EBCDIC SUB)
  notRound:  number[];    // bytes that do not come back unchanged in the round trip
}

function hexToUtf16(hex: string): string {
  const buf = Buffer.from(hex, 'hex');
  let s = '';
  for (let i = 0; i + 1 < buf.length; i += 2) s += String.fromCharCode(buf.readUInt16BE(i));
  return s;
}

async function generate(db: IBMiDatabase, ccsid: number): Promise<Generated> {
  const errors: string[] = [];
  for (const strategy of STRATEGIES) {
    let row: Record<string, unknown>;
    try {
      const res = await db.query(buildSql(strategy.tag(ccsid), ccsid));
      row = res.rows[0];
    } catch (err) {
      errors.push(`${strategy.name}: ${(err as Error).message}`);
      continue;
    }
    const u = String(row.U ?? '').trim();
    const b = String(row.B ?? '').trim();
    const table = hexToUtf16(u);
    if (table.length !== 256) {
      errors.push(`${strategy.name}: ${table.length} characters instead of 256 (U=${u.slice(0, 64)}...)`);
      continue;
    }
    const back = Buffer.from(b, 'hex');
    const unmapped: number[] = [];
    const notRound: number[] = [];
    for (let i = 0; i < 256; i++) {
      if (table.charCodeAt(i) === 0x1a && i !== 0x3f) unmapped.push(i);
      if (back.length !== 256 || back[i] !== i) notRound.push(i);
    }
    return { ccsid, strategy: strategy.name, table, unmapped, notRound };
  }
  throw new Error(`CCSID ${ccsid}: no strategy worked\n  ` + errors.join('\n  '));
}

/** Differences from the table of the registry. */
function compareExisting(gen: Generated): string[] {
  const diffs: string[] = [];
  const all = Buffer.from(ALL_BYTES_HEX, 'hex');
  const existing = EbcdicConverter.ebcdicToString(all, false, gen.ccsid);
  for (let i = 0; i < 256; i++) {
    if (existing[i] !== gen.table[i]) diffs.push(`0x${hex2(i)}: attuale ${u4(existing, i)}, server ${u4(gen.table, i)}`);
  }
  return diffs;
}

const hex2 = (n: number): string => n.toString(16).padStart(2, '0').toUpperCase();
const u4 = (s: string, i: number): string => 'U+' + s.charCodeAt(i).toString(16).padStart(4, '0').toUpperCase();

function renderTable(gen: Generated, date: string): string {
  const lines: string[] = [];
  for (let r = 0; r < 16; r++) {
    let line = '';
    for (let c = 0; c < 16; c++) {
      line += '\\u' + gen.table.charCodeAt(r * 16 + c).toString(16).padStart(4, '0').toUpperCase();
    }
    lines.push(`  '${line}'`);
  }
  const notes: string[] = [];
  if (gen.unmapped.length) notes.push(` * Bytes without a mapping (U+001A): ${gen.unmapped.map(hex2).join(' ')}`);
  if (gen.notRound.length) notes.push(` * Bytes that do not come back unchanged in the round trip: ${gen.notRound.map(hex2).join(' ')}`);
  return [
    '/**',
    ` * CCSID ${gen.ccsid} → Unicode (index = EBCDIC byte).`,
    ' *',
    ` * Generated by scripts/gen-ccsid-tables.ts on ${date}: conversion`,
    ` * computed by the IBM i system (${gen.strategy}). Do not edit by hand.`,
    ...notes,
    ' */',
    `export const CCSID = ${gen.ccsid};`,
    '',
    'export const TO_UNICODE =',
    lines.join(' +\r\n') + ';',
    '',
  ].join('\r\n');
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const write = args.includes('--write');
  const outIdx = args.indexOf('--out');
  const outDir = outIdx >= 0 ? args[outIdx + 1] : path.join('src', 'ccsid', 'tables', 'sbcs');
  const ccsids = args
    .filter((a, i) => /^\d+$/.test(a) && !(outIdx >= 0 && i === outIdx + 1))
    .map(Number);
  const list = ccsids.length ? ccsids : DEFAULT_CCSIDS;

  const host = process.env.IBM_HOST;
  const user = process.env.IBM_USER;
  const password = process.env.IBM_PASSWORD;
  if (!host || !user || !password) {
    console.error('The environment variables IBM_HOST, IBM_USER, IBM_PASSWORD are required.');
    process.exit(2);
  }

  const signon = await signonConnect({ host, user, password });
  const db = await IBMiDatabase.open({
    host, user,
    profileToken: signon.profileToken,
    serverCCSID:  signon.signonInfo.serverCCSID,
  });
  console.log(`Server CCSID: ${signon.signonInfo.serverCCSID}`);

  const date = new Date().toISOString().slice(0, 10);
  let failures = 0;
  try {
    for (const ccsid of list) {
      let gen: Generated;
      try {
        gen = await generate(db, ccsid);
      } catch (err) {
        failures++;
        console.log(`\n✗ ${(err as Error).message}`);
        continue;
      }
      console.log(`\n✓ CCSID ${ccsid} (${gen.strategy})`);
      console.log(`  without a mapping: ${gen.unmapped.length ? gen.unmapped.map(hex2).join(' ') : 'none'}`);
      console.log(`  round trip different: ${gen.notRound.length ? gen.notRound.map(hex2).join(' ') : 'none'}`);
      if (EXISTING_CCSIDS.has(ccsid)) {
        const diffs = compareExisting(gen);
        console.log(`  comparison with the current table: ${diffs.length ? diffs.length + ' differences' : 'identical'}`);
        for (const d of diffs) console.log(`    ${d}`);
      }
      if (write) {
        fs.mkdirSync(outDir, { recursive: true });
        const file = path.join(outDir, `${ccsid}.ts`);
        fs.writeFileSync(file, renderTable(gen, date));
        console.log(`  written ${file}`);
      }
    }
  } finally {
    db.close();
  }
  if (failures) process.exitCode = 1;
}

main().then(() => process.exit()).catch((err) => {
  console.error(err);
  process.exit(1);
});
