import type { SqlSessionHandle } from '../../core/runtime/sql-session';
import type { SQLiteSqlResult, SQLiteSqlValue } from './sql-result';
export type SQLValue = SQLiteSqlValue;
export type SQLBindings = readonly SQLValue[] | Readonly<Record<string, SQLValue>>;
export interface SyncOrigin { readonly v: 1; readonly eventId: string; readonly sourceId: string; readonly chain: readonly string[]; readonly signature: string }
export interface SQLOptions {
    readonly session?: SqlSessionHandle; readonly signal?: AbortSignal; readonly maxTimeMS?: number;
    readonly origin?: SyncOrigin; readonly cache?: number; readonly invalidate?: string | readonly string[] | false;
    readonly rowMode?: 'object' | 'array'; readonly integers?: 'safe-number' | 'bigint';
}
export interface SQLScriptStatement { readonly text: string; readonly bindings?: SQLBindings }
export interface SQLScriptResult { readonly results: readonly SQLiteSqlResult[]; readonly outcome: 'committed' | 'pending' }
export interface ManagedStatement {
    readonly closed: boolean;
    execute(bindings?: SQLBindings, options?: SQLOptions): Promise<SQLiteSqlResult>;
    iterate(bindings?: SQLBindings, options?: SQLOptions): AsyncIterable<Record<string, SQLValue> | readonly SQLValue[]>;
    finalize(): Promise<void>;
}
export type { SQLiteSqlResult as SQLResult } from './sql-result';
