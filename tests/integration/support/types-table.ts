/**
 * Types table of the battery: NT4TIPI in the test library, created and
 * filled by the globalSetup, deleted at the end of the run.
 *
 * Each row is a function of its ID (1..TYPES_ROWS): the inserted values
 * (typesRowLiteral) and those expected when reading (expectedTypesRow) come
 * from the same function, so the tests compare exact values. There are
 * enough rows to cross many blocks (blockFactor 100) and the jumps of the
 * scrollable cursors.
 *
 * Values chosen to be represented exactly: DOUBLE and REAL multiples of
 * 1/4, DECIMAL and NUMERIC integers divided by 10^scale, negatives
 * included (signed packed and zoned), a NULL column on alternate rows.
 * DATE/TIME/TIMESTAMP expected in ISO format: read them with a connection
 * opened with dateFormat 'iso' and timeFormat 'iso'.
 *
 * No number with a decimal point in the SQL literals, as a precaution: in
 * a job with the comma as decimal separator the point would not be valid
 * (not verified). Decimals are written as integers divided by a power of
 * 10, DOUBLE/REAL as integers divided by 4: exact results in every job.
 * The 250-row INSERTs exceed 65535 bytes: they also test a long SQL text.
 */

export const TYPES_TABLE = 'NT4TIPI';
export const TYPES_ROWS  = 2000;

/** Columns in table order. */
export const TYPES_COLUMNS = [
  'ID', 'C_CHAR', 'C_VARCHAR', 'C_DEC', 'C_NUM', 'C_SMALL', 'C_INT', 'C_BIG',
  'C_DOUBLE', 'C_REAL', 'C_DATE', 'C_TIME', 'C_TS', 'C_NULL',
] as const;

export function createTypesTableSQL(lib: string): string {
  return `CREATE OR REPLACE TABLE ${lib}.${TYPES_TABLE} (` +
    'ID INTEGER NOT NULL PRIMARY KEY, ' +
    'C_CHAR CHAR(10) NOT NULL, ' +
    'C_VARCHAR VARCHAR(40) NOT NULL, ' +
    'C_DEC DECIMAL(11, 2) NOT NULL, ' +      // packed
    'C_NUM NUMERIC(9, 3) NOT NULL, ' +       // zoned
    'C_SMALL SMALLINT NOT NULL, ' +
    'C_INT INTEGER NOT NULL, ' +
    'C_BIG BIGINT NOT NULL, ' +
    'C_DOUBLE DOUBLE NOT NULL, ' +
    'C_REAL REAL NOT NULL, ' +
    'C_DATE DATE NOT NULL, ' +
    'C_TIME TIME NOT NULL, ' +
    'C_TS TIMESTAMP NOT NULL, ' +
    'C_NULL VARCHAR(10))';
}

const pad = (v: number, n: number) => String(v).padStart(n, '0');

/** DECIMAL(11,2): integer in hundredths, negative on the rows that are multiples of 3. */
function decCents(n: number): number {
  const k = (n * 7919 * 1013) % 99999999999;
  return n % 3 === 0 ? -k : k;
}

/** NUMERIC(9,3): integer in thousandths, negative on the rows with n % 4 = 1. */
function numMillis(n: number): number {
  const k = (n * 104729) % 999999999;
  return n % 4 === 1 ? -k : k;
}

/** Integer divided by 10^scale as an SQL expression, without a decimal point. */
function scaled(intValue: number, scale: number): string {
  return `CAST(${intValue} AS DECIMAL(15, 0)) / ${10 ** scale}`;
}

function dateOf(n: number): { date: string; time: string; ts: string } {
  const d = new Date(Date.UTC(2000, 0, 1) + n * 86_400_000);
  const date = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1, 2)}-${pad(d.getUTCDate(), 2)}`;
  const secs = (n * 17) % 86_400;
  const time = `${pad(Math.floor(secs / 3600), 2)}.${pad(Math.floor(secs / 60) % 60, 2)}.${pad(secs % 60, 2)}`;
  const ts   = `${date}-${time}.${pad((n * 123457) % 1_000_000, 6)}`;
  return { date, time, ts };
}

export interface TypesRow {
  ID: number; C_CHAR: string; C_VARCHAR: string; C_DEC: number; C_NUM: number;
  C_SMALL: number; C_INT: number; C_BIG: bigint; C_DOUBLE: number; C_REAL: number;
  C_DATE: string; C_TIME: string; C_TS: string; C_NULL: string | null;
}

/** Row expected when reading (dates and times in ISO format). */
export function expectedTypesRow(n: number): TypesRow {
  const { date, time, ts } = dateOf(n);
  return {
    ID:        n,
    C_CHAR:    `R${pad(n, 5)}`,
    C_VARCHAR: `Row ${n}-` + 'x'.repeat(n % 27) + ' '.repeat(n % 3),   // trailing spaces: data, they must come back intact
    C_DEC:     decCents(n) / 100,
    C_NUM:     numMillis(n) / 1000,
    C_SMALL:   ((n * 37) % 65536) - 32768,
    C_INT:     n * 1_000_003 - 1_000_000_000,
    C_BIG:     BigInt(n) * 1_000_000_000_007n - 1_000_000_000_000_000n,
    C_DOUBLE:  n * 0.25 - 250,
    C_REAL:    n / 4,
    C_DATE:    date,
    C_TIME:    time,
    C_TS:      ts,
    C_NULL:    n % 2 === 0 ? `P${n}` : null,
  };
}

/** Row n as an SQL VALUES list. */
export function typesRowLiteral(n: number): string {
  const r = expectedTypesRow(n);
  return '(' + [
    r.ID,
    `'${r.C_CHAR}'`,
    `'${r.C_VARCHAR}'`,
    scaled(decCents(n), 2),
    scaled(numMillis(n), 3),
    r.C_SMALL,
    r.C_INT,
    r.C_BIG.toString(),
    `CAST(${n - 1000} AS DOUBLE) / 4`,     // = n * 0.25 - 250
    `CAST(${n} AS DOUBLE) / 4`,
    `DATE('${r.C_DATE}')`,
    `TIME('${r.C_TIME}')`,
    `TIMESTAMP('${r.C_TS}')`,
    r.C_NULL === null ? 'NULL' : `'${r.C_NULL}'`,
  ].join(', ') + ')';
}

/** INSERT in blocks of rows (statements of reasonable size). */
export function insertTypesRowsSQL(lib: string, batch = 250): string[] {
  const out: string[] = [];
  for (let first = 1; first <= TYPES_ROWS; first += batch) {
    const rows: string[] = [];
    for (let n = first; n < first + batch && n <= TYPES_ROWS; n++) rows.push(typesRowLiteral(n));
    out.push(`INSERT INTO ${lib}.${TYPES_TABLE} VALUES ${rows.join(', ')}`);
  }
  return out;
}

/** First differences between rows read and expected (empty = all equal). */
export function typesRowDifferences(rows: Record<string, unknown>[], ids: number[]): string[] {
  const out: string[] = [];
  if (rows.length !== ids.length) out.push(`rows: ${rows.length} instead of ${ids.length}`);
  for (let i = 0; i < Math.min(rows.length, ids.length) && out.length < 10; i++) {
    const exp = expectedTypesRow(ids[i]) as unknown as Record<string, unknown>;
    for (const c of TYPES_COLUMNS) {
      if (rows[i][c] !== exp[c]) {
        out.push(`ID ${ids[i]} ${c}: read ${String(rows[i][c])}, expected ${String(exp[c])}`);
      }
    }
  }
  return out;
}
