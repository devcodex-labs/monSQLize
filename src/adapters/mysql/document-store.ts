import { createHash, randomUUID } from 'node:crypto';
import { createError } from '../../core/errors';
import { attachFailureContext, combineCleanupFailure } from '../../core/errors/cleanup';
import { newDocumentIdentity } from '../../core/runtime/bson-values';
import { decodeLogicalValue, encodeLogicalValue, logicalIdentity } from '../../core/runtime/value-codec';
import { matchesLogicalEquality, snapshotLogicalEquality } from '../../core/query/logical-equality';
import { claimLogicalAliases, logicalAliasKey, validateLogicalAlias, type LogicalAlias } from '../../core/runtime/logical-alias';
import type { SqlExecutionContext, SqlSourcePort, SqlUnitOfWork } from '../../core/runtime/sql-port';
import { MySQLResourceOwner } from './owner';
import { attachCanonicalMySQLSource, templateExecution } from './physical';
import { compileTemplate, quoteIdentifier, type TemplateKind } from './compiler';
import { authenticateInstalledSource, decodeText, installationDatabase,
    nativeProbe, verifyColumns, verifyDirectoryProbe, verifyInstalledProbe, verifySourceRow, type ApprovedInstallation } from './catalog';

export interface DocumentScope {
    readonly database: string;
    readonly collection: string;
    readonly mappingContext: string;
    readonly table: string;
    readonly readonly?: boolean;
}

const documentColumns = [
    ['row_key', 'bigint'], ['key_digest', 'binary(32)'], ['canonical_key', 'longblob'],
    ['document_payload', 'longblob'], ['codec_version', 'int'], ['schema_generation', 'varbinary(36)'],
] as const;
const sourceColumns = [
    ['format', 'int'], ['server_uuid', 'varbinary(64)'], ['database_name', 'varbinary(256)'],
    ['installation_anchor', 'varbinary(256)'], ['source_generation', 'varbinary(36)'],
] as const;
const catalogColumns = [
    ['object_generation', 'varbinary(36)'], ['physical_name', 'varbinary(256)'], ['table_id', 'decimal(20,0)'],
    ['aliases', 'longblob'], ['next_row', 'bigint'], ['codec_version', 'int'],
] as const;

function alias(scope: DocumentScope): LogicalAlias {
    const value = { context: scope.mappingContext, database: scope.database, collection: scope.collection };
    validateLogicalAlias(value);
    return value;
}

function parseAliases(value: unknown): LogicalAlias[] {
    let result: unknown;
    try { result = JSON.parse(decodeText(value)); }
    catch (cause) { throw createError('MAPPING_STALE', 'MySQL alias directory is invalid', undefined, cause as Error); }
    if (!Array.isArray(result) || !result.length) {
        throw createError('MAPPING_STALE', 'MySQL alias directory shape changed');
    }
    try { for (const item of result) validateLogicalAlias(item); }
    catch (cause) { throw createError('MAPPING_STALE', 'Stored MySQL alias tuple is invalid', undefined, cause as Error); }
    return result as LogicalAlias[];
}

function sameAlias(left: LogicalAlias, right: LogicalAlias): boolean {
    return logicalAliasKey(left) === logicalAliasKey(right);
}

function verifyDirectoryName(value: unknown): asserts value is Uint8Array {
    if (!(value instanceof Uint8Array)) throw createError('MAPPING_STALE', 'Stored MySQL physical name is not binary metadata');
    try { quoteIdentifier(decodeText(value)); }
    catch (cause) { throw createError('MAPPING_STALE', 'Stored MySQL physical name is invalid', undefined, cause as Error); }
}

async function withUnit<T>(source: SqlSourcePort, context: SqlExecutionContext,
    action: (unit: SqlUnitOfWork) => Promise<T>): Promise<T> {
    const unit = await source.acquire(context);
    let failure: { error: unknown } | undefined;
    let result!: T;
    let began = false;
    let committing = false;
    let committed = false;
    try {
        await unit.begin(context);
        began = true;
        result = await action(unit);
        committing = true;
        await unit.commit(context);
        committed = true;
    } catch (error) { failure = { error }; }
    try { await unit.release(); }
    catch (cleanup) {
        failure = { error: failure ? combineCleanupFailure(failure.error, cleanup, 'MySQL document operation and cleanup failed') : cleanup };
    }
    if (failure) {
        if (failure.error instanceof Error) {
            const original = Object.getOwnPropertyDescriptor(failure.error, 'context')?.value as ReturnType<typeof createError>['context'];
            const outcome = committed ? 'committed' : committing ? 'unknown'
                : unit.transactionState === 'idle' ? began ? 'rolled-back' : 'not-started' : 'unknown';
            throw attachFailureContext(failure.error, { ...original, backend: 'mysql', phase: committed ? 'post' : original?.phase ?? 'execute',
                outcome, operationId: context.operationId, ...(context.transactionId === undefined ? {} : { transactionId: context.transactionId }) });
        }
        throw failure.error;
    }
    return result;
}

/** Resolve a name through the parser and the same transaction's actual MDL. */
async function actualPhysicalName(owner: MySQLResourceOwner, source: SqlSourcePort, context: SqlExecutionContext,
    database: string, requested: string): Promise<string> {
    return withUnit(source, context, async unit => {
        const execute = (kind: TemplateKind, values: readonly unknown[] = []) => unit.execute(context,
            templateExecution(owner, context, compileTemplate(kind, database, requested, values)));
        await execute('name-open');
        const observed = (await execute('held-table-name', [database])).rows;
        if (observed.length !== 1 || typeof observed[0][0] !== 'string') {
            throw createError('MAPPING_INVALID', 'Actual MySQL table MDL name is not singular');
        }
        return observed[0][0];
    });
}

/** Internal, preinstalled document primitive. No general SQL or public config is introduced. */
const storeConstruction = Object.freeze({});

export class MySQLDocumentStore {
    readonly #owner: MySQLResourceOwner;
    readonly #installation: ApprovedInstallation;
    readonly #scope: DocumentScope;
    readonly #database: string;
    readonly #source: SqlSourcePort;
    readonly #runtimeId: string;
    readonly #scopeGeneration: number;
    #generation: string | undefined;
    #tableId: string | undefined;
    #stale = false;

    private constructor(token: object, owner: MySQLResourceOwner, installation: ApprovedInstallation,
        scope: DocumentScope, source: SqlSourcePort, runtimeId: string, scopeGeneration: number) {
        if (token !== storeConstruction) throw createError('CONNECTION_FAILED', 'MySQL document store requires its private installation path');
        this.#owner = owner;
        this.#installation = installation;
        this.#scope = Object.freeze({ ...scope });
        this.#database = installationDatabase(installation);
        this.#source = source;
        this.#runtimeId = runtimeId;
        this.#scopeGeneration = scopeGeneration;
    }

    static async open(owner: MySQLResourceOwner, installation: ApprovedInstallation, scope: DocumentScope,
        runtimeId: string, scopeGeneration: number): Promise<MySQLDocumentStore> {
        const canonical = await authenticateInstalledSource(owner, installation);
        const source = await attachCanonicalMySQLSource(owner, canonical, runtimeId);
        const reading: SqlExecutionContext = { source: source.source, runtimeId, leaseId: source.leaseId, scopeGeneration,
            policyFingerprint: 'sealed-document-v1', projectionFingerprint: 'logical-v1', operationId: 'resolve-actual-name', readOnly: true };
        const physicalName = await actualPhysicalName(owner, source, reading, installationDatabase(installation), scope.table);
        const store = new MySQLDocumentStore(storeConstruction, owner, installation, { ...scope, table: physicalName }, source, runtimeId, scopeGeneration);
        await withUnit(source, store.context('open-document', true), unit => store.resolve(unit, store.context('open-document', true), false));
        return store;
    }

    context(operationId: string, readOnly = false): SqlExecutionContext {
        return Object.freeze({
            source: this.#source.source, runtimeId: this.#runtimeId, leaseId: this.#source.leaseId,
            scopeGeneration: this.#scopeGeneration, policyFingerprint: 'sealed-document-v1', projectionFingerprint: 'logical-v1',
            operationId, readOnly,
        });
    }

    private execute(unit: SqlUnitOfWork, context: SqlExecutionContext, kind: TemplateKind, values: readonly unknown[] = []) {
        return unit.execute(context, templateExecution(this.#owner, context,
            compileTemplate(kind, this.#database, this.#scope.table, values)));
    }

    private async resolve(unit: SqlUnitOfWork, context: SqlExecutionContext, write: boolean): Promise<{ generation: string; nextRow: bigint }> {
        if (this.#stale) throw createError('MAPPING_STALE', 'MySQL document handle is permanently stale');
        try {
            await this.execute(unit, context, 'document-lock');
            const seen = new Set<string>();
            let after: Uint8Array | null = null;
            for (;;) {
                const page: readonly (readonly unknown[])[] = (await this.execute(unit, context, 'catalog-page', [after, after])).rows;
                if (!page.length) break;
                for (const row of page) {
                    if (!(row[0] instanceof Uint8Array)) throw createError('MAPPING_STALE', 'MySQL catalog physical name is not binary');
                    verifyDirectoryName(row[0]);
                    claimLogicalAliases(parseAliases(row[1]), seen);
                    after = row[0];
                }
                if (page.length < 64) break;
            }
            const sourceRows = (await this.execute(unit, context, 'source-read')).rows;
            verifySourceRow(sourceRows.length === 1 ? sourceRows[0] : [], this.#installation);
            for (const [name, columns] of [['__msq_source', sourceColumns], ['__msq_catalog', catalogColumns]] as const) {
                const result = (await this.execute(unit, context, 'probe', [name])).rows;
                const proof = JSON.parse(decodeText(result[0]?.[0])) as Record<string, unknown>;
                verifyDirectoryProbe(proof, this.#installation, name);
                verifyColumns(proof, columns);
            }
            const records = (await this.execute(unit, context, write ? 'catalog-lock' : 'catalog-read', [this.#scope.table])).rows;
            if (records.length !== 1) throw createError('MAPPING_INVALID', 'Physical MySQL document table has no singular registration');
            const record = records[0];
            const generation = decodeText(record[0]);
            const tableId = String(record[2]);
            if (decodeText(record[1]) !== this.#scope.table || String(record[5]) !== '1'
                || this.#generation !== undefined && this.#generation !== generation
                || this.#tableId !== undefined && this.#tableId !== tableId
                || !parseAliases(record[3]).some(item => sameAlias(item, alias(this.#scope)))) {
                throw createError('MAPPING_STALE', 'MySQL document generation or alias changed');
            }
            const proof = JSON.parse(decodeText((await this.execute(unit, context, 'probe', [this.#scope.table])).rows[0]?.[0])) as Record<string, unknown>;
            verifyInstalledProbe(proof, this.#installation, tableId);
            verifyColumns(proof, documentColumns);
            const nextRow = BigInt(String(record[4]));
            if (nextRow < 1n || nextRow > 9223372036854775807n) throw createError('MAPPING_STALE', 'MySQL document row counter is invalid');
            if (write && nextRow === 9223372036854775807n) throw createError('RESOURCE_LIMIT', 'MySQL document row counter is exhausted');
            this.#generation = generation;
            this.#tableId = tableId;
            return { generation, nextRow };
        } catch (error) {
            const native = error instanceof Error ? Object.getOwnPropertyDescriptor(error, 'cause')?.value : undefined;
            if (this.#tableId !== undefined && native instanceof Error
                && Object.getOwnPropertyDescriptor(native, 'code')?.value === 'ER_NO_SUCH_TABLE') {
                this.#stale = true;
                throw createError('MAPPING_STALE', 'Pinned MySQL document table no longer exists', undefined, error as Error);
            }
            if (error instanceof Error && Object.getOwnPropertyDescriptor(error, 'code')?.value === 'MAPPING_STALE') this.#stale = true;
            throw error;
        }
    }

    async insertOne(context: SqlExecutionContext, input: Record<string, unknown>): Promise<{ acknowledged: true; insertedId: unknown }> {
        if (this.#scope.readonly || context.readOnly) throw createError('INVALID_OPERATION', 'MySQL document scope is readonly');
        const document = { ...input };
        if (document._id == null) document._id = newDocumentIdentity();
        const payload = Buffer.from(encodeLogicalValue(document), 'utf8');
        if (payload.length > 1024 * 1024) throw createError('RESOURCE_LIMIT', 'Finite document payload limit exceeded');
        const snapshot = decodeLogicalValue(payload.toString('utf8')) as Record<string, unknown>;
        const canonical = Buffer.from(logicalIdentity(snapshot._id), 'utf8');
        const digest = createHash('sha256').update(canonical).digest();
        return withUnit(this.#source, context, async unit => {
            const target = await this.resolve(unit, context, true);
            const bucket = (await this.execute(unit, context, 'bucket-read', [digest, canonical])).rows;
            if (bucket.length) {
                throw createError('DUPLICATE_KEY', 'Canonical MySQL document identity already exists');
            }
            const counter = await this.execute(unit, context, 'counter-update', [target.nextRow + 1n, target.generation, target.nextRow]);
            if (counter.changes !== 1n) throw createError('WRITE_CONFLICT', 'MySQL document row counter changed');
            await this.execute(unit, context, 'document-insert', [target.nextRow, digest, canonical, payload, target.generation]);
            return { acknowledged: true, insertedId: snapshot._id };
        });
    }

    async findEqual(context: SqlExecutionContext, input: Readonly<Record<string, unknown>>): Promise<Record<string, unknown> | null> {
        const criteria = snapshotLogicalEquality(input);
        const reading = Object.freeze({ ...context, readOnly: true });
        return withUnit(this.#source, reading, async unit => {
            const target = await this.resolve(unit, reading, false);
            let after = 0n;
            let bytes = 0;
            for (let index = 0; index < 1024; index++) {
                const remaining = 1024 * 1024 - bytes;
                const page = (await this.execute(unit, reading, 'document-page', [remaining, remaining, after])).rows;
                if (!page.length) return null;
                const row = page[0];
                const rowKey = decodeText(row[0]);
                if (!/^[1-9]\d*$/.test(rowKey) || BigInt(rowKey) <= after || BigInt(rowKey) > 9223372036854775807n) {
                    throw createError('VALUE_DECODE_FAILED', 'MySQL document row key is not an exact increasing BIGINT');
                }
                after = BigInt(rowKey);
                if (BigInt(String(row[5])) > BigInt(remaining)) throw createError('RESOURCE_LIMIT', 'Finite document materialization limit exceeded');
                if (!(row[1] instanceof Uint8Array) || !(row[2] instanceof Uint8Array)
                    || String(row[3]) !== '1' || decodeText(row[4]) !== target.generation) {
                    throw createError('VALUE_DECODE_FAILED', 'MySQL document row shape or generation is invalid');
                }
                bytes += row[1].byteLength + row[2].byteLength;
                if (bytes > 1024 * 1024) throw createError('RESOURCE_LIMIT', 'Finite document materialization limit exceeded');
                const document = decodeLogicalValue(decodeText(row[2])) as Record<string, unknown>;
                if (!document || Object.getPrototypeOf(document) !== Object.prototype || !Object.prototype.hasOwnProperty.call(document, '_id')
                    || !Buffer.from(logicalIdentity(document._id), 'utf8').equals(Buffer.from(row[1]))) {
                    throw createError('VALUE_DECODE_FAILED', 'MySQL document payload and canonical identity disagree');
                }
                if (matchesLogicalEquality(document, criteria)) return document;
            }
            throw createError('RESOURCE_LIMIT', 'Finite document row scan limit exceeded');
        });
    }
}

/** Independent management lease; CREATE is never described as part of the DML transaction. */
export async function installDocument(owner: MySQLResourceOwner, installation: ApprovedInstallation,
    scope: DocumentScope, users: readonly { readonly user: string; readonly writable: boolean }[]): Promise<void> {
    const identity = logicalAliasKey(alias(scope));
    quoteIdentifier(scope.table);
    const lease = await owner.resource();
    const layout = { backend: 'mysql' as const, style: 'positional' as const, slots: [{ name: null, used: true }] };
    const name = 'msq-doc:' + createHash('sha256').update(installationDatabase(installation) + identity).digest('base64url');
    const acquired = (await lease.query('SELECT GET_LOCK(?,5) acquired', [name], layout))[0];
    if (!Array.isArray(acquired) || Number(acquired[0]?.acquired) !== 1) throw createError('WRITE_CONFLICT', 'MySQL alias management lock was not acquired');
    let failure: { error: unknown } | undefined;
    try { await installDocumentBody(owner, installation, scope, users); }
    catch (error) { failure = { error }; }
    try {
        const released = (await lease.query('SELECT RELEASE_LOCK(?) released', [name], layout))[0];
        if (!Array.isArray(released) || Number(released[0]?.released) !== 1) throw createError('DATABASE_ERROR', 'MySQL management lock release was not observed');
    } catch (cleanup) {
        failure = { error: failure ? combineCleanupFailure(failure.error, cleanup, 'MySQL document installation and lock cleanup failed') : cleanup };
    }
    if (failure) throw failure.error;
}

async function installDocumentBody(owner: MySQLResourceOwner, installation: ApprovedInstallation,
    scope: DocumentScope, users: readonly { readonly user: string; readonly writable: boolean }[]): Promise<void> {
    const database = installationDatabase(installation);
    await authenticateInstalledSource(owner, installation);
    if (/^__msq_/i.test(scope.table)) throw createError('MAPPING_INVALID', 'Managed document uses a reserved name');
    const lease = await owner.resource();
    const actualName = async (requested: string): Promise<string | undefined> => {
        const canonical = await authenticateInstalledSource(owner, installation);
        const source = await attachCanonicalMySQLSource(owner, canonical, 'mysql-document-management');
        const context: SqlExecutionContext = { source: source.source, runtimeId: 'mysql-document-management', leaseId: source.leaseId,
            scopeGeneration: 1, policyFingerprint: 'sealed-document-v1', projectionFingerprint: 'logical-v1', operationId: 'resolve-management-name', readOnly: true };
        try {
            return await actualPhysicalName(owner, source, context, database, requested);
        } catch (error) {
            const cause: unknown = error instanceof Error ? Object.getOwnPropertyDescriptor(error, 'cause')?.value : undefined;
            if (cause instanceof Error && Object.getOwnPropertyDescriptor(cause, 'code')?.value === 'ER_NO_SUCH_TABLE') return undefined;
            throw error;
        }
    };
    scope = { ...scope, table: await actualName(scope.table) ?? scope.table };
    const namespace = quoteIdentifier(database);
    const table = namespace + '.' + quoteIdentifier(scope.table);
    const layout = (count: number) => ({ backend: 'mysql' as const, style: 'positional' as const,
        slots: Array.from({ length: count }, () => ({ name: null, used: true })) });
    const directory = (await lease.query(`SELECT physical_name,aliases FROM ${namespace}.\`__msq_catalog\``))[0];
    if (!Array.isArray(directory)) throw createError('MAPPING_STALE', 'MySQL alias directory is unreadable');
    const seen = new Set<string>();
    for (const row of directory) {
        // Validate every persisted name before any implicit-commit CREATE.
        verifyDirectoryName(row.physical_name);
        const aliases = parseAliases(row.aliases);
        claimLogicalAliases(aliases, seen);
        if (decodeText(row.physical_name) !== scope.table && aliases.some(item => sameAlias(item, alias(scope)))) {
            throw createError('MAPPING_INVALID', 'Logical MySQL alias is already owned by another physical object');
        }
    }
    const existing = (await lease.query(`SELECT physical_name FROM ${namespace}.\`__msq_catalog\` WHERE physical_name=?`, [scope.table], layout(1)))[0];
    if (!Array.isArray(existing) || existing.length > 1) throw createError('MAPPING_INVALID', 'MySQL catalog registration is ambiguous');
    if (!existing.length) {
        const present = (await lease.query('SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=? AND TABLE_NAME=?', [database, scope.table], layout(2)))[0];
        if (!Array.isArray(present) || present.length) throw createError('MAPPING_INVALID', 'Unregistered existing MySQL table cannot be adopted');
        const generation = randomUUID();
        const marker = quoteIdentifier('__msq_marker_' + generation.replace(/-/g, ''));
        await lease.query(`CREATE TABLE ${table}(row_key BIGINT NOT NULL PRIMARY KEY,key_digest BINARY(32) NOT NULL,canonical_key LONGBLOB NOT NULL,document_payload LONGBLOB NOT NULL,codec_version INT NOT NULL,schema_generation VARBINARY(36) NOT NULL,KEY ${marker}(key_digest)) ENGINE=InnoDB`);
        const createdName = await actualName(scope.table);
        if (!createdName) throw createError('MAPPING_STALE', 'Created MySQL table was not observed');
        scope = { ...scope, table: createdName };
        const proof = await nativeProbe(owner, database, scope.table);
        const tableId = verifyInstalledProbe(proof, installation);
        verifyColumns(proof, documentColumns);
        await lease.query(`INSERT INTO ${namespace}.\`__msq_catalog\` VALUES(?,?,?,?,1,1)`,
            [generation, scope.table, tableId, Buffer.from(JSON.stringify([alias(scope)]), 'utf8')], layout(4));
    } else {
        const canonical = await authenticateInstalledSource(owner, installation);
        const source = await attachCanonicalMySQLSource(owner, canonical, 'mysql-document-management');
        const context: SqlExecutionContext = { source: source.source, runtimeId: 'mysql-document-management', leaseId: source.leaseId,
            scopeGeneration: 1, policyFingerprint: 'sealed-document-v1', projectionFingerprint: 'logical-v1', operationId: 'register-alias' };
        await withUnit(source, context, async unit => {
            const execute = (kind: TemplateKind, values: readonly unknown[] = []) => unit.execute(context,
                templateExecution(owner, context, compileTemplate(kind, database, scope.table, values)));
            await execute('document-lock');
            const record = (await execute('catalog-lock', [scope.table])).rows[0];
            if (!record) throw createError('MAPPING_STALE', 'MySQL document registration disappeared');
            const proof = JSON.parse(decodeText((await execute('probe', [scope.table])).rows[0]?.[0])) as Record<string, unknown>;
            verifyInstalledProbe(proof, installation, String(record[2]));
            verifyColumns(proof, documentColumns);
            const aliases = parseAliases(record[3]);
            if (!aliases.some(item => sameAlias(item, alias(scope)))) {
                aliases.push(alias(scope));
                const updated = await execute('aliases-update', [Buffer.from(JSON.stringify(aliases), 'utf8'), record[0], record[2]]);
                if (updated.changes !== 1n) throw createError('WRITE_CONFLICT', 'MySQL alias registration changed');
            }
        });
    }
    for (const user of users) {
        if (!user.user || user.user.includes('\0')) throw createError('MAPPING_INVALID', 'Invalid document account');
        const account = "'" + user.user.replace(/'/g, "''") + "'@'127.0.0.1'";
        await lease.query(`GRANT SELECT${user.writable ? ',INSERT' : ''} ON ${table} TO ${account}`);
        if (user.writable) await lease.query(`GRANT UPDATE ON ${namespace}.\`__msq_catalog\` TO ${account}`);
    }
}
