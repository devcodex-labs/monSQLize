import type { DatabaseErrorContext } from '../../../types/base';
import { createError } from '../../core/errors';
import type { SourceBinding } from '../../core/runtime/ports';
import { SqlSource } from '../../core/runtime/sql-source';
import { settledSqlTransaction, unusableSqlConnection, type SqlExecutionContext as ExecutionContext, type SqlDriverResult, type SqlExecution, type SqlPhysicalOperations } from '../../core/runtime/sql-port';
import type { NativeResult, NativeState, SQLiteResources } from './native';

interface NativeFailure extends Error {
    readonly code?: number | string;
    readonly extendedCode?: number;
    readonly codecCode?: string;
    readonly nativeState?: NativeState;
    readonly beforeDispatch?: boolean;
}

function primaryCode(error: NativeFailure): number | undefined {
    return typeof error.code === 'number' ? error.code & 255 : undefined;
}

function cannotReuse(error: NativeFailure, state = error.nativeState): boolean {
    return !state || (!error.beforeDispatch && [10, 11, 13, 14, 26].includes(primaryCode(error) ?? -1));
}

function publicCode(error: NativeFailure): string {
    if (!error.beforeDispatch && error.nativeState?.deadlineExpired) return 'QUERY_TIMEOUT';
    if (error.codecCode && ['VALUE_DECODE_FAILED', 'CODEC_VERSION_UNSUPPORTED', 'OPERATION_CANCELLED', 'EXTENSION_UNAVAILABLE', 'RESOURCE_LIMIT', 'SQL_OPERATION_FORBIDDEN'].includes(error.codecCode)) return error.codecCode;
    if (error.name === 'AbortError' || primaryCode(error) === 9
        || (!error.beforeDispatch && error.nativeState?.interrupted && (primaryCode(error) === 5 || primaryCode(error) === 6))) return 'OPERATION_CANCELLED';
    if (primaryCode(error) === 5 || primaryCode(error) === 6) return 'WRITE_CONFLICT';
    if (primaryCode(error) === 8) return 'SQLITE_READONLY';
    if (error.extendedCode === 1555 || error.extendedCode === 2067) return 'DUPLICATE_KEY';
    if (primaryCode(error) === 19) return 'VALIDATION_ERROR';
    return typeof error.code === 'string' ? error.code : 'DATABASE_ERROR';
}

function failedOperation(error: unknown, context: ExecutionContext, phase: DatabaseErrorContext['phase'],
    outcome: DatabaseErrorContext['outcome'] = 'unknown', previousState?: NativeState) {
    const native: NativeFailure = error instanceof Error ? error : new Error('SQLite operation failed');
    const code = phase === 'commit' && outcome === 'unknown' ? 'COMMIT_OUTCOME_UNKNOWN' : publicCode(native);
    const failure = createError(code, 'SQLite operation failed', undefined, native);
    const state = native.beforeDispatch ? previousState : native.nativeState;
    failure.context = {
        backend: 'sqlite', phase, outcome, operationId: context.operationId,
        ...(context.transactionId === undefined ? {} : { transactionId: context.transactionId }),
        ...(native.extendedCode === undefined && native.code === undefined ? {} : { nativeCode: native.extendedCode ?? native.code }),
    };
    if (cannotReuse(native, state) && !(native.name === 'AbortError' && outcome === 'not-started')) {
        Object.defineProperty(failure, unusableSqlConnection, { value: true });
    } else if (state) {
        Object.defineProperty(failure, settledSqlTransaction, {
            value: state.autocommit && state.transactionState === 0 ? 'idle' : 'active',
        });
    }
    return failure;
}

/** The catalog supplies the verified persistent binding before this source becomes visible to entry. */
export function attachSQLiteSource(resources: SQLiteResources, source: SourceBinding, runtimeId: string, defaultRawScope: string): SqlSource {
    let nativeState: NativeState = { autocommit: true, transactionState: 0 };

    async function execute(context: ExecutionContext, statement: SqlExecution, cleanup = false): Promise<NativeResult> {
        try {
            const result = await resources.business.execute(statement.text, statement.bindings, cleanup ? {} : {
                ...statement.limits,
                signal: context.signal,
                ...(context.deadlineMs === undefined ? {} : { deadlineEpochMilliseconds: BigInt(context.deadlineMs) }),
            });
            nativeState = result.nativeState;
            return result;
        } catch (error) {
            const state = (error as NativeFailure)?.nativeState;
            if (!(error as NativeFailure)?.beforeDispatch && state) nativeState = state;
            throw error;
        }
    }

    const physical: SqlPhysicalOperations = {
        async inspect(context, text) {
            const before = nativeState;
            try {
                const result = await resources.business.inspectSql(text, { signal: context.signal,
                    ...(context.deadlineMs === undefined ? {} : { deadlineEpochMilliseconds: BigInt(context.deadlineMs) }) });
                return Object.freeze({ backend: 'sqlite' as const, readonly: result.readonly, schemaVersion: result.schemaVersion,
                    columns: Object.freeze(result.columns.map(name => Object.freeze({ name }))),
                    parameters: Object.freeze(result.parameterNames.map(name => Object.freeze({ name }))),
                    actions: Object.freeze(result.actions.map(action => Object.freeze({ action: action.action, object: action.first,
                        member: action.second, namespace: action.schema, origin: action.origin }))) });
            } catch (error) {
                const native = error as NativeFailure;
                if (!native.beforeDispatch && native.nativeState) nativeState = native.nativeState;
                throw failedOperation(error, context, 'validate', 'not-started', before);
            }
        },
        async execute(context, statement): Promise<SqlDriverResult> {
            const before = nativeState;
            try {
                const result = await execute(context, statement);
                return { columns: result.columns.map(name => ({ name })), rows: result.rows, changes: result.changes, lastInsertId: result.lastInsertRowid,
                    transactionState: nativeState.autocommit && nativeState.transactionState === 0 ? 'idle' : 'active' };
            } catch (error) {
                const native = error as NativeFailure;
                let outcome: DatabaseErrorContext['outcome'] = native.name === 'AbortError' || native.beforeDispatch ? 'not-started' : 'unknown';
                if (!native.beforeDispatch && !before.autocommit && native.nativeState?.autocommit && !cannotReuse(native) && [9, 19].includes(primaryCode(native) ?? -1)) outcome = 'rolled-back';
                throw failedOperation(error, context, 'execute', outcome, before);
            }
        },
        async begin(context) {
            try { await execute(context, { text: resources.info.readonly || context.readOnly ? 'BEGIN' : 'BEGIN IMMEDIATE', bindings: [] }); }
            catch (error) {
                const native = error as NativeFailure;
                const outcome = native.name === 'AbortError' || native.beforeDispatch || (native.nativeState?.autocommit && !cannotReuse(native)) ? 'not-started' : 'unknown';
                throw failedOperation(error, context, 'execute', outcome, nativeState);
            }
        },
        async commit(context) {
            try {
                const deadline = context.commitDeadlineMs ?? context.deadlineMs;
                if (nativeState.transactionState === 2 && deadline !== undefined) {
                    await resources.business.commitBefore(BigInt(deadline));
                    nativeState = { autocommit: true, transactionState: 0 };
                } else await execute(context, { text: 'COMMIT', bindings: [] }, true);
            } catch (error) {
                const native = error as NativeFailure;
                if (!native.beforeDispatch && native.nativeState) nativeState = native.nativeState;
                let outcome: DatabaseErrorContext['outcome'] = native.beforeDispatch ? 'not-started' : 'unknown';
                if (!native.beforeDispatch && !cannotReuse(native)) {
                    if (native.nativeState?.succeeded) outcome = 'committed';
                    else if (native.nativeState?.autocommit) outcome = 'rolled-back';
                    else if ([5, 6, 19].includes(primaryCode(native) ?? -1)) outcome = 'partial';
                }
                throw failedOperation(error, context, outcome === 'committed' ? 'post' : 'commit', outcome, nativeState);
            }
        },
        async rollback(context) {
            // Cleanup uses the actual settled native state, independently of the cancelled request's signal and deadline.
            if (nativeState.autocommit && nativeState.transactionState === 0) return;
            try {
                await execute(context, { text: 'ROLLBACK', bindings: [] }, true);
                if (!nativeState.autocommit || nativeState.transactionState !== 0) throw new Error('SQLite rollback did not restore an idle connection');
            } catch (error) { throw failedOperation(error, context, 'execute', 'unknown', nativeState); }
        },
        dispose: disposition => resources.close(disposition),
    };
    return new SqlSource(source, runtimeId, physical, scope => resources.raw(scope ?? defaultRawScope));
}
