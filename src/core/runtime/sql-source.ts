import { createError } from '../errors';
import { combineCleanupFailure } from '../errors/cleanup';
import { observeSqlCancellation as observeCancellation } from './cancellation';
import type { SourceBinding } from './ports';
import type { SqlExecutionContext as ExecutionContext, SqlCompilation, SqlDriverResult, SqlExecution, SqlPhysicalOperations, SqlSourcePort, SqlUnitOfWork } from './sql-port';
import { randomUUID } from 'node:crypto';
import { settledSqlTransaction, unusableSqlConnection } from './sql-port';
import type { MonSQLizeError } from '../../../types/base';

interface Waiter {
    readonly context: ExecutionContext;
    readonly resolve: (unit: SqlUnitOfWork) => void;
    readonly reject: (error: unknown) => void;
    dispose(): void;
}

function admissionError(context: ExecutionContext): Error | undefined {
    if (context.signal?.aborted) return createError('OPERATION_CANCELLED', 'SQL admission was cancelled');
    if (context.deadlineMs !== undefined && context.deadlineMs <= Date.now()) {
        return createError('QUERY_TIMEOUT', 'SQL admission deadline expired');
    }
    return undefined;
}

/** Serial physical admission. The unit remains exclusive across the caller's transaction awaits. */
export class SqlSource implements SqlSourcePort {
    readonly source: SourceBinding;
    readonly #leaseId = randomUUID();
    get leaseId(): string { return this.#leaseId; }
    #waiters: Waiter[] = [];
    #active: SqlUnit | undefined;
    #closing: Promise<void> | undefined;
    #stopped = false;
    #failed = false;

    constructor(
        source: SourceBinding,
        private readonly runtimeId: string,
        private readonly physical: SqlPhysicalOperations,
        private readonly nativeResource: (scope?: string) => unknown,
    ) { this.source = Object.freeze({ ...source }); }

    acquire(context: ExecutionContext): Promise<SqlUnitOfWork> {
        try { this.assertScope(context); }
        catch (error) { return Promise.reject(error); }
        if (this.#stopped || this.#failed) return Promise.reject(createError('CONNECTION_CLOSED', 'SQL source is closed or quarantined'));
        const unavailable = admissionError(context);
        if (unavailable) return Promise.reject(unavailable);
        return new Promise((resolve, reject) => {
            let timer: ReturnType<typeof setTimeout> | undefined;
            let stopObserving = () => {};
            const stopWaiting = (error: unknown) => {
                const index = this.#waiters.indexOf(waiter);
                if (index < 0) return;
                this.#waiters.splice(index, 1);
                waiter.dispose();
                reject(error);
            };
            const cancel = () => stopWaiting(createError('OPERATION_CANCELLED', 'SQL admission was cancelled'));
            const waiter: Waiter = { context, resolve, reject, dispose() {
                if (timer) clearTimeout(timer);
                stopObserving();
            } };
            this.#waiters.push(waiter);
            stopObserving = observeCancellation(context.signal, cancel);
            if (context.deadlineMs !== undefined) {
                timer = setTimeout(() => stopWaiting(createError('QUERY_TIMEOUT', 'SQL admission deadline expired')), Math.max(1, context.deadlineMs - Date.now()));
            }
            this.dispatch();
        });
    }

    raw(scope?: string): unknown {
        if (this.#stopped || this.#failed) throw createError('INVALID_OPERATION', 'RAW_SCOPE_UNAVAILABLE', { reason: 'RAW_SCOPE_UNAVAILABLE' });
        return this.nativeResource(scope);
    }

    close(): Promise<void> {
        if (this.#closing) return this.#closing;
        this.#stopped = true;
        for (const waiter of this.#waiters.splice(0)) {
            waiter.dispose();
            waiter.reject(createError('CONNECTION_CLOSED', 'SQL source closed before admission'));
        }
        const closing = (async () => {
            const failures: unknown[] = [];
            try { await this.#active?.release(); }
            catch (error) { failures.push(error); this.#failed = true; }
            try { await this.physical.dispose(this.#failed ? 'quarantine' : 'clean'); }
            catch (error) { failures.push(error); }
            if (failures.length === 1) throw failures[0];
            if (failures.length > 1) throw combineCleanupFailure(failures[0], failures[1], 'SQL source release and disposal failed');
        })();
        this.#closing = closing;
        void closing.catch(() => { if (this.#closing === closing) this.#closing = undefined; });
        return closing;
    }

    assertScope(context: ExecutionContext): void {
        if (context.runtimeId !== this.runtimeId || context.leaseId !== this.#leaseId || context.source.physicalSourceId !== this.source.physicalSourceId
            || context.source.generation !== this.source.generation || context.source.namespace !== this.source.namespace) {
            throw createError('TRANSACTION_SCOPE_MISMATCH', 'SQL operation belongs to another runtime or source');
        }
    }

    private dispatch(): void {
        if (this.#active || this.#stopped || this.#failed) return;
        let waiter: Waiter | undefined;
        while ((waiter = this.#waiters.shift())) {
            waiter.dispose();
            try {
                this.assertScope(waiter.context);
                const unavailable = admissionError(waiter.context);
                if (unavailable) throw unavailable;
                break;
            } catch (error) { waiter.reject(error); }
        }
        if (!waiter) return;
        const unit = new SqlUnit(this.source, waiter.context, this.physical, context => this.assertScope(context), reusable => {
            this.#active = undefined;
            if (!reusable) {
                this.#failed = true;
                for (const pending of this.#waiters.splice(0)) {
                    pending.dispose();
                    pending.reject(createError('CONNECTION_CLOSED', 'SQL source could not be returned cleanly'));
                }
            }
            this.dispatch();
        });
        this.#active = unit;
        waiter.resolve(unit);
    }
}

class SqlUnit implements SqlUnitOfWork {
    get transactionState(): 'idle' | 'active' | 'unknown' { return this.#transaction; }
    #tail: Promise<unknown> = Promise.resolve();
    #closing: Promise<void> | undefined;
    #transaction: 'idle' | 'active' | 'unknown' = 'idle';
    #transactionContext: ExecutionContext | undefined;
    #terminal: { kind: 'commit' | 'rollback'; promise: Promise<void> } | undefined;
    #transactionBound = false;
    #transactionId: string | undefined;
    #scopeGeneration: number;
    readonly #leaseId: string;

    constructor(
        readonly source: SourceBinding,
        admission: ExecutionContext,
        private readonly physical: SqlPhysicalOperations,
        private readonly assertScope: (context: ExecutionContext) => void,
        private readonly returned: (reusable: boolean) => void,
    ) {
        this.#scopeGeneration = admission.scopeGeneration;
        this.#transactionId = admission.transactionId;
        this.#leaseId = admission.leaseId;
    }

    inspect(context: ExecutionContext, text: string): Promise<SqlCompilation> {
        return this.enqueue(context, async () => {
            if (this.#transaction === 'unknown' || ((this.#transactionBound || this.#transactionId !== undefined) && this.#transaction !== 'active')) {
                throw createError('INVALID_OPERATION', 'SQL unit has no confirmed active transaction');
            }
            if (!this.physical.inspect) throw createError('INVALID_OPERATION', 'SQL compilation port is unavailable');
            try { return await this.physical.inspect(context, text); }
            catch (error) {
                if ((error as { [unusableSqlConnection]?: boolean })?.[unusableSqlConnection]) this.#transaction = 'unknown';
                else {
                    const state = (error as { [settledSqlTransaction]?: 'idle' | 'active' })?.[settledSqlTransaction];
                    if (state) this.applyTransactionState(state, context);
                }
                throw error;
            }
        });
    }

    execute(context: ExecutionContext, statement: SqlExecution): Promise<SqlDriverResult> {
        return this.enqueue(context, async () => {
            if (this.#transaction === 'unknown' || ((this.#transactionBound || this.#transactionId !== undefined) && this.#transaction !== 'active')) {
                throw createError('INVALID_OPERATION', 'SQL unit has no confirmed active transaction');
            }
            try {
                const result = await this.physical.execute(context, statement);
                if (result.transactionState) this.applyTransactionState(result.transactionState, context);
                return result;
            }
            catch (error) {
                if ((error as { [unusableSqlConnection]?: boolean })?.[unusableSqlConnection]) this.#transaction = 'unknown';
                else {
                    const state = (error as { [settledSqlTransaction]?: 'idle' | 'active' })?.[settledSqlTransaction];
                    if (state) this.applyTransactionState(state, context);
                }
                throw error;
            }
        });
    }

    begin(context: ExecutionContext): Promise<void> {
        try { this.assertContext(context); }
        catch (error) { return Promise.reject(error); }
        if (this.#transactionBound) return Promise.reject(createError('INVALID_OPERATION', 'SQL unit already has a transaction'));
        const promise = this.enqueue(context, async () => {
            if (this.#transaction !== 'idle') throw createError('INVALID_OPERATION', 'SQL transaction is already active');
            this.#transactionContext = context;
            this.#transaction = 'unknown';
            try { await this.physical.begin(context); }
            catch (error) {
                const outcome = (error as MonSQLizeError)?.context?.outcome;
                if (outcome === 'not-started' || outcome === 'rolled-back') this.#transaction = 'idle';
                throw error;
            }
            this.#transaction = 'active';
        });
        this.#transactionBound = true;
        this.#transactionId = context.transactionId;
        return promise;
    }

    commit(context: ExecutionContext): Promise<void> {
        return this.terminate('commit', context, async () => {
            if (this.#transaction !== 'active') throw createError('INVALID_OPERATION', 'SQL transaction is not active');
            this.#transaction = 'unknown';
            try { await this.physical.commit(context); }
            catch (error) {
                const outcome = (error as MonSQLizeError)?.context?.outcome;
                if (outcome === 'committed' || outcome === 'rolled-back') this.#transaction = 'idle';
                else if (outcome === 'partial' || outcome === 'not-started') this.#transaction = 'active';
                throw error;
            }
            this.#transaction = 'idle';
        });
    }

    rollback(context: ExecutionContext): Promise<void> {
        return this.terminate('rollback', context, () => this.rollbackPhysical(context));
    }

    release(): Promise<void> {
        if (this.#closing) return this.#closing;
        this.#closing = this.#tail.then(async () => {
            let reusable = this.#transaction !== 'unknown';
            try {
                if (this.#transaction === 'active' && this.#transactionContext) {
                    await this.rollbackPhysical(this.#transactionContext);
                    reusable = true;
                }
            } finally { this.returned(reusable && this.#transaction === 'idle'); }
        });
        return this.#closing;
    }

    private async rollbackPhysical(context: ExecutionContext): Promise<void> {
        if (this.#transaction === 'idle') return;
        // A successful ROLLBACK is actual recovery evidence even after an uncertain BEGIN or COMMIT.
        await this.physical.rollback(context);
        this.#transaction = 'idle';
    }

    private assertContext(context: ExecutionContext): void {
        this.assertScope(context);
        if (context.leaseId !== this.#leaseId || context.scopeGeneration !== this.#scopeGeneration ||
            ((this.#transactionBound || this.#transactionId !== undefined) && context.transactionId !== this.#transactionId)) {
            throw createError('TRANSACTION_SCOPE_MISMATCH', 'SQL operation belongs to another unit or transaction');
        }
    }

    private applyTransactionState(state: 'idle' | 'active' | 'unknown', context: ExecutionContext): void {
        this.#transaction = state;
        if (state === 'active' && !this.#transactionBound) {
            this.#transactionBound = true;
            this.#transactionId = context.transactionId;
            this.#transactionContext = context;
        }
    }

    private enqueue<T>(context: ExecutionContext, action: () => Promise<T>, cleanup = false): Promise<T> {
        try { this.assertContext(context); }
        catch (error) { return Promise.reject(error); }
        if (this.#closing || this.#terminal) return Promise.reject(createError('CONNECTION_CLOSED', 'SQL unit is settling'));
        const unavailable = cleanup ? undefined : admissionError(context);
        if (unavailable) return Promise.reject(unavailable);
        return new Promise<T>((resolve, reject) => {
            let state: 'queued' | 'running' | 'settled' = 'queued';
            let timer: ReturnType<typeof setTimeout> | undefined;
            let stopObserving = () => {};
            const dispose = () => { if (timer) clearTimeout(timer); stopObserving(); };
            const cancelQueued = (error: unknown) => {
                if (state !== 'queued') return;
                state = 'settled';
                dispose();
                reject(error);
            };
            const operation = this.#tail.then(async () => {
                if (state === 'settled') return;
                try {
                    this.assertContext(context);
                    const expired = cleanup ? undefined : admissionError(context);
                    if (expired) throw expired;
                    state = 'running';
                    dispose();
                    resolve(await action());
                } catch (error) { reject(error); }
                finally { state = 'settled'; dispose(); }
            });
            this.#tail = operation.catch(() => {});
            if (!cleanup) {
                stopObserving = observeCancellation(context.signal,
                    () => cancelQueued(createError('OPERATION_CANCELLED', 'Queued SQL operation was cancelled')));
                if (context.deadlineMs !== undefined) {
                    timer = setTimeout(() => cancelQueued(createError('QUERY_TIMEOUT', 'Queued SQL operation deadline expired')),
                        Math.max(1, context.deadlineMs - Date.now()));
                }
            }
        });
    }

    private terminate(kind: 'commit' | 'rollback', context: ExecutionContext, action: () => Promise<void>): Promise<void> {
        try { this.assertContext(context); }
        catch (error) { return Promise.reject(error); }
        if (this.#terminal) {
            return this.#terminal.kind === kind ? this.#terminal.promise
                : Promise.reject(createError('INVALID_OPERATION', 'SQL transaction already has a terminal operation'));
        }
        const promise = this.enqueue(context, action, kind === 'rollback');
        this.#terminal = { kind, promise };
        return promise;
    }
}
