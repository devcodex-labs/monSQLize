import { randomUUID } from 'node:crypto';
import { createError } from '../../core/errors';
import type { SqlDriverResult, SqlExecutionContext, SqlSourcePort, SqlUnitOfWork } from '../../core/runtime/sql-port';
import { beforeSqlUnitReturn } from '../../core/runtime/sql-source';
import type { Resource } from './resources';
import { attachConnectionLocalSource, checkMeta, connectionLocalSourceTypes, registeredSourceTypes, registeredCatalogTypes, runTemplate } from './catalog';
import { compilePgTemplate, sourceProbeBody, type TemplateKind } from './compiler';
import { onPostgreSQLOperationRollback } from './operation';
import { withPostgreSQLUnit } from './operation';
import { contextForSource } from './scope';

export interface ConnectionLocalCatalog { readonly profile: 'connection-local-catalog' }
interface Snapshot {
    readonly kind: 'scope' | 'installed'; readonly sourceOid: string; readonly catalogOid: string;
    readonly row: readonly unknown[]; readonly probe?: readonly unknown[];
}
interface Authority {
    readonly resource: Resource; readonly info: Resource['info']; readonly source: SqlSourcePort;
    known?: Snapshot; readonly staged: WeakMap<SqlUnitOfWork, Snapshot>; readonly observedUnits: WeakSet<SqlUnitOfWork>;
}
const authorities = new WeakMap<ConnectionLocalCatalog, Authority>();
function relation(row: readonly unknown[] | undefined, expected: string | undefined, kind: 'installed' | 'catalog'): string {
    return checkMeta(row,expected,kind === 'installed' ? registeredSourceTypes : registeredCatalogTypes);
}
type Execute = (kind: TemplateKind, values?: readonly unknown[]) => Promise<SqlDriverResult>;
const uuid = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value);
async function snapshot(resource: Resource, execute: Execute): Promise<Snapshot | undefined> {
    const schema = resource.info.schema;
    const local = (await execute('meta',[schema,'__msq_scope_source'])).rows;
    const installed = (await execute('meta',[schema,'__msq_source'])).rows;
    const catalog = (await execute('meta',[schema,'__msq_catalog'])).rows;
    if (!local.length && !installed.length && !catalog.length) {
        if ((await execute('function-meta',[schema])).rows.length) throw createError('MAPPING_INVALID','Unregistered reserved PostgreSQL source probe exists');
        return undefined;
    }
    if (catalog.length !== 1 || local.length + installed.length !== 1) throw createError('MAPPING_INVALID','Reserved PostgreSQL catalog objects have no complete registration');
    const catalogOid = relation(catalog[0],undefined,'catalog');
    if (local.length) {
        const sourceOid = checkMeta(local[0],undefined,connectionLocalSourceTypes);
        const rows = (await execute('scope-source-read')).rows; const row = rows[0];
        if (rows.length !== 1 || !row || row.length !== 4 || row[0] !== '1' || row[1] !== resource.info.databaseOid || row[2] !== resource.info.schemaOid || !uuid(row[3])) throw createError('MAPPING_STALE','Connection-local catalog registration changed');
        return {kind:'scope',sourceOid,catalogOid,row:Object.freeze([...row])};
    }
    const sourceOid = relation(installed[0],undefined,'installed');
    const rows = (await execute('source-read')).rows; const row = rows[0];
    const probe = (await execute('function-meta',[schema])).rows[0];
    if (rows.length !== 1 || !row || row.length !== 6 || row[0] !== '1' || typeof row[1] !== 'string' || !/^\d+$/.test(row[1]) || row[2] !== resource.info.databaseOid || row[3] !== resource.info.schemaOid || typeof row[4] !== 'string' || !row[4] || !uuid(row[5]) || !probe || typeof probe[0] !== 'string' || typeof probe[1] !== 'string' || probe[2] !== 'true' || probe[3] !== sourceProbeBody || probe[4] !== '{search_path=pg_catalog}') throw createError('MAPPING_STALE','Installed catalog registration is invalid');
    // Stored system identifier/anchor remain registration data here. They do
    // not certify this connection's physical deployment or enable sharing.
    return {kind:'installed',sourceOid,catalogOid,row:Object.freeze([...row]),probe:Object.freeze([...probe])};
}
function same(left: Snapshot, right: Snapshot): boolean {
    return left.kind === right.kind && left.sourceOid === right.sourceOid && left.catalogOid === right.catalogOid && JSON.stringify(left.row) === JSON.stringify(right.row) && JSON.stringify(left.probe) === JSON.stringify(right.probe);
}
function stage(data: Authority, unit: SqlUnitOfWork, current: Snapshot): void {
    const previous=data.staged.get(unit);data.staged.set(unit,current);
    onPostgreSQLOperationRollback(unit,()=>{if(data.staged.get(unit)===current){if(previous)data.staged.set(unit,previous);else data.staged.delete(unit);}});
    if(!data.observedUnits.has(unit)){data.observedUnits.add(unit);beforeSqlUnitReturn(data.source,unit,evidence=>{const committed=data.staged.get(unit);if(evidence.commit==='confirmed'&&committed)data.known=committed;data.staged.delete(unit);});}
}
export function isConnectionLocalCatalog(value: unknown): value is ConnectionLocalCatalog { return !!value && typeof value === 'object' && authorities.has(value as ConnectionLocalCatalog); }
export async function openConnectionLocalCatalog(resource: Resource, control: Pick<SqlExecutionContext,'signal'|'deadlineMs'> = {}): Promise<{source: SqlSourcePort; authority: ConnectionLocalCatalog}> {
    // Idle, trusted built-in catalog probes can establish absence without
    // planning application relations or requiring a server module for connect.
    const reserved = await resource.connectionProbe(compilePgTemplate('objects',{schema:resource.info.schema,values:[resource.info.schema]}));
    const empty = reserved.rows.length === 0;
    if (empty && (await resource.connectionProbe(compilePgTemplate('function-meta',{schema:resource.info.schema,values:[resource.info.schema]}))).rows.length) throw createError('MAPPING_INVALID','Unregistered reserved PostgreSQL source probe exists');
    const source = attachConnectionLocalSource(resource);
    const context = Object.freeze({...contextForSource(source,'open-local-catalog'),...control});
    const initial = empty ? undefined : await withPostgreSQLUnit(source,context,unit => snapshot(resource,(kind,values) => runTemplate(resource,unit,context,kind,{schema:resource.info.schema,values})));
    const authority: ConnectionLocalCatalog = Object.freeze({profile:'connection-local-catalog'});
    authorities.set(authority,{resource,info:resource.info,source,known:initial,staged:new WeakMap(),observedUnits:new WeakSet()}); return {source,authority};
}
export async function validateConnectionLocalCatalog(resource: Resource, unit: SqlUnitOfWork, context: SqlExecutionContext, authority: ConnectionLocalCatalog, write: boolean, target?: string): Promise<boolean> {
    const data = authorities.get(authority);
    if (!data || data.resource !== resource || data.info !== resource.info || context.source !== data.source.source || context.leaseId !== data.source.leaseId) throw createError('TRANSACTION_SCOPE_MISMATCH','Connection-local catalog has no authority for this live resource');
    const execute: Execute = (kind,values) => runTemplate(resource,unit,context,kind,{schema:resource.info.schema,values});
    const oid = (value: string): number => Number(BigInt.asIntN(32,BigInt(value)));
    await execute(write?'local-gate-write':'local-gate-read',[oid(resource.info.databaseOid),oid(resource.info.schemaOid)]);
    let observed = await snapshot(resource,execute); const staged = data.staged.get(unit);
    if (data.known && (!observed || !same(data.known,observed)) || staged && (!observed || !same(staged,observed))) throw createError('MAPPING_STALE','Connection-local catalog belongs to another registration generation');
    if (!observed) {
        if (!write) return false;
        if (target && (await execute('object-exists',[resource.info.schema,target])).rows.length) throw createError('MAPPING_INVALID','Unregistered existing PostgreSQL object cannot be adopted');
        const generation = randomUUID(); await execute('scope-source-ddl'); await execute('catalog-ddl');
        await execute('scope-source-insert',[resource.info.databaseOid,resource.info.schemaOid,generation]);
        observed = await snapshot(resource,execute); if (!observed) throw createError('MAPPING_STALE','Connection-local catalog creation was not observed');
        stage(data,unit,observed);
    } else if (!staged && !data.known) {
        // First observation and creation obey the same settlement boundary;
        // an aborted first read cannot publish a permanent registration pin.
        stage(data,unit,observed);
    }
    if (write) { await execute(observed.kind==='scope'?'scope-source-lock':'source-lock'); await execute('catalog-lock-write'); }
    else await execute(observed.kind==='scope'?'local-catalog-lock-read':'catalog-lock-read');
    const locked = await snapshot(resource,execute);
    if (!locked || !same(observed,locked)) throw createError('MAPPING_STALE','PostgreSQL catalog changed before its protected access');
    return true;
}
