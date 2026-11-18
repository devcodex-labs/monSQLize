import { attachFailureContext, combineCleanupFailure } from '../../core/errors/cleanup';
import type { DatabaseErrorContext, MonSQLizeError } from '../../../types/base';
import type { SqlExecutionContext, SqlSourcePort, SqlUnitOfWork } from '../../core/runtime/sql-port';
export async function withPostgreSQLUnit<T>(source: SqlSourcePort, context: SqlExecutionContext, action: (unit: SqlUnitOfWork) => Promise<T>): Promise<T> {
    const unit = await source.acquire(context); let began = false; let committed = false; let committing = false; let result!: T; let failure: { error: unknown } | undefined;
    try { await unit.begin(context); began = true; result = await action(unit); committing = true; await unit.commit(context); committed = true; }
    catch (error) { failure = { error }; }
    const original = failure?.error instanceof Error ? Object.getOwnPropertyDescriptor(failure.error, 'context')?.value as DatabaseErrorContext | undefined : undefined;
    committed ||= committing && original?.outcome === 'committed' && unit.transactionState === 'idle';
    try { await unit.release(); } catch (cleanup) { failure = { error: failure ? combineCleanupFailure(failure.error, cleanup, 'PostgreSQL operation and cleanup failed') : cleanup }; }
    if (failure) {
        if (failure.error instanceof Error) {
            const outcome = committed ? 'committed' : unit.transactionState === 'idle' ? began ? 'rolled-back' : 'not-started' : 'unknown';
            throw attachFailureContext(failure.error as MonSQLizeError, { ...original, backend: 'postgresql', phase: committed ? 'post' : original?.phase ?? 'execute', outcome, operationId: context.operationId,
                ...(context.transactionId === undefined ? {} : { transactionId: context.transactionId }) });
        }
        throw failure.error;
    }
    return result;
}
