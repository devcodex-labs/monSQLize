import { randomUUID } from 'node:crypto';
import { types } from 'node:util';
import type { MySQLOptions } from '../../types/monsqlize';
import type { InsertOneSimplifiedOptions } from '../../types/collection';
import type { SqlDatabaseExecutionPort, SqlDatabaseSlice, SqlRootHost } from './runtime-sql-owner';
import type { RuntimeSqlHostContext } from './runtime-sql-host-factory';
import { createError } from '../core/errors';
import { attachFailureContext } from '../core/errors/cleanup';
import { observeSqlCancellation } from '../core/runtime/cancellation';
import { configRecord, validateConfiguration } from '../core/runtime/config-values';
import type { SqlExecutionContext } from '../core/runtime/sql-port';
import { logicalAliasKey, type LogicalAlias } from '../core/runtime/logical-alias';
import {
    assertDbLevelWritePathAllowed, assertWritePathAllowed, normalizeWritePathPolicy,
} from '../capabilities/write-path-policy';
import { prepareMySQLCatalog, type MySQLCatalogAuthority } from '../adapters/mysql/catalog-authority';
import { grantMySQLDocumentMapping } from '../adapters/mysql/document-mapping';
import { MySQLRegisteredDocumentStore } from '../adapters/mysql/registered-document-store';
import { MySQLSourceRegistry, type MySQLDatabaseScope } from '../adapters/mysql/source-registry';
import { mysqlPendingCollection, mysqlPendingDatabase } from './runtime-mysql-pending-methods';

type Scope = MySQLDatabaseScope<MySQLCatalogAuthority>;
type Database = SqlDatabaseSlice & SqlDatabaseExecutionPort;
interface CrudOptions { deadlineMs: number; signal?: AbortSignal }
const crudFields = new Set(['maxTimeMS', 'signal', 'cache', 'autoInvalidate', 'writeConcern']);

function assertPlain(value: unknown, label: string): asserts value is Record<string, unknown> {
    if (!value || typeof value !== 'object' || types.isProxy(value) ||
        ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
        throw createError('INVALID_ARGUMENT', `${label} must be a plain data object`);
    }
}

function validateQuery(query: unknown): asserts query is Record<string, unknown> {
    assertPlain(query, 'MySQL equality query');
    for (const key of Reflect.ownKeys(query)) {
        const property = Object.getOwnPropertyDescriptor(query, key);
        if (typeof key !== 'string' || !property || !('value' in property)) {
            throw createError('INVALID_ARGUMENT', 'MySQL equality query requires string data properties');
        }
        const value = property.value;
        if (key.split('.').some(part => part.startsWith('$')) ||
            (value && typeof value === 'object' && !types.isProxy(value) &&
                [Object.prototype, null].includes(Object.getPrototypeOf(value)) &&
                Reflect.ownKeys(value).some(field => typeof field === 'string' && field.startsWith('$')))) {
            throw createError('SQL_POLICY_UNRESOLVED', 'MySQL query operator compilation is pending');
        }
    }
}

function policyOptions(input: MySQLOptions['writePathPolicy']): MySQLOptions['writePathPolicy'] {
    if (input === undefined) return undefined;
    return validateConfiguration('mysql', () => {
        const policy = configRecord(input, 'writePathPolicy', ['default', 'namespaces']);
        if (policy.default !== undefined && typeof policy.default !== 'string') {
            policy.default = configRecord(policy.default, 'writePathPolicy.default');
        }
        if (policy.namespaces !== undefined) {
            const namespaces = configRecord(policy.namespaces, 'writePathPolicy.namespaces');
            for (const [name, value] of Object.entries(namespaces)) {
                if (typeof value !== 'string') namespaces[name] = configRecord(value, 'writePathPolicy.namespaces.' + name);
            }
            policy.namespaces = namespaces;
        }
        return policy as MySQLOptions['writePathPolicy'];
    });
}

/** Composition for verified registered documents on the actual source lease. */
export class MySQLPublicRootHost implements SqlRootHost<'mysql'> {
    readonly backend = 'mysql' as const;
    readonly #registry: MySQLSourceRegistry<MySQLCatalogAuthority>;
    readonly #policy;
    readonly #policyFingerprint: string;
    readonly #stores = new Map<string, MySQLRegisteredDocumentStore>();
    readonly #operations = new Map<AbortController, Promise<unknown>>();
    #closed = false;
    #closing?: Promise<void>;

    constructor(private readonly options: MySQLOptions, private readonly runtimeId: string,
        private readonly generation: number, private readonly hooks?: RuntimeSqlHostContext) {
        this.#policy = normalizeWritePathPolicy(policyOptions(options.writePathPolicy));
        this.#policyFingerprint = JSON.stringify(this.#policy);
        this.#registry = new MySQLSourceRegistry(
            options.config, options.database ?? options.databaseName, runtimeId, generation, prepareMySQLCatalog, hooks,
        );
    }

    private live(): void {
        if (this.#closed) throw createError('CONNECTION_CLOSED', 'MySQL root host is closing');
    }

    private validation(error: unknown): unknown {
        if (!(error instanceof Error) || Object.getOwnPropertyDescriptor(error, 'context')?.value) return error;
        return attachFailureContext(error, {
            backend: 'mysql', phase: 'validate', outcome: 'not-started', operationId: randomUUID(),
        });
    }

    private pending(operation: string, assertCurrent: () => void): never {
        assertCurrent();
        this.live();
        throw this.validation(createError('SQL_POLICY_UNRESOLVED', 'MySQL operation is pending', { operation }));
    }

    private context(scope: Scope, readOnly: boolean, deadlineMs: number, signal: AbortSignal): SqlExecutionContext {
        return Object.freeze({
            source: scope.source.source, leaseId: scope.source.leaseId, runtimeId: this.runtimeId,
            scopeGeneration: this.generation, operationId: randomUUID(), policyFingerprint: this.#policyFingerprint,
            projectionFingerprint: 'full-document', readOnly: scope.readonly || readOnly, deadlineMs, signal,
        });
    }

    private namespace(database: string, collection: string) {
        return { iid: JSON.stringify([this.runtimeId, this.generation, database, collection]),
            type: this.backend, db: database, collection };
    }

    private assertPolicy(database: string, collection: string, category: 'write' | 'raw', operation: string): void {
        assertWritePathAllowed({
            policy: this.#policy, namespace: this.namespace(database, collection), source: 'collection',
            category, operation, logger: this.hooks?.logger,
        });
    }

    private store(scope: Scope, collection: string): MySQLRegisteredDocumentStore {
        const key = JSON.stringify([scope.database, collection]);
        const existing = this.#stores.get(key);
        if (existing) return existing;
        const mapping = scope.mapping(collection);
        if (mapping.mode !== 'document') {
            throw createError('SQL_POLICY_UNRESOLVED', 'MySQL physical table mapping execution is pending');
        }
        const alias = { context: scope.mappingContext, database: scope.database, collection };
        const table = mapping.table ?? collection;
        const declaredMapping = Object.prototype.hasOwnProperty.call(this.options.config.mappings ?? {}, key);
        const receipt = declaredMapping ? grantMySQLDocumentMapping(scope.source, alias, table) : undefined;
        const store = new MySQLRegisteredDocumentStore(
            scope.owner, scope.source, scope.authority, { mappingContext: alias.context, database: alias.database,
                collection, table, readonly: scope.readonly },
            scope.limits, (aliases, _table, write) => {
                if (!write) return;
                const scopes = this.#registry.scopes();
                const matched = new Set<string>();
                for (const candidate of aliases) {
                    const other = scopes.find(item => item.database === candidate.database);
                    const candidateKey = logicalAliasKey(candidate);
                    if (other?.source !== scope.source || other.mappingContext !== candidate.context || matched.has(candidateKey)) continue;
                    matched.add(candidateKey);
                    this.assertPolicy(candidate.database, candidate.collection, 'write', 'insertOne');
                }
            }, receipt, scope.limits,
            () => this.sameSourceMappings(scope),
        );
        this.#stores.set(key, store);
        return store;
    }

    private sameSourceMappings(scope: Scope): ReadonlyArray<{ alias: LogicalAlias; table: string }> {
        const scopes = this.#registry.scopes();
        return Object.entries(this.options.config.mappings ?? {}).flatMap(([key, mapping]) => {
            const [database, collection] = JSON.parse(key) as [string, string];
            const other = scopes.find(item => item.database === database);
            if (other?.source !== scope.source) return [];
            return [{ alias: { context: other.mappingContext, database, collection }, table: mapping.table ?? collection }];
        });
    }

    async connect(): Promise<void> {
        if (this.options.config.capture?.mode === 'persistent' ||
            Object.values(this.options.config.databases ?? {}).some(database => database.capture?.mode === 'persistent')) {
            throw this.validation(createError('SQL_POLICY_UNRESOLVED', 'MySQL persistent capture admission is pending'));
        }
        await this.#registry.connect();
        await this.#registry.validatePrepared(async () => {
            this.live();
            for (const key of Object.keys(this.options.config.mappings ?? {})) {
                const [database, collection] = JSON.parse(key) as [string, string];
                const scope = this.#registry.preparedScopes().find(item => item.database === database);
                if (!scope) throw createError('MAPPING_INVALID', 'MySQL mapping database has not been admitted');
                const context = this.context(scope, true, this.#registry.admissionDeadline, this.#registry.admissionSignal);
                await this.store(scope, collection).inspectMapping(context);
                this.live();
            }
            this.#registry.commitAdmission();
        });
    }

    private crudOptions(input: unknown): CrudOptions {
        const fields = new Map<string, unknown>();
        if (input !== undefined) {
            assertPlain(input, 'MySQL operation options');
            for (const key of Reflect.ownKeys(input)) {
                const property = Object.getOwnPropertyDescriptor(input, key);
                if (typeof key !== 'string' || !property || !('value' in property)) {
                    throw createError('INVALID_ARGUMENT', 'MySQL operation options require string data properties');
                }
                if (property.value === undefined) continue;
                if (!crudFields.has(key)) throw createError('SQL_POLICY_UNRESOLVED', 'MySQL operation option is pending', { field: key });
                fields.set(key, property.value);
            }
        }
        if (fields.has('writeConcern')) throw createError('INVALID_ARGUMENT', 'MongoDB writeConcern is not a MySQL option');
        if (fields.has('cache') && fields.get('cache') !== false || fields.get('autoInvalidate') === true) {
            throw createError('SQL_POLICY_UNRESOLVED', 'MySQL cache integration is pending');
        }
        if (fields.has('autoInvalidate') && fields.get('autoInvalidate') !== false) {
            throw createError('INVALID_ARGUMENT', 'Invalid MySQL autoInvalidate option');
        }
        const maxTimeMS = fields.has('maxTimeMS') ? fields.get('maxTimeMS') : this.options.maxTimeMS ?? 2000;
        if (typeof maxTimeMS !== 'number' || !Number.isSafeInteger(maxTimeMS) || maxTimeMS < 1 || maxTimeMS > 300000) {
            throw createError('INVALID_ARGUMENT', 'Invalid MySQL operation deadline');
        }
        const signal = fields.get('signal');
        if (signal !== undefined && !(signal instanceof AbortSignal)) {
            throw createError('INVALID_ARGUMENT', 'MySQL signal must be an AbortSignal');
        }
        return { deadlineMs: Date.now() + maxTimeMS, signal };
    }

    private perform<T>(scope: Scope, options: CrudOptions, readOnly: boolean,
        run: (context: SqlExecutionContext) => Promise<T>): Promise<T> {
        const control = new AbortController();
        const stop = observeSqlCancellation(options.signal, () => control.abort());
        if (options.signal?.aborted) control.abort();
        const context = this.context(scope, readOnly, options.deadlineMs, control.signal);
        const operation = run(context).finally(() => {
            stop();
            this.#operations.delete(control);
        });
        this.#operations.set(control, operation);
        return operation;
    }

    db(name?: string): Database {
        this.live();
        const scope = this.#registry.scope(name);
        const database = scope.database;
        const pending = async () => {
            this.live();
            throw this.validation(createError('SQL_POLICY_UNRESOLVED', 'MySQL public SQL policy and compilation are pending'));
        };
        return Object.freeze({
            name: database, sql: pending, prepare: pending,
            scopedMethods: (assertCurrent: () => void) => mysqlPendingDatabase(operation => this.pending(operation, assertCurrent)),
            raw: () => {
                this.live();
                assertDbLevelWritePathAllowed({ policy: this.#policy, dbName: database, category: 'raw',
                    operation: 'db.raw', logger: this.hooks?.logger });
                return scope.source.raw(database);
            },
            collection: (collection: string) => {
                this.live();
                if (typeof collection !== 'string' || !collection.trim() || collection.includes('\0')) {
                    throw createError('INVALID_ARGUMENT', 'Invalid MySQL logical collection name');
                }
                return Object.freeze({
                    scopedMethods: (assertCurrent: () => void) => mysqlPendingCollection(operation => this.pending(operation, assertCurrent)),
                    getNamespace: () => { this.live(); return this.namespace(database, collection); },
                    raw: () => {
                        this.live();
                        this.assertPolicy(database, collection, 'raw', 'collection.raw');
                        return scope.source.raw(database);
                    },
                    insertOne: async (document: Record<string, unknown>, input?: InsertOneSimplifiedOptions) => {
                        try {
                            this.live();
                            assertPlain(document, 'MySQL document');
                            const options = this.crudOptions(input);
                            if (scope.readonly) throw createError('INVALID_OPERATION', 'MySQL source is readonly', { reason: 'READ_ONLY_SOURCE' });
                            const store = this.store(scope, collection);
                            return await this.perform(scope, options, false, context => store.insertOne(context, document));
                        } catch (error) { throw this.validation(error); }
                    },
                    findOne: async (query: Readonly<Record<string, unknown>> = {}, input?: unknown) => {
                        try {
                            this.live();
                            validateQuery(query);
                            const options = this.crudOptions(input);
                            const store = this.store(scope, collection);
                            return await this.perform(scope, options, true, context => store.findEqual(context, query));
                        } catch (error) { throw this.validation(error); }
                    },
                });
            },
        });
    }

    close(): Promise<void> {
        if (this.#closing) return this.#closing;
        this.#closed = true;
        for (const controller of this.#operations.keys()) controller.abort();
        const unsettled = [...this.#operations.values()];
        const closing = this.#registry.close().then(async () => { await Promise.allSettled(unsettled); });
        this.#closing = closing;
        void closing.catch(() => { if (this.#closing === closing) this.#closing = undefined; });
        return closing;
    }
}
