# MySQL mechanism tests

These tests cover internal adapter components. Passing them does not qualify
the default public MySQL host or the complete four-backend feature.

Use a dedicated Windows-local MySQL 8.4.13 fixture with the exact reviewed
server/PDB and guard build. The fixture must own its data directory, use an
available local port, create a fresh nonce, and stop its server and verify port
release after execution. Do not point these tests at an application database.

The harness supplies:

- `MONSQLIZE_TEST_MYSQL_CONFIG`: JSON containing `endpoint`, actual `serverUUID`
  and a fresh `nonce` stored in the endpoint database's `fixture_identity` table.
- `MONSQLIZE_TEST_MYSQL_MECHANISM`: an absolute path to a fresh CJS or ESM bundle
  of the internal components used by the selected suite. The bundle and shared
  native-gate boundary must come from the current source.
- An explicitly populated `plugin_dir`, including the reviewed guard DLL and
  the wrong-image/RVA specimens used by negative cases. Never register a
  negative specimen as a valid component.

Build TypeScript tests with `npm run build:tests`, then run one suite at a time
with `node --test --test-concurrency=1 <test-file>`. For example:

| Test file | Scope |
|---|---|
| `directory-native.test.cjs` | Four fixed TABLE/VIEW names, current THD, name locks, schema existence and native refusal paths |
| `.generated/test-dist/test/integration/mysql/catalog-authority.test.js` | Positive ordinary directory admission, source isolation, hidden legacy, actual permissions and SDK error mapping |
| `.generated/test-dist/test/integration/mysql/manifest-catalog.test.js` | Existing manifest/counter transactions and side-effect protection |
| `.generated/test-dist/test/integration/mysql/registered-document-store.test.js` | Registered document bytes, real RC/RR concurrent duplicate barrier, session settlement, actual names, least privileges and corruption |

Paths in the last two rows are relative to the repository root. Execute the
native test using its path under `test/integration/mysql/`.

For ESM, make the fixture's installed dependency tree resolvable through normal
Node package resolution; `NODE_PATH` alone does not resolve ESM packages. Record
the actual tree and module identities. Windows long data paths can also reduce
the physical identifier length available to a fixture; use short fixture
database names while retaining more-than-64-byte Unicode table coverage.

The authority suite needs internal exports from `catalog-authority`,
`source-registry`, `manifest-catalog`, `operation`, `physical`, `metadata-budget`
and `directory-observation`. These exports are test harness capabilities, not
public configuration or API additions. The fixture administrator explicitly
registers and removes native functions; the SDK does not install them.
The registered-store suite additionally consumes `registered-document-store`,
`document-mapping` and the shared `sql-session` owner; its administrator registers
all three observer entry points. Failed initial fixture runs remain evidence.

Repeat the JavaScript suites against each module format. The native-only
directory suite does not import the JavaScript mechanism, so running it twice
is two native runs, not two-format SDK coverage. Capture actual test exits,
source/test/build hashes and service lifecycle separately.

The current directory proof is limited to `__msq_scope_catalog`,
`__msq_row_counters`, `__msq_source` and `__msq_catalog`. It does not adopt
unknown reserved-prefix objects, prove full installation absence, grant data
permissions or strengthen connection-local identity. Runtime
`lower_case_table_names=1` is currently qualified; other modes refuse this
proof and remain implementation work. Complete native resource budgets,
installation/recovery and public-host acceptance remain open.

`npm run test:mysql:real` currently runs an earlier subset. It must not be
reported as having run every mechanism suite listed here.
