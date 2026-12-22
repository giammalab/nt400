# Changelog

All notable changes to nt400 are listed here. The project follows
[Semantic Versioning](https://semver.org/): before 1.0, a new minor version
(0.8, 0.9, ...) may change the API.

## [0.7.0] - 2026-12-22

First public release.

### Connection and security
- Signon with all password levels (QPWDLVL 0-4) and profile tokens.
- Password change, also for an expired password (`changePassword`).
- Signon errors as `SignonError` with the IBM i return code and messages
  (for example user unknown, password incorrect, password expired).
- TLS on all services (`secure` option, ports 947x), opt-in: implemented
  but not yet verified on an IBM i system.
- Optional TCP keepalive on all the host server connections (`keepAlive`).
- End-job request on close for database, commands and signon, so that the
  prestart jobs go back to their pool.

### Session and pool
- `IBMiSession`: one logical connection to all the services, each opened at
  first use, reopened if the server closed the socket.
- `IBMiConnectionPool`: one pool per set of credentials, lending sessions;
  defensive rollback on release, optional warm services, commands job kept
  or recycled at release, `StaticCredentialVault` that renews the profile
  token.

### Database (Db2 for i)
- Queries and statements with real parameters, cursors read in blocks,
  scrollable cursors (opt-in), transactions, stored procedures with IN, OUT
  and INOUT parameters and result sets.
- Text columns decoded in their own CCSID; CCSID 65535 character columns as
  text or as `Buffer` (`binaryChars`).
- CLOB and BLOB: reading with `readLob`, writing as parameters.
- Date and time formats of the job, or chosen with `dateFormat` /
  `timeFormat`.

### Commands, programs and service programs
- CL commands with the full messages (first and second level text).
- Program calls with input, output and input/output parameters.
- Service program procedures through QZRUCLSP, with integer return value
  and `errno`.
- Helpers for packed, zoned, binary and character parameters.

### Data queues
- Create, delete, attributes, write, read and peek with wait, clear; keyed
  queues with the search criteria EQ, NE, LT, LE, GT, GE.

### IFS
- List, stat, read and write whole files or at an offset, create and remove
  folders, delete, rename, copy.

### Spooled files
- List and attributes, raw reading, reading by page, conversion to text,
  PCL and PDF, AFP stream; hold, release, move, delete, change attributes;
  creating SCS spooled files.

### CCSIDs and object names
- Conversion tables for 37, 273, 277, 278, 280, 284, 285, 297, 500, 871,
  1140-1149 and Unicode (1200, 13488, 1208); other single-byte CCSIDs from
  a table file computed by the IBM i system.
- Object names encoded in the CCSID of the server job, with an explicit
  error for a wrong spelling of the variant characters and for names longer
  than 10 characters.

### Integration test battery
- `npm run test:integration`: creates its own objects in a test library on
  a development or test system and deletes them at the end
  (see `docs/integration-tests.md`).

### Known limits
- TLS not yet verified on IBM i; QPWDLVL 2-4 not yet tested on a real
  system.
- No DBCS or mixed CCSIDs, GRAPHIC DBCS or DBCLOB.
- No management of output queues, writers and printers.
- No timeout or cancellation for a single query.
- `readLob` reads a LOB in one piece, at most 16 MB.
