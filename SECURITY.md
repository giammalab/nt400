# Security policy

## Supported versions

Before 1.0, security fixes go into the latest minor version only.

| Version | Supported |
|---|---|
| 0.7.x | yes |
| older | no |

## Reporting a vulnerability

Please **do not open a public issue** for a security problem.

Report it privately through GitHub: in the repository, open the
**Security** tab and choose **Report a vulnerability**. Only the
maintainers can see the report. If you cannot use GitHub, write to
nodetoolsforibmi@gmail.com.

Please include:

- the version of nt400 and of Node.js, and the IBM i release if relevant;
- what an attacker can do, and under which conditions;
- the steps to reproduce it, or a minimal example.

Never include real credentials, host names or data of your systems in a
report.

The report will be acknowledged as soon as possible. A fix is released as
a new patch version and the report is credited, unless you prefer not.

## Notes on how nt400 handles security

- nt400 never stores passwords: the pool keeps them only in memory, in the
  credential vault, to request profile tokens.
- With the password levels QPWDLVL 0-1 the IBM i signon protocol protects
  the password with DES, a weak algorithm: on an untrusted network use TLS
  or a higher password level.
- TLS (`secure: true`) is implemented but not yet verified on an IBM i
  system: until it is, the connections should be treated as clear text.
