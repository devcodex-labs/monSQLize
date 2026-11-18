import { randomUUID } from 'node:crypto';
import { borrowSqlSessionUnit } from '../../core/runtime/sql-session';
import type { DatabaseErrorContext, MonSQLizeError } from '../../../types/base';
import { attachFailureContext, combineCleanupFailure } from '../../core/errors/cleanup';
import type { SqlExecutionContext, SqlSourcePort, SqlUnitOfWork } from '../../core/runtime/sql-port';

async function inSession<T>(unit: SqlUnitOfWork, context: SqlExecutionContext, action: (unit: SqlUnitOfWork) => Promise<T>): Promise<T> {
    const savepoint = `"__msq_operation_${randomUUID().replace(/-/g,'')}"`;
    const cleanup = { ...context, signal: undefined, deadlineMs: undefined };
    await unit.execute(context, { text: `SAVEPOINT ${savepoint}`, bindings: [] });
    try {
        const result = await action(unit);
        await unit.execute(context, { text: `RELEASE ${savepoint}`, bindings: [] }); return result;
    } catch (error) {
        let outcome: DatabaseErrorContext['outcome'] = 'rolled-back';
        if (unit.transactionState !== 'idle') {
            try { await unit.execute(cleanup, { text: `ROLLBACK TO ${savepoint}`, bindings: [] }); await unit.execute(cleanup, { text: `RELEASE ${savepoint}`, bindings: [] }); }
            catch (failure) { throw combineCleanupFailure(error, failure, 'SQLite primitive and session savepoint cleanup failed'); }
        }
        if (unit.transactionState === 'unknown') outcome = 'unknown';
        if (error instanceof Error) {
            const previous=(error as MonSQLizeError).context;
            throw attachFailureContext(error,{...previous,backend:'sqlite',phase:previous?.phase??'execute',outcome:previous?.phase==='validate'&&previous.outcome==='not-started'?'not-started':outcome,operationId:context.operationId,transactionId:context.transactionId});
        }
        throw error;
    }
}

/** Own the full physical transaction, including cleanup after cancellation or an uncertain acknowledgement. */
export async function withSQLiteUnit<T>(source: SqlSourcePort, context: SqlExecutionContext,
    action: (unit: SqlUnitOfWork) => Promise<T>): Promise<T> {
    const borrowed = borrowSqlSessionUnit(source, context);
    if (borrowed) return inSession(borrowed, context, action);
    let unit: SqlUnitOfWork;
    try { unit = await source.acquire(context); }
    catch (error) {
        if (error instanceof Error) {
            const failure = error as MonSQLizeError;
            const originalContext = Object.getOwnPropertyDescriptor(failure, 'context')?.value as DatabaseErrorContext | undefined;
            const code = Object.getOwnPropertyDescriptor(failure, 'code')?.value;
            throw attachFailureContext(failure, { ...originalContext, backend: 'sqlite', phase: originalContext?.phase ?? (code === 'TRANSACTION_SCOPE_MISMATCH' ? 'validate' : 'queue'), outcome: 'not-started', operationId: context.operationId,
                ...(context.transactionId === undefined ? {} : { transactionId: context.transactionId }) });
        }
        throw error;
    }
    let began = false;
    let committed = false;
    let committing = false;
    let result!: T;
    let failure: { error: unknown } | undefined;
    try {
        await unit.begin(context); began = true;
        result = await action(unit);
        committing = true; await unit.commit(context); committed = true;
    } catch (error) { failure = { error }; }
    const originalContext = failure?.error instanceof Error
        ? Object.getOwnPropertyDescriptor(failure.error, 'context')?.value as DatabaseErrorContext | undefined : undefined;
    const originalOutcome = originalContext?.outcome;
    committed ||= committing && originalOutcome === 'committed' && unit.transactionState === 'idle';
    try { await unit.release(); }
    catch (cleanup) {
        failure = { error: failure ? combineCleanupFailure(failure.error, cleanup, 'SQLite operation and cleanup failed') : cleanup };
    }
    if (failure) {
        const error = failure.error as MonSQLizeError;
        if (failure.error instanceof Error) {
            let outcome: DatabaseErrorContext['outcome'] = 'unknown';
            if (unit.transactionState === 'idle') outcome = began ? 'rolled-back' : 'not-started';
            if (originalContext?.phase === 'validate' && originalContext.outcome === 'not-started') outcome = 'not-started';
            if (committed) outcome = 'committed';
            throw attachFailureContext(error, { ...originalContext, backend: 'sqlite', phase: committed ? 'post' : originalContext?.phase === 'post' ? 'execute' : originalContext?.phase ?? (!began && unit.transactionState === 'idle' ? 'queue' : 'execute'),
                outcome, operationId: context.operationId,
                ...(context.transactionId === undefined ? {} : { transactionId: context.transactionId }) });
        }
        throw failure.error;
    }
    return result;
}
