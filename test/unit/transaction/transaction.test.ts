import { setImmediate as nextTurn } from 'node:timers/promises';
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { insertOneDocument } from '../../../src/adapters/mongodb/writes/write-basic';
import { insertBatchDocuments } from '../../../src/adapters/mongodb/writes/write-batch';

const MonSQLize = require('../../../dist/cjs/index.cjs');

it('Keeps a cache pattern locked until every holder releases or expires', ({ mock }) => {
    mock.method(Date, 'now', () => now);
    let now = 1;
    const manager = new MonSQLize.CacheLockManager({ maxDuration: 10 });
    try {
        for (const owner of ['A', 'B']) {
            manager.addLock('items:*', 'A');
            manager.addLock('items:*', 'B');
            manager.releaseLocks(owner);
            manager.releaseLocks(owner);
            assert.equal(manager.getStats().activeLocks, 1);
            assert.equal(manager.isLocked('items:2'), true);
            manager.releaseLocks(owner === 'A' ? 'B' : 'A');
            assert.equal(manager.isLocked('items:2'), false);
        }
        manager.addLock('items:*', 'A');
        manager.addLock('items:*', 'B');
        now = 6;
        manager.addLock('items:*', 'A');
        now = 12;
        assert.equal(manager.getStats().activeLocks, 1);
        manager.releaseLocks('B');
        assert.equal(manager.isLocked('items:2'), true);
        now = 16;
        assert.equal(manager.isLocked('items:2'), false);
        assert.equal(manager.getStats().totalLocks, 7);
    } finally { manager.stop(); }
});

it('Stops every transaction before waiting on cleanup and continues after a session end failure', async () => {
    let finish!: () => void;
    const blocked = new Promise<void>(resolve => { finish = resolve; });
    const first = { ...createFakeSession(), abortTransaction: () => blocked, endSession: async () => { throw new Error('first session end'); } };
    const sessions = [first, createFakeSession(), createFakeSession()];
    const manager = new MonSQLize.TransactionManager({ client: { startSession: () => sessions.shift() } });
    const activeFirst = await manager.startSession();
    const activeSecond = await manager.startSession();
    const pending = await manager.startSession();
    await activeFirst.start();
    await activeSecond.start();
    const closed = assert.rejects(manager.abortAll(), { name: 'AggregateError' });
    await assert.rejects(activeSecond.commit(), { code: 'INVALID_OPERATION' });
    await assert.rejects(pending.start(), { code: 'INVALID_OPERATION' });
    assert.throws(() => activeSecond.assertAcceptingWrites(), { code: 'INVALID_OPERATION' });
    finish();
    await closed;
    assert.equal(activeSecond.state, 'aborted');
    assert.equal(pending.state, 'aborted');
    assert.equal(manager.getStats().activeTransactions, 0);
});

for (const method of ['commit', 'abort', 'end'] as const) {
    it(`Closes registered cursors in order before ${method}, including failed closes`, async () => {
        const events: string[] = [];
        let release!: () => void;
        const blocked = new Promise<void>(resolve => { release = resolve; });
        const cause = new Error('close failed');
        const tx = new MonSQLize.Transaction({
            ...createFakeSession(),
            commitTransaction: async () => { events.push('commit'); },
            abortTransaction: async () => { events.push('abort'); },
            endSession: async () => { events.push('end'); },
        });
        await tx.start();
        tx.trackCursor(async () => {
            events.push('first starts');
            await blocked;
            events.push('first finishes');
        });
        tx.trackCursor(() => {
            events.push('second throws');
            throw cause;
        });
        tx.trackCursor(async () => {
            events.push('third rejects');
            throw cause;
        });
        tx.trackCursor(async () => { events.push('fourth closes'); });
        const finishing = Promise.allSettled([tx[method](), tx[method]()]);
        await nextTurn();
        const whileBlocked = [...events];
        release();
        assert.deepEqual((await finishing).map(result => result.status), ['fulfilled', 'fulfilled']);
        assert.deepEqual(whileBlocked, ['first starts']);
        assert.deepEqual(events, [
            'first starts', 'first finishes', 'second throws', 'third rejects', 'fourth closes',
            method === 'commit' ? 'commit' : 'abort', ...(method === 'end' ? ['end'] : []),
        ]);
        assert.equal(tx.state, method === 'commit' ? 'committed' : 'aborted');
        await tx.end();
    });
}

it('Preserves a commit error after cursor cleanup fails', async () => {
    const primary = new Error('commit failed');
    const tx = new MonSQLize.Transaction({
        ...createFakeSession(),
        commitTransaction: async () => { throw primary; },
    });
    await tx.start();
    tx.trackCursor(async () => { throw new Error('close failed'); });
    await assert.rejects(tx.commit(), error => error === primary);
    await tx.end();
});

it('Serializes commit, abort and end while a commit exceeds the work timeout', async () => {
    let complete!: () => void;
    const committed = new Promise<void>(resolve => { complete = resolve; });
    let commits = 0, aborts = 0, ends = 0;
    const session = {
        ...createFakeSession(),
        commitTransaction: () => { commits++; return committed; },
        abortTransaction: async () => { aborts++; },
        endSession: async () => { ends++; },
    };
    const tx = new MonSQLize.Transaction(session, { timeout: 50 });
    await tx.start();
    const committing = tx.commit();
    const duplicate = tx.commit();
    const aborting = tx.abort();
    const ending = tx.end();
    const endingAgain = tx.end();
    await new Promise(resolve => setTimeout(resolve, 90));
    assert.equal(commits, 1);
    assert.equal(aborts, 0);
    assert.equal(ends, 0);
    complete();
    await Promise.all([committing, duplicate, aborting, ending, endingAgain]);
    assert.equal(tx.state, 'committed');
    assert.equal(aborts, 0);
    assert.equal(ends, 1);
});

it('An expired work deadline prevents dispatching commit', async () => {
    let commits = 0;
    const tx = new MonSQLize.Transaction({ ...createFakeSession(), commitTransaction: async () => { commits++; } }, { timeout: 1 });
    await tx.start();
    // Busy work crosses the deadline before the timeout callback can run.
    const until = Date.now() + 5;
    while (Date.now() < until) { /* controlled work */ }
    await assert.rejects(tx.commit(), { code: 'OPERATION_TIMEOUT' });
    assert.equal(commits, 0);
    assert.equal(tx.state, 'aborted');
    await tx.end();
});

it('An unknown commit result clears stale cache and does not claim rollback', async () => {
    let aborts = 0;
    const error = Object.assign(new Error('unknown commit'), { errorLabels: ['UnknownTransactionCommitResult'] });
    const cache = new MonSQLize.MemoryCache();
    cache.set('unknown:key', 1, 1000);
    const tx = new MonSQLize.Transaction({
        ...createFakeSession(),
        commitTransaction: async () => { throw error; },
        abortTransaction: async () => { aborts++; },
    }, { cache });
    await tx.start();
    await tx.recordCacheInvalidation({ type: 'key', value: 'unknown:key' });
    await assert.rejects(tx.commit(), candidate => candidate === error);
    await tx.abort();
    assert.equal(aborts, 0);
    assert.equal(cache.get('unknown:key'), undefined);
    assert.equal(tx.state, 'active');
    assert.throws(() => tx.assertAcceptingWrites(), { code: 'INVALID_OPERATION' });
    await tx.end();
});

function createFakeSession() {
    let inTransaction = false;
    let startOptions: Record<string, unknown> | undefined;
    return {
        id: { toString: () => 'session-1' },
        inTransaction() {
            return inTransaction;
        },
        getStartOptions() {
            return startOptions;
        },
        startTransaction(options?: Record<string, unknown>) {
            startOptions = options;
            inTransaction = true;
        },
        commitTransaction() {
            inTransaction = false;
            return Promise.resolve();
        },
        abortTransaction() {
            inTransaction = false;
            return Promise.resolve();
        },
        endSession() {
            inTransaction = false;
            return Promise.resolve();
        },
    };
}

function createFakeClient() {
    return {
        startSession() {
            return createFakeSession();
        },
    };
}

describe('P4-A transaction', () => {
    afterEach(() => {
        const cacheLockManager = new MonSQLize.CacheLockManager();
        cacheLockManager.clear();
        cacheLockManager.stop();
    });

    it('supports Transaction lifecycle and cache invalidation records', async () => {
        const cache = new MonSQLize.MemoryCache({ enableStats: true });
        cache.set('users:1', { id: 1 }, 60000);
        const cacheLockManager = new MonSQLize.CacheLockManager();
        const transaction = new MonSQLize.Transaction(createFakeSession(), {
            cache,
            lockManager: cacheLockManager,
        });

        await transaction.start();
        assert.equal(transaction.session.inTransaction(), true);

        await transaction.recordInvalidation('users:*');
        assert.equal(cacheLockManager.isLocked('users:1'), true);
        assert.deepEqual(cache.get('users:1'), { id: 1 });
        assert.equal(transaction.getInfo().status, 'started');
        assert.deepEqual({
            state: transaction.getStats().state,
            hasWriteOperation: transaction.getStats().hasWriteOperation,
            operationCount: transaction.getStats().operationCount,
            lockedKeysCount: transaction.getStats().lockedKeysCount,
        }, {
            state: 'active',
            hasWriteOperation: true,
            operationCount: 1,
            lockedKeysCount: 1,
        });

        await transaction.commit();
        assert.equal(transaction.getInfo().status, 'committed');
        assert.equal(cache.get('users:1'), undefined);
        assert.equal(cacheLockManager.isLocked('users:1'), false);

        await transaction.end();
        cacheLockManager.stop();
    });

    it('replays exact cache key invalidation only after commit', async () => {
        const cache = new MonSQLize.MemoryCache({ enableStats: true });
        cache.set('users:1', { id: 1 }, 60000);
        const transaction = new MonSQLize.Transaction(createFakeSession(), { cache });

        await transaction.start();
        await transaction.recordCacheInvalidation({ type: 'key', value: 'users:1' });

        assert.deepEqual(cache.get('users:1'), { id: 1 });

        await transaction.commit();

        assert.equal(cache.get('users:1'), undefined);
        await transaction.end();
    });

    it('retries UnknownTransactionCommitResult during commit', async () => {
        let commits = 0;
        const session = {
            ...createFakeSession(),
            commitTransaction() {
                commits += 1;
                if (commits === 1) {
                    return Promise.reject({
                        hasErrorLabel: (label: string) => label === 'UnknownTransactionCommitResult',
                    });
                }
                return Promise.resolve();
            },
        };
        const transaction = new MonSQLize.Transaction(session);

        await transaction.start();
        await transaction.commit();

        assert.equal(commits, 2);
        assert.equal(transaction.getInfo().status, 'committed');
        await transaction.end();
    });

    it('retries a wrapped transient transaction error through its cause chain', async () => {
        const manager = new MonSQLize.TransactionManager({ client: createFakeClient(), maxRetries: 1, retryDelay: 0 });
        let callbacks = 0;
        const result = await manager.withTransaction(async () => {
            callbacks += 1;
            if (callbacks === 1) {
                const wrapped = new Error('write adapter failed') as Error & { cause?: unknown };
                wrapped.cause = { code: 112, errorLabels: ['TransientTransactionError'] };
                throw wrapped;
            }
            return 'recovered';
        });
        assert.equal(result, 'recovered');
        assert.equal(callbacks, 2);
    });

    it('retries only commit for a wrapped unknown commit result with a transient cause', async () => {
        let callbacks = 0;
        let commits = 0;
        const client = {
            startSession() {
                return {
                    ...createFakeSession(),
                    commitTransaction() {
                        commits += 1;
                        if (commits === 1) {
                            const wrapped = new Error('commit outcome unknown') as Error & { cause?: unknown };
                            wrapped.cause = { code: 112, errorLabels: ['UnknownTransactionCommitResult'] };
                            return Promise.reject(wrapped);
                        }
                        return Promise.resolve();
                    },
                };
            },
        };
        const manager = new MonSQLize.TransactionManager({ client, maxRetries: 2, retryDelay: 0 });
        await manager.withTransaction(async () => { callbacks += 1; });
        assert.equal(callbacks, 1);
        assert.equal(commits, 2);
    });

    it('rejects late wrapped writes while abort is in progress, including batch subwrites', async () => {
        let releaseAbort: () => void = () => undefined;
        const abortPending = new Promise<void>((resolve) => { releaseAbort = resolve; });
        const session = {
            ...createFakeSession(),
            abortTransaction: () => abortPending,
        };
        const transaction = new MonSQLize.Transaction(session);
        await transaction.start();
        let driverWrites = 0;
        const collection = {
            insertOne: async () => { driverWrites += 1; return { acknowledged: true, insertedId: 1 }; },
            insertMany: async () => { driverWrites += 1; return { acknowledged: true, insertedCount: 1, insertedIds: { 0: 1 } }; },
        } as any;
        const aborting = transaction.abort();
        await assert.rejects(() => insertOneDocument(collection, { n: 1 }, { session } as any), /no longer accepting writes/);
        await assert.rejects(() => insertBatchDocuments(collection, [{ n: 1 }], { session, batchSize: 1 } as any), /no longer accepting writes/);
        assert.equal(driverWrites, 0);
        releaseAbort();
        await aborting;
        await transaction.end();
    });

    it('commits database before logging post-commit cache invalidation failures', async () => {
        const warnings: unknown[] = [];
        let commits = 0;
        const session = {
            ...createFakeSession(),
            commitTransaction() {
                commits += 1;
                return Promise.resolve();
            },
        };
        const transaction = new MonSQLize.Transaction(session, {
            cache: {
                set: async () => undefined,
                delPattern: async () => {
                    throw new Error('cache down');
                },
            },
            logger: { warn: (...args: unknown[]) => warnings.push(args) },
        });

        await transaction.start();
        await transaction.recordInvalidation('users:*');
        await transaction.recordInvalidation('posts:*');
        await assert.doesNotReject(() => transaction.commit());

        assert.equal(commits, 1);
        assert.equal(transaction.getInfo().status, 'committed');
        assert.ok(warnings.some((entry) => String((entry as unknown[])[0]).includes('post-commit cache invalidation failed')));
        await transaction.end();
    });

    it('does not throw when post-commit cache invalidation fails', async () => {
        const warnings: unknown[] = [];
        let delPatternCalls = 0;
        const transaction = new MonSQLize.Transaction(createFakeSession(), {
            cache: {
                set: async () => undefined,
                del: async () => undefined,
                delPattern: async () => {
                    delPatternCalls += 1;
                    if (delPatternCalls > 1) {
                        throw new Error('cache down');
                    }
                    return 1;
                },
            },
            logger: { warn: (...args: unknown[]) => warnings.push(args) },
        });

        await transaction.start();
        await transaction.recordInvalidation('users:*');
        await transaction.recordInvalidation('posts:*');
        await assert.doesNotReject(() => transaction.commit());

        assert.equal(transaction.getInfo().status, 'committed');
        assert.ok(warnings.some((entry) => String((entry as unknown[])[0]).includes('post-commit cache invalidation failed')));
        await transaction.end();
    });

    it('records write transaction stats after commit clears pending invalidations', async () => {
        const manager = new MonSQLize.TransactionManager({
            client: createFakeClient(),
            maxRetries: 0,
            retryDelay: 1,
        });

        await manager.withTransaction(async (tx: { recordInvalidation(pattern: string): Promise<void> }) => {
            await tx.recordInvalidation('users:*');
        });

        const stats = manager.getStats();
        assert.equal(stats.writeTransactions, 1);
        assert.equal(stats.readOnlyTransactions, 0);
    });

    it('records write transaction stats independently of cache invalidation intents', async () => {
        const manager = new MonSQLize.TransactionManager({
            client: createFakeClient(),
            maxRetries: 0,
            retryDelay: 1,
        });

        await manager.withTransaction(async (tx: { recordWriteOperation(): void }) => {
            tx.recordWriteOperation();
        });

        const stats = manager.getStats();
        assert.equal(stats.writeTransactions, 1);
        assert.equal(stats.readOnlyTransactions, 0);
    });

    it('logs and cleans up when abortTransaction fails', async () => {
        const warnings: unknown[] = [];
        const cacheLockManager = new MonSQLize.CacheLockManager();
        const session = {
            ...createFakeSession(),
            abortTransaction() {
                return Promise.reject(new Error('abort failed'));
            },
        };
        const transaction = new MonSQLize.Transaction(session, {
            lockManager: cacheLockManager,
            logger: { warn: (...args: unknown[]) => warnings.push(args) },
        });

        await transaction.start();
        await transaction.recordInvalidation('users:*');
        await assert.doesNotReject(() => transaction.abort());

        assert.equal(transaction.getInfo().status, 'aborted');
        assert.equal(cacheLockManager.isLocked('users:1'), false);
        assert.ok(warnings.some((entry) => String((entry as unknown[])[0]).includes('abortTransaction failed')));
        await transaction.end();
        cacheLockManager.stop();
    });

    it('supports TransactionManager startSession / withTransaction / retry / stats', async () => {
        const cacheLockManager = new MonSQLize.CacheLockManager();
        const manager = new MonSQLize.TransactionManager({
            client: createFakeClient(),
            lockManager: cacheLockManager,
            maxRetries: 1,
            retryDelay: 1,
        });

        const session = await manager.startSession();
        await session.start();
        assert.equal(session.getInfo().status, 'started');
        await session.abort();
        await session.end();

        let attempts = 0;
        const result = await manager.withTransaction((tx: { id: string }) => {
            attempts += 1;
            if (attempts === 1) {
                const error = new Error('transient') as Error & { code?: number };
                error.code = 112;
                return Promise.reject(error);
            }
            return Promise.resolve(tx.id);
        });

        assert.equal(typeof result, 'string');
        assert.equal(attempts, 2);
        const stats = manager.getStats();
        assert.equal(stats.totalTransactions, 2);
        assert.equal(stats.successfulTransactions, 1);
        assert.equal(stats.failedTransactions, 1);
        assert.equal(stats.readOnlyTransactions, 2);
        assert.equal(stats.writeTransactions, 0);
        assert.equal(stats.activeTransactions, 0);
        assert.equal(typeof stats.p95Duration, 'number');
        assert.equal(typeof stats.p99Duration, 'number');
        assert.equal(stats.successRate, '50.00%');
        assert.equal(stats.readOnlyRatio, '100.00%');
        assert.equal(stats.sampleCount, 2);

        await manager.abortAll();
        cacheLockManager.stop();
    });

    it('forwards global and per-transaction options to startTransaction', async () => {
        const sessions = [createFakeSession(), createFakeSession()];
        const usedSessions: any[] = [];
        const manager = new MonSQLize.TransactionManager({
            client: {
                startSession: () => {
                    const session = sessions.shift();
                    usedSessions.push(session);
                    return session;
                },
            },
            defaultReadConcern: { level: 'majority' },
            defaultWriteConcern: { w: 'majority' },
            defaultReadPreference: 'primary',
            maxStatsSamples: 1,
        });

        await manager.withTransaction(async () => 'default');
        const defaultOptions = usedSessions[0].getStartOptions();
        assert.equal(defaultOptions?.readConcern?.level, 'majority');
        assert.equal(defaultOptions?.writeConcern?.w, 'majority');
        assert.equal(defaultOptions?.readPreference, 'primary');

        await manager.withTransaction(async () => 'override', {
            readConcern: { level: 'snapshot' },
            writeConcern: { w: 1 },
            readPreference: 'secondary',
        });
        const overrideOptions = usedSessions[1].getStartOptions();
        assert.equal(overrideOptions?.readConcern?.level, 'snapshot');
        assert.equal(overrideOptions?.writeConcern?.w, 1);
        assert.equal(overrideOptions?.readPreference, 'secondary');
        assert.equal(manager.getStats().sampleCount, 1);
    });
});
