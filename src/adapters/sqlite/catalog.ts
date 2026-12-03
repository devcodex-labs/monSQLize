import { createHash, randomUUID } from 'node:crypto';
import { createError } from '../../core/errors';
import { combineCleanupFailure } from '../../core/errors/cleanup';
import type { SourceBinding } from '../../core/runtime/ports';
import { verifySQLiteFormat, type SQLiteResources } from './native';
import type { SQLiteRead } from './mapping';
import { inspectSQLiteRegistration, type SQLiteLogicalAlias } from './catalog-metadata';
export { inspectSQLiteDirectory, inspectSQLiteRegistration, sqliteDirectoryDefinition } from './catalog-metadata';
export type { SQLiteLogicalAlias } from './catalog-metadata';

export const sqliteDocumentMappingFingerprint = createHash('sha256').update('monsqlize.document.v1').digest('hex');

export function sqliteDocumentSchemaFingerprint(sql: unknown, guards: readonly unknown[]): string {
    return createHash('sha256').update(JSON.stringify([sql, guards])).digest('hex');
}

/** Validate registered document storage without creating a catalog or a business table. */
export async function inspectSQLiteDocument(read: SQLiteRead, table: string, prospectiveAlias?: SQLiteLogicalAlias): Promise<{
    readonly objectUUID: string; readonly physicalName: string; readonly aliases: SQLiteLogicalAlias[];
} | undefined> {
    if (table.toLowerCase().startsWith('__msq_')) throw createError('MAPPING_INVALID', 'Document mapping targets a reserved physical name');
    const physical = (await read("SELECT name,type,sql FROM main.sqlite_schema WHERE type IN('table','view','index') AND name=? COLLATE NOCASE", [table])).rows[0];
    const record = await inspectSQLiteRegistration(read, table, prospectiveAlias);
    if (!record) {
        if (physical) throw createError('MAPPING_INVALID', 'An existing physical object requires an explicit verified mapping');
        return undefined;
    }
    if (record.mode !== 'document' || record.mappingFingerprint !== sqliteDocumentMappingFingerprint) throw createError('MAPPING_INVALID', 'Physical mapping conflicts with the document codec');
    if (!physical || physical[1] !== 'table') throw createError('MAPPING_STALE', 'Registered document table is missing');
    const guards = (await read("SELECT name,sql FROM main.sqlite_schema WHERE type='trigger' AND tbl_name=? ORDER BY name", [physical[0]])).rows;
    if (sqliteDocumentSchemaFingerprint(physical[2], guards) !== record.schemaFingerprint) throw createError('MAPPING_STALE', 'Document schema or persistent guards changed');
    return { objectUUID: record.objectUUID, physicalName: String(physical[0]), aliases: record.aliases };
}

/** Startup owns this exclusive lease even when a BEGIN acknowledgement is lost. */
export async function rollbackSQLiteStartup(resources: SQLiteResources): Promise<'already-idle' | 'rolled-back'> {
    const lease = resources.business;
    const state = (await lease.execute('SELECT 1')).nativeState;
    if (state.autocommit && state.transactionState === 0) return 'already-idle';
    const rolledBack = (await lease.execute('ROLLBACK')).nativeState;
    if (!rolledBack.autocommit || rolledBack.transactionState !== 0) {
        throw createError('CONNECTION_FAILED', 'SQLite startup rollback did not restore an idle connection');
    }
    return 'rolled-back';
}

export interface SQLiteCatalogInitialization {
    readonly binding: SourceBinding;
    readonly created: boolean;
}

/** Establish durable identity before publishing any facade or allowing collection writes. */
export async function initializeSQLiteCatalog(resources: SQLiteResources): Promise<SourceBinding> {
    return (await initializeSQLiteCatalogBinding(resources)).binding;
}

export function prepareSQLiteCatalog(resources: SQLiteResources): Promise<SQLiteCatalogInitialization> {
    return initializeSQLiteCatalogBinding(resources, 'existing');
}

async function initializeSQLiteCatalogBinding(resources: SQLiteResources, transaction?: 'existing'): Promise<SQLiteCatalogInitialization> {
    const lease = resources.business;
    const existing = await verifySQLiteFormat(lease);
    const binding = (format: { uuid: string; generation: bigint }): SourceBinding => Object.freeze({
        physicalSourceId: format.uuid, namespace: 'main', proof: 'verified', generation: format.generation.toString(), codecVersion: '1',
    });
    if (existing) return { binding: binding(existing), created: false };
    if (resources.info.readonly) {
        return { binding: Object.freeze({ physicalSourceId: `sqlite-local:${randomUUID()}`, namespace: 'main', proof: 'connection-local', generation: '1', codecVersion: '1' }), created: false };
    }
    const externalTransaction = transaction === 'existing';
    if (externalTransaction) {
        const state = (await lease.execute('SELECT 1')).nativeState;
        if (state.autocommit) throw createError('INVALID_OPERATION', 'SQLite catalog initialization requires an active startup transaction');
    }
    try {
        if (!externalTransaction) await lease.execute('BEGIN IMMEDIATE');
        const installed = await verifySQLiteFormat(lease);
        if (installed) { if (!externalTransaction) await lease.execute('COMMIT'); return { binding: binding(installed), created: false }; }
        await lease.execute('CREATE TABLE main.__msq_meta(singleton INTEGER PRIMARY KEY CHECK(singleton=1),formatVersion INTEGER NOT NULL,uuid TEXT NOT NULL,generation INTEGER NOT NULL,physicalBinding TEXT NOT NULL,engineBuildHash TEXT NOT NULL,codecVersion INTEGER NOT NULL)');
        const uuid = randomUUID();
        await lease.execute('INSERT INTO main.__msq_meta VALUES(1,1,?,1,?,?,1)', [uuid, resources.info.identity, resources.info.engineBuildHash]);
        if (!externalTransaction) await lease.execute('COMMIT');
        return { binding: binding({ uuid, generation: 1n }), created: true };
    } catch (error) {
        if (externalTransaction) throw error;
        try { await rollbackSQLiteStartup(resources); }
        catch (cleanup) {
            let failure = combineCleanupFailure(error, cleanup, 'SQLite catalog initialization and rollback failed');
            try { await resources.close('quarantine'); }
            catch (closing) { failure = combineCleanupFailure(failure, closing, 'SQLite catalog cleanup failed'); }
            throw failure;
        }
        throw error;
    }
}
