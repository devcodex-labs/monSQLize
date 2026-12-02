# MySQL managed storage observers

This in-development companion is a native loadable function, not a Node driver,
general SQL executor or server replacement. The original effects entry retains
its two fixed metadata tables `__msq_scope_catalog` and `__msq_row_counters`. A separate
`__msq_mysql_catalog_v1` observer covers the existence of those two names plus
legacy `__msq_source` and `__msq_catalog`, including views. The exact Windows
x64 MySQL 8.4.13 executable and PDB hashes are recorded in `profiles/`.
`__msq_mysql_document_v1` separately observes a currently open nonreserved BASE
table's trigger state in an active transaction. The SDK first verifies actual
catalog registration, mapping, generation, object witness and exact document
storage shape. This observer alone is not a SQL or document authorization.
Current acceptance covers registered document insertion; general business SQL,
incoming-FK effects for future update/delete, other builds and platforms remain
unqualified.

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
and exported current-thread getter before calling it. The effects observer uses
that thread's currently open base-table state. The directory observer uses six
exact-PDB function signatures, including private dictionary and MDL methods;
their RVAs and complete function bytes are checked against the loaded image
before calls. Field layout and MDL enums are derived from the same PDB, with no
guessed offsets. Unknown or unsupported state returns UNKNOWN. There is no child
connection, cached TABLE pointer, trigger-body execution or identity switch.

The directory path also reads the actual exported `lower_case_table_names`
variable, with its type/RVA verified from the PDB and its loaded export address
checked. Only the verified mode 1 path is currently admitted. Mode 2 returns
UNKNOWN before any dictionary call: its schema-key folding still needs separate
implementation and qualification. An exact executable alone does not fix this
runtime setting. This is an open configuration obligation, not completed support.

The directory observer requires an active transaction and the actual current
database. It first attempts SCHEMA IX and four TABLE S locks with transaction
duration, including absent names, and verifies each granted ticket. It validates
schema existence, detects reserved temporary shadows, then reads dictionary
objects without planning application view SQL. BUSY is distinct from absence;
an already-dropped selected database is distinct from an empty directory. Its
four-bit mask is not permission to read data, initialize metadata, adopt an
object, or certify every `__msq_` name or routine. It does not strengthen an
ordinary connection's physical identity.

A trusted administrator explicitly places the qualified DLL in `plugin_dir`
and runs `install.sql`. Inspect existing functions of the same names first;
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
may retain mapped DLLs. Drain both observer registrations before replacing an
older DLL that has no directory entry point, then explicitly recreate them.
When upgrading to a document-capable DLL, drain all three known registrations;
leaving any entry registered can retain the mapped Windows library. Inspect
each actual registration before recreating it; no automatic replacement occurs.
Installation statements can partially succeed; inspect actual registrations
after any failure and do not report a rollback of MySQL DDL.
Keep the old qualified artifact and registration facts
for explicit recovery. Do not remove a function belonging to another owner.
An unsupported new server build needs an updated reviewed profile and positive,
negative, concurrency and rollback acceptance; editing a version label is not
sufficient. No automatic upgrade or fallback is provided.

Current finite tests include hidden triggers, irreversible audit side effects,
wrong image/RVA, stored-function fallback, cache mismatch and concurrent DROP.
Performance Schema can materialize all native functions internally; response
LIMIT does not bound that native work. Cold dictionary-cache loads can restore
complete DD objects and perform IO; five nonblocking lock attempts do not imply
that every internal operation is nonblocking or fully memory-bounded.
Full resource-budget and public-host
acceptance remain open. This README does not claim B02 or four-backend completion.

The registered document adapter preserves configured identifier spelling. For
the qualified mode1 profile it requests folding from the server using
`LOWER(CONVERT(? USING utf8mb3) COLLATE utf8mb3_general_ci)`, the charset used by
that exact parser, and compares the selected object's canonical SHOW name.
Different directory spellings that fold to one table are rejected. Unicode
BMP names longer than 64 UTF-8 bytes remain valid within MySQL's 64-character
limit and the host filesystem's path limit. No JavaScript lowercase operation
or permission-filtered absence establishes physical identity.
