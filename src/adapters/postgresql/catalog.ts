import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { createError } from '../../core/errors';
import { join } from 'node:path';
import { approveWindowsLocalInstallation, consumeWindowsLocalPeer, reopenWindowsLocalApproval, windowsLocalApprovalRecord, type WindowsLocalInstallationApproval } from '../../core/platform/windows-local-peer';
import type { SourceBinding } from '../../core/runtime/ports';
import type { SqlExecutionContext, SqlSourcePort, SqlUnitOfWork } from '../../core/runtime/sql-port';
import { compilePgTemplate, sourceProbeBody, type TemplateKind, type TemplateArgs } from './compiler';
import type { Resource } from './resources';
import { contextForSource } from './scope';
import { withPostgreSQLUnit } from './operation';

export interface LocalInstallation { readonly profile: 'approved-local-windows' }
interface InstallationData { readonly dataDirectory: string; readonly localApproval: WindowsLocalInstallationApproval; readonly anchor: string; readonly systemId: string; readonly databaseOid: string; readonly schemaOid: string; readonly sourceGeneration: string; readonly sourceOid: string; readonly catalogOid: string; readonly functionOid: string; readonly functionOwner: string; readonly schema: string }
const installations = new WeakMap<LocalInstallation, InstallationData>();
export interface SourceAttachmentReceipt { readonly kind: 'postgresql-authenticated-source' }
const attachments = new WeakMap<SourceAttachmentReceipt, { readonly resource: Resource; readonly info: Resource['info']; readonly binding: SourceBinding }>();
function attachment(resource: Resource, binding: SourceBinding): SourceAttachmentReceipt {
    const receipt: SourceAttachmentReceipt = Object.freeze({ kind: 'postgresql-authenticated-source' });
    attachments.set(receipt, { resource, info: resource.info, binding: Object.freeze({ ...binding }) }); return receipt;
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
export function installationDetails(installation: LocalInstallation): Readonly<Omit<InstallationData, 'dataDirectory' | 'localApproval'>> { const { dataDirectory: _, localApproval: __, ...rest } = data(installation); return Object.freeze(rest); }
export function makeContext(source: SqlSourcePort, operationId: string): SqlExecutionContext { return contextForSource(source, operationId); }
export function runTemplate(resource: Resource, unit: SqlUnitOfWork, context: SqlExecutionContext, kind: TemplateKind, args: TemplateArgs) {
    return unit.execute(context, resource.execution(compilePgTemplate(kind, args), context));
}
export function checkMeta(row: readonly unknown[] | undefined, expectedOid: string | undefined, types: readonly number[]): string {
    if (!row || typeof row[0] !== 'string' || expectedOid !== undefined && row[0] !== expectedOid || row[1] !== 'r' || row[2] !== 'p' || row[3] !== 'false' || row[4] !== 'false' || row[7] !== '0') throw createError('MAPPING_STALE', 'PostgreSQL relation identity or object profile changed');
    let columns: unknown; let constraints: unknown;
    try { columns = JSON.parse(String(row[5])); constraints = JSON.parse(String(row[6])); } catch { throw createError('MAPPING_STALE', 'PostgreSQL relation shape is unproven'); }
    const names = types === sourceTypes ? ['format','system_identifier','database_oid','schema_oid','installation_anchor','source_generation'] : types === catalogTypes ? ['object_generation','physical_name','object_oid','aliases','next_row','codec_version'] : ['row_key','key_digest','canonical_key','document_payload','codec_version','schema_generation'];
    const expectedConstraints = types === sourceTypes ? ['CHECK ((format = 1))','PRIMARY KEY (format)'] : types === catalogTypes ? ['PRIMARY KEY (object_generation)','UNIQUE (object_oid)','UNIQUE (physical_name)'] : ['PRIMARY KEY (row_key)'];
    if (!Array.isArray(columns) || columns.length !== types.length || columns.some((column, index) => !Array.isArray(column) || column[0] !== names[index] || column[1] !== String(types[index]) || column[2] !== true || column[3] !== false || column[4] !== '') || !Array.isArray(constraints) || JSON.stringify([...constraints].sort()) !== JSON.stringify(expectedConstraints.sort())) throw createError('MAPPING_STALE', 'PostgreSQL relation storage columns changed', { observedColumns: columns, observedConstraints: constraints });
    return row[0];
}
const sourceTypes = [23, 25, 26, 26, 25, 2950]; const catalogTypes = [2950, 25, 26, 17, 20, 23];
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
        await execute('source-ddl'); await execute('catalog-ddl'); await execute('probe-ddl'); await execute('probe-revoke'); await execute('probe-grant');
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
    if (!parsed || typeof parsed !== 'object') throw createError('CONNECTION_FAILED', 'Invalid approved installation manifest');
    const record = parsed as Record<string, unknown>; const keys = ['dataDirectory','anchor','systemId','databaseOid','schemaOid','sourceGeneration','sourceOid','catalogOid','functionOid','functionOwner','schema'];
    if (record.version !== 2 || keys.some(key => typeof record[key] !== 'string') || directoryAnchor(record.dataDirectory as string) !== record.anchor) throw createError('CONNECTION_FAILED', 'Approved installation directory identity changed or lacks local-peer approval');
    const localApproval = reopenWindowsLocalApproval(record.localApproval);
    if (directoryAnchor(windowsLocalApprovalRecord(localApproval).directory.path) !== record.anchor) throw createError('CONNECTION_FAILED', 'Approved local-peer directory does not match the source installation');
    const value = { ...Object.fromEntries(keys.map(key => [key, record[key]])), localApproval } as unknown as InstallationData; const receipt: LocalInstallation = Object.freeze({ profile: 'approved-local-windows' }); installations.set(receipt, Object.freeze(value)); return receipt;
}
export async function authenticateInstalledSource(resource: Resource, installation: LocalInstallation): Promise<SqlSourcePort> {
    const expected = data(installation); const schema = expected.schema;
    if (resource.info.schema !== schema || resource.info.databaseOid !== expected.databaseOid || resource.info.schemaOid !== expected.schemaOid) throw createError('CONNECTION_FAILED', 'Actual PostgreSQL database/schema identity changed');
    const probe = (kind: TemplateKind, values?: readonly unknown[]) => resource.connectionProbe(compilePgTemplate(kind, { schema, values }));
    const fn = (await probe('function-meta', [schema])).rows[0];
    if (!fn || fn[0] !== expected.functionOid || fn[1] !== expected.functionOwner || fn[2] !== 'true' || fn[3] !== sourceProbeBody || fn[4] !== '{search_path=pg_catalog}') throw createError('CONNECTION_FAILED', 'Installed PostgreSQL source probe identity changed');
    const system = (await probe('source-probe')).rows[0];
    if (!system || system[0] !== expected.systemId || typeof system[1] !== 'string' || directoryAnchor(system[1]) !== expected.anchor) throw createError('CONNECTION_FAILED', 'Actual PostgreSQL deployment anchor changed');
    checkMeta((await probe('meta', [schema, '__msq_source'])).rows[0], expected.sourceOid, sourceTypes); checkMeta((await probe('meta', [schema, '__msq_catalog'])).rows[0], expected.catalogOid, catalogTypes);
    const row = (await probe('source-read')).rows[0]; checkSourceRow(row, expected);
    consumeWindowsLocalPeer(resource.observeLocalPeer(expected.localApproval, { dataDirectory: system[1], pidFile: join(system[1], 'postmaster.pid'), pidFileFormat: 'postgresql-postmaster-v1' }), expected.localApproval);
    return resource.attach(attachment(resource, sourceBinding(installation)));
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
