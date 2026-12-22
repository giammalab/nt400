**free
// ---------------------------------------------------------------------
// NT4TSTSRV - test service program for the nt400 tests
//             (tests/integration/service-program-srvpgm.test.ts).
//
// The procedures are called through QSYS/QZRUCLSP (as JT400 does):
// at most 7 parameters, passed by reference, return value none or a
// 4-byte integer. The exported names are in uppercase.
//
// Created by the test battery (tests/integration/support/rpg.ts) in the
// test library: source copied line by line into the member
// NT4SRCR(NT4TSTSRV), then CRTRPGMOD + CRTSRVPGM EXPORT(*ALL) ACTGRP(*CALLER);
// it also creates the data area NT4DTA read by NT4RDDTA. Printable ASCII
// only, lines within 100 characters (checked by rpgSourceLines).
// NT4ECHO is also the external stored procedure NT4PECHO (PARAMETER STYLE
// GENERAL: same parameters, by reference).
// ---------------------------------------------------------------------
ctl-opt nomain option(*srcstmt: *nodebugio) bnddir('QC2LE');

// Pointer to the errno of the job (C library)
dcl-pr getErrnoPtr pointer extproc('__errno') end-pr;

// Sending a program message
dcl-pr QMHSNDPM extpgm('QMHSNDPM');
  msgId        char(7)   const;
  msgFile      char(20)  const;
  msgData      char(256) const options(*varsize);
  msgDataLen   int(10)   const;
  msgType      char(10)  const;
  callStack    char(10)  const;
  callStackCtr int(10)   const;
  msgKey       char(4);
  errorCode    char(8)   options(*varsize);
end-pr;

// Data area read by NT4RDDTA: unqualified name, so it is looked up in the
// library list. Defined at module level because the DTAARA keyword is not
// allowed in the definitions of subprocedures (RNF3757).
dcl-ds nt4Dta len(50) dtaara('NT4DTA') qualified;
  text char(50);
end-ds;

// ---------------------------------------------------------------------
// NT4ADD - returns a + b
// ---------------------------------------------------------------------
dcl-proc NT4ADD export;
  dcl-pi *n int(10);
    a int(10) const;
    b int(10) const;
  end-pi;

  return a + b;
end-proc;

// ---------------------------------------------------------------------
// NT4ECHO - no return value.
//   pName     (input)        CHAR(10)      name
//   pAmount   (input/output) PACKED(9,2):  amount, doubled
//   pGreeting (output)       CHAR(30):     greeting, 'HELLO ' + name
// ---------------------------------------------------------------------
dcl-proc NT4ECHO export;
  dcl-pi *n;
    pName     char(10) const;
    pAmount   packed(9: 2);
    pGreeting char(30);
  end-pi;

  pGreeting = 'HELLO ' + %trim(pName);
  pAmount   = pAmount * 2;
end-proc;

// ---------------------------------------------------------------------
// NT4RDDTA - reads the data area NT4DTA looking it up in the LIBRARY LIST.
//   pValue (output) CHAR(50): content of the data area
//   return:   0 = read
//            -1 = not found/not readable; errno = 3025 (ENOENT)
// It checks that the library list set by the client with a command
// (ADDLIBLE) applies to the following calls in the same job.
// ---------------------------------------------------------------------
dcl-proc NT4RDDTA export;
  dcl-pi *n int(10);
    pValue char(50);
  end-pi;

  dcl-s pErrno   pointer;
  dcl-s errnoVal int(10) based(pErrno);

  monitor;
    in nt4Dta;
  on-error;
    pValue   = *blanks;
    pErrno   = getErrnoPtr();
    errnoVal = 3025;
    return -1;
  endmon;

  pValue = nt4Dta.text;
  return 0;
end-proc;

// ---------------------------------------------------------------------
// NT4FAIL - ends with a CPF9898 escape message sent to the caller:
//           it checks the outcome and the messages of a failure.
// ---------------------------------------------------------------------
dcl-proc NT4FAIL export;
  dcl-pi *n int(10) end-pi;

  dcl-s key     char(4);
  dcl-s err     char(8) inz(x'0000000000000000');
  dcl-s msgText char(40) inz('nt400: test error from NT4FAIL');

  QMHSNDPM('CPF9898': 'QCPFMSG   *LIBL': msgText: %len(%trimr(msgText)):
           '*ESCAPE': '*': 1: key: err);
  return 0;
end-proc;
