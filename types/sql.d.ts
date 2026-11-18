import type { DatabaseType } from './monsqlize';
import type { MongoSession, Transaction, TransactionOptions } from './transaction';

export type SQLBackend = 'sqlite' | 'postgresql' | 'mysql';
export type ServerSQLBackend = 'postgresql' | 'mysql';
declare const managedSqlSessionBrand: unique symbol;

/** Runtime admission also requires the originating owner's private session record. */
export interface ManagedSqlSession<Backend extends SQLBackend = SQLBackend> {
    readonly id: string;
    readonly [managedSqlSessionBrand]: Backend;
}

/** Keep MongoDB's established parameter types and brand each SQL operation's session. */
export type BackendOperationOptions<Backend extends DatabaseType, Options = unknown> =
    Backend extends SQLBackend ? (unknown extends Options ? object | Record<string, unknown> : Omit<Options, 'session'>)
        & { session?: ManagedSqlSession<Backend> } : Options;

export type BackendProjection<Backend extends DatabaseType> = Backend extends SQLBackend
    ? (Record<string, unknown> & { session?: never }) | readonly string[] : unknown;

export type BackendTransaction<Backend extends DatabaseType = 'mongodb'> =
    Backend extends 'mongodb' ? Transaction :
    Backend extends SQLBackend ? Omit<Transaction, 'session'> & { readonly session: ManagedSqlSession<Backend> } : never;

type NativeMongoTransactionFields = 'readConcern' | 'writeConcern' | 'readPreference' | 'causalConsistency';
type SQLTransactionOptions = Omit<TransactionOptions, NativeMongoTransactionFields> & {
    [Field in NativeMongoTransactionFields]?: never;
};
export type BackendTransactionOptions<Backend extends DatabaseType = 'mongodb'> =
    Backend extends 'mongodb' ? TransactionOptions :
    Backend extends 'sqlite' ? SQLTransactionOptions :
    Backend extends ServerSQLBackend ? SQLTransactionOptions & {
        isolationLevel?: 'read-committed' | 'repeatable-read' | 'serializable';
        readOnly?: boolean;
    } : never;

export interface SyncOrigin {
    readonly v: 1;
    readonly eventId: string;
    readonly sourceId: string;
    readonly chain: readonly string[];
    readonly signature: string;
}

type SQLiteSQLValue = null | string | number | bigint | Uint8Array;
export type SQLBindingValue<Backend extends SQLBackend = 'sqlite'> =
    SQLiteSQLValue | (Backend extends ServerSQLBackend ? boolean : never);
export type SQLBindings<Backend extends SQLBackend = 'sqlite'> =
    Backend extends 'sqlite' ? readonly SQLBindingValue<Backend>[] | Readonly<Record<string, SQLBindingValue<Backend>>> :
    readonly SQLBindingValue<Backend>[];

/** Exact native value without an implicit lossy JavaScript conversion. */
export type SQLNativeValue<Backend extends ServerSQLBackend = ServerSQLBackend> = Readonly<{
    backend: Backend;
    type: string | number;
} & (
    | { encoding: 'text'; value: string }
    | { encoding: 'binary'; value: Uint8Array }
)>;
export type SQLValue<Backend extends SQLBackend = 'sqlite'> = SQLBindingValue<Backend>
    | (Backend extends ServerSQLBackend ? SQLNativeValue<Backend> : never);

export interface SQLOptions<Backend extends DatabaseType = 'sqlite'> {
    session?: Backend extends SQLBackend ? ManagedSqlSession<Backend> : MongoSession;
    signal?: AbortSignal;
    maxTimeMS?: number;
    origin?: SyncOrigin;
    cache?: number;
    invalidate?: string | readonly string[] | false;
    rowMode?: 'object' | 'array';
    integers?: 'safe-number' | 'bigint';
}

export interface SQLColumnType<Backend extends ServerSQLBackend = ServerSQLBackend> {
    readonly backend: Backend;
    readonly type: string | number;
    readonly encoding: 'text' | 'binary';
}
interface SQLResultBase<Backend extends SQLBackend> {
    readonly columns: readonly string[];
    readonly rows: ReadonlyArray<Record<string, SQLValue<Backend>> | readonly SQLValue<Backend>[]>;
    readonly changes: bigint;
}
export type SQLResult<Backend extends SQLBackend = 'sqlite'> = Backend extends SQLBackend ? SQLResultBase<Backend> & (
    Backend extends 'sqlite' ? { readonly lastInsertRowid: bigint | null } :
    Backend extends ServerSQLBackend ? {
        readonly backend: Backend;
        readonly columnTypes: readonly SQLColumnType<Backend>[];
        readonly lastInsertRowid: null;
        readonly lastInsertId: Backend extends 'postgresql' ? null : bigint | null;
    } : never
) : never;
export interface SQLScriptStatement<Backend extends SQLBackend = 'sqlite'> {
    readonly text: string;
    readonly bindings?: SQLBindings<Backend>;
}
export interface SQLScriptResult<Backend extends SQLBackend = 'sqlite'> {
    readonly results: readonly SQLResult<Backend>[];
    readonly outcome: 'committed' | 'pending';
}
export interface ManagedStatement<Backend extends SQLBackend = 'sqlite'> {
    readonly closed: boolean;
    execute(bindings?: SQLBindings<Backend>, options?: SQLOptions<Backend>): Promise<SQLResult<Backend>>;
    iterate(bindings?: SQLBindings<Backend>, options?: SQLOptions<Backend>): AsyncIterable<Record<string, SQLValue<Backend>> | readonly SQLValue<Backend>[]>;
    finalize(): Promise<void>;
}

type InputBackend<Backend extends DatabaseType> = Backend extends SQLBackend ? Backend : SQLBackend;
/** MongoDB keeps these names and rejects asynchronously at the dialect boundary. */
export interface BackendDbSQLSurface<Backend extends DatabaseType = 'mongodb'> {
    sql(text: string, bindings?: SQLBindings<InputBackend<Backend>>, options?: SQLOptions<Backend>):
        Promise<Backend extends SQLBackend ? SQLResult<Backend> : never>;
    sql(statements: readonly SQLScriptStatement<InputBackend<Backend>>[], options?: SQLOptions<Backend> & { atomic?: boolean }):
        Promise<Backend extends SQLBackend ? SQLScriptResult<Backend> : never>;
    prepare(text: string, options?: SQLOptions<Backend>):
        Promise<Backend extends SQLBackend ? ManagedStatement<Backend> : never>;
}
