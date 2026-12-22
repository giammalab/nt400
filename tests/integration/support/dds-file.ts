/**
 * Physical and logical file from DDS of the battery, created by the
 * globalSetup in the test library and deleted at the end of the run.
 *
 *   NT4SRCP   source file, member NT4DDSF (DDS of the physical file)
 *   NT4SRCL   source file, member NT4DDSL (DDS of the logical file)
 *   NT4DDSF   physical file with the same layout as NT4TIPI (same names,
 *             same types: A, A VARLEN, P, S, B, F, L, T, Z, ALWNULL),
 *             unique key ID; filled with INSERT ... SELECT from NT4TIPI
 *   NT4DDSL   logical file on NT4DDSF, key C_CHAR, select C_SMALL > 0
 *
 * Two source files with one member each because the source lines are
 * written with SQL (INSERT into the source file), which works on the first
 * member. CRTPF / CRTLF run in the commands job, the SQL in the database
 * job: QTEMP is not shared, so the sources live in the test library.
 *
 * The expected values are those of the types table (expectedTypesRow).
 */

import { TYPES_TABLE } from './types-table';

export const DDS_SRC_PF  = 'NT4SRCP';
export const DDS_SRC_LF  = 'NT4SRCL';
export const DDS_PF      = 'NT4DDSF';
export const DDS_LF      = 'NT4DDSL';
export const DDS_FORMAT  = 'NT4DDSR';

/** Select condition of the logical file, to compute the expected rows. */
export const ddsLogicalSelects = (row: { C_SMALL: number }) => row.C_SMALL > 0;

export interface DdsSpec {
  /** Column 17: R format, K key, S select, blank field or file level. */
  kind?:     'R' | 'K' | 'S' | '';
  name?:     string;           // columns 19-28
  length?:   number;           // columns 30-34, right-aligned
  type?:     string;           // column 35
  decimals?: number;           // columns 36-37, right-aligned
  keywords?: string;           // columns 45-80
}

/** A line of DDS specifications (form type A in column 6), 80 characters. */
export function ddsLine(spec: DdsSpec): string {
  const line = Array<string>(80).fill(' ');
  const put = (col: number, text: string) => {
    for (let i = 0; i < text.length; i++) line[col - 1 + i] = text[i];
  };
  put(6, 'A');
  if (spec.kind) put(17, spec.kind);
  if (spec.name) {
    if (spec.name.length > 10) throw new Error(`DDS name over 10 characters: ${spec.name}`);
    put(19, spec.name);
  }
  if (spec.length !== undefined) put(30, String(spec.length).padStart(5, ' '));
  if (spec.type) put(35, spec.type);
  if (spec.decimals !== undefined) put(36, String(spec.decimals).padStart(2, ' '));
  if (spec.keywords) {
    if (spec.keywords.length > 36) throw new Error(`DDS keywords past column 80: ${spec.keywords}`);
    put(45, spec.keywords);
  }
  return line.join('');
}

/** DDS of the physical file: same layout as NT4TIPI (support/types-table.ts). */
export function physicalDDS(): string[] {
  return [
    ddsLine({ keywords: 'UNIQUE' }),
    ddsLine({ kind: 'R', name: DDS_FORMAT, keywords: `TEXT('nt400: battery, PF from DDS')` }),
    ddsLine({ name: 'ID',        length: 9,  type: 'B', decimals: 0 }),               // INTEGER
    ddsLine({ name: 'C_CHAR',    length: 10, type: 'A' }),                            // CHAR(10)
    ddsLine({ name: 'C_VARCHAR', length: 40, type: 'A', keywords: 'VARLEN' }),        // VARCHAR(40)
    ddsLine({ name: 'C_DEC',     length: 11, type: 'P', decimals: 2 }),               // DECIMAL(11, 2)
    ddsLine({ name: 'C_NUM',     length: 9,  type: 'S', decimals: 3 }),               // NUMERIC(9, 3)
    ddsLine({ name: 'C_SMALL',   length: 4,  type: 'B', decimals: 0 }),               // SMALLINT
    ddsLine({ name: 'C_INT',     length: 9,  type: 'B', decimals: 0 }),               // INTEGER
    ddsLine({ name: 'C_BIG',     length: 18, type: 'B', decimals: 0 }),               // BIGINT
    ddsLine({ name: 'C_DOUBLE',  length: 17, type: 'F', decimals: 2, keywords: 'FLTPCN(*DOUBLE)' }), // DOUBLE
    ddsLine({ name: 'C_REAL',    length: 9,  type: 'F', decimals: 2 }),               // REAL
    ddsLine({ name: 'C_DATE',                type: 'L', keywords: 'DATFMT(*ISO)' }),  // DATE
    ddsLine({ name: 'C_TIME',                type: 'T', keywords: 'TIMFMT(*ISO)' }),  // TIME
    ddsLine({ name: 'C_TS',                  type: 'Z' }),                            // TIMESTAMP
    ddsLine({ name: 'C_NULL',    length: 10, type: 'A', keywords: 'VARLEN ALWNULL' }),// VARCHAR(10), NULL allowed
    ddsLine({ kind: 'K', name: 'ID' }),
  ];
}

/**
 * DDS of the logical file: same format as the physical one, key C_CHAR,
 * only C_SMALL > 0. PFILE qualified with the library: without it, CRTLF
 * looks for the physical file in the library list of the job (CPD7902).
 */
export function logicalDDS(lib: string): string[] {
  return [
    ddsLine({ kind: 'R', name: DDS_FORMAT, keywords: `PFILE(${lib}/${DDS_PF})` }),
    ddsLine({ kind: 'K', name: 'C_CHAR' }),
    ddsLine({ kind: 'S', name: 'C_SMALL', keywords: 'COMP(GT 0)' }),
  ];
}

/** INSERT of the lines of a source member (SRCSEQ, SRCDAT, SRCDTA). */
export function insertSourceSQL(lib: string, srcFile: string, lines: string[]): string {
  const values = lines.map((l, i) => `(${i + 1}, 0, '${l.replace(/'/g, "''")}')`);
  return `INSERT INTO ${lib}.${srcFile} (SRCSEQ, SRCDAT, SRCDTA) VALUES ${values.join(', ')}`;
}

/** CL commands and SQL statements of the preparation, in order. */
export function ddsSetupSteps(lib: string): Array<{ cl?: string; sql?: string; created?: string; listing?: string }> {
  return [
    { cl: `CRTSRCPF FILE(${lib}/${DDS_SRC_PF}) RCDLEN(92) MBR(${DDS_PF}) TEXT('nt400: test battery, DDS source')`, created: `*FILE ${DDS_SRC_PF}` },
    { cl: `CRTSRCPF FILE(${lib}/${DDS_SRC_LF}) RCDLEN(92) MBR(${DDS_LF}) TEXT('nt400: test battery, DDS source')`, created: `*FILE ${DDS_SRC_LF}` },
    { sql: insertSourceSQL(lib, DDS_SRC_PF, physicalDDS()) },
    { sql: insertSourceSQL(lib, DDS_SRC_LF, logicalDDS(lib)) },
    { cl: `CRTPF FILE(${lib}/${DDS_PF}) SRCFILE(${lib}/${DDS_SRC_PF}) SRCMBR(${DDS_PF})`, created: `*FILE ${DDS_PF}`, listing: DDS_PF },
    { sql: `INSERT INTO ${lib}.${DDS_PF} SELECT * FROM ${lib}.${TYPES_TABLE}` },
    { cl: `CRTLF FILE(${lib}/${DDS_LF}) SRCFILE(${lib}/${DDS_SRC_LF}) SRCMBR(${DDS_LF})`, created: `*FILE ${DDS_LF}`, listing: DDS_LF },
  ];
}

/** DDS objects an interrupted run would leave behind (logical before physical). */
export const DDS_LEFTOVERS = [DDS_LF, DDS_PF, DDS_SRC_LF, DDS_SRC_PF];
