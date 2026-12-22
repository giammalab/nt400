<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="img/nt400-logo-dark.png">
    <img src="img/nt400-logo.png" alt="nt400 - Node.js toolbox for IBM i" width="240">
  </picture>
</p>

# nt400

A Node.js/TypeScript library for IBM i. It speaks the binary protocols of the
host servers directly, as JT400 does in Java. No native driver or ODBC is
needed, and there are no runtime dependencies.

Available services:

| Service | Host server | Port |
|---|---|---|
| Signon (profile token) | `QZSOSIGN` | 8476 |
| SQL on Db2 for i | `QZDASOINIT` | 8471 |
| CL commands, programs, service programs | `QZRCSRVS` | 8475 |
| Data queues | `QZHQSSRV` | 8472 |
| IFS | `QPWFSERVSO` | 8473 |
| Spooled files | `QNPSERVS` | 8474 |

Requirements: Node.js 20 or later; host servers started on the system (`STRHOSTSVR *ALL`).

> Status: version 0.7. Usable, with the known limits listed at the end of
> this page. The API may still change before 1.0.

## Installation

```sh
npm install nt400
```

## Session

An `IBMiSession` is a logical connection to the system: a single signon, then
each service opens its own socket (and its own job) **at first use**.

```ts
import { IBMiSession } from 'nt400';

const s = await IBMiSession.open({
  host:     process.env.IBM_HOST!,
  user:     process.env.IBM_USER!,
  password: process.env.IBM_PASSWORD!,
});
try {
  const db = await s.database();
  const { rows } = await db.query('SELECT CUSNUM, LSTNAM FROM QIWS.QCUSTCDT WHERE STATE = ?', ['NY']);
  console.log(rows);
} finally {
  s.close();
}
```

Do not write credentials in the code: read them from the environment or from
a secret store.

## Pool

For an application server: one pool per set of credentials. The pool lends
sessions; `withConnection` gives the session back even when an error occurs.

```ts
import { IBMiConnectionPool, StaticCredentialVault } from 'nt400';

const host = process.env.IBM_HOST!, user = process.env.IBM_USER!;
const pool = new IBMiConnectionPool({
  host, user,
  vault: new StaticCredentialVault({ host, user, password: process.env.IBM_PASSWORD! }),
  properties:   { minConnections: 2, maxConnections: 10 },
  warmServices: ['database'],
});

const customers = await pool.withConnection(async (s) => {
  const db = await s.database();
  return (await db.query('SELECT * FROM QIWS.QCUSTCDT')).rows;
});

await pool.close();
```

Good to know:

- `minConnections` creates the sessions but **opens no socket by itself**: to
  have connections ready in advance, set `warmServices` too (e.g. `['database']`).
- When a session is given back, a transaction left open is rolled back
  (defensive rollback). The commands job stays open for the next loan, with
  its QTEMP and its library list; with `keepCommandJobOnRelease: false` every
  loan gets a clean job.
- As an alternative to `withConnection`: `acquire()` and `await release(s)`.
- The vault renews the profile token by itself (lifetime 1 hour). The token
  is only used to open connections: an open connection does not drop when
  the token expires.

## Database

```ts
const db = await s.database();

// Query: rows as objects keyed by column name
const { rows } = await db.query('SELECT * FROM QIWS.QCUSTCDT WHERE CDTLMT > ?', [500]);

// INSERT / UPDATE / DELETE with real parameters (never substituted into the text)
const { rowCount } = await db.execute('UPDATE MYLIB.ORDERS SET STATUS = ? WHERE ID = ?', ['C', 42]);

// Cursor for large result sets, read in blocks
const cur = await db.cursor('SELECT * FROM MYLIB.MOVEMENTS');
let row;
while ((row = await cur.fetch()) !== null) { /* ... */ }
await cur.close();

// Scrollable cursor (opt-in)
const sc = await db.cursor('SELECT * FROM QIWS.QCUSTCDT', [], { scrollable: true });
await sc.last(); await sc.previous(); await sc.absolute(3);
await sc.close();

// Transaction (the tables must be journaled, otherwise SQL7008)
await db.beginTransaction();
try {
  await db.execute('INSERT INTO MYLIB.ORDERS (ID, STATUS) VALUES (?, ?)', [43, 'A']);
  await db.commit();
} catch (e) {
  await db.rollback();
  throw e;
}

// Stored procedure
const r = await db.callProcedure('CALL MYLIB.CUSTOMERBYID(?, ?)', [938472, null]);
console.log(r.params);
```

- Parameter values: `string`, `number`, `bigint`, `boolean`, `Date`,
  `Buffer`, `null`.
- Every text column is decoded in **its own** CCSID (37, 280, 1144, 1208,
  1200, …). CHAR/VARCHAR columns with CCSID 65535 are read as text in the
  CCSID of the job; with `binaryChars: 'buffer'` they become `Buffer`.
- CHAR and GRAPHIC values lose their trailing blanks (padding); VARCHAR and
  VARGRAPHIC values keep them, as JT400 does.
- DATE, TIME and TIMESTAMP come as the strings of the server. The format is
  the one of the job, unless the options `dateFormat` / `timeFormat` are set.
- LOBs: the row holds a reference; the content is read with
  `cursor.readLob(row.NOTE)` (CLOB as a string, BLOB as a `Buffer`, at most
  16 MB). To write one, pass a string or a `Buffer` as a parameter.

## Commands, programs and service programs

```ts
import { ProgramParameter, ReturnValueFormat } from 'nt400';

const cmd = await s.commands();

const r = await cmd.runCommand('ADDLIBLE MYLIB');
if (!r.success) console.log(r.messages.map(m => `${m.id} ${m.text}`));

// Program: parameters as raw bytes
const out = ProgramParameter.output(100);
const p = await cmd.callProgram('MYLIB', 'MYPGM', [ProgramParameter.input(Buffer.from('...')), out]);
if (p.success) console.log(out.outputData);

// Procedure of a service program (the name is case sensitive: RPG exports it in uppercase)
const sp = await cmd.callServiceProgram('MYLIB', 'MYSRV', 'GETCUSTOMER', ReturnValueFormat.RETURN_INTEGER, [/* ... */]);
```

The calls of the same session run in the same job: the library list set with
a command applies to the programs called afterwards. To convert the
parameters there are the helpers `toPacked`, `toZoned`, `toBin4`, `toChar`
and the matching `from…` ones.

IBM i messages (in command results and in errors) are in the language of the
job: nt400 does not translate them.

## Data queues

```ts
const dq = await s.dataQueue('MYLIB', 'MYDTAQ');
await dq.write('message');
const entry = await dq.read({ wait: 30 });   // seconds; null if the wait expires
if (entry) console.log(entry.getString());
```

Keyed queues use the options `key` and `search` (`'EQ'`, `'GE'`, …).

**Waits keep the connection busy:** during a `read`/`peek` with `wait`, the
other data queue requests of the same session wait until it ends. Database,
commands, IFS and spooled files are not affected. For several waits in
parallel, use several sessions.

## IFS

```ts
const ifs = await s.ifs();
const entries = await ifs.list('/home/user');
const data = await ifs.readFile('/home/user/file.csv');
await ifs.writeFile('/tmp/test.txt', Buffer.from('hello\n'));
```

The data are raw bytes, with no conversion. The files created are tagged
with CCSID 1208 (UTF-8), unless the option `ccsid` is given.

## Spooled files

```ts
const sp = await s.spool();
const list = await sp.list({ queue: 'QUSRSYS/MYOUTQ' });
const pdf  = await sp.readPdf(list[0]);          // requires IBM Transform Services
const text = await sp.readTransformed(list[0]);  // ASCII text (SCS and AFPDS only)
const raw  = await sp.read(list[0]);
```

Reading by page, the AFP stream, hold, release, move, delete, changing the
attributes and creating SCS spooled files are available too.

## Object names and CCSIDs

Names of libraries, data queues, programs and output queues must be written
**as in CL on that system**: they are encoded in the CCSID of the server job.
On an Italian system (CCSID 280) `#` is written `£` and `@` is written `§`.
With the wrong spelling, nt400 throws an `ObjectNameError` before contacting
the system and names the correct spelling. Names longer than 10 characters
throw an error (IBM i does not truncate them): for SQL objects with a long
name, use the system name.

This first release ships conversion tables only for the most common CCSIDs:
37, 273, 277, 278, 280, 284, 285, 297, 500, 871, 1140-1149, plus Unicode
(1200, 13488, 1208).

Any other single-byte CCSID can be added without a new release: the IBM i
system itself computes its table.

1. Get the SQL statement for that CCSID: `ccsidTableSQL(<ccsid>)` returns
   it, and the `CcsidError` raised when nt400 meets the CCSID contains it
   too, with the file name to use.
2. Run it on the system, for example in ACS "Run SQL Scripts". It returns
   one line that starts with `NT400-CCSID;<ccsid>;`.
3. Save that line in the file `ccsid-<ccsid>.txt` in the folder named by
   the environment variable `NT400_CCSID_DIR` (otherwise `nt400-ccsid` in
   the working directory), or load a file from anywhere with
   `registerCcsidTable(<file>)`.

nt400 reads the file at the first use of that CCSID and checks it, the
round trip included, before using it.

DBCS CCSIDs (Japanese, Chinese, Korean) are not supported yet. A CCSID that
is not available always gives an explicit `CcsidError`, never a silent
wrong conversion.

The IBM i messages in signon errors (for example "password expired") do not
declare a usable CCSID. Like JT400, nt400 guesses it from the language of the
client (Italian → 280, German → 273, ...). The option `messageCCSID` (on
`IBMiSession.open`, `StaticCredentialVault`, `signonConnect` and
`changePassword`) sets it. If the guessed CCSID is not available, nt400
throws a `CcsidError` before connecting.

## Security

- The signon supports all password levels (QPWDLVL 0-4). With QPWDLVL 0-1
  the protocol protects the password with DES, a weak algorithm.
- An expired password can be changed with `changePassword`, without signing
  on with the old one.
- TLS (`secure: true`, ports 947x) is implemented but **not yet verified**
  on an IBM i system. For now the connections are in clear text.

## Known limits of 0.7

- TLS is implemented but not yet verified on an IBM i system (see Security).
- Password levels QPWDLVL 2-4 are implemented but not yet tested on a real
  system (levels 0-1 are).
- DBCS and mixed CCSIDs, GRAPHIC DBCS and DBCLOB are not supported.
- Spooled files: listing, reading, converting and the operations on a single
  spooled file are there; managing output queues, writers and printers is
  not.
- A query has no timeout of its own and cannot be cancelled.
- `readLob` reads a LOB in one piece, at most 16 MB.

## Testing

The integration test battery runs on a real IBM i system and creates by
itself the objects it needs in a test library (`npm run test:integration`,
from a clone of the repository). Run it only on a development or test
system: see [docs/integration-tests.md](docs/integration-tests.md).

## Contact

Questions and bug reports: [GitHub issues](https://github.com/giammalab/nt400/issues),
or nodetoolsforibmi@gmail.com. Security problems: see [SECURITY.md](SECURITY.md).

## License

MIT
