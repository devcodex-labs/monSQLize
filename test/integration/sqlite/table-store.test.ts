import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { SQLiteSourceRegistry } from '../../../src/adapters/sqlite/source-registry';
import { SQLiteTableStore } from '../../../src/adapters/sqlite/table-store';
import type { SqlExecutionContext } from '../../../src/core/runtime/sql-port';
import type { SQLiteTableMapping } from '../../../types/sqlite';

const installed = (() => { try { require.resolve('@monsqlize/sqlite-native'); return true; } catch { return false; } })();
const options = { skip: !installed };

async function fixture(t: TestContext, declaration?: SQLiteTableMapping) {
    const registry = new SQLiteSourceRegistry({ source: { memory: { name: randomUUID() } }, capture: { mode: 'off' } }, 'app', 'table-runtime');
    await registry.connect(); t.after(() => registry.close());
    const scope = registry.scope();
    const context: SqlExecutionContext = { source: scope.source.source, runtimeId: 'table-runtime', scopeGeneration: 1, leaseId: scope.source.leaseId,
        policyFingerprint: 'table', projectionFingerprint: 'table', operationId: randomUUID() };
    const raw = scope.source.raw('app') as { execute(text: string, bindings?: readonly unknown[]): Promise<{ readonly rows: readonly (readonly unknown[])[] }> };
    const mapping = declaration ?? { mode: 'table', table: 'items', key: { kind: 'scalar', columns: ['id'] } };
    const tableScope = { database: 'app', collection: 'items', mappingContext: 'alias-one', declaration: mapping };
    const store = new SQLiteTableStore(scope.source, tableScope, { maxRows: 100, maxBytes: 1024 * 1024 });
    return { registry, scope, context, raw, mapping, tableScope, store };
}

test('SQLite table equality reads field-only filters with exact types and persisted presence', options, async t => {
    const { store, raw, context } = await fixture(t);
    await raw.execute('CREATE TABLE items(id INTEGER PRIMARY KEY,x TEXT,y INTEGER)');
    await store.insertOne(context, { _id: 1, x: 'first', y: 7 });
    await store.insertOne(context, { _id: 2, x: undefined, y: null });
    await store.insertOne(context, { _id: 3, x: null });
    assert.deepEqual(await store.findEqual(context, { y: 7 }), { _id: 1, x: 'first', y: 7 });
    assert.equal(await store.findEqual(context, { y: '7' }), null);
    assert.deepEqual(await store.findEqual(context, { x: undefined }), { _id: 2, x: undefined, y: null });
    assert.deepEqual(await store.findEqual(context, { x: null }), { _id: 3, x: null });
    assert.deepEqual(await store.findEqual(context, {}), { _id: 1, x: 'first', y: 7 });
    assert.equal(await store.findEqual(context, { _id: 1, x: 'different' }), null);
    assert.deepEqual(await store.findEqual(context, { _id: 1, x: 'first' }), { _id: 1, x: 'first', y: 7 });
});

test('SQLite table equality preserves nested logical values and snapshots before physical admission', options, async t => {
    const { store, raw, context, scope } = await fixture(t, { mode: 'table', table: 'items', key: { kind: 'scalar', columns: ['id'] },
        fields: { data: { column: 'payload', type: 'json' } } });
    await raw.execute('CREATE TABLE items(id INTEGER PRIMARY KEY,payload TEXT)');
    await store.insertOne(context, { _id: 1, data: { nested: 'kept', bytes: new Uint8Array([1, 0, 3]) } });
    assert.equal((await store.findEqual(context, { 'data.nested': 'kept' }))?._id, 1);
    const blocker = await scope.source.acquire(context);
    const query = { data: { nested: 'kept', bytes: new Uint8Array([1, 0, 3]) } };
    const reading = store.findEqual(context, query);
    query.data.nested = 'changed'; query.data.bytes.fill(9);
    await blocker.release();
    assert.equal((await reading)?._id, 1);
    assert.equal(await store.findEqual(context, { 'data.nested': 'changed' }), null);
});

test('SQLite table equality keeps compound identity order and exact binary selection', options, async t => {
    const { store, raw, context } = await fixture(t, { mode: 'table', table: 'items', key: { kind: 'compound', columns: ['b', 'a'] } });
    await raw.execute('CREATE TABLE items(a TEXT COLLATE NOCASE NOT NULL,b INTEGER NOT NULL,x TEXT,UNIQUE(b,a COLLATE BINARY))');
    await store.insertOne(context, { _id: { a: 'A', b: 1 }, x: 'one' });
    await store.insertOne(context, { _id: { a: 'a', b: 1 }, x: 'two' });
    assert.deepEqual(await store.findEqual(context, { _id: { a: 'a', b: 1 }, x: 'two' }), { _id: { b: 1, a: 'a' }, x: 'two' });
    assert.equal(await store.findEqual(context, { _id: { a: 'A', b: 1 }, x: 'two' }), null);
    assert.deepEqual(await store.findEqual(context, { x: 'two' }), { _id: { b: 1, a: 'a' }, x: 'two' });
});

test('SQLite table equality enforces scan budgets and leaves unregistered reads free of internal DDL', options, async t => {
    const { store, raw, context, scope, tableScope } = await fixture(t);
    await raw.execute('CREATE TABLE items(id INTEGER PRIMARY KEY,x TEXT)');
    await raw.execute("INSERT INTO items VALUES(1,'first'),(2,'second')");
    assert.deepEqual(await store.findEqual(context, { x: 'second' }), { _id: 2, x: 'second' });
    assert.deepEqual((await raw.execute("SELECT name FROM sqlite_schema WHERE name='__msq_presence'")).rows, []);
    const bounded = new SQLiteTableStore(scope.source, tableScope, { maxRows: 1, maxBytes: 1024 });
    assert.deepEqual(await bounded.findEqual(context, { x: 'first' }), { _id: 1, x: 'first' });
    await assert.rejects(bounded.findEqual(context, { x: 'second' }), { code: 'RESOURCE_LIMIT' });
    const byteBounded = new SQLiteTableStore(scope.source, tableScope, { maxRows: 10, maxBytes: 8 });
    await assert.rejects(byteBounded.findEqual(context, {}), { code: 'RESOURCE_LIMIT' });
    const escapedText = 'a"'.repeat(20);
    await raw.execute('UPDATE items SET x=? WHERE id=1', [escapedText]);
    const logicalBounded = new SQLiteTableStore(scope.source, tableScope, { maxRows: 10, maxBytes: 64 });
    await assert.rejects(logicalBounded.findById(context, 1), { code: 'RESOURCE_LIMIT' });
    await assert.rejects(logicalBounded.findEqual(context, { _id: 1 }), { code: 'RESOURCE_LIMIT' });
    await assert.rejects(logicalBounded.findEqual(context, { x: escapedText }), { code: 'RESOURCE_LIMIT' });
    assert.deepEqual((await raw.execute('SELECT count(*) FROM items')).rows, [[2n]]);
});

test('SQLite managed table primitives persist missing, undefined, null and generated defaults', options, async t => {
    const { store, raw, context } = await fixture(t);
    await raw.execute("CREATE TABLE items(id INTEGER PRIMARY KEY,x TEXT,y TEXT DEFAULT 'default',g INTEGER GENERATED ALWAYS AS(length(y)) STORED)");
    assert.equal(await store.findById(context, 10), null);
    assert.deepEqual((await raw.execute("SELECT name FROM sqlite_schema WHERE name='__msq_presence'")).rows, []);
    assert.deepEqual(await store.insertOne(context, { _id: 10 }), { acknowledged: true, insertedId: 10 });
    assert.deepEqual(await store.insertOne(context, { _id: 11, x: undefined }), { acknowledged: true, insertedId: 11 });
    await store.insertOne(context, { _id: 12, x: null });
    assert.deepEqual(await store.findById(context, 10), { _id: 10, y: 'default', g: 7 });
    const undefinedRow = await store.findById(context, 11); assert.ok(undefinedRow);
    assert.equal(Object.prototype.hasOwnProperty.call(undefinedRow, 'x'), true); assert.equal(undefinedRow.x, undefined);
    assert.deepEqual(await store.findById(context, 12), { _id: 12, x: null, y: 'default', g: 7 });
    assert.deepEqual((await raw.execute('SELECT id,x,typeof(x) FROM items ORDER BY id')).rows, [[10n, null, 'null'], [11n, null, 'null'], [12n, null, 'null']]);
    assert.deepEqual((await raw.execute('SELECT missingBits,undefinedBits,insertSeq FROM __msq_presence ORDER BY insertSeq')).rows, [['0100', '0000', 1n], ['0000', '0100', 2n], ['0000', '0000', 3n]]);
    await assert.rejects(store.insertOne(context, { _id: 10 }), { code: 'DUPLICATE_KEY' });
    await store.insertOne(context, { _id: 13, x: 'next' });
    assert.deepEqual((await raw.execute('SELECT insertSeq FROM __msq_sequences')).rows, [[4n]]);
});

test('SQLite live table aliases use the current projection and share persisted physical presence', options, async t => {
    const mapping: SQLiteTableMapping = { mode: 'table', table: 'items', key: { kind: 'scalar', columns: ['id'] }, fields: { original: { column: 'x', type: 'string' } } };
    const { store, raw, context, scope, tableScope } = await fixture(t, mapping);
    await raw.execute('CREATE TABLE items(id INTEGER PRIMARY KEY,x TEXT,y TEXT)');
    await store.insertOne(context, { _id: 1, original: undefined });
    const alias = new SQLiteTableStore(scope.source, { ...tableScope, collection: 'alias', mappingContext: 'alias-two', declaration: {
        ...mapping, fields: { renamed: { column: 'x', type: 'string' }, other: { column: 'y', type: 'string' } },
    } }, { maxRows: 100, maxBytes: 1024 * 1024 });
    assert.deepEqual(await alias.findById(context, 1), { _id: 1, renamed: undefined });
    await alias.insertOne(context, { _id: 2, renamed: 'two', other: null });
    assert.deepEqual(await store.findById(context, 2), { _id: 2, original: 'two' });
    assert.deepEqual((await raw.execute('SELECT count(*) FROM __msq_catalog')).rows, [[1n]]);
    assert.deepEqual((await raw.execute('SELECT count(*) FROM __msq_descriptors')).rows, [[2n]]);
    assert.deepEqual((await raw.execute('SELECT count(*) FROM __msq_presence')).rows, [[2n]]);
});

test('SQLite table primitives use ordered WITHOUT ROWID compound identities and generated integer rowids', options, async t => {
    const mapping: SQLiteTableMapping = { mode: 'table', table: 'items', key: { kind: 'compound', columns: ['b', 'a'] } };
    const { store, raw, context } = await fixture(t, mapping);
    await raw.execute('CREATE TABLE items(a TEXT NOT NULL,b INTEGER NOT NULL,x TEXT,PRIMARY KEY(a,b)) WITHOUT ROWID');
    assert.deepEqual(await store.insertOne(context, { _id: { a: 'A', b: 2 }, x: undefined }), { acknowledged: true, insertedId: { b: 2, a: 'A' } });
    assert.deepEqual(await store.findById(context, { a: 'A', b: 2 }), { _id: { b: 2, a: 'A' }, x: undefined });
    await assert.rejects(store.findById(context, { a: 'A' }), { code: 'VALUE_ENCODE_FAILED' });
    const generatedFixture = await fixture(t); await generatedFixture.raw.execute('CREATE TABLE items(id INTEGER PRIMARY KEY,x TEXT)');
    assert.deepEqual(await generatedFixture.store.insertOne(generatedFixture.context, { x: 'generated' }), { acknowledged: true, insertedId: 1 });
});

test('SQLite table primitives roll back oversized defaults, bad codecs and stale schema without partial registration', options, async t => {
    const { store, raw, context, scope, tableScope } = await fixture(t);
    await raw.execute("CREATE TABLE items(id INTEGER PRIMARY KEY,x TEXT DEFAULT 'long-default')");
    const bounded = new SQLiteTableStore(scope.source, tableScope, { maxRows: 1, maxBytes: 15 });
    await assert.rejects(bounded.insertOne(context, { _id: 1 }), { code: 'RESOURCE_LIMIT' });
    assert.deepEqual((await raw.execute('SELECT count(*) FROM items')).rows, [[0n]]);
    assert.deepEqual((await raw.execute("SELECT name FROM sqlite_schema WHERE name='__msq_catalog' OR name='__msq_presence'")).rows, []);
    await assert.rejects(store.insertOne(context, { _id: 2, x: 123 }), { code: 'VALUE_ENCODE_FAILED' });
    assert.deepEqual((await raw.execute('SELECT count(*) FROM items')).rows, [[0n]]);
    await store.insertOne(context, { _id: 3 });
    await raw.execute('ALTER TABLE items ADD COLUMN another TEXT');
    await assert.rejects(store.findById(context, 3), { code: 'MAPPING_STALE' });
    assert.deepEqual((await raw.execute('SELECT count(*) FROM items')).rows, [[1n]]);
});

test('SQLite table primitives read a complete 2000-column row within the actual result-column limit', options, async t => {
    const { store, raw, context } = await fixture(t);
    const columns = Array.from({ length: 1999 }, (_, index) => `c${index + 1}`);
    await raw.execute(`CREATE TABLE items(id INTEGER PRIMARY KEY,${columns.map(column => `${column} TEXT`).join(',')})`);
    await store.insertOne(context, { _id: 1, c1: 'first', c1999: undefined });
    const actual = await store.findById(context, 1);
    assert.deepEqual(actual, { _id: 1, c1: 'first', c1999: undefined });
});

test('SQLite table primitives revalidate harmless ordinary index changes and keep identity constraints bound', options, async t => {
    const { store, raw, context } = await fixture(t);
    await raw.execute('CREATE TABLE items(id TEXT NOT NULL,x TEXT,UNIQUE(id))');
    await store.insertOne(context, { _id: 'first', x: 'kept' });
    await raw.execute('CREATE INDEX items_x ON items(x)');
    assert.deepEqual(await store.findById(context, 'first'), { _id: 'first', x: 'kept' });
    await store.insertOne(context, { _id: 'second', x: undefined });
    await raw.execute('DROP INDEX items_x');
    assert.deepEqual(await store.findById(context, 'second'), { _id: 'second', x: undefined });
    await raw.execute('CREATE UNIQUE INDEX additional_unique_x ON items(x)');
    await assert.rejects(store.findById(context, 'first'), { code: 'MAPPING_STALE' });
});

test('SQLite table identities keep exact case even when column and unique-index collations differ', options, async t => {
    const { store, raw, context } = await fixture(t);
    await raw.execute('CREATE TABLE items(id TEXT COLLATE NOCASE NOT NULL,x TEXT)');
    await raw.execute('CREATE UNIQUE INDEX items_id ON items(id COLLATE BINARY)');
    await store.insertOne(context, { _id: 'A' });
    await store.insertOne(context, { _id: 'a', x: undefined });
    assert.deepEqual((await raw.execute('SELECT id,x FROM items ORDER BY id COLLATE BINARY')).rows, [['A', null], ['a', null]]);
    assert.deepEqual((await raw.execute('SELECT missingBits,undefinedBits FROM __msq_presence ORDER BY insertSeq')).rows,
        [['01', '00'], ['00', '01']]);
    assert.deepEqual(await store.findById(context, 'A'), { _id: 'A' });
    assert.deepEqual(await store.findById(context, 'a'), { _id: 'a', x: undefined });
    const nocase = await fixture(t);
    await nocase.raw.execute('CREATE TABLE items(id TEXT COLLATE NOCASE NOT NULL UNIQUE,x TEXT)');
    await nocase.store.insertOne(nocase.context, { _id: 'A' });
    assert.equal(await nocase.store.findById(nocase.context, 'a'), null);
    await assert.rejects(nocase.store.insertOne(nocase.context, { _id: 'a' }), { code: 'DUPLICATE_KEY' });
});

test('SQLite compound table identities compare every key with exact physical text semantics', options, async t => {
    const mapping: SQLiteTableMapping = { mode: 'table', table: 'items', key: { kind: 'compound', columns: ['tenant', 'code'] } };
    const { store, raw, context } = await fixture(t, mapping);
    await raw.execute('CREATE TABLE items(tenant TEXT COLLATE NOCASE NOT NULL,code TEXT COLLATE RTRIM NOT NULL,x TEXT)');
    await raw.execute('CREATE UNIQUE INDEX items_id ON items(tenant COLLATE BINARY,code COLLATE BINARY)');
    const rows = [{ _id: { tenant: 'A', code: 'x' } }, { _id: { tenant: 'a', code: 'x' }, x: undefined },
        { _id: { tenant: 'a', code: 'x ' }, x: null }];
    for (const row of rows) await store.insertOne(context, row);
    for (const row of rows) assert.deepEqual(await store.findById(context, row._id), row);
    assert.deepEqual((await raw.execute('SELECT count(*) FROM __msq_presence')).rows, [[3n]]);
    assert.equal(await store.findById(context, { tenant: 'A', code: 'x ' }), null);
});
