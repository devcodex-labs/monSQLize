import { createError } from '../core/errors';
import { attachFailureContext, combineCleanupFailure } from '../core/errors/cleanup';
import { randomUUID } from 'node:crypto';
import type { SQLiteNativeConnection } from '../../types/sqlite-native';
import type { InsertOneSimplifiedOptions } from '../../types/collection';
import type { ConnectResult } from '../types/internal/runtime';

import type { SQLiteDatabaseSlice } from './runtime-sqlite-public';
import type { SqlPublicTransaction, SqlTransactionOptions } from '../core/runtime/sql-public-transaction';
export type { SqlPublicTransaction, SqlTransactionOptions } from '../core/runtime/sql-public-transaction';
import type { TransactionStats } from '../../types/transaction';
import type { SqlRootLifecycle } from '../types/internal/sql-root-lifecycle';
export type SqlBackend = 'sqlite' | 'postgresql' | 'mysql';
interface SqlScopedMethods {
    /** Adapter methods outside the base slice receive the root generation fence. */
    scopedMethods?(assertCurrent: () => void): Readonly<Record<string, (...args: never[]) => unknown>>;
}
export interface SqlCollectionSlice extends SqlScopedMethods {
    getNamespace(): { iid: string; type: SqlBackend; db: string; collection: string };
    insertOne(document: Record<string, unknown>, options?: InsertOneSimplifiedOptions): Promise<{ acknowledged: true; insertedId: unknown }>;
    findOne(query?: Readonly<Record<string, unknown>>, options?: unknown): Promise<Record<string, unknown> | null>;
    raw(): unknown;
}
export interface SqlDatabaseSlice extends SqlScopedMethods {
    readonly name: string;
    collection(name: string): SqlCollectionSlice;
    raw(): unknown;
}
/** Opaque forwarding only. Each backend owns input validation and native
 * result types; the root only guards the lifetime of the returned accessor.
 */
export interface SqlDatabaseExecutionPort {
    sql(...args: unknown[]): Promise<unknown>;
    prepare(...args: unknown[]): Promise<unknown>;
}
function hasSqlPort(database: SqlDatabaseSlice): database is SqlDatabaseSlice & SqlDatabaseExecutionPort {
    return 'sql' in database && typeof database.sql === 'function'
        && 'prepare' in database && typeof database.prepare === 'function';
}
export interface SqlScopeSlice { collection(name: string): SqlCollectionSlice }
/** Each concrete backend retains its own true driver/native types. */
export interface SqlRootHost<Backend extends SqlBackend = SqlBackend> {
    readonly backend: Backend;
    connect(): Promise<void>;
    /** Close admission immediately; settle owned startup/work; retain failures for retry. */
    close(): Promise<void>;
    db(name?: string): SqlDatabaseSlice;
    startSession?(options?:SqlTransactionOptions):Promise<SqlPublicTransaction>;
    withTransaction?<T>(callback:(transaction:SqlPublicTransaction)=>Promise<T>,options?:SqlTransactionOptions):Promise<T>;
    getTransactionStats?():TransactionStats|null;
}
export type SqlConnectSlice<TRuntime> = ConnectResult<TRuntime, SqlCollectionSlice, SqlDatabaseSlice, SqlScopeSlice>;
export type SQLiteConnectSlice<TRuntime> = ConnectResult<TRuntime, SqlCollectionSlice, SQLiteDatabaseSlice, SqlScopeSlice>;
export type SqliteRaw = SQLiteNativeConnection;

/** Pure root state machine. A factory is not called until connect admission. */
export class RuntimeSqlOwner<TRuntime extends object> {
    readonly #runtime: TRuntime;
    readonly #factory: (generation: number) => SqlRootHost;
    readonly #onState: (state: 'connected' | 'closed') => void;
    readonly #beforeAdmission: SqlRootLifecycle['beforeAdmission'];
    readonly #closeRequested: SqlRootLifecycle['closeRequested'];
    #owner: SqlRootHost | undefined;
    #published: SqlRootHost | undefined;
    #connecting: Promise<SqlConnectSlice<TRuntime>> | undefined;
    #closing: Promise<void> | undefined;
    #generation = 0;

    constructor(runtime: TRuntime, factory: (generation: number) => SqlRootHost, onState: (state: 'connected' | 'closed') => void = () => {}, lifecycle: SqlRootLifecycle = {}) {
        this.#runtime = runtime; this.#factory = factory; this.#onState = onState;
        this.#beforeAdmission=lifecycle.beforeAdmission;this.#closeRequested=lifecycle.closeRequested;
    }
    get connecting(): Promise<SqlConnectSlice<TRuntime>> | undefined { return this.#connecting; }
    get connected(): boolean { return this.#published !== undefined; }
    get retainedCleanupOwner(): boolean { return this.#owner !== undefined; }

    connect(): Promise<SqlConnectSlice<TRuntime>> {
        if (this.#closing) return this.#closing.then(() => this.connect());
        if (this.#published) return Promise.resolve(this.accessors());
        if (this.#connecting) return this.#connecting;
        const generation = this.#generation;
        const current = () => {
            if (generation !== this.#generation) throw createError('CONNECTION_CLOSED', 'SQL startup was superseded by close');
        };
        const connecting = (async () => {
            if (this.#owner) { await this.#owner.close(); this.#owner = undefined; }
            current();
            this.#beforeAdmission?.();
            const owner = this.#factory(generation); this.#owner = owner;
            try {
                await owner.connect(); current();
                this.#published = owner;
                this.#onState('connected');
                return this.accessors();
            } catch (error) {
                this.#published = undefined;
                try { await owner.close(); if (this.#owner === owner) this.#owner = undefined; }
                catch (cleanup) { throw combineCleanupFailure(error, cleanup, 'SQL root startup and cleanup failed'); }
                throw error;
            }
        })().finally(() => { if (this.#connecting === connecting) this.#connecting = undefined; });
        this.#connecting = connecting; return connecting;
    }

    close(): Promise<void> {
        if (this.#closing) return this.#closing;
        this.#generation++; this.#published = undefined;
        let administrative: Promise<void>;
        try { administrative=Promise.resolve(this.#closeRequested?.()); } catch(error) { administrative=Promise.reject(error); }
        const owner = this.#owner, pending = this.#connecting;
        // Invoking close now closes backend admission before waiting for connect.
        let stopping: Promise<void>;
        try { stopping = owner ? owner.close() : Promise.resolve(); }
        catch (error) { stopping = Promise.reject(error); }
        // Observe early rejection while pending startup is still settling.
        const stopped = Promise.allSettled([stopping,administrative]);
        const closing = (async () => {
            await pending?.catch(() => {});
            const outcomes = await stopped;
            const errors=outcomes.flatMap(outcome=>outcome.status==='rejected'?[outcome.reason as unknown]:[]);
            if(errors.length>1)throw combineCleanupFailure(errors[0],errors[1],'SQL root and administrative cleanup failed');
            if(errors.length)throw errors[0];
            if (this.#owner === owner) this.#owner = undefined;
            this.#onState('closed');
        })().finally(() => { if (this.#closing === closing) this.#closing = undefined; });
        this.#closing = closing; return closing;
    }

    db(name?: string): SqlDatabaseSlice {
        if (!this.#published) throw createError('NOT_CONNECTED', 'SQL root is not connected');
        const owner = this.#published, database = owner.db(name);
        const live = () => {
            if (this.#published !== owner) throw createError('CONNECTION_CLOSED', 'SQL scope belongs to a closed root generation');
        };
        const liveRaw = () => {
            if (this.#published !== owner && (owner.backend === 'postgresql' || owner.backend === 'mysql')) {
                throw createError('INVALID_OPERATION', 'RAW_SCOPE_UNAVAILABLE', { reason: 'RAW_SCOPE_UNAVAILABLE' });
            }
            live();
        };
        const sql = hasSqlPort(database) ? database : undefined;
        const liveSql = () => {
            if (this.#published !== owner) throw attachFailureContext(createError('CONNECTION_CLOSED', 'SQL scope belongs to a closed root generation'), {
                backend: owner.backend, phase: 'validate', outcome: 'not-started', operationId: randomUUID(),
            });
        };
        return Object.freeze({
            ...database.scopedMethods?.(liveSql),
            name: database.name,
            ...(sql ? { sql: async (...args: unknown[]) => { liveSql(); return sql.sql(...args); },
                prepare: async (...args: unknown[]) => { liveSql(); return sql.prepare(...args); } } : {}),
            collection: (collectionName: string) => {
                live(); const collection = database.collection(collectionName);
                return Object.freeze({
                    ...collection.scopedMethods?.(liveSql),
                    getNamespace: () => { live(); return collection.getNamespace(); },
                    raw: () => { liveRaw(); return collection.raw(); },
                    insertOne: (document: Record<string, unknown>, options?: InsertOneSimplifiedOptions) => { live(); return collection.insertOne(document, options); },
                    findOne: (query?: Readonly<Record<string, unknown>>, options?: unknown) => { live(); return collection.findOne(query, options); },
                });
            }, raw: () => { liveRaw(); return database.raw(); },
        });
    }
    startSession(options?:SqlTransactionOptions):Promise<SqlPublicTransaction> {
        const host=this.#published;
        if(!host)return Promise.reject(createError('NOT_CONNECTED','SQL root is not connected'));
        if(!host.startSession)return Promise.reject(createError('SQL_POLICY_UNRESOLVED','Backend public transaction host is pending'));
        return host.startSession(options);
    }
    withTransaction<T>(callback:(transaction:SqlPublicTransaction)=>Promise<T>,options?:SqlTransactionOptions):Promise<T> {
        const host=this.#published;
        if(!host)return Promise.reject(createError('NOT_CONNECTED','SQL root is not connected'));
        if(!host.withTransaction)return Promise.reject(createError('SQL_POLICY_UNRESOLVED','Backend public transaction host is pending'));
        return host.withTransaction(callback,options);
    }
    getTransactionStats():TransactionStats|null{return this.#published?.getTransactionStats?.()??null;}
    collection(name: string): SqlCollectionSlice { return this.db().collection(name); }
    use(name: string): SqlScopeSlice { const db = this.db(name); return Object.freeze({ collection: (collection: string) => db.collection(collection) }); }
    private accessors(): SqlConnectSlice<TRuntime> {
        const owner = this.#published;
        const live = () => { if (!owner || this.#published !== owner) throw createError('CONNECTION_CLOSED', 'SQL accessors belong to an old root generation'); };
        return Object.freeze({ collection: (name: string) => { live(); return this.collection(name); },
            db: (name?: string) => { live(); return this.db(name); },
            use: (name: string) => { live(); return this.use(name); }, instance: this.#runtime });
    }
}
