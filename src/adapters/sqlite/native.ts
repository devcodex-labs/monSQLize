import type { SQLiteConnectConfig, SQLiteSource } from '../../../types/sqlite';
import { createRequire } from 'node:module';
import type { SQLiteNativeConnection } from '../../../types/sqlite-native';
import { createError } from '../../core/errors';
import { combineCleanupFailure } from '../../core/errors/cleanup';
import { validateSqlMappingSemantics } from '../../core/runtime/config-mapping';
import { verifySQLiteDirectoryRecords } from './catalog-metadata';
import { verifySQLiteRowMetadata } from './row-metadata';

export interface NativeResult {
    readonly columns: readonly string[];
    readonly rows: readonly (readonly (null | string | number | bigint | Buffer)[])[];
    readonly totalChanges: bigint;
    readonly changes: bigint;
    readonly lastInsertRowid: bigint | null;
    readonly nativeState: NativeState;
}

export interface NativeState {
    readonly autocommit: boolean;
    readonly transactionState: number;
    readonly succeeded?: boolean;
    readonly deadlineExpired?: boolean;
    readonly interrupted?: boolean;
}

/** Actual compilation observations, never a dispatch permission or trigger authentication proof. */
export interface NativeSqlMetadata {
    readonly columns: readonly string[];
    readonly parameterNames: readonly (string | null)[];
    readonly readonly: boolean;
    readonly schemaVersion: bigint;
    readonly actions: readonly {
        readonly action: number;
        readonly first: string | null;
        readonly second: string | null;
        readonly schema: string | null;
        readonly origin: string | null;
    }[];
}

export interface NativeSnapshot {
    readonly clean: boolean;
    readonly readonly: boolean;
    readonly foreignKeys: boolean;
    readonly synchronous: bigint;
    readonly busyTimeoutMS: bigint;
    readonly journalMode: string;
    readonly filename: string;
    readonly identity: string;
    readonly sourceKind: 'file' | 'named-memory' | 'private-memory';
    readonly memoryName?: string;
    readonly engineBuildHash: string;
    readonly bridgeAbi: bigint;
}

interface NativeOperations {
    readonly closed: boolean;
    execute(text: string, bindings?: readonly unknown[], options?: { signal?: AbortSignal; deadlineEpochMilliseconds?: bigint; maxRows?: number; maxBytes?: number }): Promise<NativeResult>;
    inspectSql(text: string, options?: { signal?: AbortSignal; deadlineEpochMilliseconds?: bigint }): Promise<NativeSqlMetadata>;
    commitBefore(deadline: bigint): Promise<void>;
    loadFixtureExtension(filename: string): Promise<void>;
    activateObserver(programs: readonly SQLiteObserverProgram[]): Promise<void>;
    revokeObserver(): Promise<void>;
    close(): Promise<void>;
}

export interface SQLiteObserverProgram {
    readonly schema: string;
    readonly table: string;
    readonly trigger: string;
    readonly sql: string;
    readonly objectUUID: string;
    readonly captureFingerprint: string;
    readonly operation: 18 | 23 | 9;
}

export interface NativeConnection extends SQLiteNativeConnection, NativeOperations {}

export interface NativeLease extends NativeOperations {
    readonly info: NativeSnapshot;
    quarantine(): Promise<void>;
}

interface NativeModule {
    open(options: { filename?: string; memory?: true | { name: string }; readonly?: boolean; create?: boolean; busyTimeoutMS?: number }): Promise<NativeConnection>;
    runtime: { bridgeAbi: number; claimConnection(connection: SQLiteNativeConnection, options: {
        ownership: 'owned' | 'borrowed'; verify?: (snapshot: NativeSnapshot) => void | Promise<void>;
    }): Promise<NativeLease>;
    openReservedConnection(options: Record<string, unknown>, verify: (snapshot: NativeSnapshot) => void): Promise<{ connection: NativeConnection; info: NativeSnapshot }>; };
}

let nativeModule: NativeModule | undefined;
declare const MONSQLIZE_IMPORT_META_URL: string | undefined;
const nativeRequire = createRequire(
    typeof MONSQLIZE_IMPORT_META_URL === 'string' ? MONSQLIZE_IMPORT_META_URL : __filename,
);

/** Optional loading happens only at SQLite connect. Root import never attempts to load a native binary. */
function driver(): NativeModule {
    if (nativeModule) return nativeModule;
    try {
        const loaded = nativeRequire('@monsqlize/sqlite-native') as NativeModule;
        if (typeof loaded.open !== 'function' || loaded.runtime?.bridgeAbi !== 6 || typeof loaded.runtime.claimConnection !== 'function' || typeof loaded.runtime.openReservedConnection !== 'function') {
            throw new TypeError('SQLite native companion protocol is unavailable');
        }
        nativeModule = loaded;
        return loaded;
    } catch (error) {
        throw createError('SQLITE_DRIVER_UNAVAILABLE', 'SQLite native companion could not be loaded', undefined,
            error instanceof Error ? error : undefined);
    }
}

function compatible(snapshot: NativeSnapshot, config: SQLiteConnectConfig): void {
    if (snapshot.readonly !== config.readonly || snapshot.foreignKeys !== config.foreignKeys
        || snapshot.synchronous !== (config.synchronous === 'normal' ? 1n : 2n)
        || snapshot.busyTimeoutMS !== BigInt(config.busyTimeoutMS!)
        || (snapshot.sourceKind === 'file' && snapshot.journalMode !== (config.journalMode ?? 'wal'))) {
        throw createError('CONNECTION_FAILED', 'SQLite injected connection configuration is incompatible');
    }
}

/** Read-only format proof must precede persistent PRAGMA or catalog writes, including on a cloned file. */
export async function verifySQLiteFormat(lease: NativeLease): Promise<{ uuid: string; generation: bigint } | undefined> {
    const objects = await lease.execute("SELECT type FROM main.sqlite_schema WHERE name='__msq_meta' COLLATE NOCASE LIMIT 2");
    if (!objects.rows.length) {
        const reserved = await lease.execute("SELECT name FROM main.sqlite_schema WHERE substr(name,1,6)='__msq_' COLLATE NOCASE LIMIT 1");
        if (reserved.rows.length) throw createError('MAPPING_STALE', 'SQLite reserved objects exist without a valid root catalog');
        return;
    }
    if (objects.rows.length !== 1 || objects.rows[0][0] !== 'table') throw createError('MAPPING_STALE', 'SQLite root catalog is not one unambiguous table');
    const description = await lease.execute("PRAGMA main.table_xinfo('__msq_meta')");
    const columns = new Map(description.rows.map(row => [row[1], row]));
    if (!columns.has('formatVersion') || columns.get('formatVersion')?.[6] !== 0n) {
        throw createError('MAPPING_STALE', 'SQLite root catalog is malformed');
    }
    const format = await lease.execute('SELECT formatVersion FROM main.__msq_meta LIMIT 2');
    if (format.rows.length !== 1 || typeof format.rows[0][0] !== 'bigint') throw createError('MAPPING_STALE', 'SQLite catalog format record is malformed');
    if (format.rows[0][0] !== 1n) throw createError('CODEC_VERSION_UNSUPPORTED', 'SQLite catalog format is unsupported');
    if (['uuid', 'generation', 'physicalBinding', 'engineBuildHash', 'codecVersion'].some(name => !columns.has(name) || columns.get(name)?.[6] !== 0n)) {
        throw createError('MAPPING_STALE', 'SQLite root catalog is malformed');
    }
    const result = await lease.execute('SELECT formatVersion, uuid, generation, physicalBinding, engineBuildHash, codecVersion FROM main.__msq_meta LIMIT 2');
    if (result.rows.length !== 1) throw createError('MAPPING_STALE', 'SQLite root catalog is malformed');
    const [version, uuid, generation, physicalBinding, engineBuildHash, codecVersion] = result.rows[0];
    if (version !== 1n || codecVersion !== 1n) throw createError('CODEC_VERSION_UNSUPPORTED', 'SQLite catalog format is unsupported');
    if (typeof uuid !== 'string' || !uuid || typeof generation !== 'bigint' || generation < 1n || typeof engineBuildHash !== 'string') {
        throw createError('MAPPING_STALE', 'SQLite root catalog is malformed');
    }
    if (physicalBinding !== lease.info.identity) throw createError('FILE_IDENTITY_COLLISION', 'SQLite catalog belongs to another physical source');
    if (engineBuildHash !== lease.info.engineBuildHash) throw createError('EXTENSION_MISMATCH', 'SQLite catalog engine identity is incompatible');
    await verifySQLiteDirectoryRecords((text, bindings) => lease.execute(text, bindings));
    await verifySQLiteRowMetadata((text, bindings) => lease.execute(text, bindings));
    return { uuid, generation };
}

async function configureOwned(connection: NativeOperations, config: SQLiteConnectConfig, snapshot: NativeSnapshot): Promise<NativeSnapshot> {
    const expectedJournalMode = config.journalMode ?? 'wal';
    if (snapshot.sourceKind === 'file' && snapshot.journalMode !== expectedJournalMode) {
        if (config.readonly) throw createError('SQLITE_READONLY', 'SQLite journal mode requires a writable source');
        const mode = expectedJournalMode === 'delete' ? 'DELETE' : 'WAL';
        const result = await connection.execute(`PRAGMA main.journal_mode=${mode}`);
        if (result.rows[0]?.[0] !== expectedJournalMode) throw createError('CONNECTION_FAILED', 'SQLite journal mode could not be established');
    }
    await connection.execute(`PRAGMA synchronous=${config.synchronous === 'normal' ? 'NORMAL' : 'FULL'}`);
    await connection.execute(`PRAGMA foreign_keys=${config.foreignKeys ? 'ON' : 'OFF'}`);
    const journalMode = (await connection.execute('PRAGMA main.journal_mode')).rows[0]?.[0];
    const synchronous = (await connection.execute('PRAGMA synchronous')).rows[0]?.[0];
    const foreignKeys = (await connection.execute('PRAGMA foreign_keys')).rows[0]?.[0];
    const busyTimeoutMS = (await connection.execute('PRAGMA busy_timeout')).rows[0]?.[0];
    if (typeof journalMode !== 'string' || typeof synchronous !== 'bigint' || typeof busyTimeoutMS !== 'bigint' || typeof foreignKeys !== 'bigint') {
        throw createError('CONNECTION_FAILED', 'SQLite connection configuration could not be verified');
    }
    const verified = Object.freeze({ ...snapshot, journalMode, synchronous, foreignKeys: foreignKeys === 1n, busyTimeoutMS });
    compatible(verified, config);
    return verified;
}

export class SQLiteResources {
    readonly info: NativeSnapshot;
    #lease: NativeLease;
    #raw = new Map<string, NativeConnection>();
    #rawCleanup = new Set<NativeConnection>();
    #reserving = new Map<string, Promise<void>>();
    #closing: Promise<void> | undefined;
    #stopped = false;

    constructor(lease: NativeLease, info: NativeSnapshot = lease.info) { this.#lease = lease; this.info = info; }

    get business(): NativeLease { return this.#lease; }

    reserveRaw(scope: string, config: SQLiteConnectConfig): Promise<void> {
        if (this.#stopped) return Promise.reject(createError('CONNECTION_CLOSED', 'SQLite source is closing'));
        const current = this.#raw.get(scope);
        if (current && !current.closed) return Promise.resolve();
        if (current) this.#raw.delete(scope);
        const existing = this.#reserving.get(scope);
        if (existing) return existing;
        const reserved = Promise.resolve().then(() => this.reserveNativeRaw(scope, config)).finally(() => {
            this.#reserving.delete(scope);
        });
        this.#reserving.set(scope, reserved);
        return reserved;
    }

    private async reserveNativeRaw(scope: string, config: SQLiteConnectConfig): Promise<void> {
        if (this.#stopped) throw createError('CONNECTION_CLOSED', 'SQLite source is closing');
        const openOptions = this.info.sourceKind === 'file' ? { filename: this.info.filename }
            : this.info.sourceKind === 'named-memory' && this.info.memoryName !== undefined ? { memory: { name: this.info.memoryName } as const }
                : undefined;
        if (!openOptions) return;
        const reserved = await driver().runtime.openReservedConnection(
            { ...openOptions, readonly: config.readonly, create: false, busyTimeoutMS: config.busyTimeoutMS }, snapshot => {
                if (snapshot.identity !== this.info.identity || snapshot.readonly !== this.info.readonly) {
                    throw createError('INVALID_OPERATION', 'RAW_SCOPE_UNAVAILABLE', { reason: 'RAW_SCOPE_UNAVAILABLE' });
                }
            });
        const { connection } = reserved;
        this.#rawCleanup.add(connection);
        try {
            await configureOwned(connection, config, reserved.info);
            // This is a separate native connection. Closing it never closes the business lease.
            if (this.#stopped) throw createError('CONNECTION_CLOSED', 'SQLite source closed during raw reservation');
            this.#raw.set(scope, connection);
            this.#rawCleanup.delete(connection);
        } catch (error) {
            try { await connection.close(); this.#rawCleanup.delete(connection); }
            catch (cleanup) { throw combineCleanupFailure(error, cleanup, 'SQLite raw reservation and cleanup failed'); }
            throw error;
        }
    }

    raw(scope: string): NativeConnection {
        const native = this.#raw.get(scope);
        if (this.#stopped || !native || native.closed) {
            throw createError('INVALID_OPERATION', 'RAW_SCOPE_UNAVAILABLE', { reason: 'RAW_SCOPE_UNAVAILABLE' });
        }
        return native;
    }

    close(disposition: 'clean' | 'quarantine' = 'clean'): Promise<void> {
        if (this.#closing) return this.#closing;
        this.#stopped = true;
        const closing = (async () => {
            await Promise.allSettled([...this.#reserving.values()]);
            const entries = [...this.#raw.entries()];
            const resources = [...new Set([...entries.map(([, resource]) => resource), ...this.#rawCleanup])];
            const outcomes = await Promise.allSettled(resources.map(resource => resource.close()));
            const failures: unknown[] = [];
            outcomes.forEach((result, index) => {
                if (result.status === 'fulfilled') {
                    const resource = resources[index];
                    for (const [scope, current] of entries) if (current === resource) this.#raw.delete(scope);
                    this.#rawCleanup.delete(resource);
                }
                else failures.push(result.reason);
            });
            try {
                if (!this.#lease.closed) {
                    if (disposition === 'quarantine') await this.#lease.quarantine();
                    else await this.#lease.close();
                }
            } catch (error) { failures.push(error); }
            if (failures.length === 1) throw failures[0];
            if (failures.length > 1) throw new AggregateError(failures, 'SQLite resource cleanup could not complete');
        })();
        this.#closing = closing;
        void closing.catch(() => { if (this.#closing === closing) this.#closing = undefined; });
        return closing;
    }
}

export const sqliteCleanupOwner = Symbol('sqlite-cleanup-owner');

export interface SQLiteCleanupOwner {
    close(disposition?: 'clean' | 'quarantine'): Promise<void>;
}

export async function openSQLiteResources(source: SQLiteSource, config: SQLiteConnectConfig,
    onCleanupOwner?: (owner: SQLiteCleanupOwner) => void): Promise<SQLiteResources> {
    let opened: NativeConnection | undefined;
    let lease: NativeLease | undefined;
    let resources: SQLiteResources | undefined;
    let settleAttempt!: () => void;
    const settled = new Promise<void>(resolve => { settleAttempt = resolve; });
    let stopped = false;
    let quarantine = false;
    let closing: Promise<void> | undefined;
    const owner: SQLiteCleanupOwner = {
        close(disposition = 'clean') {
            stopped = true;
            quarantine ||= disposition === 'quarantine';
            if (closing) return closing;
            const pending = settled.then(async () => {
                if (resources) return resources.close(quarantine ? 'quarantine' : 'clean');
                if (lease) {
                    if (!lease.closed) {
                        if (quarantine) await lease.quarantine();
                        else await lease.close();
                    }
                } else if (opened && !opened.closed) await opened.close();
            });
            closing = pending;
            void pending.catch(() => { if (closing === pending) closing = undefined; });
            return pending;
        },
    };
    const assertStarting = () => {
        if (stopped) throw createError('CONNECTION_CLOSED', 'SQLite opening was superseded by close');
    };
    let failure: { error: unknown } | undefined;
    try {
        onCleanupOwner?.(owner);
        assertStarting();
        for (const mapping of Object.values(config.mappings ?? {})) validateSqlMappingSemantics(mapping);
        const native = driver();
        if ('connection' in source && source.connection) {
            lease = await native.runtime.claimConnection(source.connection, { ownership: source.ownership ?? 'borrowed', verify: snapshot => compatible(snapshot, config) });
        } else {
            opened = await native.open({ ...source, readonly: config.readonly, create: config.create, busyTimeoutMS: config.busyTimeoutMS });
            assertStarting();
            lease = await native.runtime.claimConnection(opened, { ownership: 'owned' });
        }
        assertStarting();
        await verifySQLiteFormat(lease);
        assertStarting();
        let codec: NativeResult;
        try { codec = await lease.execute('SELECT monsqlize_document_identity(?)', ['{"_id":1}']); }
        catch (error) { throw createError('EXTENSION_UNAVAILABLE', 'SQLite companion document codec is unavailable', undefined, error instanceof Error ? error : undefined); }
        assertStarting();
        if (codec.rows.length !== 1 || codec.rows[0][0] !== 'msq1:MQ') {
            throw createError('EXTENSION_MISMATCH', 'SQLite companion document codec identity is incompatible');
        }
        const info = opened ? await configureOwned(lease, config, lease.info) : lease.info;
        assertStarting();
        resources = new SQLiteResources(lease, info);
    } catch (error) { failure = { error }; }
    finally { settleAttempt(); }
    if (failure) {
        try { await owner.close(); }
        catch (cleanup) {
            const combined = combineCleanupFailure(failure.error, cleanup, 'SQLite opening and cleanup failed');
            Object.defineProperty(combined, sqliteCleanupOwner, { value: owner });
            throw combined;
        }
        throw failure.error;
    }
    return resources!;
}
