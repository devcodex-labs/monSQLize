# MySQL fixed metadata observer

This in-development companion is a native loadable function, not a Node driver,
general SQL executor or server replacement. Its current domain is the two fixed
metadata tables `__msq_scope_catalog` and `__msq_row_counters`. The exact Windows
x64 MySQL 8.4.13 executable and PDB hashes are recorded in `profiles/`.
Other builds, platforms and ordinary business-table effects remain unqualified.

Build offline with:

```text
node build.cjs --server=PATH_TO_MYSQLD_EXE --pdb=PATH_TO_MYSQLD_PDB --compiler=PATH_TO_ZIG_EXE --output=NEW_DIRECTORY
```

The currently exercised compiler is Zig 0.15.2. Use the exact publisher PDB from
the archive named by the profile. Extraction uses DbgHelp serially in a separate
offline process; it never executes server code. The build checks both input
hashes, exact loaded PDB GUID/age and the derived field layout. It records source,
compiler, commands, exit codes and DLL hashes. No download, SQL connection,
installation or privilege grant occurs. A compiled DLL is still unverified.

The DLL validates the actual loaded server image, text hash, CodeView identity
and exported current-thread getter before calling it. Each observation uses
that same thread's currently open base-table state. Unknown or unsupported state
returns UNKNOWN. There is no child connection, cached TABLE pointer, trigger-body
execution, private C++ method invocation or guessed field offset.

A trusted administrator explicitly places the qualified DLL in `plugin_dir`
and runs `install.sql`. Inspect an existing function of the same name first;
neither the installer nor SDK silently replaces it. Installation has MySQL's
normal implicit-commit and administrative privilege conditions. Business
connections require SELECT visibility on the registration in `mysql.func`,
`performance_schema.user_defined_functions`, and the managed objects. They do
not need TRIGGER visibility solely for this observer. Minimal grants and the
complete ordinary/approved installation route remain integration work.

The SDK locks and verifies the persistent registration first, verifies the
actual native-function cache, then issues a fresh unqualified COM_QUERY call.
Registration and target MDL remain held through the same unit's settlement.
Do not replace this sequence with a combined statement, a schema-qualified
stored-function call or a cached prepared statement. The DLL alone cannot
enforce that calling protocol or identify a durable source.

To update, drain consumers before DROP FUNCTION or DLL replacement; Windows
may retain mapped DLLs. Keep the old qualified artifact and registration facts
for explicit recovery. Do not remove a function belonging to another owner.
An unsupported new server build needs an updated reviewed profile and positive,
negative, concurrency and rollback acceptance; editing a version label is not
sufficient. No automatic upgrade or fallback is provided.

Current finite tests include hidden triggers, irreversible audit side effects,
wrong image/RVA, stored-function fallback, cache mismatch and concurrent DROP.
Performance Schema can materialize all native functions internally; response
LIMIT does not bound that native work. Full resource-budget and public-host
acceptance remain open. This README does not claim B02 or four-backend completion.
