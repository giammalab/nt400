/**
 * RPG ILE objects of the battery, created by the globalSetup in the test
 * library ONLY if the compiler is there (CRTRPGMOD, 5770-WDS), and deleted
 * at the end of the run. Without the compiler the RPG tests are skipped.
 *
 *   NT4SRCR    source file, member NT4TSTSRV: tests/ibmi/nt4tstsrv.rpgle
 *              written with SQL, line by line (as the DDS sources)
 *   NT4TSTSRV  module and service program (EXPORT(*ALL), ACTGRP(*CALLER)),
 *              called with QZRUCLSP by service-program-srvpgm.test.ts
 *   NT4DTA     data area read by NT4RDDTA through the library list
 *   NT4PECHO   external stored procedure (LANGUAGE RPGLE, PARAMETER STYLE
 *              GENERAL) on the procedure NT4ECHO of the service program
 *   NT4SRCC    source file, member NT4CUST: tests/ibmi/nt4cust.rpgle
 *   NT4CUST    program (CRTBNDRPG) that reads the DDS files NT4DDSF /
 *              NT4DDSL with native I/O through the library list, called
 *              with Program Call by user-program.test.ts
 *
 * CRTBNDRPG reads the description of the DDS files from the library list
 * of the compiling job: the test library is added only for the compilation
 * (ADDLIBLE / RMVLIBLE in the commands job of the preparation).
 */

import * as fs from 'fs';
import * as path from 'path';
import { insertSourceSQL } from './dds-file';

export const RPG_SRC_FILE  = 'NT4SRCR';
export const RPG_SRVPGM    = 'NT4TSTSRV';   // also name of the module and of the source member
export const RPG_DTAARA    = 'NT4DTA';
export const RPG_DTAARA_VALUE = 'NT400 DTAARA OK';
export const RPG_PROC_ECHO = 'NT4PECHO';
export const RPG_CUST_SRC_FILE = 'NT4SRCC';
export const RPG_CUST_PGM      = 'NT4CUST';   // also name of the source member

/** Data length of a line of the source file: RCDLEN 112 - 12 (SRCSEQ, SRCDAT). */
export const RPG_SRC_DATA_LENGTH = 100;

export const RPG_SOURCE_PATH      = path.join(__dirname, '..', '..', 'ibmi', 'nt4tstsrv.rpgle');
export const RPG_CUST_SOURCE_PATH = path.join(__dirname, '..', '..', 'ibmi', 'nt4cust.rpgle');

/** Lines of an RPG source (printable ASCII only, within RPG_SRC_DATA_LENGTH). */
export function rpgSourceLines(source = fs.readFileSync(RPG_SOURCE_PATH, 'utf8'), name = 'nt4tstsrv.rpgle'): string[] {
  const lines = source.replace(/\r?\n$/, '').split(/\r?\n/);
  lines.forEach((l, i) => {
    if (/[^\x20-\x7e]/.test(l)) throw new Error(`${name} line ${i + 1}: printable ASCII only (no character that varies between CCSIDs)`);
    if (l.length > RPG_SRC_DATA_LENGTH) throw new Error(`${name} line ${i + 1}: over ${RPG_SRC_DATA_LENGTH} characters`);
  });
  return lines;
}

/** Lines of the source of NT4CUST. */
export function custSourceLines(): string[] {
  return rpgSourceLines(fs.readFileSync(RPG_CUST_SOURCE_PATH, 'utf8'), 'nt4cust.rpgle');
}

/** External stored procedure on the procedure NT4ECHO (name, amount doubled, greeting). */
export function createRpgProcedureSQL(lib: string): string {
  return `CREATE OR REPLACE PROCEDURE ${lib}.${RPG_PROC_ECHO} (` +
    'IN NAME CHAR(10), INOUT AMOUNT DECIMAL(9, 2), OUT GREETING CHAR(30)) ' +
    'LANGUAGE RPGLE PARAMETER STYLE GENERAL PROGRAM TYPE SUB NOT DETERMINISTIC NO SQL ' +
    `EXTERNAL NAME '${lib}/${RPG_SRVPGM}(NT4ECHO)'`;
}

/** Step of the preparation; `optional`: a command whose failure does not stop the preparation. */
export interface SetupStep { cl?: string; sql?: string; created?: string; listing?: string; optional?: boolean }

/** CL commands and SQL statements of the preparation, in order. */
export function rpgSetupSteps(lib: string, lines = rpgSourceLines(), custLines = custSourceLines()): SetupStep[] {
  return [
    { cl: `CRTSRCPF FILE(${lib}/${RPG_SRC_FILE}) RCDLEN(112) MBR(${RPG_SRVPGM}) TEXT('nt400: test battery, RPG source')`, created: `*FILE ${RPG_SRC_FILE}` },
    { sql: insertSourceSQL(lib, RPG_SRC_FILE, lines) },
    { cl: `CRTRPGMOD MODULE(${lib}/${RPG_SRVPGM}) SRCFILE(${lib}/${RPG_SRC_FILE}) SRCMBR(${RPG_SRVPGM})`, created: `*MODULE ${RPG_SRVPGM}`, listing: RPG_SRVPGM },
    { cl: `CRTSRVPGM SRVPGM(${lib}/${RPG_SRVPGM}) MODULE(${lib}/${RPG_SRVPGM}) EXPORT(*ALL) ACTGRP(*CALLER)`, created: `*SRVPGM ${RPG_SRVPGM}` },
    { cl: `CRTDTAARA DTAARA(${lib}/${RPG_DTAARA}) TYPE(*CHAR) LEN(50) VALUE('${RPG_DTAARA_VALUE}')`, created: `*DTAARA ${RPG_DTAARA}` },
    { sql: createRpgProcedureSQL(lib), created: `*PROC ${RPG_PROC_ECHO}` },
    { cl: `CRTSRCPF FILE(${lib}/${RPG_CUST_SRC_FILE}) RCDLEN(112) MBR(${RPG_CUST_PGM}) TEXT('nt400: test battery, RPG source')`, created: `*FILE ${RPG_CUST_SRC_FILE}` },
    { sql: insertSourceSQL(lib, RPG_CUST_SRC_FILE, custLines) },
    { cl: `ADDLIBLE LIB(${lib})`, optional: true },   // CPF2103 if it is already there: fine
    { cl: `CRTBNDRPG PGM(${lib}/${RPG_CUST_PGM}) SRCFILE(${lib}/${RPG_CUST_SRC_FILE}) SRCMBR(${RPG_CUST_PGM})`, created: `*PGM ${RPG_CUST_PGM}`, listing: RPG_CUST_PGM },
    { cl: `RMVLIBLE LIB(${lib})`, optional: true },
  ];
}

/** Leftovers of an interrupted run, to be deleted first. */
export function rpgLeftoverCommands(lib: string): string[] {
  return [
    `DLTSRVPGM SRVPGM(${lib}/${RPG_SRVPGM})`,
    `DLTMOD MODULE(${lib}/${RPG_SRVPGM})`,
    `DLTF FILE(${lib}/${RPG_SRC_FILE})`,
    `DLTDTAARA DTAARA(${lib}/${RPG_DTAARA})`,
    `DLTPGM PGM(${lib}/${RPG_CUST_PGM})`,
    `DLTF FILE(${lib}/${RPG_CUST_SRC_FILE})`,
  ];
}
