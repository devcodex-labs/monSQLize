import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import {stat as statFile} from 'node:fs/promises';
import { createError } from '../../core/errors';
import { join } from 'node:path';
import { approveWindowsLocalInstallation, approveWindowsLocalInstallationAsync, consumeWindowsLocalPeer, reopenWindowsLocalApproval, reopenWindowsLocalApprovalAsync, windowsLocalApprovalRecord, type WindowsLocalInstallationApproval } from '../../core/platform/windows-local-peer';
import { administrativeRecord,type AdministrativeControl } from '../../core/runtime/administration-input';
import type { SourceBinding } from '../../core/runtime/ports';
import type { SqlExecutionContext, SqlSourcePort, SqlUnitOfWork } from '../../core/runtime/sql-port';
import { compilePgTemplate, sourceProbeBody, type TemplateKind, type TemplateArgs } from './compiler';
import type { Resource } from './resources';
import { contextForSource } from './scope';
import { withPostgreSQLUnit } from './operation';
import { checkPostgreSQLManagedSafety } from './managed-safety';
import type {PostgreSQLInstallationManifest,PostgreSQLInstallationSession} from '../../types/internal/postgresql-installation';

export interface LocalInstallation { readonly profile: 'approved-local-windows' }
interface InstallationData { readonly dataDirectory: string; readonly localApproval: WindowsLocalInstallationApproval; readonly anchor: string; readonly systemId: string; readonly databaseOid: string; readonly schemaOid: string; readonly sourceGeneration: string; readonly sourceOid: string; readonly catalogOid: string; readonly functionOid: string; readonly functionOwner: string; readonly schema: string }
const installations = new WeakMap<LocalInstallation, InstallationData>();
const installationSessions=new WeakMap<PostgreSQLInstallationSession,{resource:Resource;source:SqlSourcePort;context:SqlExecutionContext;base:Omit<InstallationData,'sourceGeneration'|'sourceOid'|'catalogOid'|'functionOid'|'functionOwner'>}>();
export interface SourceAttachmentReceipt { readonly kind: 'postgresql-authenticated-source' }
const attachments = new WeakMap<SourceAttachmentReceipt, { readonly resource: Resource; readonly info: Resource['info']; readonly binding: SourceBinding }>();
function attachment(resource: Resource, binding: SourceBinding): SourceAttachmentReceipt {
    const receipt: SourceAttachmentReceipt = Object.freeze({ kind: 'postgresql-authenticated-source' });
    attachments.set(receipt, { resource, info: resource.info, binding: Object.freeze({ ...binding }) }); return receipt;
}
/** Ordinary scopes are isolated to this exact admitted live resource. No caller
 * binding, server UUID or durable recovery authority is accepted here. */
export function attachConnectionLocalSource(resource: Resource): SqlSourcePort {
    const nonce = randomUUID();
    return resource.attach(attachment(resource, Object.freeze({ physicalSourceId: `postgresql:connection-local:${nonce}`,
        generation: randomUUID(), namespace: resource.info.schema, proof: 'connection-local', codecVersion: 'logical-v1-bytea' })));
}
/** Consumer only. The issuer is private to the actual installation/authentication paths. */
export function consumeSourceAttachment(receipt: SourceAttachmentReceipt, resource: Resource): SourceBinding {
    const value = attachments.get(receipt);
    if (!value || value.resource !== resource || value.info !== resource.info) throw createError('INVALID_OPERATION', 'PostgreSQL source has no private authentication receipt');
    attachments.delete(receipt); return value.binding;
}
const digest = (value: string): string => createHash('sha256').update(value).digest('hex');
function directoryAnchor(path: string): string {
    if (process.platform !== 'win32') throw createError('CONNECTION_FAILED', 'Local Windows installation profile is unavailable');
    const stat = statSync(realpathSync(path), { bigint: true });
    if (!stat.isDirectory() || !stat.dev || !stat.ino) throw createError('CONNECTION_FAILED', 'Local installation has no actual directory identity');
    return digest(`windows-volume-file:${stat.dev}:${stat.ino}`);
}
function data(value: LocalInstallation): InstallationData { const result = installations.get(value); if (!result) throw createError('CONNECTION_FAILED', 'Unregistered installation attestation'); return result; }
export function physicalBytes(value: unknown): Buffer {
    if (typeof value !== 'string' || !/^\\x(?:[0-9a-f]{2})*$/.test(value)) throw createError('VALUE_DECODE_FAILED', 'Invalid PostgreSQL bytea physical value');
    return Buffer.from(value.slice(2), 'hex');
}
export function sourceBinding(installation: LocalInstallation): SourceBinding {
    const value = data(installation);
    return Object.freeze({ physicalSourceId: `postgresql:${value.systemId}:${value.databaseOid}:${value.schemaOid}:${value.anchor}`, generation: value.sourceGeneration, namespace: value.schema, proof: 'verified', codecVersion: 'logical-v1-bytea' });
}
export function installationDatabaseIdentity(installation: LocalInstallation): string {
    const { systemId, databaseOid, anchor } = data(installation);
    return `postgresql:${systemId}:${databaseOid}:${anchor}`;
}
export function installationDetails(installation: LocalInstallation): Readonly<Omit<InstallationData, 'dataDirectory' | 'localApproval'>> { const { dataDirectory: _, localApproval: __, ...rest } = data(installation); return Object.freeze(rest); }
/** Complete approved facts for deterministic Root bootstrap conflict checks;
 * these facts alone cannot construct a private installation receipt. */
export function installationApprovalFacts(installation:LocalInstallation):unknown{
    const value=data(installation);return Object.freeze({dataDirectory:value.dataDirectory,...installationDetails(installation),localApproval:windowsLocalApprovalRecord(value.localApproval)});
}
function manifest(value:InstallationData):PostgreSQLInstallationManifest{const{localApproval,...persistent}=value;return Object.freeze({version:2,...persistent,localApproval:windowsLocalApprovalRecord(localApproval)});}
export function installationManifest(installation:LocalInstallation):PostgreSQLInstallationManifest{return manifest(data(installation));}
/** A separate administrative connection proves actual local deployment before
 * any managed DDL. Its private source can never become a business receipt. */
export async function prepareLocalInstallationSession(resource:Resource,approvedDirectory:string,approvedExecutable:string,control:AdministrativeControl):Promise<PostgreSQLInstallationSession>{
    const localApproval=await approveWindowsLocalInstallationAsync(approvedDirectory,approvedExecutable,control);control.check();
    const system=(await resource.connectionProbe(compilePgTemplate('system',{schema:resource.info.schema}))).rows[0];
    if(!system||typeof system[0]!=='string'||typeof system[1]!=='string')throw createError('CONNECTION_FAILED','Actual PostgreSQL deployment facts are unavailable');
    const actual=await control.wait(statFile(system[1],{bigint:true}));const approval=windowsLocalApprovalRecord(localApproval);
    if(!actual.isDirectory()||String(actual.dev)!==approval.directory.dev||String(actual.ino)!==approval.directory.ino)throw createError('CONNECTION_FAILED','Actual PostgreSQL data directory does not match its explicit approval');
    consumeWindowsLocalPeer(resource.observeLocalPeer(localApproval,{dataDirectory:system[1],pidFile:join(system[1],'postmaster.pid'),pidFileFormat:'postgresql-postmaster-v1',deadlineMs:control.deadlineMs}),localApproval);control.check();
    const source=resource.attach(attachment(resource,{physicalSourceId:`postgresql:installation-session:${randomUUID()}`,generation:randomUUID(),namespace:resource.info.schema,proof:'connection-local',codecVersion:'installation-only'}));
    const context=Object.freeze({...makeContext(source,control.operationId),signal:control.signal,deadlineMs:control.deadlineMs});
    await withPostgreSQLUnit(source,context,async unit=>{
        await runTemplate(resource,unit,context,'management-guard-status',{schema:resource.info.schema});
        const actual=(await runTemplate(resource,unit,context,'source-probe',{schema:resource.info.schema})).rows[0];
        if(!actual||actual[0]!==system[0]||actual[1]!==system[1])throw createError('CONNECTION_FAILED','Actual PostgreSQL native deployment identity changed');
    });
    const session:PostgreSQLInstallationSession=Object.freeze({kind:'postgresql-installation-session'});
    installationSessions.set(session,{resource,source,context,base:{dataDirectory:approval.directory.path,localApproval,anchor:digest(`windows-volume-file:${approval.directory.dev}:${approval.directory.ino}`),systemId:system[0],databaseOid:resource.info.databaseOid,schemaOid:resource.info.schemaOid,schema:resource.info.schema}});return session;
}
function installationSession(session:PostgreSQLInstallationSession){const value=installationSessions.get(session);if(!value)throw createError('INVALID_OPERATION','Installation session has no genuine administrative producer');return value;}
export function localInstallationSessionFacts(session:PostgreSQLInstallationSession){const{base}=installationSession(session);const{localApproval,...facts}=base;return Object.freeze({...facts,localApproval:windowsLocalApprovalRecord(localApproval)});}
export async function localInstallationBusinessRole(session:PostgreSQLInstallationSession,role:string):Promise<string>{
    const{resource,source,context,base}=installationSession(session);
    const result=await withPostgreSQLUnit(source,context,unit=>runTemplate(resource,unit,context,'management-role',{schema:base.schema,values:[role]}));
    const value=result.rows[0]?.[0];if(result.rows.length!==1||typeof value!=='string')throw createError('INVALID_ARGUMENT','Business role must already exist in this PostgreSQL deployment');return value;
}
export async function createLocalCatalogInSession(session:PostgreSQLInstallationSession,businessRole:string,generation:string,grantInstalled:boolean,beforeCommit:(record:PostgreSQLInstallationManifest)=>Promise<void>,expectedRoleOid?:string):Promise<PostgreSQLInstallationManifest>{
    const{resource,source,context,base}=installationSession(session);
    return withPostgreSQLUnit(source,context,async unit=>{
        const execute=(kind:TemplateKind,values?:readonly unknown[])=>runTemplate(resource,unit,context,kind,{schema:base.schema,role:businessRole,values});
        if((await execute('objects',[base.schema])).rows.length||(await execute('function-meta',[base.schema])).rows.length)throw createError('MAPPING_INVALID','Reserved PostgreSQL objects cannot be adopted by a new installation');
        await execute('source-ddl');await execute('catalog-ddl');await execute('probe-ddl');await execute('probe-revoke');
        await execute('schema-grant');await execute('source-grant');await execute('catalog-grant');if(grantInstalled)await execute('installed-marker-grant');
        await execute('source-insert',[base.systemId,base.databaseOid,base.schemaOid,base.anchor,generation]);
        const sourceMeta=await execute('meta',[base.schema,'__msq_source']),catalogMeta=await execute('meta',[base.schema,'__msq_catalog']);
        const fn=(await execute('function-meta',[base.schema])).rows[0];if(!fn||typeof fn[0]!=='string'||typeof fn[1]!=='string'||fn[2]!=='true'||fn[3]!==sourceProbeBody||fn[4]!=='{search_path=pg_catalog}')throw createError('MAPPING_STALE','Installed PostgreSQL compatibility marker was not observed');
        const record=manifest({...base,sourceGeneration:generation,sourceOid:checkMeta(sourceMeta.rows[0],undefined,sourceTypes),catalogOid:checkMeta(catalogMeta.rows[0],undefined,catalogTypes),functionOid:fn[0],functionOwner:fn[1]});
        if(expectedRoleOid!==undefined&&(await execute('management-role',[businessRole])).rows[0]?.[0]!==expectedRoleOid)throw createError('MAPPING_STALE','Business role identity changed during installation');
        await beforeCommit(record);return record;
    });
}
/** Recovery observes current complete shape, OIDs and generation. Presence
 * alone never adopts reserved tables or a compatibility function. */
export async function inspectLocalCatalogInSession(session:PostgreSQLInstallationSession,expected?:PostgreSQLInstallationManifest):Promise<'absent'|'matching'>{
    const{resource,source,context,base}=installationSession(session);
    return withPostgreSQLUnit(source,context,async unit=>{
        const execute=(kind:TemplateKind,values?:readonly unknown[])=>runTemplate(resource,unit,context,kind,{schema:base.schema,values});
        const objects=(await execute('objects',[base.schema])).rows,fn=(await execute('function-meta',[base.schema])).rows[0];
        if(!objects.length&&!fn)return'absent';
        if(!expected||objects.length!==2||!fn||expected.systemId!==base.systemId||expected.databaseOid!==base.databaseOid||expected.schemaOid!==base.schemaOid||expected.anchor!==base.anchor||expected.schema!==base.schema)throw createError('MAPPING_INVALID','Existing PostgreSQL installation does not match the recovery intent');
        checkMeta((await execute('meta',[base.schema,'__msq_source'])).rows[0],expected.sourceOid,sourceTypes);checkMeta((await execute('meta',[base.schema,'__msq_catalog'])).rows[0],expected.catalogOid,catalogTypes);
        const rows=(await execute('source-read')).rows;
        if(rows.length!==1||JSON.stringify(rows[0])!==JSON.stringify(['1',base.systemId,base.databaseOid,base.schemaOid,base.anchor,expected.sourceGeneration])||fn[0]!==expected.functionOid||fn[1]!==expected.functionOwner||fn[2]!=='true'||fn[3]!==sourceProbeBody||fn[4]!=='{search_path=pg_catalog}')throw createError('MAPPING_STALE','Actual PostgreSQL installation generation or compatibility registration changed');
        return'matching';
    });
}
export function makeContext(source: SqlSourcePort, operationId: string): SqlExecutionContext { return contextForSource(source, operationId); }
export function runTemplate(resource: Resource, unit: SqlUnitOfWork, context: SqlExecutionContext, kind: TemplateKind, args: TemplateArgs) {
    return unit.execute(context, resource.execution(compilePgTemplate(kind, args), context));
}
export function checkMeta(row: readonly unknown[] | undefined, expectedOid: string | undefined, types: readonly number[]): string {
    if (!row || typeof row[0] !== 'string' || expectedOid !== undefined && row[0] !== expectedOid || row[1] !== 'r' || row[2] !== 'p' || row[3] !== 'false' || row[4] !== 'false' || row[7] !== '0') throw createError('MAPPING_STALE', 'PostgreSQL relation identity or object profile changed');
    checkPostgreSQLManagedSafety(row[8]);
    let columns: unknown; let constraints: unknown;
    try { columns = JSON.parse(String(row[5])); constraints = JSON.parse(String(row[6])); } catch { throw createError('MAPPING_STALE', 'PostgreSQL relation shape is unproven'); }
    const names = types === sourceTypes ? ['format','system_identifier','database_oid','schema_oid','installation_anchor','source_generation'] : types === connectionLocalSourceTypes ? ['format','database_oid','schema_oid','source_generation'] : types === catalogTypes ? ['object_generation','physical_name','object_oid','aliases','next_row','codec_version'] : ['row_key','key_digest','canonical_key','document_payload','codec_version','schema_generation'];
    const expectedConstraints = types === sourceTypes || types === connectionLocalSourceTypes ? ['CHECK ((format = 1))','PRIMARY KEY (format)'] : types === catalogTypes ? ['PRIMARY KEY (object_generation)','UNIQUE (object_oid)','UNIQUE (physical_name)'] : ['PRIMARY KEY (row_key)'];
    if (!Array.isArray(columns) || columns.length !== types.length || columns.some((column, index) => !Array.isArray(column) || column[0] !== names[index] || column[1] !== String(types[index]) || column[2] !== true || column[3] !== false || column[4] !== '') || !Array.isArray(constraints) || JSON.stringify([...constraints].sort()) !== JSON.stringify(expectedConstraints.sort())) throw createError('MAPPING_STALE', 'PostgreSQL relation storage columns changed', { observedColumns: columns, observedConstraints: constraints });
    return row[0];
}
const sourceTypes = [23, 25, 26, 26, 25, 2950]; const catalogTypes = [2950, 25, 26, 17, 20, 23];
export const registeredSourceTypes = sourceTypes;
export const registeredCatalogTypes = catalogTypes;
export const connectionLocalSourceTypes = [23, 26, 26, 2950];
export const documentTypes = [20, 17, 17, 17, 23, 2950];

/** Internal installer path, not a public configuration surface. No business resource is attached here. */
export async function installLocalCatalog(resource: Resource, approvedDataDirectory: string, manifestPath: string, businessRole: string, approvedExecutable: string): Promise<LocalInstallation> {
    const localApproval = approveWindowsLocalInstallation(approvedDataDirectory, approvedExecutable);
    const system = (await resource.connectionProbe(compilePgTemplate('system', { schema: resource.info.schema }))).rows[0];
    if (!system || typeof system[0] !== 'string' || typeof system[1] !== 'string' || directoryAnchor(system[1]) !== directoryAnchor(approvedDataDirectory)) throw createError('CONNECTION_FAILED', 'Actual PostgreSQL installation directory does not match the approved local installation');
    consumeWindowsLocalPeer(resource.observeLocalPeer(localApproval, { dataDirectory: system[1], pidFile: join(system[1], 'postmaster.pid'), pidFileFormat: 'postgresql-postmaster-v1' }), localApproval);
    const existing = await resource.connectionProbe(compilePgTemplate('objects', { schema: resource.info.schema, values: [resource.info.schema] }));
    if (existing.rows.length) throw createError('MAPPING_INVALID', 'Reserved PostgreSQL objects already exist without installation registration');
    const binding: SourceBinding = { physicalSourceId: `pg-install-session:${resource.info.databaseOid}:${resource.info.backendPid}`, namespace: resource.info.schema, generation: resource.info.backendPid, proof: 'connection-local', codecVersion: 'installation-only' };
    const source = resource.attach(attachment(resource, binding)); const context = makeContext(source, 'install-catalog'); const generation = randomUUID(); const anchor = directoryAnchor(approvedDataDirectory);
    const result = await withPostgreSQLUnit(source, context, async unit => {
        const execute = (kind: TemplateKind, values?: readonly unknown[]) => runTemplate(resource, unit, context, kind, { schema: resource.info.schema, role: businessRole, values });
        await execute('source-ddl'); await execute('catalog-ddl'); await execute('probe-ddl'); await execute('probe-revoke');
        await execute('schema-grant'); await execute('source-grant'); await execute('catalog-grant');
        await execute('source-insert', [system[0], resource.info.databaseOid, resource.info.schemaOid, anchor, generation]);
        const sourceMeta = await execute('meta', [resource.info.schema, '__msq_source']); const catalogMeta = await execute('meta', [resource.info.schema, '__msq_catalog']); const fn = (await execute('function-meta', [resource.info.schema])).rows[0];
        if (!fn || typeof fn[0] !== 'string' || typeof fn[1] !== 'string') throw createError('MAPPING_INVALID', 'Source probe installation was not observed');
        return { sourceOid: checkMeta(sourceMeta.rows[0], undefined, sourceTypes), catalogOid: checkMeta(catalogMeta.rows[0], undefined, catalogTypes), functionOid: fn[0], functionOwner: fn[1] };
    });
    const value: InstallationData = { dataDirectory: realpathSync(approvedDataDirectory), localApproval, anchor, systemId: system[0], databaseOid: resource.info.databaseOid, schemaOid: resource.info.schemaOid, sourceGeneration: generation, schema: resource.info.schema, ...result };
    const { localApproval: _, ...persistent } = value;
    writeFileSync(manifestPath, JSON.stringify({ version: 2, ...persistent, localApproval: windowsLocalApprovalRecord(localApproval) }, null, 2), { flag: 'wx' }); const receipt: LocalInstallation = Object.freeze({ profile: 'approved-local-windows' }); installations.set(receipt, Object.freeze(value)); return receipt;
}
/** Reopen only an explicitly approved installation manifest, with fresh actual OS identity verification. */
export function reopenLocalInstallation(manifestPath: string): LocalInstallation {
    const parsed: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'));
    return reopenLocalInstallationRecord(parsed);
}
/** Consume an already bounded, immutable JSON snapshot from the explicit
 * administrative loader. Physical approval is still re-observed here. */
export function reopenLocalInstallationRecord(parsed: unknown): LocalInstallation {
    if (!parsed || typeof parsed !== 'object') throw createError('CONNECTION_FAILED', 'Invalid approved installation manifest');
    const record = parsed as Record<string, unknown>; const keys = ['dataDirectory','anchor','systemId','databaseOid','schemaOid','sourceGeneration','sourceOid','catalogOid','functionOid','functionOwner','schema'];
    if (record.version !== 2 || keys.some(key => typeof record[key] !== 'string') || directoryAnchor(record.dataDirectory as string) !== record.anchor) throw createError('CONNECTION_FAILED', 'Approved installation directory identity changed or lacks local-peer approval');
    const localApproval = reopenWindowsLocalApproval(record.localApproval);
    if (directoryAnchor(windowsLocalApprovalRecord(localApproval).directory.path) !== record.anchor) throw createError('CONNECTION_FAILED', 'Approved local-peer directory does not match the source installation');
    const value = { ...Object.fromEntries(keys.map(key => [key, record[key]])), localApproval } as unknown as InstallationData; const receipt: LocalInstallation = Object.freeze({ profile: 'approved-local-windows' }); installations.set(receipt, Object.freeze(value)); return receipt;
}
/** Asynchronous bootstrap path, including the actual executable re-hash. */
export async function reopenLocalInstallationRecordAsync(parsed:unknown,control:AdministrativeControl):Promise<LocalInstallation>{
    const keys=['dataDirectory','anchor','systemId','databaseOid','schemaOid','sourceGeneration','sourceOid','catalogOid','functionOid','functionOwner','schema'];
    const record=administrativeRecord(parsed,['version',...keys,'localApproval'],'Approved installation manifest');
    if(record.version!==2||keys.some(key=>typeof record[key]!=='string'||!(record[key] as string).length))throw createError('INVALID_ARGUMENT','Approved installation manifest fields are invalid',{reason:'APPROVAL_MANIFEST_INVALID'});
    for(const key of ['databaseOid','schemaOid','sourceOid','catalogOid','functionOid','functionOwner'])if(!/^[1-9][0-9]{0,9}$/.test(record[key] as string)||BigInt(record[key] as string)>4294967295n)throw createError('INVALID_ARGUMENT','Approved installation object identity is invalid',{reason:'APPROVAL_MANIFEST_INVALID'});
    if(!/^[1-9][0-9]{0,19}$/.test(record.systemId as string)||BigInt(record.systemId as string)>18446744073709551615n||!/^[a-f0-9]{64}$/.test(record.anchor as string)||!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(record.sourceGeneration as string))throw createError('INVALID_ARGUMENT','Approved installation source identity is invalid',{reason:'APPROVAL_MANIFEST_INVALID'});
    const localApproval=await reopenWindowsLocalApprovalAsync(record.localApproval,control,record.dataDirectory as string);
    const actual=windowsLocalApprovalRecord(localApproval);
    if(digest(`windows-volume-file:${actual.directory.dev}:${actual.directory.ino}`)!==record.anchor)throw createError('MAPPING_STALE','Approved installation directory identity changed',{reason:'APPROVAL_MANIFEST_CHANGED'});
    control.check();const value={...Object.fromEntries(keys.map(key=>[key,record[key]])),dataDirectory:actual.directory.path,localApproval} as unknown as InstallationData;
    const receipt:LocalInstallation=Object.freeze({profile:'approved-local-windows'});installations.set(receipt,Object.freeze(value));return receipt;
}
export async function authenticateInstalledSource(resource: Resource, installation: LocalInstallation): Promise<SqlSourcePort> {
    const expected = data(installation); const schema = expected.schema;
    if (resource.info.schema !== schema || resource.info.databaseOid !== expected.databaseOid || resource.info.schemaOid !== expected.schemaOid) throw createError('CONNECTION_FAILED', 'Actual PostgreSQL database/schema identity changed');
    return resource.authenticate(async execute => {
        const probe = (kind: TemplateKind, values?: readonly unknown[]) => execute(compilePgTemplate(kind,{schema,values}));
        const fn = (await probe('function-meta',[schema])).rows[0];
        if (!fn || fn[0] !== expected.functionOid || fn[1] !== expected.functionOwner || fn[2] !== 'true' || fn[3] !== sourceProbeBody || fn[4] !== '{search_path=pg_catalog}') throw createError('CONNECTION_FAILED','Installed PostgreSQL source probe identity changed');
        checkMeta((await probe('meta',[schema,'__msq_source'])).rows[0],expected.sourceOid,sourceTypes);
        checkMeta((await probe('meta',[schema,'__msq_catalog'])).rows[0],expected.catalogOid,catalogTypes);
        const rows=(await probe('source-read')).rows;if(rows.length!==1)throw createError('MAPPING_STALE','Installed source registration is not singular');checkSourceRow(rows[0],expected);
        const system=(await probe('source-probe')).rows[0];
        if (!system || system.length!==2 || system[0]!==expected.systemId || typeof system[1]!=='string' || directoryAnchor(system[1])!==expected.anchor)throw createError('CONNECTION_FAILED','Actual PostgreSQL deployment anchor changed');
        return system[1];
    }, directory => {
        consumeWindowsLocalPeer(resource.observeLocalPeer(expected.localApproval,{dataDirectory:directory,pidFile:join(directory,'postmaster.pid'),pidFileFormat:'postgresql-postmaster-v1'}),expected.localApproval);
        return resource.attach(attachment(resource,sourceBinding(installation)));
    });
}
function checkSourceRow(row: readonly unknown[] | undefined, expected: InstallationData): void {
    if (!row || JSON.stringify(row) !== JSON.stringify(['1', expected.systemId, expected.databaseOid, expected.schemaOid, expected.anchor, expected.sourceGeneration])) throw createError('MAPPING_STALE', 'Durable PostgreSQL source registration changed');
}
export async function validateLockedCatalog(resource: Resource, unit: SqlUnitOfWork, context: SqlExecutionContext, installation: LocalInstallation, write: boolean): Promise<void> {
    const expected = data(installation); const execute = (kind: TemplateKind, values?: readonly unknown[]) => runTemplate(resource, unit, context, kind, { schema: expected.schema, values });
    if (write) await execute('source-lock');
    await execute(write ? 'catalog-lock-write' : 'catalog-lock-read');
    checkMeta((await execute('meta', [expected.schema, '__msq_source'])).rows[0], expected.sourceOid, sourceTypes); checkMeta((await execute('meta', [expected.schema, '__msq_catalog'])).rows[0], expected.catalogOid, catalogTypes);
    const rows = (await execute('source-read')).rows; if (rows.length !== 1) throw createError('MAPPING_STALE', 'Durable source registration is not singular'); checkSourceRow(rows[0], expected);
}
