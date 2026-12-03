# Approved local installations

This page describes the four-backend development candidate. It does not declare completed four-backend acceptance or support in an earlier published version. Business methods remain on the same `MonSQLize` API and select the adapter through `type`. Administrative setup is separate from business configuration.

## PostgreSQL conditions

Ordinary PostgreSQL connections have connection-local identity guarantees. An explicitly approved local installation additionally binds the actual Windows server process, executable, data directory, native system identity and registered source objects. A server-reported directory or matching connection string alone does not establish this approval.

The current local qualification is Windows x64 and PostgreSQL 18.7 with the matching controlled guard module. Protected current-metadata paths require it even in ordinary mode; approved-local mode additionally requires explicit OS approval. An empty schema with no explicit mapping, or a session that has not accessed protected objects, does not unconditionally require the module. An administrator must deploy and qualify it explicitly and grant its required ordinary marker privileges. `connect()` and CRUD never install a module, load server code or grant roles. Hosted environments that prohibit it cannot assume these guarantees.

## MySQL protected-write conditions

Necessary protected paths in the MySQL development candidate may use a companion native server component to verify current indirect effects on the actual business connection. The server must permit installation of the matching component and maintenance of its ABI, distribution and upgrade/recovery process. Hosted environments that prohibit installation and have no equivalent proof cannot assume these complete write guarantees. Ordinary connections do not acquire strong physical identity from the component.

The development companion in `packages/mysql-guard` now has an offline build and explicit administrator installation script. Its finite qualification covers one exact Windows x64 MySQL 8.4.13 publisher build and the fixed metadata tables `__msq_scope_catalog` and `__msq_row_counters`; it does not establish complete adapter or general SQL protection. The package README records exact input hashes, ABI derivation, calling protocol, upgrade and recovery conditions. `connect()` and business CRUD never install components, load server code, grant privileges or replace the server. Read paths independently proved to have no business writes or unreviewed indirect effects can be qualified separately; arbitrary SELECT statements, views or routines are not automatically admitted. Business methods and adapter selection through `type` remain unified.

### MySQL raw access

An eligible writable, SDK-owned source reserves a separate MySQL connection before publishing the synchronous `db.raw()` and `collection.raw()` accessors. Both accessors enforce every configured raw rule because table grants can change for an already connected account, and definer objects can reach other schemas. An explicit raw allow rule is evaluated under the existing write path policy. [MySQL privilege changes](https://dev.mysql.com/doc/refman/8.4/en/privilege-changes.html)

## Explicit setup and a fresh business process

The administrative entry is `monsqlize/administration`, available through both `require` and `import`. It exports `installLocalPostgreSQL`, `resumeLocalPostgreSQL` and `bootstrapLocalInstallations`.

```ts
import { installLocalPostgreSQL } from 'monsqlize/administration';

await installLocalPostgreSQL({
  endpoint: {
    host: '127.0.0.1', port: 5432, database: 'app', user: 'administrator',
    tls: { mode: 'disable' }
  },
  schema: 'app', businessRole: 'app_user',
  approvedDataDirectory: 'D:/PostgreSQL/data',
  approvedExecutable: 'D:/PostgreSQL/bin/postgres.exe',
  manifestPath: 'D:/app-approvals/postgresql.json',
  grantInstalledAuthorization: true,
  connectTimeoutMS: 30000
});
```

The directory, schema and business role must already exist. Use an administrative endpoint authorized for this explicit setup. `grantInstalledAuthorization` defaults to `false`; selecting `true` additionally grants the separate installed-attestation marker. Recovery must keep the original normalized choice.

The installer process can then exit. In the business process:

```ts
import MonSQLize from 'monsqlize';
import { bootstrapLocalInstallations } from 'monsqlize/administration';

const db = new MonSQLize({
  type: 'postgresql', database: 'app',
  config: {
    schema: 'app',
    source: { endpoint: {
      host: '127.0.0.1', port: 5432, database: 'app', user: 'app_user',
      tls: { mode: 'disable' }
    } }
  }
});
await bootstrapLocalInstallations(db, {
  installations: [{ type: 'postgresql',
    manifestPath: 'D:/app-approvals/postgresql.json',
    scopes: [{ pool: null, database: 'app' }]
  }],
  timeoutMS: 30000
});
await db.connect();
await db.collection('items').insertOne({ _id: 'example', value: 1 });
await db.close();
```

`database` in `scopes` is the logical database alias; `pool: null` selects the default pool. Declare the complete intended scopes before admission. The exact Root must come from the same installed package and module format as its bootstrap function. A CJS Root cannot borrow an ESM Root's approval or transaction session. No user-level approval directory is searched automatically.

PostgreSQL physical database, user, schema and publication names preserve quoted whitespace and exact UTF-8 within the qualified 63-byte name limit. An explicitly declared logical alias remains nonblank. With no explicit alias, the default scope still uses the actual database name, including whitespace; use that exact name in bootstrap scopes and existing-scope selectors. For an injected Client, admission observes the actual name before registering it. This does not create an alias through a selector. Managed schema names with the reserved `__msq_` prefix, in either case, are rejected by both configuration and administration.

## Parameters and lifecycle

Install and resume require `endpoint`, `schema`, `businessRole`, `approvedDataDirectory`, `approvedExecutable` and `manifestPath`. Resume additionally requires `installationId`. Optional `signal` is a real `AbortSignal`; `connectTimeoutMS` defaults to 10000 and must be an integer from 1 to 300000. The timeout covers the entire call.

Bootstrap requires a real PostgreSQL Root and nonempty `installations`. Each entry requires `type: 'postgresql'`, `manifestPath` and nonempty `scopes`; each scope requires `pool` and `database`. Its optional `timeoutMS` has the same default and range. There are at most 64 entries and 256 total scopes. Unknown fields, proxies and accessors are rejected without invoking them.

Bootstrap publishes approvals atomically after complete validation. A failed explicit bootstrap prevents silent ordinary fallback. Before admission, the same complete approval and scope set is idempotent; conflicting replacement is rejected. Initialization freezes when the first admission starts, including when connection subsequently fails. Closing unfinished initialization cancels publication and leaves that Root requiring approval; it cannot retry bootstrap or reconnect in ordinary mode. Create a fresh Root for a new initialization. Successfully initialized Roots retain approved facts across normal close and reconnect, which revalidates the source. Named pools, dynamic pool admission and authorization updates remain unfinished obligations in this same full requirement; initialization freezing does not remove them from scope.

## Recovery, errors and retained files

Failures can contain `details.recovery.manifestPath` and `details.recovery.installationId`. These locate the original intent; they do not grant authority. If the process exits before returning an error, the fixed `<manifestPath>.pending` journal contains the locator. Call `resumeLocalPostgreSQL` with the original options and that `installationId`. Never edit a manifest or journal to adopt another installation.

Recovery first verifies the old owner and server session lock have stopped, then checks the native module, OS approval, role OID, source generation and registered objects. Matching committed objects preserve their original generation and OIDs. Only proven complete absence allows a new attempt and generation, recorded before DDL. Partial or conflicting objects are rejected. Existing final manifest bytes are never overwritten.

| Condition | Result |
| --- | --- |
| Previous owner, connection or I/O is still active | `INVALID_OPERATION`, reason `INSTALLATION_BUSY` |
| Database committed; final file publication failed | `context.phase: 'post'`, `context.outcome: 'committed'`; explicit recovery |
| COMMIT acknowledgement is unproved | `context.phase: 'commit'`, `context.outcome: 'unknown'`; no blind recreation |
| Conflicting intent, plan or reserved objects | `MAPPING_INVALID` or `MAPPING_STALE`; preserve original material |
| Missing, wrong-version or unauthorized guard | `EXTENSION_UNAVAILABLE` with its deployment reason |
| JSON or staging capacity exhausted | `RESOURCE_LIMIT`; preserve original material and actual commit outcome |

A confirmed transaction result remains confirmed if its connection subsequently fails; that connection is quarantined. Authentication uses a read-only SQL transaction. A post-authentication failure can therefore report `post/committed` together with `details.authenticationTransaction: 'read-only'` and `details.sourceAdmission: 'not-admitted'`. This does not report an installation or business write as committed, and no usable source is returned. A missing COMMIT acknowledgement still reports `commit/unknown`.

Each JSON file is limited to 1 MiB. A call permits 16 MiB of actual cumulative JSON reads plus one overflow probe byte, including retained staging verification. The journal permits 64 complete versions. Each final or journal publication has eight fixed staging names, `.tmp-000001` through `.tmp-000008`. Complete exact content can be verified and reused; partial or foreign content occupies a slot. The SDK retains these links, including after success, instead of deleting a path that another writer could replace. Capacity is checked before new catalog DDL. Filesystems that cannot provide non-overwriting hard links report their actual error.

Cancellation or timeout does not prove native I/O stopped. An error's frozen `details.cleanupReceipt` exposes `id`, current `state`, `ownerClosed` and retained `failures`; it contains no recovery or source capability. Cleanup can remain pending after the caller returns. Do not remove retained files while an owner, server lock or I/O is active. No directory-wide cleanup is performed automatically.

These administration guarantees do not substitute for unfinished table, SQL, capture or other backend acceptance. MySQL and PostgreSQL, together with SQLite and MongoDB regression, belong to this same complete requirement. MySQL setup conditions and later additional database adapters must each be documented under the shared configuration and capability contract.
