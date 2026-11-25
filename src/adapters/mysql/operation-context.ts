import type {SqlExecutionContext} from '../../core/runtime/sql-port';

const cleanup = new WeakSet<SqlExecutionContext>();

/** One independent absolute allowance covers the complete cleanup sequence. */
export function mysqlCleanupContext(context: SqlExecutionContext): SqlExecutionContext {
    if (cleanup.has(context)) return context;
    const result = Object.freeze({...context, signal: undefined, deadlineMs: Date.now() + 1500});
    cleanup.add(result); return result;
}
export function isMySQLCleanupContext(context: SqlExecutionContext): boolean { return cleanup.has(context); }
