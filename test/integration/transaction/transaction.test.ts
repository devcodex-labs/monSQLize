import { once } from 'node:events';
import { MongoClient, type CommandStartedEvent } from 'mongodb';
import { setTimeout as delay } from 'node:timers/promises';
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createReplSetBootstrap } from '../../bootstrap/replset-server';
import { buildFindPageCacheKey } from '../../../src/adapters/mongodb/queries/query-cache-keys';

const MonSQLize = require('../../../dist/cjs/index.cjs');

describe('P4-A transaction integration', () => {
    const bootstrap = createReplSetBootstrap();
    let uri = '';

    before(async () => {
        const context = await bootstrap.setup();
        uri = context.uri;
    });

    after(async () => {
        await bootstrap.teardown();
    });

    beforeEach(async () => {
        const runtime = new MonSQLize({ type: 'mongodb', databaseName: 'p4a_tx', config: { uri } });
        await runtime.connect();
        await runtime.collection('accounts').deleteMany({});
        await runtime.close();
    });

    it('supports withTransaction commit and rollback', async () => {
        const runtime = new MonSQLize({
            type: 'mongodb',
            databaseName: 'p4a_tx',
            config: { uri },
            cache: new MonSQLize.MemoryCache(),
        });
        await runtime.connect();

        await runtime.collection('accounts').insertMany([
            { _id: 'A', balance: 1000 },
            { _id: 'B', balance: 500 },
        ]);

        const committed = await runtime.withTransaction(async (tx: any) => {
            await runtime.collection('accounts').updateOne({ _id: 'A' }, { $inc: { balance: -100 } }, { session: tx.session });
            await runtime.collection('accounts').updateOne({ _id: 'B' }, { $inc: { balance: 100 } }, { session: tx.session });
            return tx.getInfo().status;
        });

        assert.equal(committed, 'started');
        assert.equal((await runtime.collection('accounts').findOne({ _id: 'A' })).balance, 900);
        assert.equal((await runtime.collection('accounts').findOne({ _id: 'B' })).balance, 600);

        await assert.rejects(
            () => runtime.withTransaction(async (tx: any) => {
                await runtime.collection('accounts').updateOne({ _id: 'A' }, { $inc: { balance: -200 } }, { session: tx.session });
                throw new Error('rollback');
            }),
            /rollback/,
        );

        assert.equal((await runtime.collection('accounts').findOne({ _id: 'A' })).balance, 900);
        await runtime.close();
    });

    it('freezes DSL aggregate descriptor keys before transaction commit and discards them on abort', async () => {
        const runtime = new MonSQLize({ type: 'mongodb', databaseName: 'repair_tx_descriptor', config: { uri }, autoConvertObjectId: false });
        await runtime.connect();
        try {
            const col = runtime.collection('balances'), native = runtime._adapter.db.collection('balances');
            for (const commit of [true, false]) {
                await native.deleteMany({}); await runtime.getCache().clear(); await native.insertOne({ _id: 'A', balance: 1 });
                const read = [{ $project: { _id: 0, balance: MonSQLize.expr('balance+1') } }];
                assert.equal((await col.aggregate(read, { cache: 10000 }))[0].balance, 2);
                await native.updateOne({ _id: 'A' }, { $set: { balance: 9 } });
                let captures = 0, expression = 'balance+1';
                const descriptor = [{ toBSON() { captures++; return { $project: { _id: 0, balance: MonSQLize.expr(expression) } }; } }];
                const operation = runtime.withTransaction(async (tx: any) => {
                    await col.updateOne({ _id: 'A' }, { $inc: { balance: 1 } }, { session: tx.session,
                        cache: { invalidate: [{ operation: 'aggregate', pipeline: descriptor }] } });
                    assert.equal(captures, 1); expression = 'balance+50';
                    assert.equal((await col.aggregate(read, { cache: 10000 }))[0].balance, 2);
                    if (!commit) throw new Error('descriptor abort');
                });
                if (commit) await operation; else await assert.rejects(operation, /descriptor abort/);
                assert.equal(captures, 1);
                assert.equal((await native.findOne({ _id: 'A' })).balance, commit ? 10 : 9);
                assert.equal((await col.aggregate(read, { cache: 10000 }))[0].balance, commit ? 11 : 2);
            }
        } finally { await runtime.close(); }
    });

    it('resolves soft-delete Model aggregate invalidation before commit and discards it on abort', async () => {
        MonSQLize.Model.define('visibility_balances', { schema: {}, options: { softDelete: true, autoIndex: false } });
        const runtime = new MonSQLize({ type: 'mongodb', databaseName: 'repair_tx_model_descriptor', config: { uri }, autoConvertObjectId: false });
        try {
            await runtime.connect();
            const col = runtime.collection('visibility_balances'), model = runtime.model('visibility_balances'), raw = col.raw();
            const read = [{ $project: { _id: 0, balance: MonSQLize.expr('balance+1') } }];
            for (const commit of [true, false]) {
                await raw.deleteMany({}); await runtime.getCache().clear(); await raw.insertOne({ _id: 'A', balance: 1, deletedAt: null });
                assert.equal((await model.aggregate(read, { cache: 10000 }))[0].balance, 2);
                const operation = runtime.withTransaction(async (tx: any) => {
                    await model.updateOne({ _id: 'A' }, { $set: { balance: 9 } }, { session: tx.session,
                        cache: { invalidate: [{ operation: 'aggregate', pipeline: read }] } });
                    assert.equal((await model.aggregate(read, { cache: 10000 }))[0].balance, 2);
                    if (!commit) throw new Error('model descriptor abort');
                });
                if (commit) await operation; else await assert.rejects(operation, /model descriptor abort/);
                assert.equal((await model.aggregate(read, { cache: 10000 }))[0].balance, commit ? 10 : 2);
            }
        } finally { await runtime.close(); MonSQLize.Model._clear(); }
    });

    it('freezes Model page invalidation at registration and discards it on rollback', async () => {
        MonSQLize.Model.define('visibility_pages', { schema: {}, options: { softDelete: true, autoIndex: false } });
        const runtime = new MonSQLize({ type: 'mongodb', databaseName: 'repair_tx_page', config: { uri }, autoConvertObjectId: false });
        try {
            await runtime.connect();
            const col = runtime.collection('visibility_pages'), model = runtime.model('visibility_pages'), raw = col.raw();
            const read = { query: { _id: 'A' }, sort: { balance: 1 as const }, limit: 1 };
            const key = buildFindPageCacheKey(raw, col.management.defaults, { ...read, query: { _id: 'A', deletedAt: null } }).key;
            for (const commit of [true, false]) {
                await raw.deleteMany({}); await runtime.getCache().clear(); await raw.insertOne({ _id: 'A', balance: 1, deletedAt: null });
                assert.equal((await model.findPage({ ...read, cache: 10000 })).items[0].balance, 1);
                const descriptor = { ...read, query: { _id: 'A' } };
                const operation = runtime.withTransaction(async (tx: any) => {
                    await model.updateOne({ _id: 'A' }, { $set: { balance: 9 } }, { session: tx.session,
                        cache: { invalidate: [{ operation: 'findPage', options: descriptor }] } });
                    descriptor.query._id = 'B';
                    assert.ok(await runtime.getCache().get(key));
                    if (!commit) throw new Error('page descriptor abort');
                });
                if (commit) await operation; else await assert.rejects(operation, /page descriptor abort/);
                assert.equal((await runtime.getCache().get(key)) === undefined, commit);
                assert.equal((await model.findPage({ ...read, cache: 10000 })).items[0].balance, commit ? 9 : 1);
            }
        } finally { await runtime.close(); MonSQLize.Model._clear(); }
    });

    it('B10 defers partial-batch invalidation until commit and discards it on abort', async () => {
        const runtime = new MonSQLize({ type: 'mongodb', databaseName: 'b10_tx', config: { uri }, cache: new MonSQLize.MemoryCache() });
        await runtime.connect();
        try {
            const col = runtime.collection('partial');
            const native = runtime._adapter.db.collection('partial');
            for (const commit of [true, false]) {
                const tag = commit ? 'commit' : 'abort';
                await native.insertMany([{ tag, value: 0 }, { tag, value: 0 }]);
                assert.equal((await col.find({ tag }, { cache: 10000 })).length, 2);
                // A raw write makes invalidation observable without touching the managed cache.
                await native.insertOne({ tag, value: 0 });
                const operation = runtime.withTransaction(async (tx: any) => {
                    await assert.rejects(col.updateBatch({ tag }, { $set: { value: 1 } }, {
                        session: tx.session, autoInvalidate: true, batchSize: 1,
                        onProgress: () => { throw new Error('B10 partial batch'); },
                    }), /B10 partial batch/);
                    assert.equal(tx.session.inTransaction(), true);
                    assert.equal((await col.find({ tag }, { cache: 10000 })).length, 2);
                    if (!commit) throw new Error('B10 abort');
                });
                if (commit) await operation;
                else await assert.rejects(operation, /B10 abort/);
                assert.equal(await native.countDocuments({ tag, value: 1 }), commit ? 1 : 0);
                assert.equal((await col.find({ tag }, { cache: 10000 })).length, commit ? 3 : 2);
            }
        } finally { await runtime.close(); }
    });

    it('rejects wrapped writes after a managed abort while allowing a native session', async () => {
        const runtime = new MonSQLize({ type: 'mongodb', databaseName: 'p4a_tx_guard', config: { uri } });
        await runtime.connect();
        try {
            const transaction = await runtime.startSession();
            await transaction.start();
            await transaction.abort();
            await assert.rejects(
                () => runtime.collection('guarded').insertOne({ name: 'late' }, { session: transaction.session }),
                /no longer accepting writes/,
            );
            await transaction.end();
            assert.equal(await runtime.collection('guarded').count({}), 0);

            await runtime.collection('source').insertOne({ name: 'source' });
            const lazyTransaction = await runtime.startSession();
            await lazyTransaction.start();
            const writePipeline = runtime.collection('source').aggregate(
                [{ $out: 'late_output' }], { session: lazyTransaction.session },
            );
            await lazyTransaction.abort();
            await assert.rejects(() => writePipeline.toArray(), /no longer accepting writes/);
            await lazyTransaction.end();
            assert.equal(await runtime.collection('late_output').count({}), 0);

            const nativeSession = runtime._client.startSession();
            try {
                nativeSession.startTransaction();
                await runtime.collection('guarded').insertOne({ name: 'native' }, { session: nativeSession });
                await nativeSession.commitTransaction();
            } finally {
                await nativeSession.endSession();
            }
            assert.equal(await runtime.collection('guarded').count({}), 1);
        } finally {
            await runtime.close();
        }
    });

    it('drains a write awaiting checkout before rollback and refuses premature commit', async () => {
        const databaseName = 'r3_checkout_transaction';
        const runtime = new MonSQLize({ type: 'mongodb', databaseName, config: {
            uri, options: { maxPoolSize: 1, monitorCommands: true },
        } });
        const observer = new MongoClient(uri);
        await runtime.connect();
        const collection = runtime.collection('items');
        const native = observer.db(databaseName).collection('items');
        const client = runtime._client as MongoClient;
        const commands: Array<{ name: string; inTransaction: boolean }> = [];
        const signal = AbortSignal.timeout(5000);
        client.on('commandStarted', event => {
            if (event.databaseName === databaseName || event.commandName === 'abortTransaction') {
                commands.push({ name: event.commandName, inTransaction: event.command.autocommit === false });
            }
        });
        try {
            await native.deleteMany({});
            await native.insertOne({ name: 'item', value: 0 });
            // A change stream getMore holds the only connection until its await window expires.
            const occupied = client.db(databaseName).collection('items').watch([], { maxAwaitTimeMS: 2000 });
            await occupied.tryNext();
            const getMore = once(client, 'commandStarted', { signal });
            const pulling = occupied.tryNext();
            assert.equal((await getMore)[0].commandName, 'getMore');
            const tx = await runtime.startSession();
            await tx.start();
            try {
                const waiting = once(client, 'connectionCheckOutStarted', { signal });
                const write = collection.updateOne({ name: 'item' }, { $inc: { value: 1 } }, { session: tx.session });
                await waiting;
                assert.equal(await native.countDocuments({ value: 1 }), 0);
                await assert.rejects(tx.commit(), /operations in progress/);
                await Promise.all([write, tx.abort(), pulling]);
                assert.equal((await native.findOne({ name: 'item' }))?.value, 0);
                assert.deepEqual(commands.filter(command => /update|abortTransaction/.test(command.name)), [
                    { name: 'update', inTransaction: true },
                    { name: 'abortTransaction', inTransaction: true },
                ]);
            } finally {
                await tx.end();
                await pulling.catch(() => undefined);
                await occupied.close();
            }
        } finally {
            await runtime.close();
            await observer.close();
        }
    });

    it('rejects late find and write aggregate stream execution through a managed session', async () => {
        const databaseName = 'r3_late_read_transaction';
        const runtime = new MonSQLize({ type: 'mongodb', databaseName, config: { uri } });
        const observer = new MongoClient(uri);
        await runtime.connect();
        try {
            const collection = runtime.collection('items');
            await collection.insertOne({ value: 1 });
            const tx = await runtime.startSession();
            await tx.start();
            const find = collection.find({}, { session: tx.session });
            const streams = [
                collection.aggregate([{ $merge: 'r3_merge_output' }], { session: tx.session }),
                collection.aggregate([], { out: 'r3_out_output', session: tx.session }),
            ];
            await tx.abort();
            await assert.rejects(() => find.toArray(), /no longer accepting/);
            for (const stream of streams) assert.throws(() => stream.stream(), /write streams/);
            for (const name of ['r3_merge_output', 'r3_out_output']) {
                assert.equal(await observer.db(databaseName).collection(name).countDocuments(), 0);
            }
            await tx.end();
        } finally {
            await runtime.close();
            await observer.close();
        }
    });


    it('dispatches one start command for a combined query or four unordered batches', async () => {
        const databaseName = 'r3_serial_transaction';
        const runtime = new MonSQLize({ type: 'mongodb', databaseName, config: { uri, options: { monitorCommands: true } } });
        const observer = new MongoClient(uri);
        await runtime.connect();
        const collection = runtime.collection('items');
        const native = observer.db(databaseName).collection('items');
        const commands: Array<{ name: string; starts: boolean }> = [];
        (runtime._client as MongoClient).on('commandStarted', event => {
            if (event.databaseName === databaseName && event.command.autocommit === false) {
                commands.push({ name: event.commandName, starts: event.command.startTransaction === true });
            }
        });
        try {
            await native.deleteMany({});
            const progress: number[] = [];
            await runtime.withTransaction(async (tx: { session: unknown }) => {
                const inserted = await collection.insertBatch([1, 2, 3, 4].map(n => ({ n })), {
                    session: tx.session, ordered: false, batchSize: 1, concurrency: 4,
                    onProgress: ({ inserted }: { inserted: number }) => progress.push(inserted),
                });
                assert.deepEqual(Object.keys(inserted.insertedIds), ['0', '1', '2', '3']);
            }, { enableRetry: false });
            assert.equal(await native.countDocuments(), 4);
            assert.deepEqual(progress, [1, 2, 3, 4]);
            assert.deepEqual(commands.map(command => command.starts), [true, false, false, false]);
            commands.length = 0;

            await runtime.withTransaction(async (tx: { session: unknown }) => {
                const page = await collection.findAndCount({}, { session: tx.session, sort: { n: 1 }, limit: 1, skip: 1 });
                assert.strictEqual(page.documents, page.data);
                assert.deepEqual(page.data.map((item: { n: number }) => item.n), [2]);
                assert.equal(page.total, 4);
            }, { enableRetry: false });
            assert.deepEqual(commands, [{ name: 'find', starts: true }, { name: 'aggregate', starts: false }]);
        } finally {
            await runtime.close();
            await observer.close();
        }
    });


    it('cancels queued count and sync totals without dispatching a late command', async () => {
        const databaseName = 'r3_queued_count_transaction';
        const runtime = new MonSQLize({
            type: 'mongodb', databaseName, config: { uri, options: { monitorCommands: true } },
            countQueue: { concurrency: 1 },
        });
        await runtime.connect();
        const collection = runtime.collection('items');
        const queue = collection.management.defaults.countQueue;
        let release!: () => void;
        const blocked = queue.execute(() => new Promise<void>(resolve => { release = resolve; }));
        const counts: string[] = [];
        (runtime._client as MongoClient).on('commandStarted', event => {
            if (event.databaseName === databaseName && ['count', 'aggregate'].includes(event.commandName)) counts.push(event.commandName);
        });
        try {
            await collection.insertOne({ value: 1 });
            const tx = await runtime.startSession();
            await tx.start();
            const rejected = Promise.all([
                assert.rejects(collection.count({}, { session: tx.session }), { code: 'INVALID_OPERATION' }),
                assert.rejects(collection.findPage({ session: tx.session, totals: { mode: 'sync' } }), { code: 'INVALID_OPERATION' }),
            ]);
            const signal = AbortSignal.timeout(5000);
            while (queue.getStats().queuedNow < 2) await delay(5, undefined, { signal });
            await tx.end();
            await rejected;
            assert.equal(queue.getStats().queuedNow, 0);
            release();
            await blocked;
            assert.deepEqual(counts, []);
        } finally {
            release();
            await blocked;
            await runtime.close();
        }
    });

    it('closes an open managed read cursor before rollback without consuming an unused stream', async () => {
        const databaseName = 'r3_closed_stream_transaction';
        const runtime = new MonSQLize({ type: 'mongodb', databaseName, config: { uri, options: { monitorCommands: true } } });
        await runtime.connect();
        const collection = runtime.collection('items');
        const client = runtime._client as MongoClient;
        const commands: string[] = [];
        client.on('commandStarted', event => {
            if (event.databaseName === databaseName || event.commandName === 'abortTransaction') commands.push(event.commandName);
        });
        try {
            await collection.insertMany(Array.from({ length: 20 }, (_, index) => ({ index })));
            const tx = await runtime.startSession();
            await tx.start();
            const unused = collection.stream({}, { session: tx.session });
            const stream = await collection.findPage({ session: tx.session, stream: true, batchSize: 1, limit: 10 });
            const iterator = stream[Symbol.asyncIterator]();
            assert.equal((await iterator.next()).done, false);
            await tx.abort();
            assert.ok(commands.includes('killCursors'));
            assert.equal(commands[commands.length - 1], 'abortTransaction');
            assert.equal((await iterator.next()).done, true);
            await assert.rejects(async () => {
                for await (const row of unused) assert.fail(`Unexpected row: ${row}`);
            }, /no longer accepting/);
            assert.equal(commands[commands.length - 1], 'abortTransaction');
            await tx.end();
        } finally { await runtime.close(); }
    });

    for (const method of ['commit', 'abort', 'end'] as const) {
        it(`closes a paused find and aggregate cursor sequentially before ${method}`, async () => {
            const databaseName = `r4_cursor_${method}`;
            const runtime = new MonSQLize({ type: 'mongodb', databaseName, config: { uri, options: { monitorCommands: true } } });
            const observer = new MongoClient(uri);
            const signal = AbortSignal.timeout(10000);
            await runtime.connect();
            const client = runtime._client as MongoClient;
            const collection = runtime.collection('items');
            const native = observer.db(databaseName).collection('items');
            const commands: CommandStartedEvent[] = [];
            const opened = new Map<string, string>();
            const finished: string[] = [];
            const events: string[] = [];
            client.on('commandStarted', event => {
                if (['find', 'aggregate', 'getMore', 'killCursors', 'commitTransaction', 'abortTransaction'].includes(event.commandName)) {
                    commands.push(event);
                    events.push(`start ${event.commandName}`);
                }
            });
            client.on('commandSucceeded', event => {
                const reply = event.reply as { cursor?: { firstBatch?: unknown[]; id: unknown }; cursorsKilled?: unknown[] };
                if (reply.cursor?.firstBatch) {
                    assert.equal(reply.cursor.firstBatch.length, 1);
                    opened.set(event.commandName, String(reply.cursor.id));
                }
                if (event.commandName === 'killCursors') {
                    finished.push(...(reply.cursorsKilled ?? []).map(String));
                    events.push('finish killCursors');
                }
            });
            client.on('commandFailed', event => events.push(`failed ${event.commandName}`));
            try {
                await native.deleteMany({});
                await native.insertMany(Array.from({ length: 12 }, (_, number) => ({ number, value: 0 })));
                const tx = await runtime.startSession();
                await tx.start();
                const unused = collection.stream({}, { session: tx.session });
                const pause = async (stream: import('node:stream').Readable) => {
                    const readable = once(stream, 'readable', { signal });
                    stream.read(0);
                    await readable;
                    assert.equal(stream.readableLength, 1);
                    return stream;
                };
                const find = await pause(collection.stream({}, { session: tx.session, batchSize: 1 }));
                const aggregate = await pause(await collection.findPage({
                    session: tx.session, stream: true, limit: 8, batchSize: 1,
                    pipeline: [{ $project: { number: 1 } }],
                }));
                const cursorIds = [opened.get('find'), opened.get('aggregate')];
                for (const id of cursorIds) { assert.ok(id); assert.notEqual(id, '0'); }
                assert.notEqual(cursorIds[0], cursorIds[1]);
                await collection.updateOne({ number: 0 }, { $inc: { value: 1 } }, {
                    session: tx.session, cache: { autoInvalidate: true },
                });
                assert.ok(runtime._cacheLockManager.getStats().activeLocks > 0);
                const cleanupStart = events.length;
                const closed = Promise.all([find, aggregate].map(stream => once(stream, 'close', { signal })));
                await Promise.all([tx[method](), tx[method](), closed]);
                assert.equal(tx.state, method === 'commit' ? 'committed' : 'aborted');
                assert.equal(tx.session.hasEnded, method === 'end');
                assert.equal(runtime._cacheLockManager.getStats().activeLocks, 0);
                await tx.end();
                assert.equal(tx.session.hasEnded, true);
                assert.equal(runtime.getTransactionStats().activeTransactions, 0);
                await assert.rejects(async () => {
                    for await (const row of unused) assert.fail(`Unexpected row: ${row}`);
                }, { code: 'INVALID_OPERATION' });
                assert.deepEqual(events.slice(cleanupStart), [
                    'start killCursors', 'finish killCursors', 'start killCursors', 'finish killCursors',
                    method === 'commit' ? 'start commitTransaction' : 'start abortTransaction',
                ]);
                assert.deepEqual(finished, cursorIds);
                const kill = commands.filter(command => command.commandName === 'killCursors');
                assert.deepEqual(kill.map(event => event.command.cursors.map(String)), cursorIds.map(id => [id]));
                for (const event of commands) {
                    assert.deepEqual(event.command.lsid, commands[0].command.lsid);
                    assert.equal(String(event.command.txnNumber), String(commands[0].command.txnNumber));
                    assert.equal(event.command.autocommit, false);
                }
                assert.equal((await native.findOne({ number: 0 }))?.value, method === 'commit' ? 1 : 0);
            } finally {
                await runtime.close();
                await observer.close();
            }
        });
    }

});
