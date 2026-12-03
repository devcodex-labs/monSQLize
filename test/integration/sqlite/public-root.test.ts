import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import type MonSQLize from '../../../types/monsqlize';
import type { MonSQLizeError } from '../../../types/base';
import type { NativeConnection, NativeLease } from '../../../src/adapters/sqlite/native';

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

    test(format + ' default SQLite entry: public.sqlite-mapping-sql-session', options, async t => {
        const native: { open(options: object): Promise<NativeConnection> } = require('@monsqlize/sqlite-native');
        const memory = { name: randomUUID() }, archive = { name: randomUUID() };
        const oracle = await native.open({ memory });
        t.after(() => oracle.close());
        const archiveOracle = await native.open({ memory: archive });
        t.after(() => archiveOracle.close());
        await archiveOracle.execute('CREATE TABLE audit(id INTEGER PRIMARY KEY)');
        await oracle.execute('CREATE TABLE orders_table(id INTEGER PRIMARY KEY,n INTEGER NOT NULL,enabled INTEGER,at_ms INTEGER,oid TEXT,big TEXT,x TEXT)');
        const oid = '000000000000000000000001', big = '9007199254740993';
        await oracle.execute('INSERT INTO orders_table VALUES(?,?,?,?,?,?,?)', [10, 2, 1, 0, oid, big, null]);
        const Constructor: typeof MonSQLize = format === 'cjs' ? cjs
            : (await import(pathToFileURL(resolve(__dirname, '../../../dist/esm/index.mjs')).href)).default;
        const root = new Constructor({ type: 'sqlite', databaseName: 'app', config: {
            source: { memory }, capture: { mode: 'off' }, databases: { archive: { memory: archive } },
            mappings: { '["app","orders"]': { mode: 'table', table: 'orders_table', key: { kind: 'scalar', columns: ['id'], codecs: ['number'] },
                fields: { n: { column: 'n', type: 'number' }, enabled: { column: 'enabled', type: 'boolean' }, at: { column: 'at_ms', type: 'date' },
                    oid: { column: 'oid', type: 'objectId' }, big: { column: 'big', type: 'bigint' }, x: { column: 'x', type: 'string' } } } },
        } });
        t.after(() => root.close());
        await root.connect();
        const db = root.db(), orders = db.collection('orders'), documents = db.collection('orders_documents');
        const seed = await orders.findOne({ _id: 10 });
        assert.ok(seed);
        assert.equal(seed._id, 10);
        assert.equal(seed.n, 2);
        assert.equal(seed.enabled, true);
        assert.deepEqual(seed.at, new Date(0));
        assert.equal(seed.oid.toHexString(), oid);
        assert.equal(seed.big, 9007199254740993n);
        assert.equal(seed.x, null);

        for (const commit of [false, true]) {
            const id = commit ? 20 : 30;
            const tx = await root.startSession();
            try {
                await tx.start();
                const settings = { session: tx.session };
                await assert.rejects(root.db('archive').sql('INSERT INTO audit(id) VALUES(?)', [id], settings), { code: 'TRANSACTION_SCOPE_MISMATCH' });
                assert.deepEqual((await archiveOracle.execute('SELECT id FROM audit')).rows, []);
                assert.deepEqual(await orders.insertOne({ _id: id, n: 3, big: 9007199254740993n }, settings), { acknowledged: true, insertedId: id });
                assert.deepEqual(await orders.findOne({ _id: id }, settings), { _id: id, n: 3, big: 9007199254740993n });
                assert.deepEqual((await db.sql('SELECT id,n,big,x FROM orders_table WHERE id=?', [id], settings)).rows,
                    [{ id, n: 3, big, x: null }]);
                await assert.rejects(db.sql('INSERT INTO orders_table(id,n,x) VALUES(?,?,?)', [id + 2, 5], settings), (error: unknown) => {
                    const { code, context } = error as MonSQLizeError;
                    return code === 'SQL_BINDING_INVALID' && context?.phase === 'validate'
                        && context.outcome === 'not-started' && context.transactionId === tx.session.id;
                });
                const inserted = await db.sql('INSERT INTO orders_table(id,n,x) VALUES(?,?,?)', [id + 1, 4, null], settings);
                assert.equal(inserted.changes, 1n);
                const sqlRow = await orders.findOne({ _id: id + 1 }, settings);
                assert.deepEqual(sqlRow, { _id: id + 1, n: 4, enabled: null, at: null, oid: null, big: null, x: null });
                await documents.insertOne({ _id: id, a: 1 }, settings);
                await documents.insertOne({ _id: id + 1, b: null }, settings);
                assert.deepEqual(await documents.findOne({ _id: id }, settings), { _id: id, a: 1 });
                assert.deepEqual(await documents.findOne({ _id: id + 1 }, settings), { _id: id + 1, b: null });
                const rawJson = (await db.sql('SELECT doc FROM orders_documents ORDER BY doc', [], { ...settings, rowMode: 'array' })).rows.map(row => {
                    assert.ok(Array.isArray(row) && typeof row[0] === 'string');
                    return JSON.parse(row[0]);
                });
                assert.deepEqual(rawJson, [{ _id: id, a: 1 }, { _id: id + 1, b: null }]);
                if (commit) await tx.commit(); else await tx.abort();
            } finally { await tx.end(); }
            assert.deepEqual((await oracle.execute('SELECT id,n,big,x FROM orders_table WHERE id BETWEEN ? AND ? ORDER BY id', [id, id + 2])).rows,
                commit ? [[20n, 3n, big, null], [21n, 4n, null, null]] : []);
            if (!commit) assert.deepEqual((await oracle.execute("SELECT name FROM sqlite_schema WHERE name='orders_documents'")).rows, []);
        }
        const committedDocs = (await oracle.execute('SELECT doc FROM orders_documents ORDER BY doc')).rows;
        assert.deepEqual(committedDocs.map(([doc]) => JSON.parse(doc as string)), [{ _id: 20, a: 1 }, { _id: 21, b: null }]);
    });

    for (const sample of [
        { fault: 'commit-lost', atomic: false, session: false, committed: false, writes: 2, known: [1n], outcome: 'unknown', index: 1 },
        { fault: 'commit-confirmed', atomic: false, session: false, committed: true, writes: 2, known: [1n, 2n], outcome: 'partial', index: 1 },
        { fault: 'last-commit-confirmed', atomic: false, session: false, committed: true, writes: 2, known: [1n, 2n], outcome: 'committed', index: 1 },
        { fault: 'session-inspect', atomic: false, session: true, committed: false, writes: 1, known: [1n], outcome: 'unknown', index: 1 },
        { fault: 'atomic-commit-lost', atomic: true, session: false, committed: false, writes: 3, known: [], outcome: 'unknown', index: undefined },
        { fault: 'atomic-commit-confirmed', atomic: true, session: false, committed: true, writes: 3, known: [1n, 2n, 3n], outcome: 'committed', index: undefined },
        { fault: 'atomic-session-inspect', atomic: true, session: true, committed: false, writes: 0, known: [], outcome: 'unknown', index: 1 },
    ]) {
        test(format + ' SQLite script reports the native settlement boundary: ' + sample.fault, options, async t => {
            const native: {
                open(options: object): Promise<NativeConnection>;
                runtime: { claimConnection(connection: NativeConnection, options: object): Promise<NativeLease> };
            } = require('@monsqlize/sqlite-native');
            const memory = { name: randomUUID() };
            const oracle = await native.open({ memory });
            t.after(() => oracle.close());
            await oracle.execute('CREATE TABLE script_items(id INTEGER PRIMARY KEY)');
            const Constructor: typeof MonSQLize = format === 'cjs' ? cjs
                : (await import(pathToFileURL(resolve(__dirname, '../../../dist/esm/index.mjs')).href)).default;
            const root = new Constructor({ type: 'sqlite', databaseName: 'app', config: {
                source: { memory }, capture: { mode: 'off' },
                mappings: { '["app","items"]': { mode: 'table', table: 'script_items',
                    key: { kind: 'scalar', columns: ['id'], codecs: ['number'] } } },
            } });
            t.after(() => root.close());
            const ids = sample.fault === 'last-commit-confirmed' ? [1, 2] : [1, 2, 3];
            const sql = ids.map(id => ({ text: 'INSERT INTO script_items VALUES (' + id + ')' }));
            const expectedCommits = sample.session ? 0 : sample.atomic ? 1 : 2;
            let writes = 0, commits = 0, armed = false;
            const ioError = Object.assign(new Error('Injected failure at the SQLite native return boundary'), {
                code: 10,
            });
            const knownCommitError = Object.assign(new Error('Injected post-commit delivery failure'), {
                code: 'DATABASE_ERROR', nativeState: { autocommit: true, transactionState: 0, succeeded: true },
            });
            const original = native.runtime;
            native.runtime = { ...original, async claimConnection(connection, settings) {
                const lease = await original.claimConnection(connection, settings);
                return {
                    ...lease,
                    async execute(...args) {
                        const result = await lease.execute(...args);
                        if (armed && sql.some(item => item.text === args[0])) writes++;
                        return result;
                    },
                    async inspectSql(...args) {
                        const result = await lease.inspectSql(...args);
                        if (armed && sample.session && args[0] === sql[1].text) throw ioError;
                        return result;
                    },
                    async commitBefore(...args) {
                        await lease.commitBefore(...args);
                        if (armed && ++commits === expectedCommits) throw sample.committed ? knownCommitError : ioError;
                    },
                };
            } };
            try { await root.connect(); } finally { native.runtime = original; }
            const db = root.db();
            const tx = sample.session ? await root.startSession() : undefined;
            if (tx) {
                await tx.start();
                await db.sql('INSERT INTO script_items VALUES (99)', [], { session: tx.session });
            }
            armed = true;
            try {
                const error = await db.sql(sql, { atomic: sample.atomic, session: tx?.session }).then(
                    () => assert.fail('Faulted SQLite script returned success'),
                    (failure: MonSQLizeError) => failure,
                );
                assert.equal(writes, sample.writes);
                assert.equal(commits, expectedCommits);
                assert.equal(error.code, !tx && !sample.committed ? 'COMMIT_OUTCOME_UNKNOWN' : 'DATABASE_ERROR');
                assert.equal(error.context?.backend, 'sqlite');
                assert.equal(error.context?.phase, tx ? 'validate' : sample.committed ? 'post' : 'commit');
                assert.equal(error.context?.outcome, sample.outcome);
                assert.equal(error.context?.statementIndex, sample.index);
                assert.equal(error.context?.transactionId, tx?.id);
                assert.equal(error.context?.nativeCode, sample.committed ? 'DATABASE_ERROR' : 10);
                const results = error.context?.partialResult as Array<{ lastInsertRowid: bigint; changes: bigint }>;
                assert.deepEqual(results.map(result => [result.lastInsertRowid, result.changes]),
                    sample.known.map(id => [id, 1n]));
                if (sample.outcome === 'partial') {
                    const statement = error.cause as MonSQLizeError;
                    assert.equal(statement.context?.outcome, 'committed');
                    assert.equal(statement.context?.phase, 'post');
                    assert.strictEqual(statement.cause, knownCommitError);
                }
                if (!sample.session && sample.outcome !== 'partial') {
                    assert.strictEqual(error.cause, sample.committed ? knownCommitError : ioError);
                }
                if (tx) await assert.rejects(db.sql('SELECT id FROM script_items', [], { session: tx.session }), {
                    code: 'INVALID_OPERATION', message: /transaction has stopped accepting operations/,
                });
            } finally {
                armed = false;
                await tx?.end();
            }
            assert.deepEqual((await oracle.execute('SELECT id FROM script_items ORDER BY id')).rows,
                tx ? [] : ids.slice(0, sample.writes).map(id => [BigInt(id)]));
        });
    }

    test('published ' + format + ' SQLite prepared cancellation releases the active session', options, async t => {
        const native: { open(options: object): Promise<NativeConnection> } = require('@monsqlize/sqlite-native');
        const memory = { name: randomUUID() };
        const oracle = await native.open({ memory });
        t.after(() => oracle.close());
        await oracle.execute('CREATE TABLE items(id INTEGER PRIMARY KEY,v TEXT NOT NULL)');
        await oracle.execute("INSERT INTO items VALUES(1,'a'),(2,'b')");
        const Constructor: typeof MonSQLize = format === 'cjs' ? cjs
            : (await import(pathToFileURL(resolve(__dirname, '../../../dist/esm/index.mjs')).href)).default;
        const root = new Constructor({ type: 'sqlite', databaseName: 'app', config: {
            source: { memory }, capture: { mode: 'off' },
            mappings: { '["app","items"]': { mode: 'table', table: 'items', key: { kind: 'scalar', columns: ['id'], codecs: ['number'] },
                fields: { v: { column: 'v', type: 'string' } } } },
        } });
        t.after(() => root.close());
        await root.connect();
        const tx = await root.startSession(), db = root.db();
        try {
            await tx.start();
            const session = tx.session;
            await db.sql('UPDATE items SET v=? WHERE id=1', ['prior'], { session });
            const statement = await db.prepare('UPDATE items SET v=? RETURNING id', { session });
            try {
                const controller = new AbortController();
                const iterator = statement.iterate(['discard'], { signal: controller.signal })[Symbol.asyncIterator]();
                assert.equal((await iterator.next()).done, false);
                controller.abort();
                const read = await db.sql('SELECT v FROM items ORDER BY id', [], { session, maxTimeMS: 1000 });
                assert.deepEqual(read.rows, [{ v: 'prior' }, { v: 'b' }]);
                await assert.rejects(iterator.next(), (error: unknown) => {
                    const { code, context } = error as MonSQLizeError;
                    return code === 'OPERATION_CANCELLED' && context?.phase === 'execute'
                        && context.outcome === 'rolled-back' && context.transactionId === session.id;
                });
                await tx.commit();
            } finally { await statement.finalize(); }
        } finally { await tx.end(); }
        assert.deepEqual((await oracle.execute('SELECT v FROM items ORDER BY id')).rows, [['prior'], ['b']]);
    });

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
        await old.insertOne({ _id: 7, label: '\u8ba2\u5355\0😀', missing: undefined, binary: Buffer.from([0, 255]) });
        const value = await root.db().collection('items').findOne({ _id: 7, label: '\u8ba2\u5355\0😀' });
        assert.equal(value?.label, '\u8ba2\u5355\0😀');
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
        assert.equal((await old.findOne({ _id: 7 }))?.label, '\u8ba2\u5355\0😀');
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
