import { randomUUID } from 'node:crypto';
import type { SQLiteOptions } from '../../types/monsqlize';
import type { InsertOneSimplifiedOptions } from '../../types/collection';
import type { SqlExecutionContext } from '../core/runtime/sql-port';
import { createError } from '../core/errors';
import { decodeLogicalValue, encodeLogicalValue } from '../core/runtime/value-codec';
import { SQLiteSourceRegistry } from '../adapters/sqlite/source-registry';
import { SQLiteDocumentStore } from '../adapters/sqlite/document-store';
import { SQLiteTableStore } from '../adapters/sqlite/table-store';
import { normalizeSQLiteConfig } from '../adapters/sqlite/config';
import { normalizeWritePathPolicy } from '../capabilities/write-path-policy';
import type { SqlCollectionSlice, SqlDatabaseSlice, SqlRootHost } from './runtime-sql-owner';

export function normalizeSQLiteRootOptions(options: SQLiteOptions): SQLiteOptions {
    const database = options.database ?? options.databaseName ?? 'default';
    const config = normalizeSQLiteConfig(options.config, database);
    if (options.models || options.pools?.length || options.sync || options.autoIndex) {
        throw createError('INVALID_OPERATION', 'Policy/model/pool/sync/index composition requires the full SQL root host, outside this isolated primitive slice');
    }
    const normalizedPolicy = normalizeWritePathPolicy(options.writePathPolicy);
    const writePathPolicy = options.writePathPolicy === undefined ? undefined : Object.freeze({
        default: Object.freeze({ ...normalizedPolicy.default }),
        namespaces: Object.freeze(Object.fromEntries(Object.entries(normalizedPolicy.namespaces).map(([name, rule]) => [name, Object.freeze({ ...rule })]))),
    });
    const maxTimeMS = options.maxTimeMS ?? 2000;
    if (!Number.isInteger(maxTimeMS) || maxTimeMS < 1 || maxTimeMS > 300000) throw createError('INVALID_CONFIG', 'Invalid SQL root maxTimeMS');
    return Object.freeze({ ...options, type: 'sqlite', config, writePathPolicy, databaseName: database, maxTimeMS });
}

/** Real W08 primitive slice; no SQL parser, query operator, Model or pool completion claim. */
export class SQLiteRootSlice implements SqlRootHost {
    readonly backend = 'sqlite' as const;
    readonly #options: SQLiteOptions;
    readonly #registry: SQLiteSourceRegistry;
    readonly #runtimeId: string;
    readonly #generation: number;
    constructor(options: SQLiteOptions, runtimeId: string, generation: number) {
        this.#options = normalizeSQLiteRootOptions(options);
        this.#runtimeId = runtimeId; this.#generation = generation;
        this.#registry = new SQLiteSourceRegistry(this.#options.config, this.#options.databaseName!, runtimeId);
    }
    connect(): Promise<void> { return this.#registry.connect(); }
    close(): Promise<void> { return this.#registry.close(); }
    db(database = this.#options.databaseName!): SqlDatabaseSlice {
        if (!database || typeof database !== 'string') throw createError('INVALID_DATABASE_NAME', 'Database name must be nonempty');
        const scope = this.#registry.scope(database);
        const context = (readOnly: boolean): SqlExecutionContext => ({
            source: scope.source.source, leaseId: scope.source.leaseId, runtimeId: this.#runtimeId,
            scopeGeneration: this.#generation, policyFingerprint: 'candidate-default-allow-both',
            projectionFingerprint: 'full-document', operationId: randomUUID(), readOnly,
            deadlineMs: Date.now() + this.#options.maxTimeMS!,
        });
        return Object.freeze({ name: database, raw: () => scope.source.raw(database), collection: (name: string): SqlCollectionSlice => {
            if (!name || typeof name !== 'string' || !name.trim()) throw createError('INVALID_COLLECTION_NAME', 'Collection name must be nonempty');
            const mapping = scope.mapping(name).declaration;
            const primitive = mapping.mode === 'document'
                ? new SQLiteDocumentStore(scope.source, { database, collection: name, mappingContext: scope.mappingContext, table: mapping.table ?? name }, scope.limits)
                : new SQLiteTableStore(scope.source, { database, collection: name, mappingContext: scope.mappingContext, declaration: mapping }, scope.limits);
            const assertPlain = (value: unknown) => {
                if (value === null || typeof value !== 'object' || Array.isArray(value)
                    || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw createError('INVALID_ARGUMENT', 'Public SQLite document/query must be a plain record');
            };
            return Object.freeze({
                getNamespace: () => ({ iid: JSON.stringify([this.#runtimeId, this.#generation, database, name]), type: 'sqlite' as const, db: database, collection: name }),
                raw: () => scope.source.raw(database),
                insertOne: (document: Record<string, unknown>, options?: InsertOneSimplifiedOptions) => {
                    assertPlain(document);
                    if (options !== undefined) return Promise.reject(createError('INVALID_OPERATION', 'Insert options require the full SQL operation host'));
                    if (scope.readonly) return Promise.reject(createError('SQLITE_READONLY', 'SQLite source is readonly'));
                    return primitive.insertOne(context(false), document);
                },
                findOne: (query: Readonly<Record<string, unknown>> = {}, options?: unknown) => {
                    assertPlain(query);
                    if (options !== undefined) return Promise.reject(createError('INVALID_OPERATION', 'Find options require the full SQL operation host'));
                    // Validate and execute the same captured values. Reading the caller's
                    // accessors again would let the input change after operator admission.
                    const snapshot = decodeLogicalValue(encodeLogicalValue(query)) as Readonly<Record<string, unknown>>;
                    if (Object.keys(snapshot).some(key => key.startsWith('$')) || Object.values(snapshot).some(value => value && typeof value === 'object' && Object.keys(value).some(key => key.startsWith('$')))) {
                        return Promise.reject(createError('INVALID_OPERATION', 'Operator query compilation is outside this equality primitive slice'));
                    }
                    return primitive.findEqual(context(true), snapshot);
                },
            });
        } });
    }
}
