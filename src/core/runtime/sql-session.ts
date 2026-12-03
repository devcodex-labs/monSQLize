import { randomUUID } from 'node:crypto';
import { createError } from '../errors';
import { attachFailureContext, combineCleanupFailure } from '../errors/cleanup';
import { observeSqlCancellation, scheduleSqlDeadline } from './cancellation';
import type { SqlCompilation, SqlExecutionContext, SqlSourcePort, SqlUnitOfWork } from './sql-port';

export type SqlSessionState = 'pending' | 'starting' | 'active' | 'closing' | 'committed' | 'aborted' | 'failed' | 'ended';
export interface SqlSessionHandle { readonly id: string; readonly state: SqlSessionState }
interface RecordState {
    readonly handle: SqlSessionHandle; readonly source: SqlSourcePort; readonly context: SqlExecutionContext;
    state: SqlSessionState; unit?: SqlUnitOfWork; starting?: Promise<void>; tail: Promise<unknown>;
    terminal?: { kind: 'commit' | 'abort' | 'end'; promise: Promise<void> };
    closeRequested: boolean; activeWrites: number; lastTransactionState: 'idle' | 'active' | 'unknown'; workDeadlineMs?: number;
    startingControl?: AbortController;
}
interface LogicalAction { readonly source: SqlSourcePort; readonly unit: SqlUnitOfWork; readonly record: RecordState; live: boolean }
const logicalActions = new WeakMap<SqlExecutionContext, LogicalAction>();
interface QueuedAction { start?: () => Promise<void> }

function runWhenReady(waiting: QueuedAction): () => Promise<void> | undefined {
    // The tail must retain only the slot, not the surrounding request.
    return () => waiting.start?.();
}

/** Private borrowed-unit receipt, valid only inside its accepted logical action.
 * transactionId text alone never grants access to an already leased unit.
 */
export function borrowSqlSessionUnit(source: SqlSourcePort, context: SqlExecutionContext): SqlUnitOfWork | undefined {
    const action = logicalActions.get(context);
    if (!action) {
        if (context.transactionId !== undefined) throw createError('TRANSACTION_SCOPE_MISMATCH', 'SQL context has no active logical-action receipt');
        return undefined;
    }
    const expected = action.record.context;
    if (!action.live || action.source !== source || action.unit !== action.record.unit
        || context.runtimeId !== expected.runtimeId || context.leaseId !== expected.leaseId || context.scopeGeneration !== expected.scopeGeneration
        || context.source.physicalSourceId !== expected.source.physicalSourceId || context.source.generation !== expected.source.generation
        || context.source.namespace !== expected.source.namespace || context.transactionId !== expected.transactionId) {
        throw createError('TRANSACTION_SCOPE_MISMATCH', 'SQL logical-action receipt is stale or belongs to another source');
    }
    if (action.unit.transactionState !== 'active') throw createError('INVALID_OPERATION', 'SQL session has no active transaction');
    return action.unit;
}
/** Trusted adapters may strengthen readOnly without losing exact action
 * provenance. Spreading the context does not copy this WeakMap receipt.
 */
export function deriveSqlReadContext(context: SqlExecutionContext): SqlExecutionContext {
    const derived = Object.freeze({ ...context, readOnly: true });
    const action = logicalActions.get(context);
    if (action) { if (!action.live) throw createError('TRANSACTION_SCOPE_MISMATCH', 'SQL logical action has settled'); logicalActions.set(derived, action); }
    return derived;
}

/** Internal shared owner, not a second public Transaction API. Owns admission
 * through the FULL callback await and actual transaction/resource settlement.
 */
export class SqlSessionOwner {
    readonly #records = new WeakMap<object, RecordState>();
    readonly #live = new Set<RecordState>();
    #stopping = false;
    constructor(private readonly backend?: SqlCompilation['backend']) {}

    create(source: SqlSourcePort, context: SqlExecutionContext): SqlSessionHandle {
        if (this.#stopping) throw createError('CONNECTION_CLOSED', 'SQL session owner is closing');
        const id = randomUUID();
        const record: RecordState = { handle: undefined!, source, context: Object.freeze({ ...context, transactionId: id }),
            state: 'pending', tail: Promise.resolve(), closeRequested: false, activeWrites: 0, lastTransactionState: 'idle' };
        const handle: SqlSessionHandle = Object.freeze({ id, get state() { return record.state; } });
        Object.assign(record, { handle }); this.#records.set(handle, record); this.#live.add(record); return handle;
    }
    private record(handle: object): RecordState {
        const record = this.#records.get(handle);
        if (!record) throw createError('TRANSACTION_SCOPE_MISMATCH', 'SQL session has no owner provenance');
        return record;
    }
    private unavailable(context: SqlExecutionContext, callerSignal?: AbortSignal): Error | undefined {
        if (callerSignal?.aborted || context.signal?.aborted) return createError('OPERATION_CANCELLED', 'SQL logical session action was cancelled');
        if (context.deadlineMs !== undefined && context.deadlineMs <= Date.now()) return createError('QUERY_TIMEOUT', 'SQL logical session action deadline expired');
        return undefined;
    }
    private queueFailure(error: Error, operationId: string, transactionId: string | undefined): Error {
        if (this.backend === undefined) return error;
        return attachFailureContext(error, { backend: this.backend, phase: 'queue', outcome: 'not-started', operationId, transactionId });
    }
    isActive(handle: object): boolean { const record = this.#records.get(handle); return record?.state === 'active' && !record.closeRequested; }
    transactionState(handle: object): 'idle' | 'active' | 'unknown' { const record=this.record(handle);return record.unit?.transactionState ?? record.lastTransactionState; }
    start(handle: object, admission?: { readonly signal?: AbortSignal; readonly deadlineMs?: number }): Promise<void> {
        const record = this.record(handle);
        if (record.starting && !record.closeRequested && (record.state === 'starting' || record.state === 'active')) return record.starting;
        if (record.state !== 'pending' || record.closeRequested || this.#stopping) return Promise.reject(createError('INVALID_OPERATION', 'SQL session cannot start'));
        const startingContext = admission === undefined ? record.context : Object.freeze({ ...record.context, signal: admission.signal, deadlineMs: admission.deadlineMs });
        const unavailable = this.unavailable(startingContext);
        if (unavailable) return Promise.reject(unavailable);
        record.workDeadlineMs = startingContext.deadlineMs;
        record.state = 'starting';
        const control = new AbortController();
        const stop = observeSqlCancellation(startingContext.signal, () => control.abort());
        const context = Object.freeze({ ...startingContext, signal: control.signal });
        record.startingControl = control;
        record.starting = (async () => {
            try {
                record.unit = await record.source.acquire(context);
                if (record.closeRequested || this.#stopping) throw createError('CONNECTION_CLOSED', 'SQL session start was superseded by close');
                await record.unit.begin(context);
                if (record.closeRequested || this.#stopping) throw createError('CONNECTION_CLOSED', 'SQL session start was superseded by close');
                record.state = 'active';
            } catch (error) {
                record.state = 'failed';
                try { await this.release(record); }
                catch (cleanup) { throw combineCleanupFailure(error, cleanup, 'SQL session start and cleanup failed'); }
                throw error;
            } finally { stop(); record.startingControl = undefined; }
        })(); return record.starting;
    }
    /** Accepted callbacks remain valid after terminal admission closes. */
    run<T>(handle: object, context: SqlExecutionContext, action: (unit: SqlUnitOfWork, transaction: SqlExecutionContext) => Promise<T>,
        callerSignal?: AbortSignal): Promise<T> {
        let record: RecordState; let effective = context;
        try {
            record = this.record(handle);
            if (record.state !== 'active' || record.closeRequested || this.#stopping) throw createError('INVALID_OPERATION', 'SQL session is not active');
            const expected = record.context;
            effective = record.workDeadlineMs === undefined ? context : Object.freeze({ ...context, deadlineMs: Math.min(context.deadlineMs ?? Infinity, record.workDeadlineMs) });
            if (context.runtimeId !== expected.runtimeId || context.leaseId !== expected.leaseId || context.scopeGeneration !== expected.scopeGeneration
                || context.source.physicalSourceId !== expected.source.physicalSourceId || context.source.generation !== expected.source.generation
                || context.source.namespace !== expected.source.namespace) throw createError('TRANSACTION_SCOPE_MISMATCH', 'SQL session belongs to another scope');
        } catch (error) { return Promise.reject(error); }
        const { transactionId } = record.context;
        const rejectQueue = (error: Error) => this.queueFailure(error, effective.operationId, transactionId);
        const unavailable = this.unavailable(effective, callerSignal);
        if (unavailable) return Promise.reject(rejectQueue(unavailable));
        return new Promise<T>((resolve, reject) => {
            const waiting: QueuedAction = {};
            const releaseWait = () => {
                waiting.start = undefined;
                stopObserving();
                stopCaller();
                stopDeadline();
            };
            const refuse = (error: Error) => {
                if (!waiting.start) return;
                releaseWait();
                reject(rejectQueue(error));
            };
            const cancel = () => refuse(createError('OPERATION_CANCELLED', 'SQL logical session action was cancelled'));
            const stopObserving = observeSqlCancellation(effective.signal, cancel);
            const stopCaller = observeSqlCancellation(callerSignal === effective.signal ? undefined : callerSignal, cancel);
            const stopDeadline = scheduleSqlDeadline(effective.deadlineMs,
                () => refuse(createError('QUERY_TIMEOUT', 'SQL logical session action deadline expired')));
            waiting.start = async () => {
                releaseWait();
                // Legacy Node polls the forwarded signal. Inspect the original
                // caller signal before issuing a receipt, even in the same turn.
                try {
                    const unavailable = this.unavailable(effective, callerSignal);
                    if (unavailable) throw rejectQueue(unavailable);
                    const unit = record.unit!;
                    if (unit.transactionState !== 'active') throw createError('INVALID_OPERATION', 'SQL session transaction is no longer active');
                    const transaction = Object.freeze({ ...effective, readOnly: record.context.readOnly === true || context.readOnly === true, transactionId });
                    const receipt: LogicalAction = { source: record.source, unit, record, live: true };
                    logicalActions.set(transaction, receipt);
                    try { resolve(await action(unit, transaction)); }
                    finally { receipt.live = false; if (unit.transactionState !== 'active' && record.state === 'active') record.state = 'failed'; }
                }
                catch (error) { reject(error); }
            };
            // A cancelled action reports promptly and relinquishes its closure;
            // terminal work still follows every previously accepted action.
            record.tail = record.tail.then(runWhenReady(waiting));
        });
    }
    reserveWriteIterator(handle: object): () => void {
        const record = this.record(handle);
        if (record.state !== 'active' || record.closeRequested) throw createError('INVALID_OPERATION', 'SQL session is not active');
        record.activeWrites++; let live = true;
        return () => { if (live) { live = false; record.activeWrites--; } };
    }
    commit(handle: object): Promise<void> {
        const record = this.record(handle);
        if (record.activeWrites) return Promise.reject(createError('INVALID_OPERATION', 'SQL session has an active write iterator'));
        return this.terminate(record, 'commit');
    }
    abort(handle: object): Promise<void> { return this.terminate(this.record(handle), 'abort'); }
    end(handle: object): Promise<void> { return this.terminate(this.record(handle), 'end'); }
    private terminate(record: RecordState, kind: 'commit' | 'abort' | 'end'): Promise<void> {
        if (record.terminal) return record.terminal.kind === kind || kind === 'end' ? record.terminal.promise
            : Promise.reject(createError('INVALID_OPERATION', 'SQL session already has a terminal action'));
        if (record.state === 'ended' || record.state === 'committed' || record.state === 'aborted') return Promise.resolve();
        if (kind === 'commit' && record.state !== 'active') return Promise.reject(createError('INVALID_OPERATION', 'SQL session is not active'));
        record.closeRequested = true; record.state = 'closing';
        record.startingControl?.abort();
        const operation = (async () => {
            await record.starting?.catch(() => {}); await record.tail;
            let failure: unknown;
            try {
                if (kind === 'commit') {
                    await record.unit!.commit({ ...this.cleanupContext(record), commitDeadlineMs: record.workDeadlineMs });
                    record.state = 'committed';
                }
                else if (record.unit?.transactionState === 'active' || record.unit?.transactionState === 'unknown') {
                    await record.unit.rollback(this.cleanupContext(record)); record.state = 'aborted';
                }
            } catch (error) { failure = error; record.state = 'failed'; }
            try { await this.release(record); }
            catch (cleanup) { failure = failure ? combineCleanupFailure(failure, cleanup, 'SQL session settlement and release failed') : cleanup; record.state = 'failed'; }
            if (failure) throw failure;
            if (kind === 'end' || record.state === 'closing') record.state = kind === 'abort' ? 'aborted' : 'ended';
        })();
        record.terminal = { kind, promise: operation };
        void operation.catch(() => { if (record.terminal?.promise === operation) record.terminal = undefined; });
        return operation;
    }
    private cleanupContext(record: RecordState): SqlExecutionContext {
        const { signal: _signal, deadlineMs: _deadline, ...context } = record.context; return context;
    }
    private async release(record: RecordState): Promise<void> {
        const unit = record.unit;
        try {
            if (unit) await unit.release(this.cleanupContext(record));
        } finally {
            if (unit) record.lastTransactionState = unit.transactionState;
            record.unit = undefined;
            this.#live.delete(record);
        }
    }
    /** Entry must call this BEFORE registry/source.close, so a source cannot
     * release a unit in the middle of a logical callback's non-driver await.
     */
    async closeBeforeSources(closeSources: () => Promise<void>): Promise<void> {
        this.#stopping = true;
        const outcomes = await Promise.allSettled([...this.#live].map(record => this.end(record.handle)));
        const failures = outcomes.filter((item): item is PromiseRejectedResult => item.status === 'rejected').map(item => item.reason);
        // Every end has waited its full logical tail even if release failed.
        // Source ownership must still get a chance to quarantine/dispose it.
        let sourcesClosed = false;
        try { await closeSources(); sourcesClosed = true; }
        catch (error) { failures.push(error); }
        if (sourcesClosed) { for (const record of this.#live) { record.lastTransactionState = record.unit?.transactionState ?? record.lastTransactionState; record.unit = undefined; record.state = 'ended'; } this.#live.clear(); }
        if (failures.length) throw new AggregateError(failures, 'SQL session/source close did not complete');
    }
}
