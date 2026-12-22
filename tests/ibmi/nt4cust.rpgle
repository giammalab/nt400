**free
// ---------------------------------------------------------------------
// NT4CUST - test program for the nt400 tests
//           (tests/integration/user-program.test.ts).
//
// Typical case of an application: a user *PGM that reads with native
// I/O files found through the LIBRARY LIST, called with Program Call
// (Remote Command Server) after an ADDLIBLE in the same job.
//
//   NT4DDSF  physical file from DDS, key ID
//   NT4DDSL  logical file from DDS, key C_CHAR, only the rows C_SMALL > 0
//
// Created by the test battery (tests/integration/support/rpg.ts) in the
// test library: source copied line by line into the member
// NT4SRCC(NT4CUST), then CRTBNDRPG. Printable ASCII only, lines within
// 100 characters.
//
// Parameters:
//   kind    (input)  CHAR(1):       search type: '1' by ID in the physical
//                                   file, '2' by code in the logical file
//   id      (input)  ZONED(7,0):    ID searched (type '1')
//   code    (input)  CHAR(10):      C_CHAR searched (type '2')
//   amount  (output) PACKED(11,2):  C_DEC of the row found (amount)
//   text    (output) CHAR(40):      C_VARCHAR of the row found (text)
//   data    (output) CHAR(10):      C_DATE in ISO format
//   outcome (output) CHAR(1):       outcome: '1' found, '0' not found,
//                                   'E' files not opened (not in the list)
// ---------------------------------------------------------------------
ctl-opt dftactgrp(*no) actgrp(*new) option(*srcstmt: *nodebugio)
        alwnull(*inputonly);

dcl-f NT4DDSF keyed usage(*input) usropn;
dcl-f NT4DDSL keyed usage(*input) usropn rename(NT4DDSR: NT4DDSRL)
        prefix(L_);

// Parameter names with the prefix p: RPG is not case sensitive and a
// parameter "id" would duplicate the field ID of the file.
// The VARLEN fields (C_VARCHAR) arrive as varying: no CVTOPT(*VARCHAR),
// which would turn them into fixed fields with the length prefix inside.
dcl-pi *n;
  pKind    char(1)     const;
  pId      zoned(7: 0) const;
  pCode    char(10)    const;
  pAmount  packed(11: 2);
  pText    char(40);
  pData    char(10);
  pOutcome char(1);
end-pi;

pAmount  = 0;
pText    = *blanks;
pData    = *blanks;
pOutcome = '0';

// Files opened here and not at start-up: if the library is not in the list
// the error stays in the program (outcome 'E') instead of becoming an
// inquiry message in the server job.
monitor;
  open NT4DDSF;
  open NT4DDSL;
on-error;
  pOutcome = 'E';
  *inlr = *on;
  return;
endmon;

select;
  when pKind = '1';
    chain (pId) NT4DDSR;
    if %found(NT4DDSF);
      pAmount  = C_DEC;
      pText    = C_VARCHAR;
      pData    = %char(C_DATE: *iso);
      pOutcome = '1';
    endif;
  when pKind = '2';
    chain (pCode) NT4DDSRL;
    if %found(NT4DDSL);
      pAmount  = L_C_DEC;
      pText    = L_C_VARCHAR;
      pData    = %char(L_C_DATE: *iso);
      pOutcome = '1';
    endif;
endsl;

*inlr = *on;
return;
