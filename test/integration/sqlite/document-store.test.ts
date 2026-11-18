import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { ObjectId } from 'bson';
import { normalizeSQLiteConfig } from '../../../src/adapters/sqlite/config';
import { openSQLiteResources } from '../../../src/adapters/sqlite/native';
import { initializeSQLiteCatalog } from '../../../src/adapters/sqlite/catalog';
import { attachSQLiteSource } from '../../../src/adapters/sqlite/connection';
import { SQLiteDocumentStore } from '../../../src/adapters/sqlite/document-store';
import type { SqlExecutionContext } from '../../../src/core/runtime/sql-port';

const installed = (() => { try { require.resolve('@monsqlize/sqlite-native'); return true; } catch { return false; } })();
const options = { skip: !installed };

async function fixture(t: TestContext) {
    const config = normalizeSQLiteConfig({ source: { memory: { name: randomUUID() } }, capture: { mode: 'off' } }, 'app');
    const resources = await openSQLiteResources(config.source, config);
    const binding = await initializeSQLiteCatalog(resources);
    const source = attachSQLiteSource(resources, binding, 'document-runtime', 'app');
    const context: SqlExecutionContext = { source: binding, runtimeId: 'document-runtime', scopeGeneration: 1, leaseId: source.leaseId,
        policyFingerprint: 'document', projectionFingerprint: 'document', operationId: randomUUID() };
    t.after(() => source.close());
    const scope = { database: 'app', collection: 'records', mappingContext: 'mapping-one', table: 'order details' };
    const store = new SQLiteDocumentStore(source, scope, { maxRows: 1000, maxBytes: 1024 * 1024 });
    return { resources, source, context, scope, store };
}

test('SQLite document storage creates lazily and preserves typed, missing, null and undefined values', options, async t => {
    const { resources, context, store } = await fixture(t);
    assert.equal(await store.findEqual(context, {}), null);
    assert.deepEqual((await resources.business.execute("SELECT name FROM sqlite_schema WHERE name='order details' OR name='__msq_catalog'")).rows, []);
    const document = { _id: 10, n: 2, present: undefined, nil: null, at: new Date(0), big: 9007199254740993n, nested: { y: 2, x: 1 } };
    assert.deepEqual(await store.insertOne(context, document), { acknowledged: true, insertedId: 10 });
    const actual = await store.findEqual(context, { n: 2 }); assert.deepEqual(actual, document);
    assert.equal(Object.prototype.hasOwnProperty.call(actual, 'missing'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(actual, 'present'), true);
    assert.deepEqual((await resources.business.execute('SELECT _id,json_extract(doc,\'$.n\'),json_extract(doc,\'$.big.$msq[2]\') FROM "order details"')).rows,
        [['msq1:MTA', 2n, '9007199254740993']]);
    const generated = await store.insertOne(context, { n: 3 }); assert.ok(generated.insertedId instanceof ObjectId);
    assert.equal((await store.findEqual(context, { _id: generated.insertedId }))?.n, 3);
});

test('SQLite document storage observes independent native writes and persistent identity guards', options, async t => {
    const { resources, context, store } = await fixture(t);
    await store.insertOne(context, { _id: 10, n: 2 });
    await resources.business.execute('INSERT INTO "order details" VALUES(?,?)', ['msq1:MTE', '{"_id":11,"n":4}']);
    assert.deepEqual(await store.findEqual(context, { _id: 11 }), { _id: 11, n: 4 });
    await resources.business.execute('UPDATE "order details" SET doc=json_set(doc,\'$.n\',5) WHERE _id=?', ['msq1:MTE']);
    assert.equal((await store.findEqual(context, { _id: 11 }))?.n, 5);
    await assert.rejects(resources.business.execute('UPDATE "order details" SET _id=?,doc=json_set(doc,\'$._id\',12) WHERE _id=?', ['msq1:MTI', 'msq1:MTE']));
    assert.equal((await store.findEqual(context, { _id: 11 }))?.n, 5);
});

test('SQLite document storage rolls back duplicate writes and keeps the next operation usable', options, async t => {
    const { resources, context, store } = await fixture(t);
    await store.insertOne(context, { _id: 1, n: 1 });
    await assert.rejects(store.insertOne(context, { _id: 1, n: 2 }), (error: unknown) => {
        const actual = error as { code: string; context: { outcome: string } };
        assert.equal(actual.code, 'DUPLICATE_KEY'); assert.equal(actual.context.outcome, 'rolled-back'); return true;
    });
    await store.insertOne(context, { _id: 2, n: 3 });
    assert.deepEqual((await resources.business.execute('SELECT json_extract(doc,\'$.n\') FROM "order details" ORDER BY rowid')).rows, [[1n], [3n]]);
});

test('SQLite document storage isolates mapping contexts and snapshots identities before asynchronous admission', options, async t => {
    const { resources, source, context, scope, store } = await fixture(t);
    const blocker = await source.acquire(context);
    const identity = { value: 1 };
    const pending = store.insertOne(context, { _id: identity, n: 1 }); identity.value = 2;
    await blocker.release();
    assert.deepEqual((await pending).insertedId, { value: 1 });
    const alias = new SQLiteDocumentStore(source, { ...scope, mappingContext: 'mapping-two' }, { maxRows: 1000, maxBytes: 1024 * 1024 });
    await alias.insertOne(context, { _id: 2, n: 2 });
    const aliases = JSON.parse(String((await resources.business.execute('SELECT logicalAliases FROM __msq_catalog')).rows[0][0]));
    assert.equal(aliases.length, 2); assert.equal(aliases[0].context, 'mapping-one'); assert.equal(aliases[1].context, 'mapping-two');
});

test('SQLite document storage rejects unregistered physical objects, stale guards and over-budget values', options, async t => {
    const { resources, context, scope, source, store } = await fixture(t);
    await resources.business.execute('CREATE TABLE "order details"(_id TEXT,doc TEXT)');
    await assert.rejects(store.findEqual(context, {}), { code: 'MAPPING_INVALID' });
    await resources.business.execute('DROP TABLE "order details"');
    await store.insertOne(context, { _id: 1 });
    const trigger = String((await resources.business.execute("SELECT name FROM sqlite_schema WHERE type='trigger'")).rows[0][0]);
    await resources.business.execute(`DROP TRIGGER "${trigger}"`);
    await assert.rejects(store.findEqual(context, {}), { code: 'MAPPING_STALE' });
    const bounded = new SQLiteDocumentStore(source, { ...scope, table: 'bounded' }, { maxRows: 1, maxBytes: 10 });
    await assert.rejects(bounded.insertOne(context, { _id: 1, body: 'large' }), { code: 'RESOURCE_LIMIT' });
    assert.deepEqual((await resources.business.execute("SELECT name FROM sqlite_schema WHERE name='bounded'")).rows, []);
});

test('SQLite document storage refuses malformed directory definitions and alias records on reads and writes', options, async t => {
    const { resources, context, store } = await fixture(t);
    await resources.business.execute('CREATE TABLE __msq_catalog(objectUUID TEXT,logicalAliases TEXT,physicalName TEXT,mode TEXT,mappingFingerprint TEXT,schemaFingerprint TEXT,captureFingerprint TEXT)');
    await assert.rejects(store.insertOne(context, { _id: 1 }), { code: 'MAPPING_STALE' });
    assert.deepEqual((await resources.business.execute("SELECT name FROM sqlite_schema WHERE name='order details'")).rows, []);
    await resources.business.execute('DROP TABLE __msq_catalog');
    await store.insertOne(context, { _id: 1, n: 1 });
    for (const bad of ['invalid JSON', '{}', '[null]', '[{"context":1}]']) {
        await resources.business.execute('UPDATE __msq_catalog SET logicalAliases=?', [bad]);
        await assert.rejects(store.findEqual(context, { _id: 1 }), { code: 'MAPPING_STALE' });
        await assert.rejects(store.insertOne(context, { _id: 2 }), { code: 'MAPPING_STALE' });
        assert.deepEqual((await resources.business.execute('SELECT count(*) FROM "order details"')).rows, [[1n]]);
    }
});

test('SQLite document query bounds the complete operation payload before materializing another row', options, async t => {
    const { source, context, scope } = await fixture(t);
    const bounded = new SQLiteDocumentStore(source, scope, { maxRows: 1000, maxBytes: 200 });
    for (let index = 0; index < 20; index++) await bounded.insertOne(context, { _id: index, n: index, body: 'x'.repeat(80) });
    await assert.rejects(bounded.findEqual(context, { n: -1 }), { code: 'RESOURCE_LIMIT' });
    assert.equal((await bounded.findEqual(context, { _id: 19 }))?.n, 19);
    const long = new SQLiteDocumentStore(source, { ...scope, collection: 'long-identity', table: 'long-identity' }, { maxRows: 1000, maxBytes: 200 });
    const identity = 'x'.repeat(120);
    await long.insertOne(context, { _id: identity });
    await assert.rejects(long.findEqual(context, { _id: identity }), { code: 'RESOURCE_LIMIT' });
});

test('SQLite document producer rejects a second physical owner of the same logical scope before DDL', options, async t => {
    const { source, resources, context, scope, store } = await fixture(t);
    await store.insertOne(context, { _id: 1 });
    const conflicting = new SQLiteDocumentStore(source, { ...scope, table: 'another-physical-table' }, { maxRows: 1000, maxBytes: 10000 });
    await assert.rejects(conflicting.insertOne(context, { _id: 2 }), { code: 'MAPPING_INVALID' });
    assert.deepEqual((await resources.business.execute("SELECT name FROM sqlite_schema WHERE name='another-physical-table'")).rows, []);
    assert.deepEqual((await resources.business.execute('SELECT count(*) FROM __msq_catalog')).rows, [[1n]]);
    assert.deepEqual(await store.findEqual(context, { _id: 1 }), { _id: 1 });
});
