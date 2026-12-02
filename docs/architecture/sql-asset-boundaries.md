# Private SQL asset boundaries

The SQL runtime is packaged as a small dispatcher, one shared SQL core per module
format, and one complete graph per adapter. These are private files included by
the package's existing file globs. Public exports remain the root,
`administration`, and `package.json`.

| Asset | Owns |
| --- | --- |
| `sql-runtime` | Root lifecycle, factory registration and backend dispatch |
| `sql-core` | SQL source/unit authority, settlement symbols, return hooks, session receipts and public transaction facades |
| `sqlite-runtime` | SQLite native ownership, catalog, mapping, SQL plans and public host |
| `postgresql-runtime` | PostgreSQL native ownership, catalog/mapping/operation receipts, public host, installation registry and administration |
| `mysql-runtime` | MySQL native ownership, catalog and document receipts, and the registered-document public host |

CJS and ESM each have their own SQL core and adapter authority. Do not join their
business permissions with `globalThis` or `Symbol.for`. The existing
`administrative-settlement.cjs` and `mysql-native-gate.cjs` are the two explicit
cross-format coordination files; they do not grant SQL source authority.

All production root, administration, CLI and compatibility builds use the same
partition boundary. The build checks its actual metafile: shared core modules
must occur only in `sql-core`, adapter directories and private entries only in
their owning asset, and cross-format coordination must stay external. A direct
import of a private adapter module from a root or CLI is rejected. Do not fix a
failure by duplicating a receipt producer/consumer or adding blanket exceptions.

Build graphs are written to `.generated/build/sql-assets-{cjs,esm}.json`. They
are development evidence and are not package exports. When adding a backend,
register its asset and ownership, retain its entire private receipt graph,
update pack checks, and measure individual and aggregate size budgets. Splitting
can increase total bytes through repeated pure code; a smaller dispatcher is
not evidence of a smaller package.

Verify the emitted public roots and an installed tarball, not only compiled
source tests. In particular, same-format root/administration registration must
work, cross-format business/session authority must stay isolated, and optional
drivers must remain lazy. Include real transaction and rollback cases that
would fail if a WeakMap, class or settlement Symbol were duplicated.

The MySQL asset currently serves existing registered document mappings.
Automatic initialization, DDL recovery, and the remaining public operations
have their own acceptance criteria in the four-backend work.
