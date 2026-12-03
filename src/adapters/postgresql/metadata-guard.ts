import { randomUUID } from 'node:crypto';
import { createError } from '../../core/errors';
import type { SqlDriverResult } from '../../core/runtime/sql-port';
import type { PostgreSQLGuardOperation } from '../../types/internal/postgresql-guard';
import type { PostgreSQLGate, QueryControl } from './driver-protocol';
import type { SessionSnapshot } from './snapshot';
import { singleResult } from './snapshot';
import { PostgreSQLMetadataBudget,queryPostgreSQLMetadata } from './metadata-budget';

// Keep the persisted installation intent identity for the unchanged management protocol.
const protocol = 'monsqlize-pg-guard/1', version = '0.1.0-pg180007', build = 'metadata-4';
export const postgreSQLGuardIdentity=Object.freeze({protocol,version,build,postgresVersion:180007});
const knownBuilds = new Map([[version, build], ['0.1.1-pg180007', 'metadata-5']]);
const channel = "WITH request AS MATERIALIZED (SELECT pg_catalog.set_config('monsqlize_guard.request',$1,true) AS value) SELECT pg_catalog.current_setting('monsqlize_guard.reply') AS reply FROM request WHERE request.value IS NOT NULL";
function unavailable(reason: string): Error { return createError('EXTENSION_UNAVAILABLE', 'PostgreSQL metadata guard is unavailable', { reason }); }
function invalid(): never { throw unavailable('PG_METADATA_GUARD_VERSION_MISMATCH'); }
function record(value: unknown): value is Record<string, unknown> { return !!value && typeof value === 'object' && !Array.isArray(value); }
function exact(value:Record<string,unknown>,keys:readonly string[]):boolean{return Object.keys(value).length===keys.length&&keys.every(key=>Object.prototype.hasOwnProperty.call(value,key));}
function integer(value: unknown): value is string { return typeof value === 'string' && value.length <= 16 && /^(?:0|[1-9][0-9]*)$/.test(value) && Number.isSafeInteger(Number(value)); }

/** Same reserved backend only. Module qualification never installs or loads a
 * library and never calls an application-schema SQL helper. */
export async function executePostgreSQLGuard(gate: PostgreSQLGate, baseline: SessionSnapshot, operation: PostgreSQLGuardOperation, control: QueryControl, budget=new PostgreSQLMetadataBudget()): Promise<SqlDriverResult> {
    try { return await execute(gate,baseline,operation,control,budget); }
    catch(error){budget.fail(error);throw error;}
}
async function execute(gate:PostgreSQLGate,baseline:SessionSnapshot,operation:PostgreSQLGuardOperation,control:QueryControl,budget:PostgreSQLMetadataBudget):Promise<SqlDriverResult>{
    const observed = await queryPostgreSQLMetadata(gate,"SELECT module_name,version FROM pg_catalog.pg_get_loaded_modules() WHERE module_name OPERATOR(pg_catalog.=) 'monsqlize_guard'",[],control,budget);
    if (observed.rows.length === 0) throw unavailable('PG_METADATA_GUARD_REQUIRED');
    const loadedVersion = observed.rows[0]?.[1];
    const loadedBuild = typeof loadedVersion === 'string' ? knownBuilds.get(loadedVersion) : undefined;
    if (observed.rows.length !== 1 || observed.rows[0]?.[0] !== 'monsqlize_guard' || !loadedBuild) invalid();
    if (operation.schema !== baseline.schema) throw createError('MAPPING_STALE', 'PostgreSQL guard namespace does not match its resource');
    const nonce = randomUUID();
    const available=budget.remaining(),maxRows=Math.min(available.maxRows,100000),maxBytes=Math.min(67108864,Math.floor(available.maxBytes/2));
    const wireLimit=Math.floor((available.maxBytes-maxBytes)/6);
    if(maxRows<1||maxBytes<1||wireLimit<1)budget.charge(0,available.maxBytes+1);
    const request = { protocol, opcode: operation.opcode, nonce, schema: baseline.schema, schemaOid: baseline.schemaOid,
        access: operation.access, table: operation.table, key: operation.key, maxRows: String(maxRows), maxBytes: String(maxBytes), build: loadedBuild };
    // Native metadata rows are inside the one bounded wire envelope. The native
    // row budget applies before retention, independently of this wire row count.
    const result = singleResult(await gate.query(channel, [JSON.stringify(request)], { ...control, limits: { maxRows: 1, maxBytes:Math.min(maxBytes,wireLimit) } }));
    if (result.rows.length !== 1 || result.rows[0]?.length !== 1 || typeof result.rows[0][0] !== 'string') invalid();
    budget.charge(0,Buffer.byteLength(result.rows[0][0],'utf8')*6);
    let response: unknown; try { response = JSON.parse(result.rows[0][0]); } catch { invalid(); }
    if (!record(response) || !exact(response,['protocol','opcode','nonce','module','scope','columns','rows','usage']) || response.protocol !== protocol || response.opcode !== operation.opcode || response.nonce !== nonce
        || !record(response.module) || !exact(response.module,['version','build','postgresVersion']) || response.module.version !== loadedVersion || response.module.build !== loadedBuild || response.module.postgresVersion !== 180007
        || !record(response.scope) || !exact(response.scope,['backendPid','databaseOid','schemaOid','roleOid','virtualTransaction']) || response.scope.backendPid !== Number(baseline.backendPid) || response.scope.databaseOid !== baseline.databaseOid
        || response.scope.schemaOid !== baseline.schemaOid || response.scope.roleOid !== baseline.roleOid || typeof response.scope.virtualTransaction !== 'string'
        || !/^[0-9]{1,10}\/[0-9]{1,10}$/.test(response.scope.virtualTransaction) || !record(response.usage) || !exact(response.usage,['rows','bytes']) || !integer(response.usage.rows) || !integer(response.usage.bytes)
        || Number(response.usage.rows) > maxRows || Number(response.usage.bytes) > maxBytes || Number(response.usage.bytes)<Buffer.byteLength(result.rows[0][0],'utf8')
        || !Array.isArray(response.columns) || response.columns.some(column => typeof column !== 'string') || !Array.isArray(response.rows) || response.rows.length>Number(response.usage.rows)
        || response.rows.some(row => !Array.isArray(row) || row.length !== (response.columns as unknown[]).length || row.some(cell => cell !== null && typeof cell !== 'string'))) invalid();
    const widths: Readonly<Record<string, number>> = { relation_metadata: 9, 'table-metadata': 9, objects: 2, 'object-exists': 1, 'function-meta': 5, 'source-read': 6, 'scope-source-read': 4, 'registry-find': 5, 'registry-owner': 1, 'registry-alias-page': 2, 'installed-attestation': 2, status: 0, ddl_guard: 0 };
    if (response.columns.length !== widths[operation.opcode]) invalid();
    budget.charge(Number(response.usage.rows),Number(response.usage.bytes));
    return { columns: response.columns.map(name => ({ name: name as string })), rows: response.rows as (string | null)[][], changes: 0n, lastInsertId: null,
        transactionState: gate.status() === 'T' ? 'active' : gate.status() === 'I' ? 'idle' : 'unknown' };
}
