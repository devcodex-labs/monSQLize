import type { SqlExecutionContext } from '../../core/runtime/sql-port';
import type { MonSQLizeError } from '../../../types/base';
import type { SqlUnitOfWork } from '../../core/runtime/sql-port';
interface Evidence { dispatched: boolean }
const operations = new WeakMap<SqlExecutionContext, Evidence>();
const units = new WeakMap<SqlUnitOfWork, Evidence>();
export function beginPostgreSQLOperationEvidence(context: SqlExecutionContext, unit: SqlUnitOfWork): () => void {
    const previous=operations.get(context),parent=units.get(unit),current:Evidence={dispatched:false};operations.set(context,current);units.set(unit,current);
    return()=>{if(parent){parent.dispatched ||= current.dispatched;units.set(unit,parent);}else units.delete(unit);if(previous)operations.set(context,previous);else operations.delete(context);};
}
export function observePostgreSQLBusinessDispatch(context: SqlExecutionContext): void { const value = operations.get(context); if (value) value.dispatched = true; }
export function hasPostgreSQLBusinessDispatch(context: SqlExecutionContext): boolean { return operations.get(context)?.dispatched === true; }
/** This classifies only proved admission failures of this operation. Prior
 * work in its enclosing session is preserved by the operation savepoint. */
export function isPostgreSQLPreDispatchRejection(context: SqlExecutionContext, error: unknown): boolean {
    const evidence = operations.get(context);
    return evidence?.dispatched === false && error instanceof Error && ['MAPPING_INVALID','MAPPING_STALE','SQL_POLICY_UNRESOLVED','EXTENSION_UNAVAILABLE','VALUE_ENCODE_FAILED'].includes((error as MonSQLizeError).code);
}
