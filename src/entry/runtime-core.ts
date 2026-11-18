/** MongoDB runtime core assembly layer. Keep business logic in capability / adapter modules. */

import {
    MongoCollectionAccessor as CollectionFacade,
    MongoDbAccessor as DbFacade,
} from '../adapters/mongodb/common/accessors';
import type { RuntimeDefaults } from '../types/internal/query';
import type {
    AdapterBridgeLike,
    AutoConvertConfigPublic,
    ConnectResult,
    LegacyAdapterBridgeLike,
    ScopedUseResult,
} from '../types/internal/runtime';
import { EventEmitter } from 'node:events';
import { MemoryCache, DistributedCacheInvalidator, type CacheLike } from '../capabilities/cache';
import { Lock, LockManager, LockAcquireError, LockOptions, LockStats, LockTimeoutError, DistributedCacheLockManager } from '../capabilities/lock';
import {
    Model, ModelInstance,
    type ModelConnection,
    type ModelDescriptor,
    type ModelDefinition,
    type PopulateConfig,
    type PopulateProxy,
    type RelationConfig,
    type ValidationResult,
    type VirtualConfig,
} from '../capabilities/model';
import {
    ConnectionPoolManager,
    type ConnectionPoolManagerOptions,
    type FallbackStrategy,
    type PoolConfig,
    type PoolHealthStatus,
    type PoolRole,
    type PoolStats,
    type PoolStrategy,
} from '../capabilities/pool';
import {
    SagaOrchestrator,
    type SagaDefinition,
    type SagaOrchestratorOptions,
    type SagaResult,
    type SagaStats,
    type SagaStep,
} from '../capabilities/saga';
import {
    BatchQueue,
    DEFAULT_SLOW_QUERY_LOG_CONFIG,
    SlowQueryLogConfigManager,
    SlowQueryLogManager,
    generateQueryHash,
    getSlowQueryThreshold,
    withSlowQueryLog,
    type SlowQueryLogConfig,
    type SlowQueryLogConfigInput,
    type SlowQueryLogEntry,
    type SlowQueryLogFilter,
    type SlowQueryLogQueryOptions,
    type SlowQueryLogRecord,
} from '../capabilities/slow-query-log';
import { CountQueue, type CountQueueOptions, type CountQueueStats } from '../capabilities/count-queue';
import {
    ChangeStreamSyncManager,
    ResumeTokenStore,
    validateSyncConfig,
    validateTargetConfig,
    validateResumeTokenConfig,
    type ResumeTokenConfig,
    type SyncChangeEvent,
    type SyncConfig,
    type SyncStats,
    type SyncTargetConfig,
} from '../capabilities/sync';
import {
    CacheLockManager,
    Transaction,
    TransactionManager,
    type TransactionOptions,
    type TransactionStats,
    type MongoSession,
} from '../capabilities/transaction';
import { connectMongo } from '../adapters/mongodb/common/connect';
import type { SSHTunnelSSH2 } from '../capabilities/ssh';
import {
    createExpression,
    compilePipelineExpressions,
    expr,
    hasExpressionInObject,
    hasExpressionInPipeline,
    isExpressionObject,
    type ExpressionObject,
} from '../core/expression';
import { ErrorCodes, createError, createConnectionError, createValidationError, createCursorError, createQueryTimeoutError } from '../core/errors';
import { Logger, type LoggerLike } from '../core/logger';
import { encodeCursor, decodeCursor } from '../utils/cursor';
import type { HealthView } from '../../types/collection';
import type { ModelEnsureAllIndexesOptions, ModelIndexEnsureSummary } from '../../types/model';
import type { MonSQLizeOptions, DatabaseType } from '../../types/monsqlize';
import { createRuntimeSqlOwner, requireMongoOptions } from './runtime-sql-host-factory';
import type { RuntimeSqlOwner, SqlBackend, SqlConnectSlice, SQLiteConnectSlice, SqlCollectionSlice, SqlDatabaseSlice, SqlScopeSlice } from './runtime-sql-owner';
import type { SQLiteDatabaseSlice } from './runtime-sqlite-public';
import type { SqlPublicTransaction, SqlTransactionOptions } from '../core/runtime/sql-public-transaction';
import type { MultiLevelCacheOptions, MultiLevelCachePolicy, WritePolicy } from '../../types/runtime';
import type { SyncTargetHealthCheckConfig } from '../../types/sync';
import {
    buildRuntimeDefaults,
    createAndStartPoolManager,
    initAutoConvertConfig,
    initializeDistributedCacheInvalidator,
    loadModelFiles,
} from './capability-wiring';
import { summarizeRuntimeHealth } from './runtime-health';
import { buildPublicDefaults, buildPublicSnapshot, hideRuntimeInternals, projectPublicAutoConvert, projectPublicRuntimeExtras, createRuntimeDbFacade, createRuntimeModelInstance, ensureRuntimeModelIndexes, resolveDatabaseName, shouldWarnTransactionDistributedLock, shouldWarnUnsignedCursorSecret, validateRuntimeNumericOptions } from './runtime-helpers';
import {
    createRuntimeCoreAccessors,
    createRuntimeCoreAdapterBridgeHost,
    createRuntimeCoreDbFacadeHost,
    createRuntimeCoreModelHost,
} from './runtime-core-hosts';
import {
    asRuntimeCompatRecord,
    assertCompatPoolExists,
    createCompatModelInstance,
    createPoolScope,
    getCompatModelInstanceCache,
    getRegisteredModelMetadata,
    getRuntimeDatabaseName,
    requireCompatDbInstance,
    requireCompatPoolManagerRecord,
    type RuntimeCompatRecord,
    type RuntimeDbInstanceLike,
    type RuntimePoolScope,
    type RuntimePoolScopeHost,
} from './runtime-compat-accessors';
import { createRuntimeAdapterBridge, type RuntimeAdapterBridgeHost } from './runtime-admin-bridge';
import {
    ensureRuntimeSlowQueryLogManager,
    getOrCreateLockManager,
    getOrCreateSagaOrchestrator,
    getOrCreateTransactionManager,
    initializeRuntimeSlowQueryLogManager,
    initializeRuntimeSyncManager,
    requireRuntimePoolManager,
} from './runtime-capability-factories';
import { resolveScopedCollection } from './runtime-scoped-collection';
import { normalizeRuntimeCacheWithLifecycle } from './runtime-cache-normalizer';
import { prepareSshTunnelConnectConfig } from './runtime-ssh';
import { createInitialRuntimeSchemaDslEngine, disposeRuntimeSchemaDslEngine, replaceRuntimeSchemaDslEngine, type SchemaDslEngine } from './runtime-schema-dsl';
import { cleanupFailedRuntimeConnection } from './runtime-connect-cleanup';
import { openRuntimeGridFS } from './runtime-gridfs';

// All public symbols are re-exported from the barrel file to keep the public API unchanged
export * from './runtime-exports';

type RuntimeAdapterSurface = LegacyAdapterBridgeLike;

/** Core entry point for the monSQLize TypeScript runtime. */
export class MonSQLizeRuntime<TBackend extends DatabaseType = 'mongodb'> {
    private _sqlRoot: RuntimeSqlOwner<this> | undefined;
    private get mongoOptions(): MonSQLizeOptions { return requireMongoOptions(this.options); }
    private requireMongoCapability(): void { if (this._sqlRoot) throw createError('INVALID_OPERATION', 'SQL capability port is not implemented by this isolated root slice'); }
    private _connected = false;
    private readonly _cache!: CacheLike;
    private readonly _cacheClose?: () => Promise<void>;
    private _adapterCacheOverride: CacheLike | null | undefined;
    private readonly _adapterBridge!: RuntimeAdapterSurface;
    private readonly _logger!: Logger;
    private readonly _events = new EventEmitter();
    private readonly _cacheLockManager!: CacheLockManager;
    private readonly _runtimeDefaults!: RuntimeDefaults;
    private _client: Awaited<ReturnType<typeof connectMongo>>['client'] | null = null;
    private _defaultDb: DbFacade | null = null;
    private _poolManager: ConnectionPoolManager | null = null;
    private _syncManager: ChangeStreamSyncManager | null = null;
    private _slowQueryLogManager: SlowQueryLogManager | null = null;
    private _sagaOrchestrator: SagaOrchestrator | null = null;
    private _transactionManager: TransactionManager | null = null;
    private _lockManager: LockManager | null = null;
    private _iidCache: MemoryCache | null = null;
    private readonly _modelInstances!: MemoryCache;
    private _connectionPromise: Promise<ConnectResult<this>> | null = null;
    private _connectionGeneration = 0;
    private _closePromise: Promise<void> | null = null;
    private _sshTunnel: SSHTunnelSSH2 | null = null;
    private _distributedInvalidator: DistributedCacheInvalidator | null = null;
    private _schemaDslEngine!: SchemaDslEngine;

    readonly defaults!: Readonly<Record<string, unknown>>; readonly autoConvertConfig!: AutoConvertConfigPublic;
    get logger(): Logger {
        return this._logger;
    }
    constructor(public readonly options: MonSQLizeOptions<TBackend> = {}) {
        hideRuntimeInternals(this);
        const type = options.type;
        if (type !== 'mongodb' && type !== 'sqlite' && type !== 'postgresql' && type !== 'mysql') {
            throw createError(ErrorCodes.UNSUPPORTED_DATABASE, 'Invalid database type. Supported types are: mongodb, sqlite, postgresql, mysql');
        }
        this.options = {
            ...options,
            type,
        };
        if (type !== 'mongodb') {
            const sqlOptions = this.options;
            const maxTimeMS = sqlOptions.maxTimeMS ?? 2000;
            if (!Number.isInteger(maxTimeMS) || maxTimeMS < 1 || maxTimeMS > 300000) {
                throw createError('INVALID_CONFIG', 'Invalid SQL root maxTimeMS');
            }
            this._logger = Logger.create(sqlOptions.logger ?? null);
            this._sqlRoot = createRuntimeSqlOwner(this, sqlOptions, this._logger);
            this.defaults = Object.freeze({ type, databaseName: sqlOptions.database ?? sqlOptions.databaseName ?? 'default', maxTimeMS });
            this.autoConvertConfig = { enabled: false };
            return;
        }
        const mongoOptions = requireMongoOptions(options);
        this._modelInstances = new MemoryCache({ maxEntries: 100_000, enableStats: false });
        // v1 compat: validate critical parameters at construction time.
        validateRuntimeNumericOptions(mongoOptions);
        const rawCacheInput = mongoOptions.cache as Record<string, unknown> | MemoryCache | CacheLike | undefined;
        const hasDistributedCfg = rawCacheInput != null
            && typeof rawCacheInput === 'object'
            && !(rawCacheInput instanceof MemoryCache)
            && typeof (rawCacheInput as Record<string, unknown>)['get'] !== 'function'
            && typeof (rawCacheInput as Record<string, unknown>)['distributed'] === 'object'
            && (rawCacheInput as Record<string, unknown>)['distributed'] !== null;
        const cacheInput = hasDistributedCfg
            ? {
                ...(rawCacheInput as Record<string, unknown>),
                publish: (msg: { type: string; pattern?: string; key?: string; ts: number }) => {
                    const publishTask = msg.key
                        ? this._distributedInvalidator?.invalidateKey(msg.key)
                        : msg.pattern
                            ? this._distributedInvalidator?.invalidate(msg.pattern)
                            : undefined;
                    void publishTask?.catch((error: unknown) => {
                        this._logger?.warn?.('[Cache] distributed invalidation publish failed.', error);
                    });
                },
            }
            : rawCacheInput;
        const normalizedCache = normalizeRuntimeCacheWithLifecycle(cacheInput as Record<string, unknown> | MemoryCache | undefined);
        this._cache = normalizedCache.cache;
        this._cacheClose = normalizedCache.close;
        this._logger = Logger.create(mongoOptions.logger ?? null);
        this._schemaDslEngine = createInitialRuntimeSchemaDslEngine();
        if (shouldWarnUnsignedCursorSecret(mongoOptions)) this._logger.warn?.('[MonSQLizeRuntime] cursorSecret is not configured; findPage cursor tokens are unsigned.');
        if (shouldWarnTransactionDistributedLock(mongoOptions)) this._logger.warn?.('[MonSQLizeRuntime] transaction.distributedLock is a compatibility configuration and is not wired into the transaction cache lock in the v2 runtime. Transaction cache locks remain process-local; use explicit business locking with idempotency/fencing or disable cache when cross-instance strict consistency is required.');
        this._cacheLockManager = new CacheLockManager({
            logger: mongoOptions.logger ?? null,
            maxDuration: mongoOptions.transaction?.lockMaxDuration,
            cleanupInterval: mongoOptions.transaction?.lockCleanupInterval,
        });
        this._cache.setLockManager?.(this._cacheLockManager);
        this._runtimeDefaults = buildRuntimeDefaults(mongoOptions);
        this._adapterCacheOverride = undefined;
        this._adapterBridge = createRuntimeAdapterBridge(createRuntimeCoreAdapterBridgeHost(this));
        this.defaults = buildPublicDefaults(mongoOptions);
        // v1 compat: initialise autoConvertConfig (delegates to the capability-wiring pure function).
        this.autoConvertConfig = buildPublicSnapshot(projectPublicAutoConvert(initAutoConvertConfig(mongoOptions.autoConvertObjectId, mongoOptions.type)));
    }
    connect(this: MonSQLizeRuntime<'mongodb'>): Promise<ConnectResult<MonSQLizeRuntime<'mongodb'>>>;
    connect(this: MonSQLizeRuntime<'sqlite'>): Promise<SQLiteConnectSlice<MonSQLizeRuntime<'sqlite'>>>;
    connect(this: MonSQLizeRuntime<SqlBackend>): Promise<SqlConnectSlice<MonSQLizeRuntime<SqlBackend>>>;
    connect(): Promise<ConnectResult<this> | SqlConnectSlice<this>>;
    connect(): Promise<ConnectResult<object> | SqlConnectSlice<object>> {
        if (this._sqlRoot) return this._sqlRoot.connect();
        if (this._closePromise) return this._closePromise.then(() => this.connect());
        if (this._connected) return Promise.resolve(createRuntimeCoreAccessors(this));
        if (this._connectionPromise) return this._connectionPromise;
        const generation = this._connectionGeneration;
        const assertCurrent = () => {
            if (generation !== this._connectionGeneration) {
                throw createError(ErrorCodes.INVALID_OPERATION, 'Connection startup superseded by close');
            }
        };
        const connecting = (async () => {
            if (!(await this.releaseConnectionResources())) {
                throw createError(ErrorCodes.INVALID_OPERATION, 'Previous connection cleanup must succeed before reconnect');
            }
            assertCurrent();
            this._schemaDslEngine = replaceRuntimeSchemaDslEngine(this._schemaDslEngine, this.mongoOptions, this._logger);
            const databaseName = resolveDatabaseName(this.mongoOptions);
            const sshPrepared = await prepareSshTunnelConnectConfig(this.mongoOptions.config, databaseName, this._logger);
            this._sshTunnel = sshPrepared.tunnel;
            assertCurrent();
            const { client } = await connectMongo({ databaseName, config: sshPrepared.connectConfig, logger: this._logger, onCreated: (ownedClient) => { this._client = ownedClient; } });
            this._client = client;
            assertCurrent();
            this._defaultDb = this.createDbFacade(databaseName);
            await createAndStartPoolManager(this.mongoOptions, (manager) => {
                this._poolManager = manager;
                assertCurrent();
            });
            assertCurrent();
            this.initializeSagaOrchestrator();
            this.initializeSlowQueryLogManager();
            await this.initializeSyncManager();
            assertCurrent();
            this._distributedInvalidator = await initializeDistributedCacheInvalidator(this.mongoOptions, this._cache, this._logger);
            assertCurrent();
            if (this._distributedInvalidator && this._cache instanceof MemoryCache) {
                this._logger.warn?.('[Cache] distributed invalidator created but cache has no publish hook — broadcast path disabled. Use cache: { local, remote, distributed } for full cross-instance sync.');
            }
            await this._loadModels();
            assertCurrent();
            this._connected = true;
            this.emit('connected', { type: this.mongoOptions.type, db: databaseName });
            return createRuntimeCoreAccessors(this);
        })().catch(async (error) => {
            this._connected = false;
            await this.releaseConnectionResources();
            this.emit('error', {
                type: this.mongoOptions.type, db: resolveDatabaseName(this.mongoOptions),
                error: error instanceof Error ? error.message : String(error),
            });
            throw error;
        }).finally(() => {
            if (this._connectionPromise === connecting) this._connectionPromise = null;
        });
        this._connectionPromise = connecting;
        return connecting;
    }

    private async releaseConnectionResources(reason = 'after failed connect'): Promise<boolean> {
        const resources = {
            client: this._client, pool: this._poolManager, tunnel: this._sshTunnel,
            invalidator: this._distributedInvalidator, sync: this._syncManager,
            slowQuery: this._slowQueryLogManager, transaction: this._transactionManager, lock: this._lockManager,
        };
        const failed = await cleanupFailedRuntimeConnection(resources, this._logger, reason);
        if (!failed.has('client') && this._client === resources.client) this._client = null;
        if (!failed.has('pool') && this._poolManager === resources.pool) this._poolManager = null;
        if (!failed.has('tunnel') && this._sshTunnel === resources.tunnel) this._sshTunnel = null;
        if (!failed.has('invalidator') && this._distributedInvalidator === resources.invalidator) this._distributedInvalidator = null;
        if (!failed.has('sync') && this._syncManager === resources.sync) this._syncManager = null;
        if (!failed.has('slowQuery') && this._slowQueryLogManager === resources.slowQuery) this._slowQueryLogManager = null;
        if (!failed.has('transaction') && this._transactionManager === resources.transaction) this._transactionManager = null;
        if (!failed.has('lock') && this._lockManager === resources.lock) this._lockManager = null;
        this._defaultDb = null;
        this._sagaOrchestrator = null;
        return failed.size === 0;
    }
    getCache(): CacheLike { this.requireMongoCapability(); return this._cache; }
    getDefaults(): Record<string, unknown> {
        if (this._sqlRoot) return buildPublicSnapshot({ ...this.defaults });
        const d = this.defaults as Record<string, unknown>;
        return buildPublicSnapshot({
            ...projectPublicRuntimeExtras(this.mongoOptions),
            slowQueryLog: d.slowQueryLog ?? false,
            maxTimeMS: d.maxTimeMS,
            findLimit: d.findLimit,
            findMaxLimit: d.findMaxLimit,
            findMaxSkip: d.findMaxSkip,
            findPageMaxLimit: d.findPageMaxLimit,
            autoConvertObjectId: d.autoConvertObjectId,
            cursorSecret: d.cursorSecret,
            requireCursorSecret: d.requireCursorSecret,
            cursorTypes: d.cursorTypes,
            namespace: d.namespace,
            log: d.log,
        });
}
    close(): Promise<void> {
        if (this._sqlRoot) return this._sqlRoot.close();
        if (this._closePromise) return this._closePromise;
        this._connected = false;
        this._connectionGeneration++;
        const pendingConnect = this._connectionPromise;
        const closing = (async () => {
            await pendingConnect?.catch(() => undefined);
            await this.releaseConnectionResources('during close');
            this._cacheLockManager.stop();
            if (this._cacheClose) {
                await Promise.resolve().then(() => this._cacheClose!()).catch((error) => {
                    this._logger.warn('[MonSQLizeRuntime] cache cleanup error during close', error);
                });
            }
            disposeRuntimeSchemaDslEngine(this._schemaDslEngine, this._logger, 'during close');
            this._iidCache = null;
            this._modelInstances.clear();
            this.emit('closed', { type: this.mongoOptions.type, db: resolveDatabaseName(this.mongoOptions) });
        })().finally(() => { if (this._closePromise === closing) this._closePromise = null; });
        this._closePromise = closing;
        return closing;
    }

    async health(): Promise<HealthView> { this.requireMongoCapability();
        let driverConnected = this._connected;
        let driverError: string | undefined;
        if (this._connected && this._adapterBridge) {
            try {
                driverConnected = await this._adapterBridge.ping();
            } catch (error) {
                driverConnected = false;
                driverError = error instanceof Error ? error.message : String(error);
            }
        }
        const health = summarizeRuntimeHealth(this.mongoOptions.cache, this._cache, this._poolManager, this._distributedInvalidator);
        const { cacheStats, poolHealth, distributedStats, cacheEnabled, distributedEnabled, cacheProbeStatus, distributedStatus, poolsStatus } = health;
        const connected = this._connected && driverConnected;
        return {
            status: connected ? 'up' : 'down',
            connected,
            driver: { connected: driverConnected, ...(driverError ? { error: driverError } : {}) },
            defaults: this.getDefaults(),
            cache: {
                enabled: cacheEnabled,
                stats: cacheStats,
                pools: poolHealth,
                distributed: distributedStats,
            },
            checks: {
                driver: {
                    status: driverConnected ? 'up' : 'down',
                    connected: driverConnected,
                    ...(driverError ? { error: driverError } : {}),
                },
                cache: {
                    status: cacheProbeStatus,
                    enabled: cacheEnabled,
                    hasStats: cacheStats !== undefined,
                },
                distributedCacheInvalidator: {
                    status: distributedStatus,
                    enabled: distributedEnabled,
                    stats: distributedStats,
                },
                pools: {
                    status: poolsStatus,
                    enabled: this._poolManager !== null,
                    health: poolHealth,
                },
            },
            capabilities: {
                models: Model.list().length,
                sync: this._syncManager?.getStats?.() ?? null,
                locks: this.getLockStats(),
            },
        };
    }

    // v1 exposes cache / _adapter / dbInstance / _connecting directly; keep same-name bridges here.
    get cache(): CacheLike { this.requireMongoCapability(); return this._cache; }

    get _adapter(): RuntimeAdapterSurface | null { this.requireMongoCapability();
        if (this._client === null) return null;
        return this._adapterBridge;
    }

    get dbInstance(): {
        collection: (name: string) => unknown;
        db: (name?: string) => unknown;
        /** @deprecated Access via `msq.withLock()` — v1 compatibility shim. */
        withLock: <T>(key: string, callback: () => Promise<T>, options?: LockOptions) => Promise<T>;
        /** @deprecated Access via `msq.acquireLock()` — v1 compatibility shim. */
        acquireLock: (key: string, options?: LockOptions) => Promise<Lock>;
        /** @deprecated Access via `msq.tryAcquireLock()` — v1 compatibility shim. */
        tryAcquireLock: (key: string, options?: Omit<LockOptions, 'retryTimes'>) => Promise<Lock | null>;
        /** @deprecated Access via `msq.getLockStats()` — v1 compatibility shim. */
        getLockStats: () => LockStats | null;
    } | null { this.requireMongoCapability();
        if (this._client === null) return null;
        return {
            collection: (name: string) => this.collection(name),
            db: (name?: string) => this.db(name),
            withLock: <T>(key: string, callback: () => Promise<T>, options?: LockOptions) => this.withLock(key, callback, options),
            acquireLock: (key: string, options?: LockOptions) => this.acquireLock(key, options),
            tryAcquireLock: (key: string, options?: Omit<LockOptions, 'retryTimes'>) => this.tryAcquireLock(key, options),
            getLockStats: () => this.getLockStats(),
        };
    }

    get _connecting(): Promise<unknown> | null { return this._sqlRoot?.connecting ?? this._connectionPromise; }

    // Root accessors ----------------------------------------------------------
    collection(this: MonSQLizeRuntime<'mongodb'>, name: string): CollectionFacade;
    collection(this: MonSQLizeRuntime<SqlBackend>, name: string): SqlCollectionSlice;
    collection(name: string): CollectionFacade | SqlCollectionSlice;
    collection(name: string): CollectionFacade | SqlCollectionSlice {
        if (this._sqlRoot) return this._sqlRoot.collection(name);
        return this.mongoCollection(name);
    }

    private mongoCollection(name: string): CollectionFacade {
        this.requireMongoCapability();
        if (!name || typeof name !== 'string' || !name.trim()) {
            const err = new Error('Collection name must be a non-empty string') as Error & { code: string };
            err.code = 'INVALID_COLLECTION_NAME';
            throw err;
        }
        const dbInstance = requireCompatDbInstance(this);
        // v2 path: delegate to db().collection() via MongoClient
        if (this._client) {
            return this.mongoDb().collection(name);
        }
        // v1 compat path: delegate via dbInstance
        return dbInstance.collection(name) as CollectionFacade;
    }

    gridfs(bucketName?: string, opts?: { db?: string; pool?: string; chunkSizeBytes?: number }) { this.requireMongoCapability(); return openRuntimeGridFS(this, bucketName, opts); }

    db(this: MonSQLizeRuntime<'mongodb'>, name?: string): DbFacade;
    db(this: MonSQLizeRuntime<'sqlite'>, name?: string): SQLiteDatabaseSlice;
    db(this: MonSQLizeRuntime<SqlBackend>, name?: string): SqlDatabaseSlice;
    db(name?: string): DbFacade | SqlDatabaseSlice;
    db(name?: string): DbFacade | SqlDatabaseSlice {
        if (this._sqlRoot) return this._sqlRoot.db(name);
        return this.mongoDb(name);
    }

    use(this: MonSQLizeRuntime<'mongodb'>, name: string): ScopedUseResult;
    use(this: MonSQLizeRuntime<SqlBackend>, name: string): SqlScopeSlice;
    use(name: string): ScopedUseResult | SqlScopeSlice;
    use(name: string): ScopedUseResult | SqlScopeSlice {
        if (this._sqlRoot) return this._sqlRoot.use(name);
        requireCompatDbInstance(this);
        return {
            collection: (collectionName: string) => this.mongoScopedCollection(collectionName, { database: name }),
            model: <TDocument = Record<string, unknown>>(model: string | ModelDescriptor<string, TDocument>) => this.scopedModel<TDocument>(model, { database: name }),
        };
    }
    pool(poolName: string): RuntimePoolScope { this.requireMongoCapability();
        requireCompatDbInstance(this);
        const poolManager = requireCompatPoolManagerRecord(this);
        assertCompatPoolExists(poolManager, poolName);
        return createPoolScope(this, poolName, name => this.mongoPoolDb(poolName, name));
    }
    scopedCollection(this: MonSQLizeRuntime<'mongodb'>, name: string, options?: { database?: string; pool?: string }): CollectionFacade;
    scopedCollection(this: MonSQLizeRuntime<SqlBackend>, name: string, options?: { database?: string; pool?: string }): SqlCollectionSlice;
    scopedCollection(name: string, options?: { database?: string; pool?: string }): CollectionFacade | SqlCollectionSlice;
    scopedCollection(name: string, options: { database?: string; pool?: string; } = {}): CollectionFacade | SqlCollectionSlice {
        if (this._sqlRoot) {
            if (options.pool) throw createError('INVALID_OPERATION', 'SQL pool composition is outside this root slice');
            return this._sqlRoot.db(options.database).collection(name);
        }
        return this.mongoScopedCollection(name, options);
    }

    private mongoScopedCollection(name: string, options: { database?: string; pool?: string } = {}): CollectionFacade {
        this.requireMongoCapability();
        requireCompatDbInstance(this);
        const { pool, database } = options;
        if (!pool && !database) {
            return this.mongoCollection(name);
        }
        return this._resolveModelCollection(name, { pool, database }) as CollectionFacade;
    }

    _resolveModelCollection(collectionName: string, connection: { pool?: string; database?: string }): unknown { this.requireMongoCapability();
        return resolveScopedCollection({
            collectionName,
            connection,
            options: this.mongoOptions,
            self: asRuntimeCompatRecord(this),
            client: this._client,
            poolManager: this._poolManager,
            cache: this._cache,
            logger: this._logger,
            runtimeDefaults: this._runtimeDefaults,
            db: (name?: string) => this.mongoDb(name),
        });
    }

    // Model accessors ---------------------------------------------------------
    scopedModel<TDocument = Record<string, unknown>>(model: string | ModelDescriptor<string, TDocument>,
        options: { database?: string; pool?: string; } = {},
    ): ModelInstance<TDocument> { this.requireMongoCapability();
        const name = typeof model === 'string' ? model : model.collectionName;
        const dbInstance = requireCompatDbInstance(this);
        // v2 path: use createModelInstance (handles connection and caching)
        if (this._client) {
            return this.createModelInstance<TDocument>(name, options);
        }
        // v1 compat path: v1-style implementation (with connection merging)
        const registered = Model.get<TDocument>(name);
        if (!registered) {
            throw createError(ErrorCodes.MODEL_NOT_DEFINED, `Model '${name}' is not defined. Call Model.define() first.`);
        }
        const { actualCollectionName, connection } = getRegisteredModelMetadata(registered);
        // v1 connection merge: definition.connection as fallback, opts takes higher priority
        const merged: Record<string, unknown> = { ...(connection ?? {}), ...options };
        const { pool, database } = merged as { pool?: string; database?: string };
        const collection = (pool || database)
            ? this._resolveModelCollection(actualCollectionName, { pool, database })
            : dbInstance.collection(actualCollectionName);
        return createCompatModelInstance<TDocument>({
            collection,
            runtime: this,
            collectionName: actualCollectionName,
            modelName: registered.collectionName,
            dbName: database ?? getRuntimeDatabaseName(this),
            poolName: pool,
            definition: registered.definition,
            schemaEngine: this._schemaDslEngine,
        });
    }

    model<TDocument = Record<string, unknown>>(model: string | ModelDescriptor<string, TDocument>): ModelInstance<TDocument> { this.requireMongoCapability();
        const name = typeof model === 'string' ? model : model.collectionName;
        // v2 path
        if (this._client) {
            this.ensureConnected();
            return this.createModelInstance<TDocument>(name, {
                database: resolveDatabaseName(this.mongoOptions),
            });
        }
        // v1 compat path: mirrors v1 model() — checks dbInstance, lazily initialises _modelInstances cache
        const dbInstance = requireCompatDbInstance(this);

        // Cache hit + _redefinedNames invalidation check
        const cache = getCompatModelInstanceCache(this);
        if (cache.has(name)) {
            if (!Model._redefinedNames.has(name)) {
                return cache.get(name) as ModelInstance<TDocument>;
            }
            cache.del(name);
            Model._redefinedNames.delete(name);
        }

        const registered = Model.get<TDocument>(name);
        if (!registered) {
            throw createError(ErrorCodes.MODEL_NOT_DEFINED, `Model '${name}' is not defined.`);
        }
        const { actualCollectionName, connection } = getRegisteredModelMetadata(registered);
        const collection = (connection && (connection.pool || connection.database))
            ? this._resolveModelCollection(actualCollectionName, connection)
            : dbInstance.collection(actualCollectionName);
        const instance = createCompatModelInstance<TDocument>({
            collection,
            runtime: this,
            collectionName: actualCollectionName,
            modelName: registered.collectionName,
            dbName: getRuntimeDatabaseName(this),
            definition: registered.definition,
            schemaEngine: this._schemaDslEngine,
        });
        cache.set(name, instance as ModelInstance<Record<string, unknown>>);
        return instance;
    }

    async ensureModelIndexes(options: ModelEnsureAllIndexesOptions = {}): Promise<ModelIndexEnsureSummary> { this.requireMongoCapability(); this.ensureConnected(); return ensureRuntimeModelIndexes(this, options); }

    // Capability delegation ----------------------------------------------------
    startSession(this:MonSQLizeRuntime<'sqlite'|'postgresql'|'mysql'>,options?:SqlTransactionOptions):Promise<SqlPublicTransaction>;
    startSession(this:MonSQLizeRuntime<'mongodb'>,options?:TransactionOptions):Promise<Transaction>;
    startSession(options?:TransactionOptions):Promise<Transaction|SqlPublicTransaction>;
    async startSession(options: TransactionOptions = {}): Promise<Transaction|SqlPublicTransaction> {
        if(this._sqlRoot)return this._sqlRoot.startSession(options);
        this.ensureConnected();
        return this.getTransactionManager().startSession(options);
    }

    withTransaction<T>(this:MonSQLizeRuntime<'sqlite'|'postgresql'|'mysql'>,callback:(transaction:SqlPublicTransaction)=>Promise<T>,options?:SqlTransactionOptions):Promise<T>;
    withTransaction<T>(this:MonSQLizeRuntime<'mongodb'>,callback:(transaction:Transaction)=>Promise<T>,options?:TransactionOptions):Promise<T>;
    async withTransaction<T>(callback: ((transaction: Transaction) => Promise<T>) | ((transaction:SqlPublicTransaction)=>Promise<T>), options: TransactionOptions = {}): Promise<T> {
        if(this._sqlRoot)return this._sqlRoot.withTransaction(callback as (transaction:SqlPublicTransaction)=>Promise<T>,options);
        this.ensureConnected();
        return this.getTransactionManager().withTransaction(callback as (transaction:Transaction)=>Promise<T>, options);
    }

    async withLock<T>(key: string, callback: () => Promise<T>, options: LockOptions = {}): Promise<T> { this.requireMongoCapability();
        this.ensureConnected();
        return this.getLockManager().withLock(key, callback, options);
    }

    async acquireLock(key: string, options: LockOptions = {}): Promise<Lock> { this.requireMongoCapability();
        this.ensureConnected();
        return this.getLockManager().acquireLock(key, options);
    }

    async tryAcquireLock(key: string, options: Omit<LockOptions, 'retryTimes'> = {}): Promise<Lock | null> { this.requireMongoCapability();
        this.ensureConnected();
        return this.getLockManager().tryAcquireLock(key, options);
    }

    getSyncManager(): ChangeStreamSyncManager | null { this.requireMongoCapability(); return this._syncManager; }
    getSlowQueryLogManager(): SlowQueryLogManager | null { this.requireMongoCapability(); return this._slowQueryLogManager; }
    getSagaOrchestrator(): SagaOrchestrator { this.requireMongoCapability(); return this.initializeSagaOrchestrator(); }
    saga(): SagaOrchestrator { this.requireMongoCapability(); return this.getSagaOrchestrator(); }
    async recordSlowQuery(log: SlowQueryLogEntry): Promise<void> { this.requireMongoCapability();
        this.ensureConnected();
        const manager = this.ensureSlowQueryLogManager();
        await manager.save(log);
        this.emit('slow-query', log);
        this.emit('query', log);
    }

    async getSlowQueryLogs(filter: SlowQueryLogFilter = {}, options: SlowQueryLogQueryOptions = {}): Promise<SlowQueryLogRecord[]> { this.requireMongoCapability();
        this.ensureConnected();
        const manager = this.ensureSlowQueryLogManager();
        return manager.query(filter, options);
    }

    defineSaga(definition: SagaDefinition): Promise<SagaDefinition> { this.requireMongoCapability(); return this.initializeSagaOrchestrator().defineSaga(definition); }
    async executeSaga(name: string, data: unknown): Promise<SagaResult> { this.requireMongoCapability(); return this.initializeSagaOrchestrator().execute(name, data); }
    listSagas(): string[] { this.requireMongoCapability(); return this.initializeSagaOrchestrator().listSagas(); }
    getTransactionStats(): TransactionStats | null { if(this._sqlRoot)return this._sqlRoot.getTransactionStats(); return this._transactionManager?.getStats() ?? null; }
    getSagaStats(): SagaStats { this.requireMongoCapability(); return this.initializeSagaOrchestrator().getStats(); }
    getDistributedCacheInvalidatorStats(): ReturnType<DistributedCacheInvalidator['getStats']> | null { this.requireMongoCapability();
        return this._distributedInvalidator?.getStats() ?? null;
    }
    async startSync(): Promise<void> { this.requireMongoCapability();
        this.ensureConnected();
        const manager = await this.initializeSyncManager();
        if (!manager) {
            throw createError(ErrorCodes.INVALID_CONFIG, 'MonSQLize sync is not enabled for this runtime.');
        }
        await manager.start();
    }

    async stopSync(): Promise<void> { this.requireMongoCapability(); await this._syncManager?.stop(); }
    getSyncStats(): SyncStats | null { this.requireMongoCapability(); return this._syncManager?.getStats() ?? null; }
    on(event: string, handler: (payload: unknown) => void): void { this._events.on(event, handler); }
    once(event: string, handler: (payload: unknown) => void): void { this._events.once(event, handler); }
    off(event: string, handler: (payload: unknown) => void): void { this._events.off(event, handler); }
    emit(event: string, payload: unknown): void {
        if (event === 'error' && this._events.listenerCount('error') === 0) {
            this._logger.error('[MonSQLizeRuntime] error event', payload);
            return;
        }
        this._events.emit(event, payload);
    }

    async addPool(config: PoolConfig): Promise<void> { this.requireMongoCapability(); await this.requirePoolManager().addPool(config); }
    async removePool(name: string): Promise<void> { this.requireMongoCapability(); await this.requirePoolManager().removePool(name); }
    getPoolNames(): string[] { this.requireMongoCapability(); return this.requirePoolManager().getPoolNames(); }
    getPoolStats(): Record<string, PoolStats> { this.requireMongoCapability(); return this.requirePoolManager().getPoolStats(); }
    getPoolHealth(): Record<string, PoolHealthStatus> { this.requireMongoCapability(); return this.requirePoolManager().getHealthStatus(); }
    getLockStats(): LockStats | null { this.requireMongoCapability(); return this._lockManager?.getStats() ?? null; }
    async listDatabases(options: { nameOnly?: boolean } = {}): Promise<Array<{ name: string; sizeOnDisk: number; empty: boolean }> | string[]> { this.requireMongoCapability(); this.ensureConnected(); return this.mongoDb().listDatabases(options); }
    async dropDatabase(options: { confirm: boolean; allowProduction?: boolean; user?: string } = { confirm: false }): Promise<{ dropped: boolean; database: string; timestamp: Date }> { this.requireMongoCapability(); this.ensureConnected(); return this.mongoDb().dropDatabase(options); }
    async listCollections(filter: Record<string, unknown> = {}, options: Record<string, unknown> = {}): Promise<Array<{ name: string; type: string }>> { this.requireMongoCapability(); this.ensureConnected(); return this.mongoDb().listCollections(filter, options); }
    async runCommand(command: Record<string, unknown>, options: Record<string, unknown> = {}): Promise<Record<string, unknown>> { this.requireMongoCapability(); this.ensureConnected(); return this.mongoDb().runCommand(command, options); }

    private ensureConnected(): void {
        if (!this._connected) {
            throw createError(ErrorCodes.NOT_CONNECTED, 'Database is not connected. Please call connect() first.');
        }
    }

    private createDbFacade(databaseName: string): DbFacade {
        return createRuntimeDbFacade(createRuntimeCoreDbFacadeHost(this), databaseName);
    }

    private mongoPoolDb(poolName: string, name?: string): DbFacade {
        if (name !== undefined && (typeof name !== 'string' || !name.trim())) throw createError('INVALID_DATABASE_NAME', 'Database name must be a non-empty string');
        this.ensureConnected();
        const manager = this.requirePoolManager();
        const databaseName = name ?? manager._configs.get(poolName)?.databaseName ?? resolveDatabaseName(this.mongoOptions);
        const selected = manager.selectPool('read', { pool: poolName, databaseName });
        const host = createRuntimeCoreDbFacadeHost(this);
        return createRuntimeDbFacade({ ...host, _client: selected.client, poolName }, databaseName);
    }

    private mongoDb(name?: string): DbFacade {
        this.requireMongoCapability();
        if (name !== undefined && (!name || typeof name !== 'string' || !name.trim())) throw createError('INVALID_DATABASE_NAME', 'Database name must be a non-empty string');
        this.ensureConnected();
        if (!this._client) throw createError('NOT_CONNECTED', 'MonSQLize is not connected yet.');
        const databaseName = name ?? resolveDatabaseName(this.mongoOptions);
        return databaseName === resolveDatabaseName(this.mongoOptions) && this._defaultDb ? this._defaultDb : this.createDbFacade(databaseName);
    }

    private getTransactionManager(): TransactionManager {
        this._transactionManager = getOrCreateTransactionManager({
            current: this._transactionManager,
            client: this._client,
            cache: this._cache,
            logger: this.mongoOptions.logger ?? null,
            lockManager: this._cacheLockManager,
            transaction: this.mongoOptions.transaction,
        });
        return this._transactionManager;
    }

    private getLockManager(): LockManager {
        this._lockManager = getOrCreateLockManager(this._lockManager, this.mongoOptions.logger ?? null);
        return this._lockManager;
    }

    async _loadModels(opts: { reload?: boolean } = {}): Promise<void> { this.requireMongoCapability(); await loadModelFiles(this.mongoOptions, this._logger, opts); }

    private async initializeSyncManager(): Promise<ChangeStreamSyncManager | null> {
        this._syncManager = await initializeRuntimeSyncManager({
            enabled: !!this.mongoOptions.sync?.enabled,
            defaultDb: this._defaultDb,
            current: this._syncManager,
            poolManager: this._poolManager,
            sync: this.mongoOptions.sync!,
            logger: this.mongoOptions.logger ?? null,
            onStartFailure: (error) => {
                this._logger.warn('[Sync] failed to start automatically', error);
                this.emit('error', {
                    type: this.mongoOptions.type,
                    db: resolveDatabaseName(this.mongoOptions),
                    error: error instanceof Error ? error.message : String(error),
                });
            },
        });
        return this._syncManager;
    }

    private initializeSlowQueryLogManager(): SlowQueryLogManager | null {
        this._slowQueryLogManager = initializeRuntimeSlowQueryLogManager({
            current: this._slowQueryLogManager,
            slowQueryLog: this.mongoOptions.slowQueryLog,
            slowQueryMs: this.mongoOptions.slowQueryMs,
            client: this._client,
            logger: this.mongoOptions.logger ?? null,
        });
        return this._slowQueryLogManager;
    }

    private ensureSlowQueryLogManager(): SlowQueryLogManager { return ensureRuntimeSlowQueryLogManager(this.initializeSlowQueryLogManager()); }

    private initializeSagaOrchestrator(): SagaOrchestrator {
        this._sagaOrchestrator = getOrCreateSagaOrchestrator(this._sagaOrchestrator, this.mongoOptions.logger ?? null, this._cache);
        return this._sagaOrchestrator;
    }

    private requirePoolManager(): ConnectionPoolManager {
        return requireRuntimePoolManager(this._poolManager);
    }

    private createModelInstance<TDocument = Record<string, unknown>>(
        name: string,
        scope: { database?: string; pool?: string; },
    ): ModelInstance<TDocument> {
        return createRuntimeModelInstance(createRuntimeCoreModelHost(this), name, scope);
    }
}
