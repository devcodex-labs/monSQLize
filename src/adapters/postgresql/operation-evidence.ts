import type { SqlExecutionContext } from '../../core/runtime/sql-port';
import type { MonSQLizeError } from '../../../types/base';
const operations = new WeakMap<SqlExecutionContext, { dispatched: boolean }>();
export function beginPostgreSQLOperationEvidence(context: SqlExecutionContext): void { operations.set(context, { dispatched: false }); }
export function observePostgreSQLBusinessDispatch(context: SqlExecutionContext): void { const value = operations.get(context); if (value) value.dispatched = true; }
/** This classifies only proved admission failures of this operation. Prior
 * work in its enclosing session is preserved by the operation savepoint. */
export function isPostgreSQLPreDispatchRejection(context: SqlExecutionContext, error: unknown): boolean {
    const evidence = operations.get(context);
    return evidence?.dispatched === false && error instanceof Error && ['MAPPING_INVALID','MAPPING_STALE','SQL_POLICY_UNRESOLVED','EXTENSION_UNAVAILABLE'].includes((error as MonSQLizeError).code);
}
