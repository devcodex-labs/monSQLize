import { createError } from '../../core/errors';
import { snapshotSqlBindings } from '../../core/query/sql-bindings';
import { isPostgreSQLPhysicalName } from './physical-name';
import type { PostgreSQLGuardOperation } from '../../types/internal/postgresql-guard';
export interface SealedPlan { readonly kind: string }
interface PlanData { readonly text: string; readonly bindings: readonly unknown[]; readonly connectionRead: boolean; readonly readOnly: boolean; readonly guard?: PostgreSQLGuardOperation; readonly ddlGuard?: boolean; readonly businessDispatch: boolean; readonly cleanupControl:boolean }
const plans = new WeakMap<SealedPlan, PlanData>();
export type TemplateKind = 'management-guard-status' | 'management-role' | 'management-lock' | 'installed-marker-grant' | 'object-exists' | 'system' | 'objects' | 'meta' | 'table-metadata' | 'source-ddl' | 'catalog-ddl' | 'probe-ddl' | 'probe-revoke' | 'probe-grant' | 'schema-grant' | 'source-grant' | 'catalog-grant' | 'source-insert' | 'source-read' | 'source-probe' | 'source-lock' | 'catalog-lock-read' | 'catalog-lock-write' | 'document-lock-read' | 'document-lock-write' | 'registry-find' | 'registry-owner' | 'registry-alias-page' | 'registry-insert' | 'registry-alias' | 'document-ddl' | 'document-index' | 'next-row' | 'bucket' | 'insert' | 'page' | 'function-meta' | 'scope-source-ddl' | 'scope-source-insert' | 'scope-source-read' | 'scope-source-lock' | 'local-catalog-lock-read' | 'local-gate-read' | 'local-gate-write' | 'transaction-settings' | 'operation-savepoint' | 'operation-release' | 'operation-rollback';
export interface TemplateArgs { readonly schema: string; readonly table?: string; readonly role?: string; readonly generation?: string; readonly values?: readonly unknown[]; readonly access?: 'read' | 'write' }
export function quoteIdentifier(value: string): string {
    if (!isPostgreSQLPhysicalName(value)) throw createError('MAPPING_INVALID', 'PostgreSQL physical name cannot be represented exactly');
    return `"${value.replace(/"/g, '""')}"`;
}
const q = quoteIdentifier;
const positional = (input: readonly unknown[]) => snapshotSqlBindings(input, { backend: 'postgresql', style: 'positional', slots: input.map(() => ({ name: null, used: true })) });
export const sourceProbeBody = "SELECT system_identifier::pg_catalog.text,pg_catalog.current_setting('data_directory') FROM pg_catalog.pg_control_system()";
export function compilePgTemplate(kind: TemplateKind, args: TemplateArgs): SealedPlan {
    const schema = q(args.schema); const source = `${schema}."__msq_source"`; const catalog = `${schema}."__msq_catalog"`;
    const scopeSource = `${schema}."__msq_scope_source"`;
    const table = args.table === undefined ? undefined : `${schema}.${q(args.table)}`;
    let text: string; let connectionRead = false;
    switch (kind) {
        case 'management-role':text='SELECT oid::pg_catalog.text FROM pg_catalog.pg_roles WHERE rolname OPERATOR(pg_catalog.=) $1::pg_catalog.text';connectionRead=true;break;
        case 'management-lock':text='SELECT pg_catalog.pg_try_advisory_lock($1::pg_catalog.int4,$2::pg_catalog.int4)::pg_catalog.text';connectionRead=true;break;
        case 'management-guard-status':text='';connectionRead=true;break;
        case 'installed-marker-grant':if(!args.role)throw createError('INVALID_OPERATION','Missing installation role');text=`GRANT EXECUTE ON FUNCTION monsqlize_guard.authorize_installed() TO ${q(args.role)}`;break;
        case 'object-exists':
        case 'source-read':
        case 'scope-source-read':
        case 'source-probe': text = ''; connectionRead = true; break;
        case 'registry-find':
        case 'registry-owner':
        case 'registry-alias-page': text = ''; break;
        case 'system': text = "SELECT system_identifier::pg_catalog.text,pg_catalog.current_setting('data_directory') FROM pg_catalog.pg_control_system()"; connectionRead = true; break;
        case 'objects': text = "SELECT c.relname::pg_catalog.text,c.oid::pg_catalog.text FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) c.relnamespace WHERE n.nspname OPERATOR(pg_catalog.=) $1::pg_catalog.text AND (c.relname OPERATOR(pg_catalog.=) '__msq_source' OR c.relname OPERATOR(pg_catalog.=) '__msq_scope_source' OR c.relname OPERATOR(pg_catalog.=) '__msq_catalog') ORDER BY c.relname"; connectionRead = true; break;
        case 'meta': text = ''; connectionRead = true; break;
        case 'table-metadata': text = ''; connectionRead = args.access !== 'write'; break;
        case 'source-ddl': text = `CREATE TABLE ${source}(format pg_catalog.int4 PRIMARY KEY CHECK(format OPERATOR(pg_catalog.=) 1),system_identifier pg_catalog.text NOT NULL,database_oid pg_catalog.oid NOT NULL,schema_oid pg_catalog.oid NOT NULL,installation_anchor pg_catalog.text NOT NULL,source_generation pg_catalog.uuid NOT NULL)`; break;
        case 'catalog-ddl': text = `CREATE TABLE ${catalog}(object_generation pg_catalog.uuid PRIMARY KEY,physical_name pg_catalog.text COLLATE pg_catalog."C" NOT NULL UNIQUE,object_oid pg_catalog.oid NOT NULL UNIQUE,aliases pg_catalog.bytea NOT NULL,next_row pg_catalog.int8 NOT NULL,codec_version pg_catalog.int4 NOT NULL)`; break;
        case 'probe-ddl': text = `CREATE FUNCTION ${schema}."__msq_source_probe"() RETURNS TABLE(system_identifier pg_catalog.text,data_directory pg_catalog.text) LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $msq$${sourceProbeBody}$msq$`; break;
        case 'probe-revoke': text = `REVOKE ALL ON FUNCTION ${schema}."__msq_source_probe"() FROM PUBLIC`; break;
        case 'probe-grant': if (!args.role) throw createError('INVALID_OPERATION', 'Missing installation role'); text = `GRANT EXECUTE ON FUNCTION ${schema}."__msq_source_probe"() TO ${q(args.role)}`; break;
        case 'schema-grant': if (!args.role) throw createError('INVALID_OPERATION', 'Missing installation role'); text = `GRANT USAGE,CREATE ON SCHEMA ${schema} TO ${q(args.role)}`; break;
        case 'source-grant': if (!args.role) throw createError('INVALID_OPERATION', 'Missing installation role'); text = `GRANT SELECT ON ${source} TO ${q(args.role)}`; break;
        case 'catalog-grant': if (!args.role) throw createError('INVALID_OPERATION', 'Missing installation role'); text = `GRANT SELECT,INSERT,UPDATE ON ${catalog} TO ${q(args.role)}`; break;
        case 'source-insert': text = `INSERT INTO ${source} VALUES(1,$1,$2::pg_catalog.oid,$3::pg_catalog.oid,$4,$5::pg_catalog.uuid)`; break;
        case 'scope-source-ddl': text = `CREATE TABLE ${scopeSource}(format pg_catalog.int4 PRIMARY KEY CHECK(format OPERATOR(pg_catalog.=) 1),database_oid pg_catalog.oid NOT NULL,schema_oid pg_catalog.oid NOT NULL,source_generation pg_catalog.uuid NOT NULL)`; break;
        case 'scope-source-insert': text = `INSERT INTO ${scopeSource} VALUES(1,$1::pg_catalog.oid,$2::pg_catalog.oid,$3::pg_catalog.uuid)`; break;
        case 'scope-source-lock': text = `LOCK TABLE ${scopeSource} IN ACCESS SHARE MODE`; break;
        case 'local-catalog-lock-read': text = `LOCK TABLE ${scopeSource},${catalog} IN ACCESS SHARE MODE`; break;
        case 'local-gate-read': text = 'SELECT pg_catalog.pg_advisory_xact_lock_shared($1::pg_catalog.int4,$2::pg_catalog.int4)'; break;
        case 'local-gate-write': text = 'SELECT pg_catalog.pg_advisory_xact_lock($1::pg_catalog.int4,$2::pg_catalog.int4)'; break;
        case 'transaction-settings': text = "SELECT pg_catalog.current_setting('transaction_isolation'),pg_catalog.current_setting('transaction_read_only')"; connectionRead = true; break;
        case 'operation-savepoint': text = `SAVEPOINT ${q(args.table!)}`; break;
        case 'operation-release': text = `RELEASE SAVEPOINT ${q(args.table!)}`; break;
        case 'operation-rollback': text = `ROLLBACK TO SAVEPOINT ${q(args.table!)}`; break;
        case 'function-meta': text = "SELECT p.oid::pg_catalog.text FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) p.pronamespace WHERE n.nspname OPERATOR(pg_catalog.=) $1::pg_catalog.text AND p.proname OPERATOR(pg_catalog.=) '__msq_source_probe' AND p.pronargs OPERATOR(pg_catalog.=) 0"; connectionRead = true; break;
        case 'catalog-lock-read': text = `LOCK TABLE ${source},${catalog} IN ACCESS SHARE MODE`; break;
        case 'source-lock': text = `LOCK TABLE ${source} IN ACCESS SHARE MODE`; break;
        case 'catalog-lock-write': text = `LOCK TABLE ${catalog} IN ACCESS EXCLUSIVE MODE`; break;
        case 'document-lock-read': text = `LOCK TABLE ${table} IN ACCESS SHARE MODE`; break;
        case 'document-lock-write': text = `LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE`; break;
        case 'registry-insert': text = `INSERT INTO ${catalog} VALUES($1::pg_catalog.uuid,$2,$3::pg_catalog.oid,$4,0,1)`; break;
        case 'registry-alias': text = `UPDATE ${catalog} SET aliases=$1 WHERE object_generation OPERATOR(pg_catalog.=) $2::pg_catalog.uuid`; break;
        case 'document-ddl': text = `CREATE TABLE ${table}(row_key pg_catalog.int8 PRIMARY KEY,key_digest pg_catalog.bytea NOT NULL,canonical_key pg_catalog.bytea NOT NULL,document_payload pg_catalog.bytea NOT NULL,codec_version pg_catalog.int4 NOT NULL,schema_generation pg_catalog.uuid NOT NULL)`; break;
        case 'document-index': if (!args.generation || !/^[a-f0-9-]{36}$/.test(args.generation)) throw createError('MAPPING_INVALID', 'Missing document generation'); text = `CREATE INDEX ${q('__msq_key_'+args.generation.replace(/-/g,''))} ON ${table}(key_digest)`; break;
        case 'next-row': text = `UPDATE ${catalog} SET next_row=next_row OPERATOR(pg_catalog.+) 1 WHERE object_generation OPERATOR(pg_catalog.=) $1::pg_catalog.uuid RETURNING next_row::pg_catalog.text`; break;
        case 'bucket': text = `SELECT 1::pg_catalog.text FROM ${table} WHERE key_digest OPERATOR(pg_catalog.=) $1::pg_catalog.bytea AND canonical_key OPERATOR(pg_catalog.=) $2::pg_catalog.bytea LIMIT 1`; break;
        case 'insert': text = `INSERT INTO ${table}(row_key,key_digest,canonical_key,document_payload,codec_version,schema_generation) VALUES($1::pg_catalog.int8,$2,$3,$4,1,$5::pg_catalog.uuid)`; break;
        case 'page': {
            const bytes = '(pg_catalog.octet_length(canonical_key)::pg_catalog.int8 OPERATOR(pg_catalog.+) pg_catalog.octet_length(document_payload)::pg_catalog.int8 OPERATOR(pg_catalog.+) 8)';
            const within = `(${bytes} OPERATOR(pg_catalog.<=) $2::pg_catalog.int8 AND $3::pg_catalog.bool)`;
            text = `SELECT row_key::pg_catalog.text,CASE WHEN ${within} THEN canonical_key END,CASE WHEN ${within} THEN document_payload END,codec_version::pg_catalog.text,schema_generation::pg_catalog.text,${bytes}::pg_catalog.text FROM ${table} WHERE $1::pg_catalog.int8 IS NULL OR row_key OPERATOR(pg_catalog.>) $1::pg_catalog.int8 ORDER BY row_key LIMIT 1`; break;
        }
        default: throw createError('INVALID_OPERATION', 'PostgreSQL template is unavailable');
    }
    const input = args.values ?? []; const bindings = positional(input);
    const readOnly = connectionRead || ['catalog-lock-read','document-lock-read','source-lock','registry-find','registry-owner','registry-alias-page','bucket','page','scope-source-lock','local-catalog-lock-read','local-gate-read','operation-savepoint','operation-release','operation-rollback'].includes(kind);
    const guardKinds = ['management-guard-status','objects','object-exists','meta','table-metadata','source-read','scope-source-read','registry-find','registry-owner','registry-alias-page','function-meta','source-probe'];
    const guard: PostgreSQLGuardOperation | undefined = guardKinds.includes(kind) ? Object.freeze({ opcode: kind === 'management-guard-status' ? 'status' : kind === 'meta' ? 'relation_metadata' : kind === 'source-probe' ? 'installed-attestation' : kind,
        schema: args.schema, table: kind === 'meta' || kind === 'object-exists' ? String(input[1]) : kind === 'table-metadata' || kind === 'registry-owner' ? args.table ?? null : null,
        key: kind === 'registry-find' || kind === 'registry-alias-page' || kind === 'registry-owner' ? input[0] == null ? null : String(input[0]) : null,
        access: kind === 'table-metadata' ? args.access ?? 'read' : 'read' }) : undefined;
    const ddlGuard = ['source-ddl','scope-source-ddl','catalog-ddl','document-ddl','document-index','probe-ddl','installed-marker-grant'].includes(kind);
    const businessDispatch = ['source-ddl','scope-source-ddl','catalog-ddl','probe-ddl','probe-revoke','probe-grant','schema-grant','source-grant','catalog-grant','source-insert','scope-source-insert','registry-insert','registry-alias','document-ddl','document-index','next-row','bucket','insert','page','source-probe','installed-marker-grant'].includes(kind);
    const cleanupControl=kind==='operation-rollback'||kind==='operation-release';
    const plan: SealedPlan = Object.freeze({ kind }); plans.set(plan, Object.freeze({ text, bindings, connectionRead, readOnly, guard, ddlGuard, businessDispatch, cleanupControl })); return plan;
}
export function openPlan(plan: SealedPlan): PlanData { const value = plans.get(plan); if (!value) throw createError('INVALID_OPERATION', 'Unregistered PostgreSQL template'); return value; }

interface TableQuery {
    readonly schema: string;
    readonly table: string;
    readonly returning: readonly { readonly column: string; readonly oid: string }[];
    readonly values: ReadonlyMap<string, unknown>;
}
const parameterType = new Map([['16', 'bool'], ['17', 'bytea'], ['20', 'int8'], ['21', 'int2'], ['23', 'int4'], ['25', 'text'], ['1043', 'text'], ['1700', 'numeric']]);
export function compilePostgreSQLTableQuery(args: TableQuery, order?: readonly string[]): SealedPlan {
    const table = `${q(args.schema)}.${q(args.table)}`;
    const physical = (column: string) => `mapped.${q(column)}`;
    const columns = args.returning.map(({ column, oid }) => oid === '17' ? `pg_catalog.encode(${physical(column)},'hex')` : physical(column)).join(',');
    const bindings: unknown[] = [];
    const types = new Map(args.returning.map(({ column, oid }) => [column, parameterType.get(oid)]));
    const bind = (column: string, value: unknown): string => {
        const type = types.get(column);
        if (!type) throw createError('MAPPING_STALE', 'PostgreSQL binding column is outside the proved table layout');
        return `$${bindings.push(value)}::pg_catalog.${type}`;
    };
    const readOnly = order !== undefined;
    let text: string;
    if (order) {
        const predicates = Array.from(args.values, ([column, value]) => value === null
            ? `${physical(column)} IS NULL` : `${physical(column)} OPERATOR(pg_catalog.=) ${bind(column, value)}`);
        const where = predicates.length ? ` WHERE ${predicates.join(' AND ')}` : '';
        const sorting = order.map(column => `${physical(column)} USING OPERATOR(pg_catalog.<)`).join(',');
        text = `SELECT ${columns} FROM ONLY ${table} AS mapped${where} ORDER BY ${sorting} LIMIT 1`;
    } else {
        const names = Array.from(args.values.keys(), q).join(',');
        const parameters = Array.from(args.values, ([column, value]) => bind(column, value)).join(',');
        text = `INSERT INTO ${table} AS mapped (${names}) VALUES(${parameters}) RETURNING ${columns}`;
    }
    const plan = Object.freeze({ kind: readOnly ? 'table-find' : 'table-insert' });
    plans.set(plan, Object.freeze({ text, bindings: positional(bindings), connectionRead: false, readOnly, businessDispatch: true, cleanupControl: false }));
    return plan;
}
