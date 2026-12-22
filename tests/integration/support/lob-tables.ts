/**
 * LOB tables of the battery, created by the globalSetup in the test
 * library and deleted at the end of the run. One per suite, as the
 * transaction tables: the suites run in parallel.
 *
 *   NT4LOB   reading (lob-read.test.ts): three fixed rows written by the
 *            globalSetup, with values computed by lobRows()
 *              1  small CLOB and BLOB
 *              2  CLOB and BLOB of 70000 characters / bytes (more than
 *                 fits in a 2-byte length), text with national
 *                 characters, BLOB with all the 256 byte values
 *              3  NULL CLOB and BLOB
 *   NT4LOBW  writing (lob-write.test.ts): empty, identity ID
 *
 * The rows of NT4LOB are written with execute() and real parameters
 * (LOB_WRITE, covered by lob-write.test.ts). The characters of the text
 * exist in all the European EBCDIC CCSIDs of the registry (the CLOB takes
 * the CCSID of the job that creates the table).
 */

export const LOB_TABLE       = 'NT4LOB';    // lob-read.test.ts
export const LOB_WRITE_TABLE = 'NT4LOBW';   // lob-write.test.ts

export const LOB_SMALL_ID = 1;
export const LOB_LARGE_ID = 2;
export const LOB_NULL_ID  = 3;

/** Length of the large CLOB and BLOB: over 65535. */
export const LOB_LARGE_LENGTH = 70_000;

export function createLobTablesSQL(lib: string): Array<{ name: string; sql: string }> {
  return [
    {
      name: LOB_TABLE,
      sql: `CREATE OR REPLACE TABLE ${lib}.${LOB_TABLE} (` +
        'ID INTEGER NOT NULL PRIMARY KEY, NOTE CLOB(1M), DOC BLOB(1M))',
    },
    {
      name: LOB_WRITE_TABLE,
      sql: `CREATE OR REPLACE TABLE ${lib}.${LOB_WRITE_TABLE} (` +
        'ID INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY, NOTE CLOB(1M), DOC BLOB(1M))',
    },
  ];
}

export interface LobRow {
  ID:   number;
  NOTE: string | null;
  DOC:  Buffer | null;
}

/** Text of the large CLOB: numbered lines with national characters, cut to the length. */
export function largeLobText(length = LOB_LARGE_LENGTH): string {
  let s = '';
  for (let i = 1; s.length < length; i++) {
    s += `Line ${String(i).padStart(5, '0')}: città, perché è già più su; àèéìòù @#§£ [ok]\n`;
  }
  return s.slice(0, length);
}

/** Large BLOB: byte[i] = i % 256 (all the values, repeated). */
export function largeLobBytes(length = LOB_LARGE_LENGTH): Buffer {
  const b = Buffer.alloc(length);
  for (let i = 0; i < length; i++) b[i] = i % 256;
  return b;
}

/** The three rows of NT4LOB: values written by the globalSetup and expected by lob-read.test.ts. */
export function lobRows(): LobRow[] {
  return [
    { ID: LOB_SMALL_ID, NOTE: 'Short test note.', DOC: Buffer.from('DOC0001', 'ascii') },
    { ID: LOB_LARGE_ID, NOTE: largeLobText(),         DOC: largeLobBytes() },
    { ID: LOB_NULL_ID,  NOTE: null,                   DOC: null },
  ];
}

export function insertLobRowSQL(lib: string): string {
  return `INSERT INTO ${lib}.${LOB_TABLE} (ID, NOTE, DOC) VALUES (?, ?, ?)`;
}
