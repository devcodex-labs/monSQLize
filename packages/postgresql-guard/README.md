# PostgreSQL server metadata guard

This package is an in-development controlled server component, not a Node.js
driver and not a general SQL executor. The currently qualified build target is
Windows x64 with the exact PostgreSQL 18.7 publisher headers and server. Other
server versions and platforms have not been qualified.

Build explicitly with `node build.cjs --sdk=PATH --compiler=PATH --output=NEW_PATH`.
The current compiler is Zig 0.15.2, using the publisher's PostgreSQL import
library. The script does not download dependencies, install files, connect to a
server, or grant privileges. Build success alone does not establish qualification.

A trusted administrator installs the qualified DLL in that server's `lib`
directory and explicitly executes `install.sql`. The administrator grants only
the selected business roles schema USAGE and EXECUTE on `authorize()`, and sets
their `session_preload_libraries` while preserving existing libraries. Existing
connections do not acquire this condition automatically. The SDK must not LOAD,
install, reconfigure, reconnect, or grant privileges on a borrowed connection.

The metadata-2 build adds a separate `authorize_installed()` marker. Ordinary
metadata grants do not authorize it. Grant it explicitly only for an approved
installation consumer; the complete installation authentication span needs both
metadata and installed permissions. The installed operation returns the actual
backend system identifier and data directory, then the SDK separately verifies
the approved local OS identity before attachment. It never executes the old
application-schema source-probe body.

For an existing metadata-1 installation, drain backends that loaded its DLL,
replace the qualified library, and explicitly run
`upgrade-0.1.0-metadata-2.sql`. On Windows, an old backend may keep the DLL mapped
and prevent replacement. Preserve other session preload entries. The upgrade
does not add role-specific EXECUTE grants or rewrite installation manifests.

The marker function is not called by the protocol. Native code checks its
current trusted C definition and EXECUTE authorization. A fixed private GUC
channel dispatches bounded catalog operations in the same backend and business
transaction. Native current metadata snapshots do not replace RR/Serializable
business snapshots or allocate persistent transaction IDs solely for reads.

The implementation holds namespace and relation protection through transaction
settlement. Control reads serialize with `ShareRowExclusive`; document reads use
`ShareUpdateExclusive`. These modes can serialize competing readers. A returned
JSON envelope does not establish durable source identity or authorize a later
unprotected operation. Managed creation also requires a current DDL callback
gate. Unknown DDL callbacks are not executed merely to inspect their effects.

The fixed managed shape rejects application triggers, RLS, expression/partial
indexes, custom access methods and opclasses. Safe additional built-in indexes
remain admissible. Native SQL/table dependency qualification and installed
source attestation remain separate obligations in the same overall task.

The `metadata-3` build retains the same protocol and marker schema. Its bounded
writers charge native conversion, JSON buffer growth and final SPI copying
before allocation. Fixed source-probe settings keep their exact representation;
large alternate arrays are rejected without unbounded array output. Drain old
loaded backends before replacing the DLL. Existing metadata-2 marker definitions
do not need another SQL migration; metadata-1 still needs the explicit upgrade
above. SDK operation accounting additionally bounds decoded wire and cumulative
metadata work independently of the public business-result row limit. These are
allocation and work allowances, not a whole PostgreSQL backend RSS guarantee.

The `metadata-4` build adds protected ordinary-table proof. It includes actual
not-null constraint validity, the effective role's insert privilege and the
server/client UTF-8 check. It can also check document-directory ownership by
physical name and OID. It keeps the marker schema introduced by `metadata-2`.

The `metadata-5` build reports bounded column-default metadata for a locked
ordinary table. The SDK lets PostgreSQL apply a built-in constant when the
active mapping can represent it. Unsupported expressions and nonfinite numeric
values require explicit input. Keep explicit values with `metadata-4`.

Upgrade the SDK while `metadata-4` is still loaded. Drain old backends before
replacing the native library with `metadata-5`. Enable omission after the new
guard is loaded. For rollback, restore explicit values in callers, drain the
backends, and reinstall the `metadata-4` library before downgrading the SDK.
The marker definitions are unchanged.

No production readiness or complete four-backend acceptance is claimed here.
User documentation in both languages is pending the adapter integration and
actual public-root acceptance; this development README is not a support matrix.
