import { createHash } from 'node:crypto';
import type { SQLiteConnectConfig, SQLiteMapping, SQLiteSource } from '../../../types/sqlite';
import type { SQLiteNativeConnection } from '../../../types/sqlite-native';
import { createError } from '../../core/errors';
import { combineCleanupFailure } from '../../core/errors/cleanup';
import type { SqlSourcePort } from '../../core/runtime/sql-port';
import { inspectSQLiteDirectory, inspectSQLiteDocument, inspectSQLiteRegistration, prepareSQLiteCatalog, rollbackSQLiteStartup,
    type SQLiteCatalogInitialization } from './catalog';
import { normalizeSQLiteConfig } from './config';
import { attachSQLiteSource } from './connection';
import { inspectSQLiteTable, type SQLiteTableLayout } from './mapping';
import { openSQLiteResources, type SQLiteCleanupOwner, type SQLiteResources } from './native';

export interface SQLiteResolvedMapping {
    readonly declaration: SQLiteMapping;
    readonly layout?: SQLiteTableLayout;
}

export interface SQLiteDatabaseScope {
    readonly database: string;
    readonly mappingContext: string;
    readonly source: SqlSourcePort;
    readonly readonly: boolean;
    readonly limits: { readonly maxRows: number; readonly maxBytes: number };
    mapping(collection: string): SQLiteResolvedMapping;
}

interface SourceGroup {
    readonly resources: SQLiteResources;
    readonly databases: string[];
    readonly mappings: Map<string, SQLiteResolvedMapping>;
    source?: SqlSourcePort;
}

/** One runtime's private connection ownership and startup transaction boundary. */
export class SQLiteSourceRegistry {
    readonly #config: SQLiteConnectConfig;
    readonly #database: string;
    readonly #runtimeId: string;
    readonly #owners = new Set<SQLiteCleanupOwner>();
    readonly #sources = new Set<SqlSourcePort>();
    readonly #scopes = new Map<string, SQLiteDatabaseScope>();
    #initializing: Promise<void> | undefined;
    #connecting: Promise<void> | undefined;
    #closing: Promise<void> | undefined;
    #stopped = false;
    #ready = false;

    constructor(config: SQLiteConnectConfig, database: string, runtimeId: string) {
        this.#config = normalizeSQLiteConfig(config, database);
        this.#database = database;
        this.#runtimeId = runtimeId;
    }

    connect(): Promise<void> {
        if (this.#stopped) return Promise.reject(createError('CONNECTION_CLOSED', 'SQLite runtime is closing'));
        if (this.#connecting) return this.#connecting;
        this.#initializing = this.initialize();
        this.#connecting = this.#initializing.catch(async error => {
            try { await this.close(); }
            catch (cleanup) { throw combineCleanupFailure(error, cleanup, 'SQLite startup and cleanup failed'); }
            throw error;
        });
        return this.#connecting;
    }

    scope(database = this.#database): SQLiteDatabaseScope {
        if (this.#stopped || !this.#ready) throw createError('CONNECTION_CLOSED', 'SQLite scopes are unavailable');
        const scope = this.#scopes.get(database);
        if (!scope) throw createError('INVALID_DATABASE_NAME', 'SQLite logical database is not registered', { database });
        return scope;
    }

    close(): Promise<void> {
        this.#stopped = true;
        this.#ready = false;
        this.#scopes.clear();
        if (this.#closing) return this.#closing;
        // Close admission synchronously for scopes that a caller already holds.
        const draining = new Map([...this.#sources].map(source => [source, source.close().then(
            () => ({ ok: true as const }), error => ({ ok: false as const, error }),
        )]));
        const closing = (async () => {
            // Wait for the initialization body, whose rejection handler may itself call close.
            await this.#initializing?.catch(() => {});
            const failures: unknown[] = [];
            for (const source of this.#sources) {
                const outcome = await (draining.get(source) ?? source.close().then(
                    () => ({ ok: true as const }), error => ({ ok: false as const, error }),
                ));
                if (outcome.ok) this.#sources.delete(source);
                else failures.push(outcome.error);
            }
            for (const owner of this.#owners) {
                try { await owner.close(); this.#owners.delete(owner); }
                catch (error) { failures.push(error); }
            }
            if (failures.length === 1) throw failures[0];
            if (failures.length > 1) throw new AggregateError(failures, 'SQLite runtime cleanup could not complete');
        })();
        this.#closing = closing;
        void closing.catch(() => { if (this.#closing === closing) this.#closing = undefined; });
        return closing;
    }

    private assertStarting(): void {
        if (this.#stopped) throw createError('CONNECTION_CLOSED', 'SQLite startup was superseded by close');
    }

    private async initialize(): Promise<void> {
        const config = this.#config;
        const declarations: Array<[string, SQLiteSource]> = [[this.#database, config.source], ...Object.entries(config.databases ?? {})];
        const ownerships = new Map<SQLiteNativeConnection, 'borrowed' | 'owned'>();
        for (const [database, declaration] of declarations) {
            if (!declaration.connection) continue;
            const ownership = declaration.ownership ?? 'borrowed';
            if (ownerships.has(declaration.connection) && ownerships.get(declaration.connection) !== ownership) {
                const error = createError('INVALID_CONFIG', 'Conflicting ownership declarations for one SQLite connection', {
                    path: database === this.#database ? 'config.source.ownership' : `config.databases.${database}.ownership`,
                    reason: 'CONFLICTING_CONNECTION_OWNERSHIP',
                });
                error.context = { backend: 'sqlite', phase: 'validate', outcome: 'not-started' };
                throw error;
            }
            ownerships.set(declaration.connection, ownership);
        }
        const references = new Map<SQLiteNativeConnection, SQLiteResources>();
        const groups = new Map<string, SourceGroup>();
        for (const [database, declaration] of declarations) {
            this.assertStarting();
            let resources = declaration.connection ? references.get(declaration.connection) : undefined;
            if (!resources) {
                resources = await openSQLiteResources(declaration, config, owner => this.#owners.add(owner));
                if (declaration.connection) references.set(declaration.connection, resources);
            }
            this.assertStarting();
            const identity = resources.info.identity;
            let group = groups.get(identity);
            if (!group) {
                group = { resources, databases: [], mappings: new Map() };
                groups.set(identity, group);
            }
            group.databases.push(database);
        }
        // A failed raw reservation must not leave a committed startup catalog.
        for (const group of groups.values()) {
            for (const database of group.databases) {
                this.assertStarting();
                await group.resources.reserveRaw(database, config);
            }
        }
        const orderedGroups = [...groups].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0).map(([, group]) => group);
        const transactions = new Set<SQLiteResources>();
        let committing: SQLiteResources | undefined;
        let committedCatalog = false;
        try {
            for (const group of orderedGroups) {
                this.assertStarting();
                transactions.add(group.resources);
                await group.resources.business.execute(config.readonly ? 'BEGIN' : 'BEGIN IMMEDIATE');
                this.assertStarting();
                await this.preflight(group);
            }
            // All declared physical mappings have been proved before the first metadata write.
            const prepared: Array<{ group: SourceGroup; catalog: SQLiteCatalogInitialization }> = [];
            for (const group of orderedGroups) {
                this.assertStarting();
                prepared.push({ group, catalog: await prepareSQLiteCatalog(group.resources) });
            }
            // Finish fallible preparation everywhere before committing each local transaction.
            for (const { group, catalog } of prepared) {
                this.assertStarting();
                committing = group.resources;
                await group.resources.business.execute('COMMIT');
                committedCatalog ||= catalog.created;
                committing = undefined;
                transactions.delete(group.resources);
                group.source = attachSQLiteSource(group.resources, catalog.binding, this.#runtimeId, group.databases[0]);
                this.#sources.add(group.source);
            }
        } catch (error) {
            let failure = error;
            let unconfirmed = false;
            for (const resources of transactions) {
                try {
                    const settlement = await rollbackSQLiteStartup(resources);
                    // Autocommit alone cannot distinguish a lost COMMIT reply from a native rollback.
                    if (resources === committing && settlement === 'already-idle') unconfirmed = true;
                } catch (cleanup) {
                    unconfirmed = true;
                    failure = combineCleanupFailure(failure, cleanup, 'SQLite startup and rollback failed');
                    try { await resources.close('quarantine'); }
                    catch (closing) { failure = combineCleanupFailure(failure, closing, 'SQLite startup quarantine failed'); }
                }
            }
            if (committing || committedCatalog) {
                const native = error as { code?: unknown; extendedCode?: number } | undefined;
                const nativeCode = native?.extendedCode ?? native?.code;
                const outcome = unconfirmed ? 'unknown' : committedCatalog ? 'partial' : 'rolled-back';
                const code = unconfirmed ? 'COMMIT_OUTCOME_UNKNOWN' : !committing && native?.code === 'CONNECTION_CLOSED'
                    ? 'CONNECTION_CLOSED' : 'CONNECTION_FAILED';
                const commitFailure = createError(code, 'SQLite startup catalog commit did not complete', undefined,
                    failure instanceof Error ? failure : undefined);
                commitFailure.context = { backend: 'sqlite', phase: 'commit', outcome,
                    ...(typeof nativeCode === 'number' ? { nativeCode } : {}) };
                throw commitFailure;
            }
            throw failure;
        }
        for (const group of groups.values()) {
            for (const database of group.databases) {
                this.assertStarting();
                const definitions = [...group.mappings].filter(([key]) => JSON.parse(key)[0] === database);
                const mappingContext = createHash('sha256').update(JSON.stringify([group.source!.source, database,
                    definitions.map(([key, mapping]) => [key, mapping.declaration])])).digest('hex');
                const scope: SQLiteDatabaseScope = Object.freeze({
                    database, mappingContext, source: group.source!, readonly: config.readonly!,
                    limits: Object.freeze({ maxRows: config.execution!.maxRows!, maxBytes: config.execution!.maxBytes! }),
                    mapping: (collection: string) => group.mappings.get(JSON.stringify([database, collection]))
                        ?? { declaration: { mode: 'document' as const, table: collection } },
                });
                this.#scopes.set(database, scope);
            }
        }
        this.assertStarting();
        this.#ready = true;
    }

    private async preflight(group: SourceGroup): Promise<void> {
        const read = (text: string, bindings?: readonly unknown[]) => group.resources.business.execute(text, bindings);
        const directory = await inspectSQLiteDirectory(read);
        const physicalMappings = new Map<string, { identity: string; columns: Map<string, string> }>();
        for (const [key, declaration] of Object.entries(this.#config.mappings ?? {})) {
            const [database, collection] = JSON.parse(key) as [string, string];
            if (!group.databases.includes(database)) continue;
            this.assertStarting();
            if (declaration.mode === 'table') {
                const layout = await inspectSQLiteTable(read, declaration);
                if (directory) {
                    const registration = await inspectSQLiteRegistration(read, layout.physicalName);
                    if (registration && registration.mode !== 'table') throw createError('MAPPING_INVALID', 'Physical object is registered with another storage mode');
                }
                const identity = JSON.stringify([declaration.key.kind, layout.keys.map(column => [column.column, column.type])]);
                let shared = physicalMappings.get(layout.physicalName);
                if (!shared) {
                    shared = { identity, columns: new Map() };
                    physicalMappings.set(layout.physicalName, shared);
                }
                if (shared.identity !== identity) throw createError('MAPPING_INVALID', 'Physical table mappings use conflicting identity definitions');
                const columns: Array<readonly [string, string]> = [...layout.keys, ...Object.values(layout.fields)].map(column => [column.column, column.type]);
                if (layout.extra) columns.push([layout.extra, `extra:${JSON.stringify(['_id', ...Object.keys(layout.fields)].sort())}`]);
                for (const [column, codec] of columns) {
                    if (shared.columns.has(column) && shared.columns.get(column) !== codec) {
                        throw createError('MAPPING_INVALID', 'Physical table mappings use conflicting column codecs');
                    }
                    shared.columns.set(column, codec);
                }
                group.mappings.set(key, { declaration, layout });
            } else {
                await inspectSQLiteDocument(read, declaration.table ?? collection);
                group.mappings.set(key, { declaration });
            }
        }
    }
}
