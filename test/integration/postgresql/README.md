# PostgreSQL real-server component tests

These tests require an explicitly owned PostgreSQL fixture. They fail without
`MONSQLIZE_TEST_PG_URL` and the matching `MONSQLIZE_TEST_PG_NONCE`; they do not
substitute mocks or skip when a real server is missing. Use only the isolated
task database. The test principal and temporary schemas are created and cleaned
by each suite. The current native guard qualification is Windows x64,
PostgreSQL 18.7, metadata-3; these tests do not qualify other deployments.

Build sequentially with `npm run build`, then `npm run build:tests`. With the
fixture environment supplied, run the selected suite with
`node --test --test-concurrency=1 test/integration/postgresql/document-generation.test.cjs`.
The existing real-server runner supplies additional data-directory, executable,
guard-build and artifact-directory checks for suites that need them. Do not
start concurrent suites against the same fixture or rebuild during a run.

`document-generation.test.cjs` exercises the actual CJS and ESM public root.
It checks transaction-only first reads and writes, configured mapping inspection,
first catalog creation, late catalog observation, COMMIT versus ABORT, and
invalid physical row keys. An independent native connection verifies changed
generation/OID or source-generation bytes and absence of rejected writes.
Committed pins survive unit return; aborted observations do not publish pins.
An already pinned handle cannot adopt a replacement registration.

`metadata-budget.test.cjs` also checks the private settlement return evidence.
Its nested primitive cases verify that successful child operations retain
their rollback journals until the outer savepoint settles. Rolling back that
savepoint and then committing the session must not publish removed catalog or
document pins; both empty and existing catalog cases use native row/object
oracles and subsequent writes through the same store.
Nested admission cases separately verify the child's validation result and the
parent's cumulative dispatch evidence. A preceding successful write or derived
read makes a propagated outer failure execute/rolled-back; a purely rejected
outer action stays validate/not-started. Catching the child's rejection can
still commit the earlier write. Independent row counts verify each outcome.
Confirmed COMMIT followed by disconnect remains committed; ROLLBACK and an
aborted COMMIT do not publish commit evidence. Its acknowledgement-loss case
explicitly injects a transport error after an independently observed durable
COMMIT. It verifies an unknown SDK result and quarantined connection; it is not
a naturally occurring network-loss qualification.

Public-root, current-metadata, transaction-admission and physical-name suites
remain separate regressions. A passing finite suite does not establish complete
SQL/table support, native-profile coverage, package qualification or whole
four-backend acceptance.
