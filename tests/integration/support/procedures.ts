/**
 * SQL procedures of the battery: created by the globalSetup in the test
 * library, removed at the end of the run with DROP PROCEDURE. They read
 * the types table NT4TIPI (support/types-table.ts), so the expected
 * values come from expectedTypesRow.
 *
 *   NT4PROW  1 IN + 8 OUT of different types: row P_ID of NT4TIPI
 *   NT4PIO   3 INOUT: integer doubled, text with '!' at the end, decimal + 1
 *   NT4PRS   2 IN + result set: rows of NT4TIPI with ID between P_FROM and P_TO
 *   NT4PRSO  2 IN + 1 OUT + result set: as NT4PRS, plus the count in OUT
 *   NT4PERR  1 IN: with P_CODE > 0 it ends with SIGNAL SQLSTATE '75001'
 *
 * SQL procedures do not require licensed products (unlike RPG).
 *
 * All are created with SET OPTION DATFMT = *ISO, TIMFMT = *ISO: without
 * it they take the format of the job that creates them (e.g. *DMY, 2-digit
 * year 1940-2039), and when called from an ISO connection they reject the
 * initial value of the OUT DATE parameters (0000-01-00, the same as JT400)
 * with SQL0180 / 22007. JT400 fails in the same way on a *DMY procedure
 * called from an ISO connection.
 */

import { TYPES_TABLE } from './types-table';

export const PROC_ROW        = 'NT4PROW';
export const PROC_INOUT      = 'NT4PIO';
export const PROC_RS         = 'NT4PRS';
export const PROC_RS_OUT     = 'NT4PRSO';
export const PROC_ERROR      = 'NT4PERR';

export const PROC_ERROR_STATE = '75001';
export const PROC_ERROR_TEXT  = 'nt400: test error from NT4PERR';

/** Common compile options: ISO date and time formats (see above). */
export const SQL_OPTIONS = 'SET OPTION DATFMT = *ISO, TIMFMT = *ISO ';

/** CREATE OR REPLACE PROCEDURE statements, in creation order. */
export function createProceduresSQL(lib: string): Array<{ name: string; sql: string }> {
  const types = `${lib}.${TYPES_TABLE}`;
  return [
    {
      name: PROC_ROW,
      sql: `CREATE OR REPLACE PROCEDURE ${lib}.${PROC_ROW} (` +
        'IN P_ID INTEGER, OUT P_CHAR CHAR(10), OUT P_VARCHAR VARCHAR(40), ' +
        'OUT P_DEC DECIMAL(11, 2), OUT P_NUM NUMERIC(9, 3), OUT P_INT INTEGER, ' +
        'OUT P_BIG BIGINT, OUT P_DATE DATE, OUT P_TS TIMESTAMP) ' +
        'LANGUAGE SQL ' + SQL_OPTIONS + 'BEGIN ' +
        'SELECT C_CHAR, C_VARCHAR, C_DEC, C_NUM, C_INT, C_BIG, C_DATE, C_TS ' +
        'INTO P_CHAR, P_VARCHAR, P_DEC, P_NUM, P_INT, P_BIG, P_DATE, P_TS ' +
        `FROM ${types} WHERE ID = P_ID; END`,
    },
    {
      name: PROC_INOUT,
      sql: `CREATE OR REPLACE PROCEDURE ${lib}.${PROC_INOUT} (` +
        'INOUT P_N INTEGER, INOUT P_S VARCHAR(20), INOUT P_D DECIMAL(9, 2)) ' +
        'LANGUAGE SQL ' + SQL_OPTIONS + 'BEGIN ' +
        "SET P_N = P_N * 2; SET P_S = P_S CONCAT '!'; SET P_D = P_D + 1; END",
    },
    {
      name: PROC_RS,
      sql: `CREATE OR REPLACE PROCEDURE ${lib}.${PROC_RS} (IN P_FROM INTEGER, IN P_TO INTEGER) ` +
        'LANGUAGE SQL DYNAMIC RESULT SETS 1 ' + SQL_OPTIONS + 'BEGIN ' +
        'DECLARE C1 CURSOR WITH RETURN FOR ' +
        `SELECT ID, C_CHAR, C_VARCHAR FROM ${types} WHERE ID BETWEEN P_FROM AND P_TO ORDER BY ID; ` +
        'OPEN C1; END',
    },
    {
      name: PROC_RS_OUT,
      sql: `CREATE OR REPLACE PROCEDURE ${lib}.${PROC_RS_OUT} (` +
        'IN P_FROM INTEGER, IN P_TO INTEGER, OUT P_COUNT INTEGER) ' +
        'LANGUAGE SQL DYNAMIC RESULT SETS 1 ' + SQL_OPTIONS + 'BEGIN ' +
        'DECLARE C1 CURSOR WITH RETURN FOR ' +
        `SELECT ID, C_CHAR, C_VARCHAR FROM ${types} WHERE ID BETWEEN P_FROM AND P_TO ORDER BY ID; ` +
        `SELECT COUNT(*) INTO P_COUNT FROM ${types} WHERE ID BETWEEN P_FROM AND P_TO; ` +
        'OPEN C1; END',
    },
    {
      name: PROC_ERROR,
      sql: `CREATE OR REPLACE PROCEDURE ${lib}.${PROC_ERROR} (IN P_CODE INTEGER) ` +
        'LANGUAGE SQL ' + SQL_OPTIONS + 'BEGIN ' +
        `IF P_CODE > 0 THEN SIGNAL SQLSTATE '${PROC_ERROR_STATE}' SET MESSAGE_TEXT = '${PROC_ERROR_TEXT}'; END IF; END`,
    },
  ];
}
