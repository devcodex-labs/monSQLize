import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import type MonSQLize from '../../../types/monsqlize';
import type { NativeConnection } from '../../../src/adapters/sqlite/native';

const installed = (() => { try { require.resolve('@monsqlize/sqlite-native'); return true; } catch { return false; } })();
const options = { skip: !installed };
const cjs: typeof MonSQLize = require('../../../dist/cjs/index.cjs');
const { runPublicBusiness } = require('../../contracts/public-business.cjs');

for (const format of ['cjs', 'esm'] as const) {
    for (const caseId of ['public.document-roundtrip', 'public.transaction-abort', 'public.transaction-commit', 'public.with-transaction']) {
        test(format + ' default SQLite entry: ' + caseId, options, async t => {
            const native: { open(options: object): Promise<NativeConnection> } = require('@monsqlize/sqlite-native');
            const memory = { name: randomUUID() };
            const oracle = await native.open({ memory });
            t.after(() => oracle.close());
            const Constructor: typeof MonSQLize = format === 'cjs' ? cjs
                : (await import(pathToFileURL(resolve(__dirname, '../../../dist/esm/index.mjs')).href)).default;
            const result = await runPublicBusiness({ Constructor, caseId,
                config: { type: 'sqlite', databaseName: 'app', config: { source: { memory }, capture: { mode: 'off' } } } });
            assert.equal(result.namespace.db, 'app');
            if (caseId === 'public.transaction-abort') {
                const tables = await oracle.execute("SELECT name FROM sqlite_schema WHERE name = 'w10_public_items' AND type = 'table'");
                if (tables.rows.length) assert.deepEqual((await oracle.execute('SELECT doc FROM main.w10_public_items')).rows, []);
                return;
            }
            const { rows } = await oracle.execute('SELECT doc FROM main.w10_public_items');
            assert.equal(rows.length, 1);
            const encoded = rows[0]![0];
            assert.ok(typeof encoded === 'string');
            assert.deepEqual(JSON.parse(encoded), result.document);
        });
    }

    test('published ' + format + ' SQLite root uses the unified methods and isolates aliases', options, async t => {
        const Constructor: typeof MonSQLize = format === 'cjs' ? cjs
            : (await import(pathToFileURL(resolve(__dirname, '../../../dist/esm/index.mjs')).href)).default;
        const root = new Constructor({ type: 'sqlite', databaseName: 'app', config: {
            source: { memory: { name: randomUUID() } },
            databases: { archive: { memory: { name: randomUUID() } } }, capture: { mode: 'off' },
        } });
        t.after(() => root.close());
        assert.throws(() => root.collection('items'), { code: 'NOT_CONNECTED' });
        const first = root.connect();
        assert.equal(first, root.connect());
        const { collection, instance } = await first;
        assert.equal(instance, root);
        const old = collection('items');
        await old.insertOne({ _id: 7, label: '订单\0😀', missing: undefined, binary: Buffer.from([0, 255]) });
        const value = await root.db().collection('items').findOne({ _id: 7, label: '订单\0😀' });
        assert.equal(value?.label, '订单\0😀');
        assert.ok(Object.prototype.hasOwnProperty.call(value, 'missing'));
        assert.deepEqual(value?.binary, Buffer.from([0, 255]));
        await old.insertOne({ _id: 8, x: { $gt: 1 } });
        await assert.rejects(old.findOne({ x: { $gt: 1 } }), { code: 'INVALID_OPERATION' });
        let getterReads = 0;
        const changingQuery = Object.defineProperty({}, 'x', {
            enumerable: true, get: () => ++getterReads === 1 ? 0 : { $gt: 1 },
        });
        assert.equal(await old.findOne(changingQuery), null);
        assert.equal(getterReads, 1, 'query admission and equality must use the same snapshot');
        await root.use('archive').collection('items').insertOne({ _id: 7, label: 'archive' });
        assert.equal((await root.scopedCollection('items', { database: 'archive' }).findOne({ _id: 7 }))?.label, 'archive');
        assert.throws(() => root.db('unregistered'), { code: 'INVALID_DATABASE_NAME' });
        const raw = old.raw(); await raw.close();
        assert.equal((await old.findOne({ _id: 7 }))?.label, '订单\0😀');
        await root.close();
        assert.throws(() => old.findOne({ _id: 7 }), { code: 'CONNECTION_CLOSED' });
        await root.connect();
        assert.equal(await root.collection('items').findOne({ _id: 7 }), null);
    });

    test('published ' + format + ' close waits for an accepted transaction callback and refuses late pending start', options, async t => {
        const native: { open(options: object): Promise<NativeConnection> } = require('@monsqlize/sqlite-native');
        const name = randomUUID(), oracle = await native.open({ memory: { name } });
        await oracle.execute('CREATE TABLE events(id INTEGER PRIMARY KEY,v TEXT)');
        const Constructor: typeof MonSQLize = format === 'cjs' ? cjs
            : (await import(pathToFileURL(resolve(__dirname, '../../../dist/esm/index.mjs')).href)).default;
        const root = new Constructor({ type: 'sqlite', databaseName: 'app', config: {
            source: { memory: { name } }, capture: { mode: 'off' },
            mappings: { '["app","events"]': { mode: 'table', table: 'events', key: { kind: 'scalar', columns: ['id'] } } },
        } });
        let entered!: () => void, release!: () => void;
        const accepted = new Promise<void>(resolve => { entered = resolve; });
        const barrier = new Promise<void>(resolve => { release = resolve; });
        t.after(async () => { release(); await root.close(); await oracle.close(); });
        await root.connect();
        await root.collection('events').findOne({ _id: -1 });
        const pending = await root.startSession({ timeout: 0 });
        let callbacks = 0;
        const operation = root.withTransaction(async transaction => {
            callbacks++;
            await root.collection('events').insertOne({ _id: 11, v: 'accepted-callback' }, { session: transaction.session });
            entered();
            await barrier;
            return 'committed-result';
        }, { timeout: 0, enableRetry: false });
        let admissionTimer: ReturnType<typeof setTimeout> | undefined;
        try {
            await Promise.race([accepted, new Promise<never>((_, reject) => {
                admissionTimer = setTimeout(() => reject(new Error('transaction did not reach the callback barrier')), 5000);
            })]);
            let closed = false;
            const closing = root.close().then(() => { closed = true; });
            await new Promise<void>(resolve => setImmediate(resolve));
            assert.equal(closed, false, 'close must retain the whole accepted callback');
            await assert.rejects(pending.start(), { code: 'CONNECTION_CLOSED' });
            release();
            assert.equal(await operation, 'committed-result');
            await closing;
            assert.equal(callbacks, 1);
            assert.deepEqual((await oracle.execute('SELECT id,v FROM events')).rows, [[11n, 'accepted-callback']]);
        } finally { clearTimeout(admissionTimer); release(); await operation.catch(() => {}); }
    });
}

test('published SQLite table methods retain logical presence, native defaults and exact equality', options, async t => {
    const native: { open(options: object): Promise<NativeConnection> } = require('@monsqlize/sqlite-native');
    const name = randomUUID(), oracle = await native.open({ memory: { name } });
    t.after(() => oracle.close());
    await oracle.execute("CREATE TABLE orders(id INTEGER PRIMARY KEY,x TEXT,y TEXT DEFAULT 'default',g INTEGER GENERATED ALWAYS AS(length(y)) STORED)");
    const root = new cjs({ type: 'sqlite', databaseName: 'app', config: { source: { memory: { name } }, capture: { mode: 'off' },
        mappings: { '["app","orders"]': { mode: 'table', table: 'orders', key: { kind: 'scalar', columns: ['id'] } } },
    } });
    t.after(() => root.close()); await root.connect();
    const orders = root.collection('orders');
    await orders.insertOne({ _id: 10 });
    await orders.insertOne({ _id: 11, x: undefined });
    await orders.insertOne({ _id: 12, x: null });
    assert.deepEqual(await orders.findOne({ _id: 10 }), { _id: 10, y: 'default', g: 7 });
    assert.deepEqual(await orders.findOne({ _id: 11 }), { _id: 11, x: undefined, y: 'default', g: 7 });
    assert.deepEqual(await orders.findOne({ _id: 12 }), { _id: 12, x: null, y: 'default', g: 7 });
    assert.equal(await orders.findOne({ _id: 12, x: 'no' }), null);
    let getterReads = 0;
    const changingQuery = Object.defineProperty({}, 'x', {
        enumerable: true, get: () => ++getterReads === 1 ? 0 : { $gt: 1 },
    });
    assert.equal(await orders.findOne(changingQuery), null);
    assert.equal(getterReads, 1, 'table query admission must use the captured input');
    await assert.rejects(orders.findOne({ x: { $gt: 1 } }), { code: 'INVALID_OPERATION' });
    assert.deepEqual((await oracle.execute('SELECT id,x,typeof(x),y,g FROM orders ORDER BY id')).rows,
        [[10n, null, 'null', 'default', 7n], [11n, null, 'null', 'default', 7n], [12n, null, 'null', 'default', 7n]]);
});
