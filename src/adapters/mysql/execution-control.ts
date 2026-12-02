import { AsyncLocalStorage } from 'node:async_hooks';
import { createError } from '../../core/errors';
import { observeSqlCancellation } from '../../core/runtime/cancellation';
import { unusableSqlConnection, type SqlExecutionContext } from '../../core/runtime/sql-port';
import type {MySQLBusinessDispatch, MySQLControlFailureFacts} from '../../types/internal/mysql-operation';

/** Admission has no published SourceBinding yet. Deadline control does not
 * require, create, or authenticate a source or transaction capability. */
export type MySQLControlContext = Pick<SqlExecutionContext, 'signal' | 'deadlineMs' | 'operationId' | 'transactionId' | 'commitDeadlineMs'>;

/** A mirrored signal must retain an already-cancelled input even on the
 * polling compatibility path, before any queued native work can start. */
export function relayMySQLCancellation(signal:AbortSignal|undefined,controller:AbortController):()=>void {
    const stop=observeSqlCancellation(signal,()=>controller.abort());
    if(signal?.aborted)controller.abort();
    return stop;
}

interface Frame {
    readonly context: MySQLControlContext;
    readonly phase: 'validate' | 'execute' | 'commit';
    readonly parent?: Frame;
    readonly deadline?: number;
    readonly business?: MySQLBusinessDispatch;
    businessStarted?: boolean;
    commitStarted?: boolean;
    dispatched: number;
    closed: boolean;
    failure?: Error;
    terminal?: 'committed' | 'rolled-back';
    stop?: (code: 'OPERATION_CANCELLED' | 'QUERY_TIMEOUT') => void;
    invalidate?: (cause: Error) => void;
}
const failures = new WeakMap<Error, MySQLControlFailureFacts & {readonly controller: MySQLExecutionControl; readonly context: MySQLControlContext}>();
function deadline(frame: Frame): number {
    return Math.min(frame.deadline ?? Infinity, frame.commitStarted ? Infinity : frame.context.commitDeadlineMs ?? Infinity);
}
export function isMySQLControlFailure(error: unknown): error is Error {
    return error instanceof Error && failures.has(error);
}

/** One real lease owns one control domain. ALS carries context, never authority. */
export class MySQLExecutionControl {
    readonly #frames = new AsyncLocalStorage<Frame>();
    readonly #active = new Set<Frame>();
    constructor(private readonly isolate: () => void) {}

    failure(error: unknown, context: MySQLControlContext): MySQLControlFailureFacts | undefined {
        const proof = error instanceof Error ? failures.get(error) : undefined;
        return proof?.controller === this && proof.context === context
            ? Object.freeze({code: proof.code, outcome: proof.outcome, terminal: proof.terminal, unusable: proof.unusable}) : undefined;
    }
    check(): void {
        const frame = this.#frames.getStore();
        if (!frame) throw createError('INVALID_OPERATION', 'MySQL control has no active execution scope');
        this.#assert(frame);
    }
    invalidateNativeProfile(cause: Error): void {
        this.isolate();
        for (const frame of [...this.#active]) frame.invalidate?.(cause);
    }

    #assert(frame: Frame): void {
        if (frame.parent) this.#assert(frame.parent);
        if (frame.failure) throw frame.failure;
        if (frame.closed) throw createError('INVALID_OPERATION', 'MySQL execution scope has already settled');
        if (frame.context.signal?.aborted) frame.stop?.('OPERATION_CANCELLED');
        else if (deadline(frame) <= Date.now()) frame.stop?.('QUERY_TIMEOUT');
        if (frame.failure) throw frame.failure;
    }

    /** Includes queue time and every helper query without renewing an absolute deadline. */
    run<T>(context: MySQLControlContext, action: () => Promise<T>, phase: 'validate' | 'execute' | 'commit' = 'execute', business?: MySQLBusinessDispatch): Promise<T> {
        const parent = this.#frames.getStore();
        if (parent) { try { this.#assert(parent); } catch (error) { return Promise.reject(error); } }
        const deadlines = [context.deadlineMs, parent?.deadline].filter((value): value is number => value !== undefined);
        const frame: Frame = { context, phase, parent, business: business && Object.freeze({...business}), deadline: deadlines.length ? Math.min(...deadlines) : undefined, dispatched: 0, closed: false };
        return this.#frames.run(frame, () => new Promise<T>((resolve, reject) => {
            this.#active.add(frame);
            let settled = false;
            let timer: ReturnType<typeof setTimeout> | undefined;
            let stopObserving = () => {};
            const finish = (error: unknown, value?: T) => {
                if (settled) return;
                settled = true; frame.closed = true; this.#active.delete(frame); clearTimeout(timer); stopObserving();
                if (error !== undefined) reject(error); else resolve(value as T);
            };
            const stop = (code: 'OPERATION_CANCELLED' | 'QUERY_TIMEOUT') => {
                if (settled) return;
                const started = context.commitDeadlineMs === undefined ? frame.dispatched > 0 : frame.commitStarted === true;
                const error = createError(code, code === 'QUERY_TIMEOUT' ? 'MySQL execution deadline expired' : 'MySQL execution was cancelled');
                error.context = { backend: 'mysql', phase: frame.terminal ? 'post' : phase,
                    outcome: frame.terminal ?? (started ? 'unknown' : 'not-started'), operationId: context.operationId,
                    ...(context.transactionId === undefined ? {} : { transactionId: context.transactionId }) };
                failures.set(error, {code, controller: this, context, terminal: frame.terminal, unusable: started, outcome: frame.terminal ?? (started ? 'unknown' : 'not-started')}); frame.failure = error;
                if (started) { Object.defineProperty(error, unusableSqlConnection, { value: true }); this.isolate(); }
                finish(error);
            };
            const tick = () => {
                const remaining = deadline(frame) - Date.now();
                if (!Number.isFinite(remaining) || settled) return;
                if (remaining <= 0) stop('QUERY_TIMEOUT');
                else timer = setTimeout(tick, Math.min(remaining, 2147483647));
            };
            frame.stop = stop;
            frame.invalidate = cause => {
                if (settled) return;
                const code = phase === 'validate' ? 'CONNECTION_FAILED' : 'DATABASE_ERROR';
                const error = createError(code, 'MySQL native resource profile changed during its lease', {reason: 'NATIVE_SESSION_UNCLEAN'}, cause);
                const outcome = frame.terminal ?? (frame.dispatched > 0 ? 'unknown' : 'not-started');
                error.context = {backend: 'mysql', phase: frame.terminal ? 'post' : phase, outcome, operationId: context.operationId,
                    ...(context.transactionId === undefined ? {} : {transactionId: context.transactionId})};
                frame.failure = error; failures.set(error, {code, controller: this, context, terminal: frame.terminal, unusable: true, outcome});
                Object.defineProperty(error, unusableSqlConnection, {value: true}); finish(error);
            };
            stopObserving = observeSqlCancellation(context.signal, () => stop('OPERATION_CANCELLED'));
            if (context.signal?.aborted) stop('OPERATION_CANCELLED');
            tick();
            if (settled) { stopObserving(); return; }
            // Observe both late success and rejection; neither can alter the delivered error.
            void Promise.resolve().then(() => { this.#assert(frame); return action(); }).then(value => {
                this.#assert(frame); finish(undefined, value);
            }, error => {
                const child = error instanceof Error ? failures.get(error) : undefined;
                if (child && !settled) {
                    // A helper's zero-dispatch cancellation does not erase work
                    // already dispatched by its parent operation.
                    const wrapped = createError(child.code, 'MySQL nested execution control failed', undefined, error);
                    wrapped.context = { backend: 'mysql', phase: frame.terminal ? 'post' : phase,
                        outcome: frame.terminal ?? (frame.dispatched > 0 ? 'unknown' : 'not-started'), operationId: context.operationId,
                        ...(context.transactionId === undefined ? {} : { transactionId: context.transactionId }) };
                    failures.set(wrapped, {code: child.code, controller: this, context, terminal: frame.terminal, unusable: frame.dispatched > 0, outcome: frame.terminal ?? (frame.dispatched > 0 ? 'unknown' : 'not-started')}); frame.failure = wrapped;
                    if (frame.dispatched > 0) { Object.defineProperty(wrapped, unusableSqlConnection, { value: true }); this.isolate(); }
                    finish(wrapped);
                } else if (frame.terminal && !settled) {
                    const wrapped = createError('DATABASE_ERROR', 'MySQL failed after confirmed transaction settlement', undefined, error instanceof Error ? error : undefined);
                    wrapped.context = { backend: 'mysql', phase: 'post', outcome: frame.terminal, operationId: context.operationId,
                        ...(context.transactionId === undefined ? {} : { transactionId: context.transactionId }) };
                    failures.set(wrapped, {code: 'DATABASE_ERROR', controller: this, context, terminal: frame.terminal, unusable: true, outcome: frame.terminal}); Object.defineProperty(wrapped, unusableSqlConnection, { value: true }); this.isolate(); finish(wrapped);
                } else finish(error);
            }).catch(error => finish(error));
        }));
    }

    /** Re-enter the captured caller scope when an actual lease queue dispatches. */
    runCleanup<T>(context: MySQLControlContext, action: () => Promise<T>): Promise<T> {
        // Cleanup owns its explicit allowance rather than inheriting a failed
        // business or startup frame. This grants no SQL/source authority.
        return this.#frames.exit(() => this.run(context, action, 'validate'));
    }

    /** Re-enter the captured caller scope when an actual lease queue dispatches. */
    bind<T>(action: () => Promise<T>): () => Promise<T> {
        const frame = this.#frames.getStore();
        return () => frame ? this.#frames.run(frame, () => { this.#assert(frame); return action(); }) : action();
    }

    /** mysql2 enqueues PREPARE and EXECUTE together; each native start needs its own check. */
    captureCommand(text?: string): { check(): void; start(kind: string): void; run<T>(action: () => T): T } {
        const frame = this.#frames.getStore();
        return { check: () => { if (frame) this.#assert(frame); },
            start: kind => {
                if (frame) this.#assert(frame);
                if (frame?.phase === 'commit' && text === 'COMMIT' && kind === 'Query') frame.commitStarted = true;
                for (let scope = frame; scope; scope = scope.parent) {
                    if (scope.business?.kind === kind && (scope.business.text === undefined || scope.business.text === text) && !scope.businessStarted) { scope.businessStarted = true; scope.business.started(); }
                }
            },
            run: action => frame ? this.#frames.run(frame, action) : action() };
    }

    dispatch<T>(sql: string, action: () => Promise<T>): Promise<T> {
        const frame = this.#frames.getStore();
        if (!frame) return action();
        this.#assert(frame);
        for (let current: Frame | undefined = frame; current; current = current.parent) current.dispatched++;
        return action();
    }

    /** Record a genuine OK synchronously, before Promise jobs or host listeners can abort. */
    settle(sql: string, result: readonly unknown[]): void {
        const frame = this.#frames.getStore();
        const header = result[0] as { serverStatus?: unknown } | undefined;
        const status = header?.serverStatus;
        const terminal = sql === 'COMMIT' ? 'committed' : sql === 'ROLLBACK' ? 'rolled-back' : undefined;
        if (terminal && typeof status === 'number' && (status & 2) !== 0 && (status & 1) === 0) {
            for (let current = frame; current; current = current.parent) {
                if (!current.closed && !current.failure) current.terminal = terminal;
            }
        }
    }
}
