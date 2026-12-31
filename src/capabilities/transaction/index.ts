/**
 * Transaction / cache-lock capability.
 *
 * Description:
 * - Responsible for transaction lifecycle, retry strategy, and cache-lock coordination.
 * - Public and shared types are managed by `types/transaction.d.ts`; only runtime implementation and internal state types are kept here.
 */

import type { CacheLockManager } from './cache-lock-manager';
import { coordinateInvalidation } from '../../core/cache-coordination';
import { randomBytes } from 'node:crypto';
import type { MongoClient, ClientSession } from 'mongodb';
import type { CacheLike } from '../cache';
import {
    clearCacheInvalidationBarrier,
} from '../../core/cache-invalidation-barrier';
import { createError, ErrorCodes } from '../../core/errors';
import type { LoggerLike } from '../../core/logger';
import type { CacheInvalidationIntent } from '../../types/internal/query';
import type {
    MongoSession,
    TransactionInfo,
    TransactionOptions,
    TransactionStats,
} from '../../../types/transaction';

export { CacheLockManager } from './cache-lock-manager';

export type {
    MongoSession,
    TransactionInfo,
    TransactionOptions,
    TransactionStats,
} from '../../../types/transaction';

export function managedTransaction(options: unknown): Transaction | undefined {
    const session = (options as { session?: { __monSQLizeTransaction?: Transaction } })?.session;
    const transaction = session?.__monSQLizeTransaction;
    return typeof transaction?.runOperation === 'function' ? transaction : undefined;
}

export function assertManagedTransactionWriteAllowed(options: unknown, cause?: unknown): void {
    managedTransaction(options)?.assertAcceptingWrites(cause);
}

export function hasActiveTransaction(options: { session?: unknown }): boolean {
    return (options.session as MongoSession | undefined)?.inTransaction?.() === true;
}

export function assertActiveTransaction(options: { session?: unknown }): void {
    if (!hasActiveTransaction(options)) {
        throw createError(ErrorCodes.INVALID_OPERATION, 'The session transaction has ended.');
    }
}

export function runManagedOperation<T>(options: unknown, operation: () => Promise<T>): Promise<T> {
    const transaction = managedTransaction(options);
    return transaction ? transaction.runOperation(operation) : operation();
}

function toPublicTransactionStatus(state: Transaction['state']): TransactionInfo['status'] {
    return state === 'active' ? 'started' : state;
}

/**
 * Represents a single database transaction lifecycle (pending → active → committed/aborted).
 * @since v1.3.0
 */
export class Transaction {
    private commitPromise: Promise<void> | null = null;
    private abortPromise: Promise<void> | null = null;
    private endPromise: Promise<void> | null = null;
    private commitOutcomeUnknown = false;
    readonly id = `tx_${randomBytes(8).toString('hex')}`;
    state: 'pending' | 'active' | 'committed' | 'aborted' = 'pending';
    private acceptingWrites = false;
    stopped = false;
    private timedOut = false;
    private pendingOperations = 0;
    private drained?: () => void;
    private stopping?: AbortController;
    private readonly cursors = new Set<() => Promise<void>>();
    private startedAt: number | null = null;
    private timeoutTimer: NodeJS.Timeout | null = null;
    readonly pendingInvalidations = new Set<string>();
    private readonly pendingInvalidationIntents = new Map<string, CacheInvalidationIntent>();
    private recordedWriteOperationCount = 0;
    private recordedInvalidationCount = 0;

    constructor(
        readonly session: MongoSession,
        private readonly options: {
            cache?: CacheLike | null;
            logger?: LoggerLike | null;
            lockManager?: CacheLockManager | null;
        timeout?: number;
        transactionOptions?: Record<string, unknown>;
    } = {},
    ) {
        (this.session as MongoSession & { __monSQLizeTransaction?: Transaction; }).__monSQLizeTransaction = this;
    }

    /**
     * Start the transaction.
     * @since v1.4.0
     */
    async start(): Promise<void> {
        if (this.stopped) throw createError(ErrorCodes.INVALID_OPERATION, 'Transaction is already ending.');
        if (this.state !== 'pending') {
            throw createError(ErrorCodes.INVALID_OPERATION, `Cannot start transaction in state: ${this.state}`);
        }
        this.session.startTransaction(this.options.transactionOptions);
        this.state = 'active';
        this.acceptingWrites = true;
        this.startedAt = Date.now();
        const timeout = this.options.timeout ?? 30000;
        if (timeout > 0) {
            this.timeoutTimer = setTimeout(() => {
                this.timedOut = true;
                void this.end().catch((error: unknown) => {
                    try { this.options.logger?.warn?.('[Transaction] auto-abort failed.', error); } catch { /* Cleanup has settled. */ }
                });
            }, timeout);
            this.timeoutTimer.unref?.();
        }
    }

    /**
     * Commit the transaction.
     * @since v1.4.0
     */
    async commit(): Promise<void> {
        if (this.commitPromise) return this.commitPromise;
        const timeout = this.timeoutError();
        if (timeout) {
            await this.abort();
            throw timeout;
        }
        if (this.stopped || this.endPromise || this.abortPromise) {
            throw createError(ErrorCodes.INVALID_OPERATION, 'Transaction is already ending.');
        }
        if (this.state !== 'active') {
            throw createError(ErrorCodes.INVALID_OPERATION, `Cannot commit transaction in state: ${this.state}`);
        }
        if (this.pendingOperations) {
            throw createError(ErrorCodes.INVALID_OPERATION, 'Transaction has operations in progress.');
        }
        this.acceptingWrites = false;
        this.clearTimeout();
        this.stopping?.abort();
        const committing = Promise.resolve().then(() => this.commitOnce());
        this.commitPromise = committing;
        try { await committing; }
        finally { if (this.commitPromise === committing) this.commitPromise = null; }
    }

    private async commitOnce(): Promise<void> {
        if (this.cursors.size) await this.closeCursors();
        if (typeof (this.session as unknown as Record<string, unknown>).commitTransaction === 'function') {
            try {
                await commitTransactionWithRetry(this.session, this.options.logger);
                this.commitOutcomeUnknown = false;
            } catch (error) {
                this.commitOutcomeUnknown = isUnknownTransactionCommitResult(error);
                if (this.commitOutcomeUnknown) {
                    await this.flushPendingInvalidations().catch(cacheError => {
                        this.options.logger?.warn?.('[Transaction] uncertain commit cache invalidation failed.', cacheError);
                    });
                }
                throw error;
            }
        }
        this.state = 'committed';
        try {
            try {
                await this.flushPendingInvalidations();
            } catch (error) {
                this.options.logger?.warn?.('[Transaction] post-commit cache invalidation failed.', error);
            }
        } finally {
            await this.clearPendingInvalidationBarriers().catch((error) => {
                this.options.logger?.warn?.('[Transaction] failed to clear cache invalidation barrier.', error);
            });
            this.options.lockManager?.releaseLocks(this.id);
            this.pendingInvalidations.clear();
            this.pendingInvalidationIntents.clear();
        }
    }

    /**
     * Roll back the transaction.
     * @since v1.4.0
     */
    async abort(): Promise<void> {
        this.stopAccepting();
        if (this.commitPromise) await this.commitPromise.catch(() => undefined);
        if (this.commitOutcomeUnknown) return;
        return this.abortPromise ??= Promise.resolve().then(() => this.abortOnce());
    }

    private async abortOnce(): Promise<void> {
        if (this.state !== 'pending' && this.state !== 'active') {
            return;
        }
        try {
            if (this.pendingOperations) await new Promise<void>(resolve => { this.drained = resolve; });
            if (this.cursors.size) await this.closeCursors();
            if (this.state === 'active') {
                if (typeof (this.session as unknown as Record<string, unknown>).abortTransaction === 'function') {
                    await this.session.abortTransaction();
                }
            }
        } catch (error) {
            this.options.logger?.warn?.('[Transaction] abortTransaction failed.', error);
        } finally {
            this.state = 'aborted';
            this.options.lockManager?.releaseLocks(this.id);
            this.pendingInvalidations.clear();
            this.pendingInvalidationIntents.clear();
        }
    }

    /**
     * End the transaction session.
     * @since v1.4.0
     */
    async end(): Promise<void> {
        this.stopAccepting();
        return this.endPromise ??= Promise.resolve().then(() => this.endOnce());
    }

    private async endOnce(): Promise<void> {
        try {
            await this.abort();
        } finally {
            this.options.lockManager?.releaseLocks(this.id);
            await this.session.endSession();
        }
    }

    stopAccepting(): void {
        this.stopped = true;
        this.acceptingWrites = false;
        this.clearTimeout();
        this.stopping?.abort();
    }

    get stopSignal(): AbortSignal {
        this.assertAcceptingWrites();
        return (this.stopping ??= new AbortController()).signal;
    }

    timeoutError(cause?: unknown): Error | undefined {
        const timeout = this.options.timeout ?? 30000;
        if (this.timedOut || (this.acceptingWrites && timeout > 0 && this.getDuration() >= timeout)) {
            this.timedOut = true;
            return createError(ErrorCodes.OPERATION_TIMEOUT, 'Transaction work exceeded its timeout before commit.', undefined, cause as Error);
        }
    }

    assertAcceptingWrites(cause?: unknown): void {
        const timeout = this.timeoutError(cause);
        if (timeout) throw timeout;
        if (!this.acceptingWrites || this.session.inTransaction?.() === false) {
            throw createError(ErrorCodes.INVALID_OPERATION, `Managed transaction ${this.id} is no longer accepting writes or reads.`, undefined, cause as Error);
        }
    }

    async runOperation<T>(operation: () => Promise<T>): Promise<T> {
        this.assertAcceptingWrites();
        this.pendingOperations++;
        try {
            return await operation();
        } catch (error) {
            throw this.timeoutError(error) ?? error;
        } finally {
            if (--this.pendingOperations === 0) this.drained?.();
        }
    }

    trackCursor(close: () => Promise<void>): () => void {
        this.cursors.add(close);
        return () => { this.cursors.delete(close); };
    }

    private async closeCursors(): Promise<void> {
        for (const close of [...this.cursors]) {
            try { await close(); }
            catch { /* A failed cursor close must leave the remaining cleanup and transaction outcome intact. */ }
        }
    }

    /**
     * Record a cache invalidation intent.
     * @since v1.4.0
     */
    async recordInvalidation(pattern: string): Promise<void> {
        await this.recordCacheInvalidation({ type: 'pattern', value: pattern });
    }

    async recordCacheInvalidation(intent: CacheInvalidationIntent): Promise<void> {
        if (!intent.value) {
            return;
        }
        const id = `${intent.type}:${intent.value}`;
        if (!this.pendingInvalidationIntents.has(id)) {
            this.recordedInvalidationCount += 1;
        }
        this.pendingInvalidationIntents.set(id, intent);
        this.pendingInvalidations.add(intent.value);
        this.options.lockManager?.addLock(intent.value, this.id);
    }

    recordWriteOperation(): void {
        this.recordedWriteOperationCount += 1;
    }

    private async flushPendingInvalidations(): Promise<void> {
        if (!this.options.cache) {
            return;
        }
        const cacheWithDelete = this.options.cache as CacheLike & { delete?: (key: string) => unknown | Promise<unknown> };
        await coordinateInvalidation(this.options.cache, [...this.pendingInvalidationIntents.values()], async () => {
            for (const intent of this.pendingInvalidationIntents.values()) {
                if (intent.type === 'pattern') {
                    await cacheWithDelete.delPattern?.(intent.value);
                } else if (typeof cacheWithDelete.del === 'function') {
                    await cacheWithDelete.del(intent.value);
                } else if (typeof cacheWithDelete.delete === 'function') {
                    await cacheWithDelete.delete(intent.value);
                }
            }
        });
    }

    private async clearPendingInvalidationBarriers(): Promise<void> {
        if (!this.options.cache || this.pendingInvalidationIntents.size === 0) {
            return;
        }
        const patterns = [...this.pendingInvalidationIntents.values()]
            .filter((intent) => intent.type === 'pattern')
            .map((intent) => intent.value);
        if (patterns.length > 0) {
            await clearCacheInvalidationBarrier(this.options.cache, patterns);
        }
    }

    /**
     * Get the transaction duration.
     * @since v1.4.0
     */
    getDuration(): number {
        if (!this.startedAt) {
            return 0;
        }
        return Date.now() - this.startedAt;
    }

    /**
     * Get transaction info.
     * @since v1.4.0
     */
    getInfo(): TransactionInfo {
        return {
            id: this.id,
            status: toPublicTransactionStatus(this.state),
            duration: this.getDuration(),
            sessionId: stringifySessionId(this.session.id),
        };
    }

    /**
     * Get v1-compatible transaction statistics for this transaction instance.
     * @since v1.4.0
     */
    getStats(): {
        id: string;
        state: Transaction['state'];
        duration: number;
        hasWriteOperation: boolean;
        operationCount: number;
        lockedKeysCount: number;
    } {
        return {
            id: this.id,
            state: this.state,
            duration: this.getDuration(),
            hasWriteOperation: this.hasWriteOperation(),
            operationCount: this.recordedWriteOperationCount || this.recordedInvalidationCount,
            lockedKeysCount: this.recordedInvalidationCount,
        };
    }

    hasWriteOperation(): boolean {
        return this.recordedWriteOperationCount > 0 || this.recordedInvalidationCount > 0;
    }

    private clearTimeout(): void {
        if (this.timeoutTimer) {
            clearTimeout(this.timeoutTimer);
            this.timeoutTimer = null;
        }
    }
}

/**
 * Coordinates transaction creation, commit, abort, and retry logic.
 * @since v1.3.0
 */
export class TransactionManager {
    private readonly logger: LoggerLike | null;
    private readonly cache: CacheLike | null;
    private readonly lockManager: CacheLockManager | null;
    private readonly defaultOptions: Required<Pick<TransactionOptions, 'maxDuration' | 'enableRetry' | 'maxRetries' | 'retryDelay' | 'retryBackoff'>>;
    private readonly defaultReadConcern: TransactionOptions['readConcern'] | undefined;
    private readonly defaultWriteConcern: TransactionOptions['writeConcern'] | undefined;
    private readonly defaultReadPreference: TransactionOptions['readPreference'] | undefined;
    private readonly maxStatsSamples: number;
    private cleanupGeneration = 0;
    readonly activeTransactions = new Map<string, Transaction>();
    private readonly durations: number[] = [];
    private readonly stats = {
        totalTransactions: 0,
        successfulTransactions: 0,
        failedTransactions: 0,
        readOnlyTransactions: 0,
        writeTransactions: 0,
    };

    constructor(options: {
        client: MongoClient;
        cache?: CacheLike | null;
        logger?: LoggerLike | null;
        lockManager?: CacheLockManager | null;
        maxDuration?: number;
        enableRetry?: boolean;
        maxRetries?: number;
        retryDelay?: number;
        retryBackoff?: number;
        defaultReadConcern?: TransactionOptions['readConcern'];
        defaultWriteConcern?: TransactionOptions['writeConcern'];
        defaultReadPreference?: TransactionOptions['readPreference'];
        maxStatsSamples?: number;
    });
    constructor(
        client: MongoClient,
        cache?: CacheLike | null,
        options?: {
            logger?: LoggerLike | null;
            lockManager?: CacheLockManager | null;
            maxDuration?: number;
            enableRetry?: boolean;
            maxRetries?: number;
            retryDelay?: number;
            retryBackoff?: number;
            defaultReadConcern?: TransactionOptions['readConcern'];
            defaultWriteConcern?: TransactionOptions['writeConcern'];
            defaultReadPreference?: TransactionOptions['readPreference'];
            maxStatsSamples?: number;
        },
    );
    constructor(
        input: {
            client: MongoClient;
            cache?: CacheLike | null;
            logger?: LoggerLike | null;
            lockManager?: CacheLockManager | null;
            maxDuration?: number;
            enableRetry?: boolean;
            maxRetries?: number;
            retryDelay?: number;
            retryBackoff?: number;
        } | MongoClient,
        legacyCache?: CacheLike | null,
        legacyOptions: {
            logger?: LoggerLike | null;
            lockManager?: CacheLockManager | null;
            maxDuration?: number;
            enableRetry?: boolean;
            maxRetries?: number;
            retryDelay?: number;
            retryBackoff?: number;
            defaultReadConcern?: TransactionOptions['readConcern'];
            defaultWriteConcern?: TransactionOptions['writeConcern'];
            defaultReadPreference?: TransactionOptions['readPreference'];
            maxStatsSamples?: number;
        } = {},
    ) {
        const options = ('client' in (input as object))
            ? input as unknown as { client: MongoClient; cache?: unknown; logger?: unknown; lockManager?: unknown; maxDuration?: number; enableRetry?: boolean; maxRetries?: number; retryDelay?: number; retryBackoff?: number; defaultReadConcern?: TransactionOptions['readConcern']; defaultWriteConcern?: TransactionOptions['writeConcern']; defaultReadPreference?: TransactionOptions['readPreference']; maxStatsSamples?: number }
            : {
                client: input as MongoClient,
                cache: legacyCache,
                ...legacyOptions,
            } as { client: MongoClient; cache?: unknown; logger?: unknown; lockManager?: unknown; maxDuration?: number; enableRetry?: boolean; maxRetries?: number; retryDelay?: number; retryBackoff?: number; defaultReadConcern?: TransactionOptions['readConcern']; defaultWriteConcern?: TransactionOptions['writeConcern']; defaultReadPreference?: TransactionOptions['readPreference']; maxStatsSamples?: number };
        this.client = options.client;
        this.cache = (options.cache ?? null) as CacheLike | null;
        this.logger = options.logger ?? null;
        this.lockManager = (options.lockManager ?? null) as CacheLockManager | null;
        this.defaultReadConcern = options.defaultReadConcern;
        this.defaultWriteConcern = options.defaultWriteConcern;
        this.defaultReadPreference = options.defaultReadPreference;
        this.maxStatsSamples = options.maxStatsSamples ?? 1000;
        this.defaultOptions = {
            maxDuration: options.maxDuration ?? 30000,
            enableRetry: options.enableRetry ?? true,
            maxRetries: options.maxRetries ?? 3,
            retryDelay: options.retryDelay ?? 100,
            retryBackoff: options.retryBackoff ?? 2,
        };
    }

    private readonly client: MongoClient;

    /**
     * Create a manual transaction session.
     * @since v1.4.0
     */
    async startSession(options: TransactionOptions = {}): Promise<Transaction> {
        const session = this.client.startSession({
            causalConsistency: options.causalConsistency !== false,
        }) as ClientSession as unknown as MongoSession;
        const transactionOptions = {
            readConcern: options.readConcern ?? this.defaultReadConcern,
            writeConcern: options.writeConcern ?? this.defaultWriteConcern,
            readPreference: options.readPreference ?? this.defaultReadPreference,
        };
        const transaction = new Transaction(session, {
            cache: this.cache,
            logger: this.logger,
            lockManager: options.enableCacheLock === false ? null : this.lockManager,
            timeout: options.timeout ?? options.maxDuration ?? this.defaultOptions.maxDuration,
            transactionOptions: compactUndefined(transactionOptions),
        });
        const originalEnd = transaction.end.bind(transaction);
        transaction.end = async () => {
            try { await originalEnd(); }
            finally { this.activeTransactions.delete(transaction.id); }
        };
        this.activeTransactions.set(transaction.id, transaction);
        return transaction;
    }

    /**
     * Automatically manage the transaction lifecycle.
     * @since v1.4.0
     */
    async withTransaction<T>(callback: (transaction: Transaction) => Promise<T>, options: TransactionOptions = {}): Promise<T> {
        const maxRetries = options.maxRetries ?? this.defaultOptions.maxRetries;
        const retryDelay = options.retryDelay ?? this.defaultOptions.retryDelay;
        const retryBackoff = options.retryBackoff ?? this.defaultOptions.retryBackoff;
        const enableRetry = options.enableRetry ?? this.defaultOptions.enableRetry;

        let lastError: unknown;
        const generation = this.cleanupGeneration;
        for (let attempt = 0; attempt <= maxRetries && generation === this.cleanupGeneration; attempt += 1) {
            const transaction = await this.startSession(options);
            const startedAt = Date.now();
            let failed = false;
            try {
                await transaction.start();
                const result = await callback(transaction);
                await transaction.commit();
                this.recordStats(transaction, Date.now() - startedAt, true);
                return result;
            } catch (error) {
                failed = true;
                error = transaction.timeoutError(error) ?? error;
                lastError = error;
                if (transaction.state === 'committed') {
                    throw error;
                }
                const stopped = transaction.stopped;
                await transaction.abort();
                this.recordStats(transaction, Date.now() - startedAt, false);
                if (stopped || transaction.timeoutError() || !enableRetry || attempt === maxRetries || !isTransientTransactionError(error)) {
                    throw error;
                }
                await sleep(retryDelay * Math.pow(retryBackoff, attempt));
            } finally {
                try { await transaction.end(); }
                catch (error) { if (!failed) throw error; }
            }
        }
        throw lastError instanceof Error ? lastError : new Error('Transaction failed.');
    }

    /**
     * Get all active transactions.
     * @since v1.4.0
     */
    getActiveTransactions(): Transaction[] {
        return [...this.activeTransactions.values()];
    }

    /**
     * Abort all active transactions.
     * @since v1.4.0
     */
    async abortAll(): Promise<void> {
        this.cleanupGeneration++;
        const transactions = this.getActiveTransactions();
        for (const transaction of transactions) transaction.stopAccepting();
        const failures = [];
        for (const transaction of transactions) {
            try { await transaction.end(); }
            catch (error) { failures.push(error); }
        }
        if (failures.length) throw new AggregateError(failures, 'Failed to end transactions.');
    }

    /**
     * Get transaction statistics.
     * @since v1.4.0
     */
    getStats(): TransactionStats {
        const averageDuration = this.durations.length === 0
            ? 0
            : this.durations.reduce((sum, item) => sum + item, 0) / this.durations.length;
        const sortedDurations = [...this.durations].sort((a, b) => a - b);
        const p95Duration = percentile(sortedDurations, 0.95);
        const p99Duration = percentile(sortedDurations, 0.99);
        const totalTransactions = this.stats.totalTransactions;
        return {
            totalTransactions,
            successfulTransactions: this.stats.successfulTransactions,
            failedTransactions: this.stats.failedTransactions,
            readOnlyTransactions: this.stats.readOnlyTransactions,
            writeTransactions: this.stats.writeTransactions,
            activeTransactions: this.activeTransactions.size,
            averageDuration,
            p95Duration,
            p99Duration,
            successRate: totalTransactions > 0
                ? `${((this.stats.successfulTransactions / totalTransactions) * 100).toFixed(2)}%`
                : '0%',
            readOnlyRatio: totalTransactions > 0
                ? `${((this.stats.readOnlyTransactions / totalTransactions) * 100).toFixed(2)}%`
                : '0%',
            sampleCount: this.durations.length,
        };
    }

    private recordStats(transaction: Transaction, duration: number, success: boolean): void {
        this.stats.totalTransactions += 1;
        if (success) {
            this.stats.successfulTransactions += 1;
        } else {
            this.stats.failedTransactions += 1;
        }
        if (transaction.hasWriteOperation()) {
            this.stats.writeTransactions += 1;
        } else {
            this.stats.readOnlyTransactions += 1;
        }
        this.durations.push(duration);
        if (this.durations.length > this.maxStatsSamples) {
            this.durations.shift();
        }
    }
}

function percentile(sortedValues: number[], ratio: number): number {
    if (sortedValues.length === 0) {
        return 0;
    }
    const index = Math.floor(sortedValues.length * ratio);
    return sortedValues[Math.min(index, sortedValues.length - 1)] ?? 0;
}

function compactUndefined<T extends Record<string, unknown>>(value: T): Partial<T> | undefined {
    const entries = Object.entries(value).filter(([, item]) => item !== undefined);
    return entries.length === 0 ? undefined : Object.fromEntries(entries) as Partial<T>;
}

function stringifySessionId(id: unknown): string {
    if (typeof id === 'string') {
        return id;
    }
    if (typeof id === 'object' && id !== null) {
        const candidate = id as { toHexString?: () => string; toString?: () => string; id?: { buffer?: Uint8Array; }; };
        if (typeof candidate.toHexString === 'function') {
            return candidate.toHexString();
        }
        if (candidate.id?.buffer) {
            return Buffer.from(candidate.id.buffer).toString('hex');
        }
        if (typeof candidate.toString === 'function') {
            return candidate.toString();
        }
    }
    return String(id);
}

function transactionErrorChain(error: unknown): Array<Record<string, unknown>> {
    const chain: Array<Record<string, unknown>> = [];
    const seen = new Set<object>();
    let current = error;
    while (current && typeof current === 'object' && chain.length < 8 && !seen.has(current)) {
        seen.add(current);
        const candidate = current as Record<string, unknown>;
        chain.push(candidate);
        current = candidate.cause;
    }
    return chain;
}

function hasTransactionErrorLabel(candidate: Record<string, unknown>, label: string): boolean {
    if (Array.isArray(candidate.errorLabels) && candidate.errorLabels.includes(label)) return true;
    if (typeof candidate.hasErrorLabel === 'function') {
        try {
            return Boolean((candidate.hasErrorLabel as (value: string) => boolean).call(candidate, label));
        } catch { /* fall through to code and cause */ }
    }
    return false;
}

function isUnknownTransactionCommitResult(error: unknown): boolean {
    return transactionErrorChain(error).some((candidate) => hasTransactionErrorLabel(candidate, 'UnknownTransactionCommitResult'));
}

function isTransientTransactionError(error: unknown): boolean {
    if (isUnknownTransactionCommitResult(error)) return false;
    return transactionErrorChain(error).some((candidate) =>
        hasTransactionErrorLabel(candidate, 'TransientTransactionError')
        || candidate.code === 112
        || candidate.code === 117
        || candidate.codeName === 'WriteConflict'
        || candidate.codeName === 'LockTimeout');
}

async function commitTransactionWithRetry(session: MongoSession, logger?: LoggerLike | null): Promise<void> {
    const maxAttempts = 3;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        try {
            await session.commitTransaction();
            return;
        } catch (error) {
            if (!isUnknownTransactionCommitResult(error) || attempt === maxAttempts - 1) {
                throw error;
            }
            logger?.warn?.(`[Transaction] retrying commit after UnknownTransactionCommitResult (attempt ${attempt + 2}/${maxAttempts})`);
            await sleep(100 * (attempt + 1));
        }
    }
}

async function sleep(ms: number): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, ms));
}

