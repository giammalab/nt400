# Integration test battery

The integration tests of nt400 run against a real IBM i system. The run
itself creates the objects it needs in a **test library** and deletes them
at the end: the battery does not depend on objects already on the system,
except the IBM sample file `QIWS/QCUSTCDT`.

## How to run it

> **Warning:** the battery works on the system named by `IBM_HOST`, with the
> profile in `IBM_USER`: it creates a library, a journal, tables, SQL
> procedures and RPG programs there, and writes into `/tmp`. Run it on a
> development or test system, never on a production one. If your shell
> already has these variables set for an application, check where they point
> before running it.

```
# credentials (never in a file)
$env:IBM_HOST = 'system'; $env:IBM_USER = 'user'; $env:IBM_PASSWORD = '...'   # PowerShell
export IBM_HOST=system IBM_USER=user IBM_PASSWORD=...                           # bash

npm run test:integration                 # the whole battery
npm run test:integration -- dds-file     # a single suite (the preparation runs anyway)
```

Without `IBM_HOST` / `IBM_USER` / `IBM_PASSWORD` the integration tests are
skipped and the preparation does not start.

Before creating anything, the preparation checks that nt400 can convert the
CCSID of the server (the CCSID of the profile running the tests) and that
`QIWS/QCUSTCDT` exists: if not, it stops with a message that says what to do.

## Environment variables

| Variable | Default | Meaning |
|---|---|---|
| `IBM_TEST_LIB` | `NT400` | Test library. If it does not exist it is created with `CRTLIB`; if it exists and there is a terminal, the run asks whether to use it or another name. |
| `IBM_TEST_END` | `ask` with a terminal, `keep` without | End of run: `keep` = the library stays, emptied of the objects created by the run; `delete` = `DLTLIB` (journals and receivers included); `ask` = the operator is asked (Enter or K keeps it, D deletes it). |
| `IBM_TEST_RPG` | — | Set by the preparation (`1` if the RPG ILE compiler is there): do not set it by hand. |

### Opt-in tests (skipped without the variable)

| Variable | Suite | Notes |
|---|---|---|
| `IBM_PWD_USER`, `IBM_PWD_PASSWORD` | `change-password` | Test profile with an initial, **expired** password; the test changes it. Reset it by hand before every run. |
| `IBM_TLS=1` (+ `IBM_TLS_CA`, `IBM_TLS_INSECURE`) | `tls` | Requires TLS configured for the host servers (DCM). |
| `IBM_STRESS=1` (+ `IBM_STRESS_SESSIONS`, `_WORKERS`, `_MINUTES`, `_PAUSE_MS`, `_LIB`) | `stress` | Load test of the pool, to run on its own on a quiet system: `npm run test:integration -- stress`. |
| `IBM_LONG_TEST=1` (+ `IBM_IDLE_MINUTES`, default 35) | `idle-session` | Session left idle beyond QINACTITV: it lasts more than half an hour. Unset it before the normal run. |

## What the preparation creates

In the test library, in this order (all deleted at the end of the run, in
reverse order):

| Objects | Purpose |
|---|---|
| receiver `NT4RCV`, journal `NT4JRN` | created only if the journal is missing; they stay from one run to the next |
| `NT4TIPI` (2000 rows) | types table: every value is a function of the ID, the tests compare exact values |
| `NT4TRN`, `NT4TRNP` | transaction tables, journaled on `NT4JRN` |
| SQL procedures `NT4PROW`, `NT4PIO`, `NT4PRS`, `NT4PRSO`, `NT4PERR` | IN/OUT/INOUT parameters, result sets, error with SIGNAL |
| `NT4LOB` (3 rows), `NT4LOBW` | reading and writing CLOB/BLOB |
| sources `NT4SRCP`, `NT4SRCL`; physical file `NT4DDSF`, logical file `NT4DDSL` | files created from DDS (`CRTPF`, `CRTLF`) |
| with the RPG compiler only: source `NT4SRCR`, module and service program `NT4TSTSRV`, data area `NT4DTA`, external procedure `NT4PECHO` | service program calls (QZRUCLSP) and an RPG external stored procedure |
| with the RPG compiler only: source `NT4SRCC`, program `NT4CUST` (`CRTBNDRPG`, native I/O on `NT4DDSF` and `NT4DDSL`) | Program Call of a user program that finds its files through the library list |

The RPG sources are in `tests/ibmi/`.

The suites create and delete other objects by themselves, always with the
prefix `NT4` in the test library (data queues, output queues, printer files,
objects with variant characters in the name), and IFS files and folders in
`/tmp/nt4*`.

If a run stops during the preparation, the end-of-run cleanup does not
start: the preparation of the next run deletes the leftovers.

## What the system needs

- `QIWS/QCUSTCDT`: if it is missing the preparation stops at once, without
  creating anything.
- A profile that can create the test library (or use an existing one) and,
  in it, files, journals, SQL procedures, data queues, output queues, printer
  files, data areas, modules and service programs; write into `/tmp`; run
  `STRJRNPF`.
- A CCSID that nt400 can convert for that profile (see "Object names and
  CCSIDs" in the README): with CCSID 65535 change it, e.g.
  `CHGUSRPRF USRPRF(<USER_NAME>) CCSID(37)`.
- Optional: the RPG ILE compiler (`CRTRPGMOD`, `CRTBNDRPG`, product
  5770-WDS). Without it, the RPG tests are skipped with a message.
- To read spooled files as PDF: IBM Transform Services.

If `CRTPF`, `CRTLF`, `CRTRPGMOD` or `CRTBNDRPG` fail, the error shows the
lines of the compiler listing (read with `SYSTOOLS.SPOOLED_FILE_DATA`).
