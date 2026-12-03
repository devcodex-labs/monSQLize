import { randomUUID } from 'node:crypto';
import { types } from 'node:util';
import type { MySQLOptions } from '../../types/monsqlize';
import type { InsertOneSimplifiedOptions } from '../../types/collection';
import type { SqlDatabaseExecutionPort, SqlDatabaseSlice, SqlRootHost } from './runtime-sql-owner';
import type { RuntimeSqlHostContext } from './runtime-sql-host-factory';
import { createError } from '../core/errors';
import { attachFailureContext, combineCleanupFailure } from '../core/errors/cleanup';
import { observeSqlCancellation } from '../core/runtime/cancellation';
import { configRecord, validateConfiguration } from '../core/runtime/config-values';
import type { SqlExecutionContext } from '../core/runtime/sql-port';
import { SqlSessionOwner } from '../core/runtime/sql-session';
import { SqlPublicTransactionFacade, SqlPublicTransactions } from '../core/runtime/sql-public-transactions';
import type { SqlTransactionOptions } from '../core/runtime/sql-public-transaction';
import { assertPlainSqlInput } from '../core/runtime/sql-public-input';
import { bindSqlServerTransaction, sqlPublicOptions, sqlServerTransactionOptions } from '../core/runtime/sql-server-transaction-options';
import { decodeLogicalValue, encodeLogicalValue } from '../core/runtime/value-codec';
import { logicalAliasKey, type LogicalAlias } from '../core/runtime/logical-alias';
import {
    assertDbLevelWritePathAllowed, assertWritePathAllowed, normalizeWritePathPolicy,
} from '../capabilities/write-path-policy';
import { prepareMySQLCatalog, type MySQLCatalogAuthority } from '../adapters/mysql/catalog-authority';
import { grantMySQLDocumentMapping } from '../adapters/mysql/document-mapping';
import { isRetryableMySQLDeadlock } from '../adapters/mysql/operation-evidence';
import { canonicalMySQLPhysicalName } from '../adapters/mysql/physical-name';
import { MySQLRegisteredDocumentStore } from '../adapters/mysql/registered-document-store';
import { mySQLAllocatorFailureContext, MySQLTableStore } from '../adapters/mysql/table-store';
import { MySQLSourceRegistry, type MySQLDatabaseScope } from '../adapters/mysql/source-registry';
import { mysqlPendingCollection, mysqlPendingDatabase } from './runtime-mysql-pending-methods';

type Scope = MySQLDatabaseScope<MySQLCatalogAuthority>;
type Database = SqlDatabaseSlice & SqlDatabaseExecutionPort;
interface CrudOptions { deadlineMs: number; signal?: AbortSignal; transaction?: SqlPublicTransactionFacade }
const crudFields = new Set(['maxTimeMS', 'signal', 'cache', 'autoInvalidate', 'writeConcern', 'session']);

function validateQuery(query: unknown, table: boolean): asserts query is Record<string, unknown> {
    assertPlainSqlInput(query, 'MySQL equality query');
    for (const key of Reflect.ownKeys(query)) {
        const property = Object.getOwnPropertyDescriptor(query, key);
        if (typeof key !== 'string' || !property || !('value' in property)) {
            throw createError('INVALID_ARGUMENT', 'MySQL equality query requires string data properties');
        }
        if (table) continue;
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
    readonly #stores = new Map<string, MySQLRegisteredDocumentStore | MySQLTableStore>();
    readonly #operations = new Map<AbortController, Promise<unknown>>();
    readonly #sessions = new SqlSessionOwner('mysql');
    readonly #transactions: SqlPublicTransactions<SqlTransactionOptions, SqlPublicTransactionFacade>;
    #closed = false;
    #closing?: Promise<void>;

    constructor(private readonly options: MySQLOptions, private readonly runtimeId: string,
        private readonly generation: number, private readonly hooks?: RuntimeSqlHostContext) {
        this.#policy = normalizeWritePathPolicy(policyOptions(options.writePathPolicy));
        this.#policyFingerprint = JSON.stringify(this.#policy);
        this.#registry = new MySQLSourceRegistry(
            options.config, options.database ?? options.databaseName, runtimeId, generation, prepareMySQLCatalog, hooks,
        );
        const defaults = Object.freeze(sqlPublicOptions(options.transaction, 'MySQL transaction defaults'));
        sqlServerTransactionOptions('mysql', undefined, defaults);
        this.#transactions = new SqlPublicTransactions(this.#sessions, {
            backend: this.backend, assertAdmission: () => this.live(), isRetryable: isRetryableMySQLDeadlock,
            maxStatsSamples: defaults.maxStatsSamples as number | undefined,
            normalize: input => this.validated(() => sqlServerTransactionOptions('mysql', input, defaults,
                name => this.#registry.scopes().some(scope => scope.database === name))),
            resolve: input => this.validated(() => {
                if (input.pool !== undefined) throw createError('POOL_NOT_FOUND', 'Transaction pool is not registered');
                const scope = this.#registry.scope(input.database);
                return { source: scope.source, context: bindSqlServerTransaction('mysql', this.context(scope, false), input) };
            }),
            createTransaction: (source, context, timeout, settled) =>
                new SqlPublicTransactionFacade(this.backend, this.#sessions, source, context, timeout, settled),
        });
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

    private validated<T>(action: () => T): T {
        try { return action(); } catch (error) { throw this.validation(error); }
    }

    private reportInsertFailure(error: unknown): unknown {
        const failure = this.validation(error);
        if (!(failure instanceof Error)) return failure;
        const context = mySQLAllocatorFailureContext(failure);
        if (!context) return failure;
        try {
            this.hooks?.logger?.warn('MySQL AUTO_INCREMENT allocator may have advanced', {
                backend: context.backend, operationId: context.operationId, phase: context.phase, outcome: context.outcome,
            });
        } catch (logFailure) {
            return combineCleanupFailure(failure, logFailure, 'MySQL insert failed and its allocator warning could not be logged');
        }
        return failure;
    }

    private pending(operation: string, assertCurrent: () => void): never {
        assertCurrent();
        this.live();
        throw this.validation(createError('SQL_POLICY_UNRESOLVED', 'MySQL operation is pending', { operation }));
    }

    private context(scope: Scope, readOnly: boolean, deadlineMs?: number, signal?: AbortSignal): SqlExecutionContext {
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

    private store(scope: Scope, collection: string): MySQLRegisteredDocumentStore | MySQLTableStore {
        const key = JSON.stringify([scope.database, collection]);
        const existing = this.#stores.get(key);
        if (existing) return existing;
        const mapping = scope.mapping(collection);
        if (mapping.mode === 'table') {
            const store = new MySQLTableStore(scope.owner, scope.source, scope.authority,
                scope.readonly ? { ...mapping, writable: false } : mapping, scope.limits, async (unit, context, actual, budget) => {
                    for (const candidate of this.sameSourceMappings(scope, true)) {
                        if (candidate.table === actual || await canonicalMySQLPhysicalName(scope.owner, scope.source, context, unit, candidate.table, budget) === actual) {
                            this.assertPolicy(candidate.alias.database, candidate.alias.collection, 'write', 'insertOne');
                        }
                    }
                });
            this.#stores.set(key, store);
            return store;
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

    private possiblySameTableSource(left: Scope, right: Scope): boolean {
        // Matching server observations restrict policy for a possible alias.
        // Only exact source receipts authorize transaction and lease sharing.
        return left.source === right.source || (left.observedServerUUID === right.observedServerUUID
            && left.source.source.namespace === right.source.source.namespace);
    }

    private sameSourceMappings(scope: Scope, includePossible = false): ReadonlyArray<{ alias: LogicalAlias; table: string }> {
        const scopes = this.#registry.scopes();
        return Object.entries(this.options.config.mappings ?? {}).flatMap(([key, mapping]) => {
            const [database, collection] = JSON.parse(key) as [string, string];
            const other = scopes.find(item => item.database === database);
            if (!other || (includePossible ? !this.possiblySameTableSource(scope, other) : other.source !== scope.source)) return [];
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
            const tables: Array<{ scope: Scope; actual: string; key: string }> = [];
            for (const key of Object.keys(this.options.config.mappings ?? {})) {
                const [database, collection] = JSON.parse(key) as [string, string];
                const scope = this.#registry.preparedScopes().find(item => item.database === database);
                if (!scope) throw createError('MAPPING_INVALID', 'MySQL mapping database has not been admitted');
                const context = this.context(scope, true, this.#registry.admissionDeadline, this.#registry.admissionSignal);
                const table = await this.store(scope, collection).inspectMapping(context);
                this.live();
                if (!table) continue;
                if (tables.some(prior => this.possiblySameTableSource(scope, prior.scope) && prior.actual === table.actual && prior.key !== table.key)) {
                    throw createError('MAPPING_INVALID', 'MySQL aliases declare different identities for the same physical table');
                }
                tables.push({ scope, ...table });
            }
            this.#registry.commitAdmission();
        });
    }

    private crudOptions(input: unknown): CrudOptions {
        const fields = sqlPublicOptions(input, 'MySQL operation options');
        for (const key of Object.keys(fields)) {
            if (!crudFields.has(key)) throw createError('SQL_POLICY_UNRESOLVED', 'MySQL operation option is pending', { field: key });
        }
        if (fields.writeConcern !== undefined) throw createError('INVALID_ARGUMENT', 'MongoDB writeConcern is not a MySQL option');
        if (fields.cache !== undefined && fields.cache !== false || fields.autoInvalidate === true) {
            throw createError('SQL_POLICY_UNRESOLVED', 'MySQL cache integration is pending');
        }
        if (fields.autoInvalidate !== undefined && fields.autoInvalidate !== false) {
            throw createError('INVALID_ARGUMENT', 'Invalid MySQL autoInvalidate option');
        }
        const maxTimeMS = fields.maxTimeMS === undefined ? this.options.maxTimeMS ?? 2000 : fields.maxTimeMS;
        if (typeof maxTimeMS !== 'number' || !Number.isSafeInteger(maxTimeMS) || maxTimeMS < 1 || maxTimeMS > 300000) {
            throw createError('INVALID_ARGUMENT', 'Invalid MySQL operation deadline');
        }
        const signal = fields.signal;
        if (signal !== undefined && !(signal instanceof AbortSignal)) {
            throw createError('INVALID_ARGUMENT', 'MySQL signal must be an AbortSignal');
        }
        const transaction = fields.session === undefined ? undefined : this.#transactions.transaction(fields.session);
        return { deadlineMs: Date.now() + maxTimeMS, signal, transaction };
    }

    private perform<T>(scope: Scope, options: CrudOptions, readOnly: boolean,
        run: (context: SqlExecutionContext) => Promise<T>): Promise<T> {
        const control = new AbortController();
        const stop = observeSqlCancellation(options.signal, () => control.abort());
        if (options.signal?.aborted) control.abort();
        const context = this.context(scope, readOnly, options.deadlineMs, control.signal);
        const transaction = options.transaction;
        const work = transaction ? this.#sessions.run(transaction.session, context, async (_unit, effective) => {
            const result = await run(effective);
            this.#transactions.executed(effective, !readOnly);
            return result;
        }, options.signal) : run(context);
        const operation = work.finally(() => {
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
        const acquireRaw = (operation: 'db.raw' | 'collection.raw') => {
            this.live();
            // Existing MySQL sessions can gain table grants between requests.
            // Both accessors expose a native connection with potentially server-wide reach.
            assertDbLevelWritePathAllowed({ policy: this.#policy, dbName: database, category: 'raw',
                operation, logger: this.hooks?.logger, matchesNamespace: () => true });
            if (scope.readonly) throw createError('INVALID_OPERATION', 'MySQL source has no verified readonly raw connection', { reason: 'READ_ONLY_SOURCE' });
            return scope.source.raw(database);
        };
        return Object.freeze({
            name: database, sql: pending, prepare: pending,
            scopedMethods: (assertCurrent: () => void) => mysqlPendingDatabase(operation => this.pending(operation, assertCurrent)),
            raw: () => acquireRaw('db.raw'),
            collection: (collection: string) => {
                this.live();
                if (typeof collection !== 'string' || !collection.trim() || collection.includes('\0')) {
                    throw createError('INVALID_ARGUMENT', 'Invalid MySQL logical collection name');
                }
                return Object.freeze({
                    scopedMethods: (assertCurrent: () => void) => mysqlPendingCollection(operation => this.pending(operation, assertCurrent)),
                    getNamespace: () => { this.live(); return this.namespace(database, collection); },
                    raw: () => acquireRaw('collection.raw'),
                    insertOne: async (document: Record<string, unknown>, input?: InsertOneSimplifiedOptions) => {
                        try {
                            this.live();
                            assertPlainSqlInput(document, 'MySQL document');
                            const options = this.crudOptions(input);
                            if (scope.readonly) throw createError('INVALID_OPERATION', 'MySQL source is readonly', { reason: 'READ_ONLY_SOURCE' });
                            const store = this.store(scope, collection);
                            const snapshot = options.transaction ? this.snapshot(document) : document;
                            return await this.perform(scope, options, false, context => store.insertOne(context, snapshot));
                        } catch (error) { throw this.reportInsertFailure(error); }
                    },
                    findOne: async (query: Readonly<Record<string, unknown>> = {}, input?: unknown) => {
                        try {
                            this.live();
                            const mapping = scope.mapping(collection);
                            validateQuery(query, mapping.mode === 'table');
                            const options = this.crudOptions(input);
                            const store = this.store(scope, collection);
                            const snapshot = options.transaction ? this.snapshot(query) : query;
                            return await this.perform(scope, options, true, context => store.findEqual(context, snapshot));
                        } catch (error) { throw this.validation(error); }
                    },
                });
            },
        });
    }

    private snapshot(value: Readonly<Record<string, unknown>>): Record<string, unknown> {
        return decodeLogicalValue(encodeLogicalValue(value)) as Record<string, unknown>;
    }

    async startSession(input?: SqlTransactionOptions): Promise<SqlPublicTransactionFacade> {
        try { return await this.#transactions.startSession(input); }
        catch (error) { throw this.validation(error); }
    }

    withTransaction<T>(callback: (transaction: SqlPublicTransactionFacade) => Promise<T>, input?: SqlTransactionOptions): Promise<T> {
        if (typeof callback !== 'function') {
            return Promise.reject(this.validation(createError('INVALID_ARGUMENT', 'Transaction callback must be a function')));
        }
        return this.#transactions.withTransaction(callback, input);
    }

    getTransactionStats() {
        const stats = this.#transactions.getStats();
        return stats.totalTransactions ? stats : null;
    }

    close(): Promise<void> {
        if (this.#closing) return this.#closing;
        this.#closed = true;
        for (const controller of this.#operations.keys()) controller.abort();
        const unsettled = [...this.#operations.values()];
        const closing = this.#transactions.closeBeforeSources(() => this.#registry.close())
            .finally(async () => { await Promise.allSettled(unsettled); });
        this.#closing = closing;
        void closing.catch(() => { if (this.#closing === closing) this.#closing = undefined; });
        return closing;
    }
}
