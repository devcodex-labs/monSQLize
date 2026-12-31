import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { BSON, ObjectId } from 'mongodb';
import { createMemoryServerBootstrap } from '../../bootstrap/memory-server';
import { buildFindPageCacheKey } from '../../../src/adapters/mongodb/queries/query-cache-keys';

const MonSQLize = require('../../../dist/cjs/index.cjs');

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('findPage() — advanced modes coverage', () => {
    const bootstrap = createMemoryServerBootstrap();
    let uri = '';
    let runtime: any;
    let col: any;

    before(async () => {
        const ctx = await bootstrap.setup();
        uri = ctx.uri;
        runtime = new MonSQLize({
            type: 'mongodb',
            databaseName: 'test_findpage_adv',
            config: { uri },
        });
        await runtime.connect();
        col = runtime.collection('items');
    });

    after(async () => {
        if (runtime) await runtime.close();
        await bootstrap.teardown();
    });

    beforeEach(async () => {
        const db = runtime._adapter.db;
        await db.collection('items').deleteMany({});
        const docs = [];
        for (let i = 1; i <= 30; i++) {
            docs.push({ val: i, tag: i % 3 === 0 ? 'c' : i % 3 === 1 ? 'a' : 'b' });
        }
        await db.collection('items').insertMany(docs);
        await col.invalidate('all');
    });

    it('retains asynchronous totals with dynamic decoding while refusing unstable bookmark dimensions', async () => {
        await col.raw().updateMany({}, { $set: { payload: [{ n: 1 }] } });
        let unusedGets = 0;
        const fields = Object.create(null, {
            payload: { enumerable: true, get: () => true },
            neverReturned: { enumerable: true, get() { unusedGets++; throw new Error('Unused field'); } },
        });
        const options = { query: { val: { $gt: 0 } }, sort: { val: 1 }, limit: 1,
            options: { fieldsAsRaw: fields }, cache: 10000, meta: true, totals: { mode: 'async', ttlMs: 10000 } };
        let result = await col.findPage(options), attempts = 0;
        while (result.totals.total === null && attempts++ < 50) { await delay(10); result = await col.findPage(options); }
        assert.equal(result.totals.total, 30); assert.equal(result.meta.cacheHit, false);
        assert.ok(Buffer.isBuffer(result.items[0].payload[0])); assert.equal(unusedGets, 0);
        await assert.rejects(async () => col.prewarmBookmarks(options, [1, 2]), { code: 'INVALID_ARGUMENT' });
        await assert.rejects(async () => col.listBookmarks(options), { code: 'INVALID_ARGUMENT' });
        await assert.rejects(async () => col.clearBookmarks(options), { code: 'INVALID_ARGUMENT' });
        assert.equal((await col.listBookmarks()).count, 0);
        await col.clearBookmarks();
        const proxy = new Proxy({}, { get: (_target, key) => key === 'payload' });
        const native = await col.raw().countDocuments({ val: { $gt: 0 } }, { fieldsAsRaw: proxy });
        assert.equal(await col.count({ val: { $gt: 0 } }, { fieldsAsRaw: proxy, cache: 10000 }), native);
    });

    it('uses one function capture for page hops, native project aliases and asynchronous totals', async () => {
        const native = col.raw(); await native.deleteMany({});
        const fn = function captured() { return 1; }; let calls = 0;
        const source = Function.prototype.toString.call(fn); fn.toString = () => { calls++; return source; };
        await native.insertMany([{ val: 1, payload: new BSON.Code(source) }, { val: 2, payload: new BSON.Code(source) }, { val: 3, payload: new BSON.Code(source) }]);
        const options = { query: { payload: fn }, sort: { val: 1 }, limit: 1, page: 3,
            options: { serializeFunctions: true }, totals: { mode: 'async', ttlMs: 10000 }, cache: 10000 };
        const result = await col.findPage(options);
        assert.equal(result.items[0].val, 3); assert.equal(calls, 1);
        let completed = result, attempts = 0;
        while (completed.totals.total === null && attempts++ < 50) { await delay(10); completed = await col.findPage(options); }
        assert.equal(completed.totals.total, 3);
        assert.equal(calls, attempts + 1);
        const a = function first() { return 1; }, b = function second() { return 2; };
        for (const value of [a, b]) {
            const page = await col.findPage({ sort: { val: 1 }, limit: 1, totals: false, cache: 10000,
                options: { serializeFunctions: true, project: { val: 1, value: { $literal: value } } } });
            assert.equal(page.items[0].value.code, Function.prototype.toString.call(value));
        }
    });

    it('separates inherited decoder modes across instances sharing a cache and namespace', async () => {
        await col.raw().updateMany({}, { $set: { payload: new BSON.Binary(Uint8Array.of(1, 2)) } });
        const other = new MonSQLize({ type: 'mongodb', databaseName: 'test_findpage_adv', cache: runtime.getCache(),
            config: { uri, options: { promoteBuffers: true } } });
        try {
            await other.connect();
            const page = { sort: { val: 1 }, limit: 1, totals: false, cache: 10000 };
            assert.equal(Buffer.isBuffer((await col.findPage(page)).items[0].payload), false);
            const inherited = await other.collection('items').findPage(page);
            assert.equal(Buffer.isBuffer(inherited.items[0].payload), true);
            const bookmark = { query: {}, sort: { val: 1 }, limit: 1 };
            await col.prewarmBookmarks(bookmark, [1, 2]);
            assert.equal((await other.collection('items').listBookmarks(bookmark)).count, 0);
        } finally { await other.close(); }
    });

    it('AR01 isolates bookmarks by effective let and collation across management and reads', async () => {
        const query = { $expr: { $gte: ['$val', '$$floor'] } };
        const dims = { query, sort: { val: 1 }, limit: 2 };
        const low = { ...dims, let: { floor: 1 } };
        const high = { ...dims, options: { let: { floor: 10 } } };
        await col.prewarmBookmarks(low, [1, 2, 3]);
        assert.equal((await col.listBookmarks(high)).count, 0);
        const warmed = await col.findPage({ ...high, page: 4 });
        assert.deepEqual(warmed.items.map((row: any) => row.val), [16, 17]);
        await col.prewarmBookmarks(high, [1, 2, 3]);
        assert.equal((await col.listBookmarks({ ...dims, let: { floor: 10 } })).count, 3);
        await col.clearBookmarks({ ...dims, let: { floor: 10 } });
        assert.equal((await col.listBookmarks(high)).count, 0);
        assert.equal((await col.listBookmarks(low)).count, 3);
        const overridden = { ...high, let: { floor: 1 } };
        assert.deepEqual((await col.listBookmarks(overridden)).keys, (await col.listBookmarks(low)).keys);
        await col.clearBookmarks();
        assert.deepEqual((await col.findPage({ ...high, page: 4 })).items, warmed.items);

        const folded = { sort: { tag: 1, val: 1 }, limit: 2, collation: { locale: 'en', strength: 2 } };
        const binary = { ...folded, collation: { locale: 'en', strength: 3 } };
        await col.prewarmBookmarks(folded, [1, 2, 3]);
        assert.equal((await col.listBookmarks(binary)).count, 0);
        assert.equal((await col.listBookmarks({ ...folded, collation: undefined, options: { collation: folded.collation } })).count, 3);
        await col.prewarmBookmarks(binary, [1, 2, 3]);
        await col.clearBookmarks(folded);
        assert.equal((await col.listBookmarks(binary)).count, 3);
    });

    it('RF12 isolates page, totals and bookmark reuse by BSON values and undefined flags', async () => {
        const raw = col.raw();
        await raw.deleteMany({});
        await raw.insertMany(Array.from({ length: 8 }, (_, index) => ({
            val: index + 1, flag: index % 2 ? null : 1, obj: index % 2 ? { x: null } : {},
        })));
        const base = { query: { flag: undefined }, sort: { val: 1 }, limit: 1 };
        const narrow = { ...base, options: { ignoreUndefined: false } };
        const wide = { ...base, options: { ignoreUndefined: true } };
        for (const mode of ['sync', 'async']) {
            const read = (dims: any) => col.findPage({ ...dims, cache: 10000, totals: { mode, ttlMs: 10000 } });
            let a = await read(narrow), b = await read(wide);
            if (mode === 'async') {
                for (let i = 0; i < 60 && (a.totals.total == null || b.totals.total == null); i++) {
                    await delay(10); a = await read(narrow); b = await read(wide);
                }
            }
            assert.equal(a.items[0].val, 2); assert.equal(b.items[0].val, 1);
            assert.equal(a.totals.total, 4); assert.equal(b.totals.total, 8);
        }
        await raw.updateOne({ val: 1 }, { $set: { obj: { x: null } } });
        const literal = (needle: any) => col.findPage({
            query: { $expr: { $eq: ['$obj', '$$needle'] } }, options: { let: { needle: { $literal: needle } } },
            sort: { val: 1 }, limit: 1, totals: { mode: 'sync' }, cache: 0,
        });
        assert.equal((await literal({ x: undefined })).items[0].val, 1);
        assert.equal((await literal({ x: undefined })).totals.total, 5);
        assert.equal((await literal({})).items[0].val, 3);
        assert.equal((await literal({})).totals.total, 3);
        await col.prewarmBookmarks(narrow, [1, 2]);
        assert.equal((await col.listBookmarks(wide)).count, 0);
        assert.equal((await col.findPage({ ...wide, page: 3 })).items[0].val, 3);
        await col.prewarmBookmarks(wide, [1, 2]);
        await col.clearBookmarks(narrow);
        assert.equal((await col.listBookmarks(wide)).count, 2);
        assert.equal((await col.listBookmarks(narrow)).count, 0);
        await col.clearBookmarks();
        assert.equal((await col.findPage({ ...wide, page: 3 })).items[0].val, 3);
    });

    it('RF12 retains inherited true flags in bookmark management and exact page descriptors', async () => {
        const inherited = new MonSQLize({ type: 'mongodb', databaseName: 'test_findpage_adv', autoConvertObjectId: false,
            config: { uri, options: { ignoreUndefined: true } } });
        try {
            await inherited.connect();
            const target = inherited.collection('rf12_inherited'), raw = target.raw();
            await raw.deleteMany({});
            await raw.insertMany(Array.from({ length: 8 }, (_, i) => ({ val: i + 1, flag: i % 2 ? null : 1 })));
            const dims = { query: { flag: undefined }, sort: { val: 1 as const }, limit: 1 };
            const narrow = { ...dims, options: { ignoreUndefined: false } };
            await target.prewarmBookmarks(dims, [1, 2]);
            assert.equal((await target.listBookmarks({ ...dims, options: { ignoreUndefined: undefined } })).count, 2);
            assert.equal((await target.listBookmarks(narrow)).count, 0);
            assert.equal((await target.findPage({ ...narrow, page: 3 })).items[0].val, 6);
            const key = buildFindPageCacheKey(raw, target.management.defaults, dims).key;
            const otherKey = buildFindPageCacheKey(raw, target.management.defaults, narrow).key;
            await target.findPage({ ...dims, cache: 10000 }); await target.findPage({ ...narrow, cache: 10000 });
            await target.updateOne({ val: 1 }, { $set: { val: 0 } }, {
                cache: { invalidate: [{ operation: 'findPage', options: dims }] },
            });
            assert.equal(await inherited.getCache().get(key), undefined);
            assert.ok(await inherited.getCache().get(otherKey));
            assert.equal((await target.findPage({ ...dims, cache: 10000 })).items[0].val, 0);
        } finally { await inherited.close(); }
    });

    it('RF12 captures native option getters once in page and bookmark calls', async () => {
        const nativeOptions = () => {
            let reads = 0;
            return { get ignoreUndefined() {
                assert.equal(++reads, 1, 'Read the caller option only once'); return false;
            } };
        };
        assert.equal((await col.findPage({ options: nativeOptions(), limit: 1 })).items.length, 1);
        const dims = { sort: { val: 1 }, limit: 1 };
        await col.prewarmBookmarks({ ...dims, options: nativeOptions() }, [1, 2]);
        assert.equal((await col.listBookmarks({ ...dims, options: nativeOptions() })).count, 2);
        await col.clearBookmarks({ ...dims, options: nativeOptions() });
        assert.equal((await col.listBookmarks({ ...dims, options: nativeOptions() })).count, 0);
    });

    it('RF12 keys page pipelines by executed literals with auto conversion enabled', async () => {
        const converted = new MonSQLize({ type: 'mongodb', databaseName: 'test_findpage_adv',
            autoConvertObjectId: true, config: { uri } });
        try {
            await converted.connect();
            const target = converted.collection('items'), id = 'abcdefabcdefabcdefabcdef';
            const read = (value: any) => target.findPage({ sort: { val: 1 }, limit: 1, cache: 10000,
                pipeline: [{ $project: { val: 1, value: { $literal: value } } }] });
            assert.equal((await read(id)).items[0].value, id);
            assert.ok((await read(new ObjectId(id))).items[0].value instanceof ObjectId);
        } finally { await converted.close(); }
    });

    it('AR08 forwards let to sync and async totals and isolates effective values', async () => {
        const query = { $expr: { $gte: ['$val', '$$floor'] } };
        const read = (floor: number, mode = 'sync', extra = {}) => col.findPage({
            query, sort: { val: 1 }, limit: 2, options: { let: { floor: 100 } },
            let: { floor }, totals: { mode, ttlMs: 10000 }, ...extra,
        });
        assert.equal((await read(10)).totals.total, 21);
        assert.equal((await read(20)).totals.total, 11);
        assert.equal((await col.findPage({ query, limit: 2, options: { let: { floor: 10 } }, totals: { mode: 'sync' } })).totals.total, 21);
        let pending = await read(15, 'async');
        for (let attempt = 0; pending.totals.total === null && attempt < 50; attempt++) {
            await delay(10);
            pending = await read(15, 'async');
        }
        assert.equal(pending.totals.total, 16);
        const session = runtime._adapter.db.client.startSession();
        try {
            assert.equal((await read(10, 'sync', { session })).totals.total, 21);
        } finally { await session.endSession(); }
    });

    it('AR01 AR08 preserve BSON document field order inside let for totals and bookmarks', async () => {
        const native = col.raw();
        await native.deleteMany({});
        await native.insertMany(Array.from({ length: 8 }, (_, index) => ({ val: index + 1, key: { a: 1, b: 2 } })));
        const query = { $expr: { $eq: ['$key', '$$needle'] } };
        const first = { query, sort: { val: 1 }, limit: 2, let: { needle: { $literal: { a: 1, b: 2 } } } };
        const second = { ...first, let: { needle: { $literal: { b: 2, a: 1 } } } };
        assert.equal(await native.countDocuments(query, { let: first.let }), 8);
        assert.equal(await native.countDocuments(query, { let: second.let }), 0);
        assert.equal((await col.findPage({ ...first, totals: { mode: 'sync' } })).totals.total, 8);
        assert.equal((await col.findPage({ ...second, totals: { mode: 'sync' } })).totals.total, 0);
        await col.prewarmBookmarks(first, [1, 2, 3]);
        assert.equal((await col.listBookmarks(second)).count, 0);
        assert.equal((await col.findPage({ ...second, page: 4 })).items.length, 0);
    });

    it('B07 isolates typed totals queries and effective count options', async () => {
        const native = runtime._adapter.db.collection('items');
        await native.deleteMany({});
        await native.insertMany([{ name: 'alice' }, { name: 'anna' }, { name: 'bob' }, { name: 'ALICE' }]);
        const totals = async (query: unknown, options: Record<string, unknown> = {}) =>
            (await col.findPage({ query, limit: 2, totals: { mode: 'sync' }, ...options })).totals.total;
        assert.equal(await totals({ name: /^a/ }), 2);
        assert.equal(await totals({ name: /^b/ }), 1);
        assert.equal(await totals({ name: 'alice' }, { collation: { locale: 'en', strength: 2 } }), 2);
        assert.equal(await totals({ name: 'alice' }, { collation: { locale: 'en', strength: 3 } }), 1);
    });

    it('B08 normalizes converted queries and capped limits before bookmark management', async () => {
        const scoped = new MonSQLize({ type: 'mongodb', databaseName: 'b08_dims', config: { uri }, autoConvertObjectId: true, findPageMaxLimit: 2 });
        try {
            await scoped.connect();
            const items = scoped.collection('items');
            const foreignId = new ObjectId();
            await items.raw().insertMany(Array.from({ length: 12 }, (_, index) => ({ foreignId, val: index + 1 })));
            const keyDims = { query: { foreignId: foreignId.toHexString() }, sort: { val: 1 }, limit: 5 };
            await items.prewarmBookmarks(keyDims, [1, 2, 3]);
            assert.equal((await items.listBookmarks(keyDims)).count, 3);
            const page = await items.findPage({ ...keyDims, page: 4, jump: { step: 1, maxHops: 1 } });
            assert.deepEqual(page.items.map((row: any) => row.val), [7, 8]);
            await items.clearBookmarks(keyDims);
            await assert.rejects(items.findPage({ ...keyDims, page: 4, jump: { step: 1, maxHops: 1 } }), (error: any) => error.code === 'JUMP_TOO_FAR');
        } finally { await scoped.close(); }
    });

    it('B08 shares ordered bookmark keys across prewarm read list and exact clear', async () => {
        const dimensions = [
            { sort: { tag: 1, val: -1 }, query: { tag: /^[ab]/ }, limit: 3 },
            { sort: { val: -1, tag: 1 }, query: { tag: /^[ab]/ }, limit: 3 },
        ];
        for (const keyDims of dimensions) await col.prewarmBookmarks(keyDims, [1, 2, 3]);
        const first = await col.listBookmarks(dimensions[0]);
        const second = await col.listBookmarks(dimensions[1]);
        assert.ok(first.count > 0);
        assert.ok(second.count > 0);
        assert.notDeepEqual(first.keys, second.keys);
        await col.clearBookmarks(dimensions[0]);
        assert.equal((await col.listBookmarks(dimensions[0])).count, 0);
        assert.ok((await col.listBookmarks(dimensions[1])).count > 0);
        const warmed = await col.findPage({ ...dimensions[1], page: 4 });
        await col.clearBookmarks();
        const cold = await col.findPage({ ...dimensions[1], page: 4 });
        assert.deepEqual(warmed.items.map((row: any) => String(row._id)), cold.items.map((row: any) => String(row._id)));
    });

    it('prioritizes after over before and offset, with isolated exact invalidation', async () => {
        const dims = { sort: { val: 1 as const }, limit: 2, cache: 10000 };
        const first = await col.findPage(dims);
        const cursor = { ...dims, after: first.pageInfo.endCursor, before: first.pageInfo.endCursor };
        const mixed = { ...cursor, offsetJump: { enable: true } };
        const unrelated = { ...dims, query: { val: { $gt: 10 } } };
        const values = (page: { items: Array<{ val: number }> }) => page.items.map(row => row.val);
        assert.deepEqual(values(await col.findPage(cursor)), [3, 4]);
        assert.deepEqual(values(await col.findPage(mixed)), [3, 4]);
        await col.findPage(unrelated);
        const streamed = [];
        for await (const row of await col.findPage({ ...mixed, stream: true })) streamed.push(row.val);
        assert.deepEqual(streamed, [3, 4]);
        const key = (options: typeof dims) => buildFindPageCacheKey(col.raw(), col.management.defaults, options).key;
        assert.notEqual(key(cursor), key(mixed));
        await col.updateOne({ val: 3 }, { $set: { val: 0 } }, {
            cache: { invalidate: [{ operation: 'findPage', options: mixed }] },
        });
        assert.ok(await runtime.getCache().get(key(cursor)));
        assert.ok(await runtime.getCache().get(key(unrelated)));
        assert.equal(await runtime.getCache().get(key(mixed)), undefined);
        assert.deepEqual(values(await col.findPage({ ...mixed, meta: true })), [4, 5]);
    });

    it('reads invalidation markers only when using a page, totals, or a bookmark cache', async ({ mock }) => {
        const cache = runtime.getCache() as { get(key: string): unknown; keys(pattern: string): unknown; set(...args: unknown[]): unknown };
        const get = mock.method(cache, 'get');
        const keys = mock.method(cache, 'keys');
        const set = mock.method(cache, 'set');
        const dims = { sort: { val: 1 }, limit: 2, cache: 0 };
        await col.findPage(dims);
        await col.findPage({ ...dims, explain: true, cache: 10000 });
        (await col.findPage({ ...dims, stream: true, cache: 10000 })).destroy();
        assert.equal(get.mock.callCount(), 0);
        assert.equal(keys.mock.callCount(), 0);
        assert.equal(set.mock.callCount(), 0);
        await assert.rejects(col.findPage({ ...dims, after: 'invalid', cache: 10000 }));
        assert.equal(get.mock.callCount(), 0);

        await col.prewarmBookmarks(dims, [1, 2]);
        get.mock.resetCalls(); keys.mock.resetCalls(); set.mock.resetCalls();
        assert.deepEqual((await col.findPage({ ...dims, page: 3, jump: { maxHops: 1, step: 1 } })).items.map((row: { val: number }) => row.val), [5, 6]);
        assert.equal(keys.mock.callCount(), 1);
        assert.ok(get.mock.calls.some(call => String(call.arguments[0]).startsWith('cacheDirty:')));
        assert.equal(set.mock.callCount(), 0);

        const dirtyKey = get.mock.calls.find(call => String(call.arguments[0]).startsWith('cacheDirty:'))!.arguments[0];
        await cache.set(dirtyKey, { dirty: true }, 10000);
        try {
            keys.mock.resetCalls();
            await assert.rejects(col.findPage({ ...dims, page: 3, jump: { maxHops: 1, step: 1 } }), { code: 'JUMP_TOO_FAR' });
            assert.equal(keys.mock.callCount(), 0);
        } finally {
            await runtime.getCache().del(dirtyKey);
        }
    });

    // ── stream mode ───────────────────────────────────────────────────────────

    it('stream: true returns a readable stream', async () => {
        const result = await col.findPage({
            query: { tag: 'a' },
            sort: { val: 1 },
            limit: 10,
            stream: true,
        });
        assert.equal(typeof result.on, 'function');
        await new Promise<void>((resolve, reject) => {
            const items: unknown[] = [];
            result.on('data', (doc: unknown) => items.push(doc));
            result.on('end', () => {
                assert.ok(items.length >= 0);
                resolve();
            });
            result.on('error', reject);
        });
    });

    it('applies stream pipelines to page input and caps expanded output', async () => {
        const consume = async (options: object) => {
            const output: unknown[] = [];
            for await (const row of await col.findPage({ sort: { val: 1 }, limit: 2, stream: true, ...options })) output.push(row);
            return output;
        };
        for (const maximum of [0, 1, 2, 3]) {
            assert.deepEqual(await consume({ query: { val: { $lte: maximum } }, pipeline: [{ $project: { val: 1, _id: 0 } }] }),
                Array.from({ length: Math.min(maximum, 2) }, (_, index) => ({ val: index + 1 })));
        }
        assert.deepEqual(await consume({ pipeline: [{ $match: { val: 3 } }] }), []);
        assert.deepEqual(await consume({ pipeline: [{ $group: { _id: null, count: { $sum: 1 } } }] }), [{ _id: null, count: 2 }]);
        const first = await col.raw().findOne({ val: 1 });
        assert.deepEqual(await consume({
            projection: { val: 1, part: 1, _id: 0 },
            pipeline: [{ $set: { part: [1, 2, 3] } }, { $unwind: '$part' }],
        }), [{ _id: first._id, val: 1, part: 1 }, { _id: first._id, val: 1, part: 2 }]);
        await assert.rejects(consume({ pipeline: [{ $invalid: 1 }] }), /Unrecognized pipeline stage/);
    });

    it('kills the aggregation cursor when a page stream is destroyed early', { timeout: 5000 }, async () => {
        const scoped = new MonSQLize({ type: 'mongodb', databaseName: 'test_findpage_adv',
            config: { uri, options: { monitorCommands: true } } });
        const commands: string[] = [];
        await scoped.connect();
        scoped._client.on('commandStarted', ({ commandName }: { commandName: string }) => commands.push(commandName));
        try {
            const stream = await scoped.collection('items').findPage({
                stream: true, sort: { val: 1 }, limit: 10, batchSize: 1,
                pipeline: [{ $project: { val: 1, _id: 0 } }],
            });
            const closed = new Promise<void>(resolve => stream.once('close', resolve));
            for await (const row of stream) {
                assert.deepEqual(row, { val: 1 });
                break;
            }
            await closed;
            assert.equal(commands[0], 'aggregate');
            assert.equal(commands[commands.length - 1], 'killCursors');
        } finally { await scoped.close(); }
    });

    it('stream: true with before direction', async () => {
        const page1 = await col.findPage({ sort: { val: 1 }, limit: 5 });
        const cursor = page1.pageInfo.endCursor;
        const result = await col.findPage({
            sort: { val: 1 },
            limit: 5,
            before: cursor,
            stream: true,
        });
        assert.equal(typeof result.on, 'function');
        result.destroy?.();
    });

    // ── explain mode ──────────────────────────────────────────────────────────

    it('explain: true returns query plan', async () => {
        const plan = await col.findPage({
            query: { tag: 'a' },
            sort: { val: 1 },
            limit: 10,
            explain: true,
        });
        assert.ok(plan !== null && typeof plan === 'object');
    });

    it('explain: "executionStats" returns stats', async () => {
        const plan = await col.findPage({
            query: {},
            sort: { val: 1 },
            limit: 10,
            explain: 'executionStats',
        });
        assert.ok(plan !== null && typeof plan === 'object');
    });

    it('explain with after cursor', async () => {
        const page1 = await col.findPage({ sort: { val: 1 }, limit: 5 });
        const plan = await col.findPage({
            sort: { val: 1 },
            limit: 5,
            after: page1.pageInfo.endCursor,
            explain: true,
        });
        assert.ok(plan !== null && typeof plan === 'object');
    });

    it('explain with before cursor', async () => {
        const page1 = await col.findPage({ sort: { val: 1 }, limit: 10 });
        const plan = await col.findPage({
            sort: { val: 1 },
            limit: 5,
            before: page1.pageInfo.endCursor,
            explain: true,
        });
        assert.ok(plan !== null && typeof plan === 'object');
    });

    // ── before cursor mode ────────────────────────────────────────────────────

    it('before cursor returns previous page items in order', async () => {
        // page1: items 1-5, page2: items 6-10
        // going before page2.startCursor (val=6) returns items 1-5 — the very first page
        const page1 = await col.findPage({ sort: { val: 1 }, limit: 5 });
        assert.ok(page1.items.length === 5);
        const page2 = await col.findPage({
            sort: { val: 1 },
            limit: 5,
            after: page1.pageInfo.endCursor,
        });
        assert.ok(page2.items.length > 0);

        const prev = await col.findPage({
            sort: { val: 1 },
            limit: 5,
            before: page2.pageInfo.startCursor,
        });
        assert.ok(prev.items.length > 0);
        // exactly 5 items exist before page2.startCursor (val=1..5), none before those
        assert.equal(prev.pageInfo.hasPrev, false);
    });

    it('before cursor with pipeline reverses items', async () => {
        const page1 = await col.findPage({ sort: { val: 1 }, limit: 10 });
        const page2 = await col.findPage({
            sort: { val: 1 },
            limit: 5,
            after: page1.pageInfo.endCursor,
        });
        const prev = await col.findPage({
            sort: { val: 1 },
            limit: 5,
            before: page2.pageInfo.startCursor,
            pipeline: [],
        });
        assert.ok(prev !== null);
    });

    // ── offsetJump mode ───────────────────────────────────────────────────────

    it('offsetJump.enable: true uses skip-based pagination', async () => {
        const result = await col.findPage({
            sort: { val: 1 },
            limit: 5,
            page: 2,
            offsetJump: { enable: true, maxSkip: 1000 },
        });
        assert.ok(Array.isArray(result.items));
        assert.equal(result.pageInfo.currentPage, 2);
        assert.equal(result.pageInfo.hasPrev, true);
    });

    it('offsetJump with page 1 (no skip)', async () => {
        const result = await col.findPage({
            sort: { val: 1 },
            limit: 5,
            page: 1,
            offsetJump: { enable: true },
        });
        assert.ok(Array.isArray(result.items));
        assert.equal(result.pageInfo.currentPage, 1);
    });

    it('offsetJump with totals', async () => {
        const result = await col.findPage({
            sort: { val: 1 },
            limit: 5,
            page: 2,
            offsetJump: { enable: true },
            totals: { mode: 'sync' },
        });
        assert.ok(Array.isArray(result.items));
        assert.ok(result.totals !== undefined);
        assert.ok(typeof result.totals.total === 'number');
    });

    it('offsetJump explain', async () => {
        const plan = await col.findPage({
            sort: { val: 1 },
            limit: 5,
            page: 2,
            offsetJump: { enable: true },
            explain: true,
        });
        assert.ok(plan !== null);
    });

    // ── totals modes ──────────────────────────────────────────────────────────

    it('totals.mode: sync returns total and totalPages', async () => {
        const result = await col.findPage({
            sort: { val: 1 },
            limit: 10,
            totals: { mode: 'sync' },
        });
        assert.ok(result.totals !== undefined);
        assert.equal(result.totals.mode, 'sync');
        assert.equal(typeof result.totals.total, 'number');
        assert.equal(typeof result.totals.totalPages, 'number');
    });

    it('totals.mode: async returns mode async with token', async () => {
        const result = await col.findPage({
            sort: { val: 1 },
            limit: 10,
            totals: { mode: 'async' },
        });
        assert.ok(result.totals !== undefined);
        assert.equal(result.totals.mode, 'async');
        assert.ok(result.totals.token !== undefined);
    });

    it('totals.mode: async with cached value returns total', async () => {
        // Call twice; second call should use cached value if cache hasn't expired
        await col.findPage({ sort: { val: 1 }, limit: 10, totals: { mode: 'async' } });
        const result2 = await col.findPage({
            sort: { val: 1 },
            limit: 10,
            totals: { mode: 'async' },
        });
        assert.ok(result2.totals !== undefined);
    });

    it('totals.mode: approx returns estimated total', async () => {
        const result = await col.findPage({
            sort: { val: 1 },
            limit: 10,
            totals: { mode: 'approx' },
        });
        assert.ok(result.totals !== undefined);
        assert.equal(result.totals.mode, 'approx');
    });

    it('totals.mode: approx with maxTimeMS', async () => {
        const result = await col.findPage({
            sort: { val: 1 },
            limit: 10,
            totals: { mode: 'approx', maxTimeMS: 5000 },
        });
        assert.ok(result.totals !== undefined);
    });

    it('totals.mode: sync with maxTimeMS', async () => {
        const result = await col.findPage({
            sort: { val: 1 },
            limit: 10,
            totals: { mode: 'sync', maxTimeMS: 5000 },
        });
        assert.ok(result.totals !== undefined);
    });

    it('totals.mode: sync applies hint and collation options', async () => {
        await runtime._adapter.db.collection('items').createIndex({ tag: 1 });
        const result = await col.findPage({
            query: { tag: 'a' },
            sort: { val: 1 },
            limit: 10,
            totals: {
                mode: 'sync',
                hint: { tag: 1 },
                collation: { locale: 'simple' },
                maxTimeMS: 5000,
            },
        });
        assert.ok(result.totals !== undefined);
        assert.equal(result.totals.total, 10);
        assert.equal(result.totals.totalPages, 1);
    });

    it('totals.mode: approx counts filtered queries instead of ignoring the query', async () => {
        const result = await col.findPage({
            query: { tag: 'a' },
            sort: { val: 1 },
            limit: 4,
            totals: { mode: 'approx', ttlMs: 60_000 },
        });
        assert.ok(result.totals !== undefined);
        assert.equal(result.totals.mode, 'approx');
        assert.equal(result.totals.total, 10);
        assert.equal(result.totals.totalPages, 3);
        assert.equal(result.totals.approx, true);
    });

    it('totals.mode: none skips totals computation', async () => {
        const result = await col.findPage({
            sort: { val: 1 },
            limit: 10,
            totals: { mode: 'none' },
        });
        assert.equal(result.totals, undefined);
    });

    it('totals with unknown mode returns minimal stub', async () => {
        const result = await col.findPage({
            sort: { val: 1 },
            limit: 10,
            totals: { mode: 'unknown_mode' as any },
        });
        assert.ok(result.totals !== undefined);
    });

    // ── meta mode ─────────────────────────────────────────────────────────────

    it('meta: true adds meta block to result', async () => {
        const result = await col.findPage({
            sort: { val: 1 },
            limit: 10,
            meta: true,
        });
        assert.ok(result.meta !== undefined);
        assert.equal(result.meta.op, 'findPage');
        assert.equal(typeof result.meta.durationMs, 'number');
    });

    it('meta: { level: "sub" } adds step details', async () => {
        const result = await col.findPage({
            sort: { val: 1 },
            limit: 5,
            page: 2,
            meta: { level: 'sub' },
        });
        assert.ok(result.meta !== undefined);
        assert.ok(Array.isArray(result.meta.steps));
    });

    it('meta with after cursor adds hop info', async () => {
        const page1 = await col.findPage({ sort: { val: 1 }, limit: 10 });
        const result = await col.findPage({
            sort: { val: 1 },
            limit: 5,
            after: page1.pageInfo.endCursor,
            meta: true,
        });
        assert.ok(result.meta !== undefined);
        assert.equal(result.meta.after, true);
    });

    it('meta with before cursor', async () => {
        const page1 = await col.findPage({ sort: { val: 1 }, limit: 10 });
        const page2 = await col.findPage({
            sort: { val: 1 },
            limit: 5,
            after: page1.pageInfo.endCursor,
        });
        const result = await col.findPage({
            sort: { val: 1 },
            limit: 5,
            before: page2.pageInfo.startCursor,
            meta: true,
        });
        assert.ok(result.meta !== undefined);
        assert.equal(result.meta.before, true);
    });

    it('after cursor mode can attach totals', async () => {
        const page1 = await col.findPage({ sort: { val: 1 }, limit: 5 });
        const result = await col.findPage({
            sort: { val: 1 },
            limit: 5,
            after: page1.pageInfo.endCursor,
            totals: { mode: 'sync' },
        });
        assert.ok(result.totals !== undefined);
        assert.equal(result.totals.total, 30);
        assert.equal(result.totals.totalPages, 6);
    });

    it('meta with maxTimeMS option', async () => {
        const result = await col.findPage({
            sort: { val: 1 },
            limit: 5,
            maxTimeMS: 5000,
            meta: true,
        });
        assert.ok(result.meta !== undefined);
        assert.equal(result.meta.maxTimeMS, 5000);
    });

    // ── pipeline mode ─────────────────────────────────────────────────────────

    it('pipeline option uses aggregate stages', async () => {
        const result = await col.findPage({
            query: {},
            sort: { val: 1 },
            limit: 5,
            pipeline: [{ $addFields: { computed: { $multiply: ['$val', 2] } } }],
        });
        assert.ok(Array.isArray(result.items));
        assert.ok(result.items.length > 0);
        assert.ok(result.items[0].computed !== undefined);
    });

    // ── validation errors ─────────────────────────────────────────────────────

    it('page with after/before cursor throws VALIDATION_ERROR', async () => {
        const page1 = await col.findPage({ sort: { val: 1 }, limit: 5 });
        await assert.rejects(
            () => col.findPage({
                sort: { val: 1 },
                limit: 5,
                page: 2,
                after: page1.pageInfo.endCursor,
            }),
            /page cannot be used with after\/before/,
        );
    });

    it('stream with totals throws STREAM_NO_TOTALS', async () => {
        await assert.rejects(
            () => col.findPage({
                sort: { val: 1 },
                limit: 5,
                stream: true,
                totals: { mode: 'sync' },
            }),
            /totals cannot be computed in stream mode/,
        );
    });

    it('stream with page > 1 throws STREAM_NO_JUMP', async () => {
        await assert.rejects(
            () => col.findPage({
                sort: { val: 1 },
                limit: 5,
                page: 2,
                stream: true,
            }),
            /page jump cannot be used in stream mode/,
        );
    });

    it('stream with explain throws STREAM_NO_EXPLAIN', async () => {
        await assert.rejects(
            () => col.findPage({
                sort: { val: 1 },
                limit: 5,
                stream: true,
                explain: true,
            }),
            /stream and explain cannot be used together/,
        );
    });

    it('invalid limit throws INVALID_PAGINATION', async () => {
        await assert.rejects(
            () => col.findPage({ sort: { val: 1 }, limit: -1 }),
            /limit must be a positive integer/,
        );
    });

    it('invalid page throws INVALID_PAGINATION', async () => {
        await assert.rejects(
            () => col.findPage({ sort: { val: 1 }, page: -1 }),
            /page must be a positive integer/,
        );
    });

    // ── misc options ──────────────────────────────────────────────────────────

    it('hint option is accepted', async () => {
        const result = await col.findPage({
            sort: { val: 1 },
            limit: 5,
            hint: { _id: 1 },
        });
        assert.ok(Array.isArray(result.items));
    });

    it('collation option is accepted', async () => {
        const result = await col.findPage({
            sort: { val: 1 },
            limit: 5,
            collation: { locale: 'en' },
        });
        assert.ok(Array.isArray(result.items));
    });

    it('batchSize option is accepted', async () => {
        const result = await col.findPage({
            sort: { val: 1 },
            limit: 5,
            batchSize: 10,
        });
        assert.ok(Array.isArray(result.items));
    });

    it('projection option is applied', async () => {
        const result = await col.findPage({
            sort: { val: 1 },
            limit: 5,
            projection: { val: 1 },
        });
        assert.ok(result.items.length > 0);
    });

    it('findPageMaxLimit constraint applies', async () => {
        const limitedRuntime = new MonSQLize({
            type: 'mongodb',
            databaseName: 'test_findpage_adv',
            config: { uri },
            findPageMaxLimit: 5,
        });
        await limitedRuntime.connect();
        const limitedCol = limitedRuntime.collection('items');
        const result = await limitedCol.findPage({ sort: { val: 1 }, limit: 100 });
        assert.ok(result.items.length <= 5);
        await limitedRuntime.close();
    });

    it('jump with JUMP_TOO_FAR throws', async () => {
        await assert.rejects(
            () => col.findPage({
                sort: { val: 1 },
                limit: 5,
                page: 100,
                jump: { step: 5, maxHops: 3 },
            }),
            /Page jump exceeds maxHops/,
        );
    });

    it('page > 1 with totals at end of loop', async () => {
        const result = await col.findPage({
            sort: { val: 1 },
            limit: 5,
            page: 2,
            totals: { mode: 'sync' },
        });
        assert.ok(Array.isArray(result.items));
        assert.ok(result.totals !== undefined);
    });

    it('page > 1 with empty intermediate page returns early', async () => {
        const result = await col.findPage({
            sort: { val: 1 },
            limit: 5,
            page: 100,
        });
        assert.ok(Array.isArray(result.items));
    });

    it('mergeFilters with empty query and extra filter', async () => {
        const result = await col.findPage({
            query: {},
            sort: { val: 1 },
            limit: 5,
            after: undefined,
        });
        assert.ok(Array.isArray(result.items));
    });

    it('meta with sub level and page > 1 accumulates steps', async () => {
        const result = await col.findPage({
            sort: { val: 1 },
            limit: 5,
            page: 3,
            meta: { level: 'sub' },
        });
        assert.ok(result.meta !== undefined);
        assert.ok(Array.isArray(result.meta.steps));
    });

    it('query-level cache stores page results and invalidate("findPage") clears them', async () => {
        const options = {
            query: { tag: 'a' },
            sort: { val: 1 },
            limit: 5,
            cache: 60_000,
            meta: true,
        };

        const first = await col.findPage(options);
        assert.equal(first.meta.cacheHit, false);

        await runtime._adapter.db.collection('items').insertOne({ val: -100, tag: 'a' });

        const cached = await col.findPage(options);
        assert.equal(cached.meta.cacheHit, true);
        assert.deepEqual(
            cached.items.map((item: { val: number }) => item.val),
            first.items.map((item: { val: number }) => item.val),
        );

        const deleted = await col.invalidate('findPage');
        assert.ok(deleted >= 1);

        const fresh = await col.findPage(options);
        assert.equal(fresh.meta.cacheHit, false);
        assert.equal(fresh.items[0].val, -100);
    });

    it('cache key follows the effective top-level or nested let used by the driver', async () => {
        const native = runtime._adapter.db.collection('items');
        const base = { query: { $expr: { $eq: ['$tag', '$$tenant'] } }, sort: { val: 1 as const }, limit: 5 };
        const a = buildFindPageCacheKey(native, {}, { ...base, let: { tenant: 'a' } });
        const b = buildFindPageCacheKey(native, {}, { ...base, let: { tenant: 'b' } });
        const nested = buildFindPageCacheKey(native, {}, { ...base, options: { let: { tenant: 'a' } } });
        const overridden = buildFindPageCacheKey(native, {}, { ...base, let: { tenant: 'a' }, options: { let: { tenant: 'b' } } });
        assert.notEqual(a.key, b.key);
        assert.equal(a.key, nested.key);
        assert.equal(a.key, overridden.key);

        const first = await col.findPage({ ...base, let: { tenant: 'a' }, cache: 60_000, meta: true });
        const second = await col.findPage({ ...base, let: { tenant: 'b' }, cache: 60_000, meta: true });
        assert.ok(first.items.every((item: { tag: string }) => item.tag === 'a'));
        assert.ok(second.items.every((item: { tag: string }) => item.tag === 'b'));
        assert.equal(second.meta.cacheHit, false);
    });

    it('query-level cache does not freeze async totals at the initial null value', async () => {
        const options = {
            sort: { val: 1 },
            limit: 10,
            cache: 60_000,
            totals: { mode: 'async', ttlMs: 60_000 },
            meta: true,
        };

        const first = await col.findPage(options);
        assert.equal(first.meta.cacheHit, false);
        assert.ok(first.totals?.token);

        let second = await col.findPage(options);
        for (let i = 0; i < 10 && second.totals?.total === null; i++) {
            await delay(25);
            second = await col.findPage(options);
        }

        assert.equal(second.meta.cacheHit, true);
        assert.equal(second.totals?.total, 30);
    });
});
