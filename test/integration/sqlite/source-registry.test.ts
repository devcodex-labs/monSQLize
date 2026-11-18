import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { SQLiteSourceRegistry, type SQLiteDatabaseScope } from '../../../src/adapters/sqlite/source-registry';
import { SQLiteDocumentStore } from '../../../src/adapters/sqlite/document-store';
import { withSQLiteUnit } from '../../../src/adapters/sqlite/operation';
import type { NativeConnection } from '../../../src/adapters/sqlite/native';
import type { SqlExecutionContext } from '../../../src/core/runtime/sql-port';
import type { SQLiteConnectConfig, SQLiteMapping } from '../../../types/sqlite';
import { sqliteDirectoryDefinition } from '../../../src/adapters/sqlite/catalog';

const installed = (() => { try { require.resolve('@monsqlize/sqlite-native'); return true; } catch { return false; } })();
const options = { skip: !installed };
function companion(): { open(options: Record<string, unknown>): Promise<NativeConnection> } { return require('@monsqlize/sqlite-native'); }

function directory(t: TestContext): string {
    const root = realpathSync(os.tmpdir());
    const scratch = mkdtempSync(path.join(root, 'monsqlize-source-registry-'));
    t.after(() => { assert.equal(path.dirname(scratch), root); rmSync(scratch, { recursive: true, force: true }); });
    return scratch;
}

function context(scope: SQLiteDatabaseScope): SqlExecutionContext {
    return { source: scope.source.source, leaseId: scope.source.leaseId, runtimeId: 'registry-test', scopeGeneration: 1,
        operationId: randomUUID(), policyFingerprint: 'internal-test', projectionFingerprint: scope.mappingContext };
}

test('SQLite registry shares actual file sources while keeping independent alias raw handles and mapping contexts', options, async t => {
    const scratch = directory(t);
    const filename = path.join(scratch, 'source.sqlite');
    const registry = new SQLiteSourceRegistry({ source: { filename }, databases: { alias: { filename: path.join(scratch, '.', 'source.sqlite') } } }, 'app', 'registry-test');
    t.after(() => registry.close());
    assert.throws(() => registry.scope(), { code: 'CONNECTION_CLOSED' });
    const connecting = registry.connect(); assert.equal(registry.connect(), connecting); await connecting;
    const app = registry.scope(); const alias = registry.scope('alias');
    assert.throws(() => registry.scope('missing'), { code: 'INVALID_DATABASE_NAME' });
    assert.equal(app.source, alias.source); assert.notEqual(app.mappingContext, alias.mappingContext);
    assert.equal(app.source.source.proof, 'verified');
    const raw = app.source.raw('app') as NativeConnection;
    const aliasRaw = alias.source.raw('alias') as NativeConnection;
    assert.notEqual(raw, aliasRaw);
    await withSQLiteUnit(app.source, context(app), async unit => {
        await unit.execute(context(app), { text: 'CREATE TABLE kept(n INTEGER)', bindings: [] });
        await unit.execute(context(app), { text: 'INSERT INTO kept VALUES(71)', bindings: [] });
    });
    assert.deepEqual((await aliasRaw.execute('SELECT n FROM kept')).rows, [[71n]]);
    const closing = registry.close();
    assert.throws(() => app.source.raw('app'), { code: 'INVALID_OPERATION' });
    await assert.rejects(app.source.acquire(context(app)), { code: 'CONNECTION_CLOSED' });
    await closing; assert.equal(raw.closed, true); assert.equal(aliasRaw.closed, true);
    assert.throws(() => registry.scope(), { code: 'CONNECTION_CLOSED' });
    await assert.rejects(registry.connect(), { code: 'CONNECTION_CLOSED' });
});

test('SQLite registry keeps private memory sources separate and joins proven named-memory sources', options, async () => {
    const name = `registry-${randomUUID()}`;
    for (const memory of [true, { name }] as const) {
        const registry = new SQLiteSourceRegistry({ source: { memory }, databases: { alias: { memory } } }, 'app', 'registry-test');
        try {
            await registry.connect();
            const app = registry.scope(); const alias = registry.scope('alias');
            assert.equal(app.source === alias.source, memory !== true);
            assert.equal(app.source.source.physicalSourceId === alias.source.source.physicalSourceId, memory !== true);
            if (memory === true) assert.throws(() => app.source.raw('app'), { code: 'INVALID_OPERATION' });
            else assert.deepEqual((await (alias.source.raw('alias') as NativeConnection).execute('SELECT 3')).rows, [[3n]]);
        } finally { await registry.close(); }
    }
});

test('SQLite registry claims a repeated injected connection once and preserves borrowed host ownership', options, async () => {
    const host = await companion().open({ memory: true, busyTimeoutMS: 5000 });
    await host.execute('PRAGMA foreign_keys=ON');
    const registry = new SQLiteSourceRegistry({ source: { connection: host }, databases: { alias: { connection: host, ownership: 'borrowed' } } }, 'app', 'registry-test');
    try {
        await registry.connect();
        assert.equal(registry.scope().source, registry.scope('alias').source);
        await assert.rejects(host.execute('SELECT 1'), { code: 'CONNECTION_IN_USE' });
        await registry.close();
        assert.equal(host.closed, false);
        assert.deepEqual((await host.execute('SELECT 5')).rows, [[5n]]);
        const conflict = new SQLiteSourceRegistry({ source: { connection: host }, databases: { alias: { connection: host, ownership: 'owned' } } }, 'app', 'registry-test');
        await assert.rejects(conflict.connect(), { code: 'INVALID_CONFIG', context: { backend: 'sqlite', phase: 'validate', outcome: 'not-started' } });
        await conflict.close();
        assert.equal(host.closed, false);
    } finally { await registry.close(); await host.close(); }
});

test('SQLite registry preflights every physical mapping before creating root metadata in any file', options, async t => {
    const scratch = directory(t);
    const first = path.join(scratch, 'first.sqlite'); const second = path.join(scratch, 'second.sqlite');
    const registry = new SQLiteSourceRegistry({ source: { filename: first }, databases: { alias: { filename: second } }, journalMode: 'delete',
        mappings: { '["app","new-docs"]': { mode: 'document' }, '["alias","invalid"]': { mode: 'table', table: 'missing', key: { columns: ['id'], kind: 'scalar' } } } }, 'app', 'registry-test');
    try { await assert.rejects(registry.connect(), { code: 'MAPPING_INVALID' }); }
    finally { await registry.close(); }
    for (const filename of [first, second]) {
        const native = await companion().open({ filename, create: false });
        try { assert.deepEqual((await native.execute('SELECT name FROM sqlite_schema')).rows, []); }
        finally { await native.close(); }
    }
});

test('SQLite registry admits equivalent physical mappings and rejects key, codec and extra conflicts without DDL', options, async () => {
    const host = await companion().open({ memory: true, busyTimeoutMS: 5000 });
    await host.execute('PRAGMA foreign_keys=ON');
    await host.execute('CREATE TABLE existing(id INTEGER PRIMARY KEY,tenant TEXT NOT NULL,word TEXT,payload TEXT)');
    const base: SQLiteMapping = { mode: 'table', table: 'existing', key: { columns: ['id'], kind: 'scalar' }, fields: { label: { column: 'word', type: 'string' } } };
    const alias: SQLiteMapping = { mode: 'table', table: 'EXISTING', key: { columns: ['ID'], kind: 'scalar', codecs: ['number'] }, fields: { renamed: { column: 'WORD', type: 'string' } } };
    const run = (mapping: SQLiteMapping) => new SQLiteSourceRegistry({ source: { connection: host }, mappings: { '["app","first"]': base, '["app","second"]': mapping } }, 'app', 'registry-test');
    try {
        for (const mapping of [
            { ...alias, key: { columns: ['id', 'tenant'], kind: 'compound' } },
            { ...alias, fields: { value: { column: 'word', type: 'json' } } },
        ] as SQLiteMapping[]) {
            const invalid = run(mapping);
            await assert.rejects(invalid.connect(), { code: 'MAPPING_INVALID' }); await invalid.close();
            assert.deepEqual((await host.execute("SELECT name FROM sqlite_schema WHERE name GLOB '__msq_*'")).rows, []);
        }
        const extraConfig: SQLiteConnectConfig = { source: { connection: host }, mappings: {
            '["app","first"]': { ...base, extra: { column: 'payload' } },
            '["app","second"]': { ...alias, fields: { data: { column: 'payload', type: 'json' } } },
        } };
        const invalidExtra = new SQLiteSourceRegistry(extraConfig, 'app', 'registry-test');
        await assert.rejects(invalidExtra.connect(), { code: 'MAPPING_INVALID' }); await invalidExtra.close();
        assert.deepEqual((await host.execute("SELECT name FROM sqlite_schema WHERE name GLOB '__msq_*'")).rows, []);
        const reservedConflict = new SQLiteSourceRegistry({ source: { connection: host }, mappings: {
            '["app","first"]': { ...base, extra: { column: 'payload' } },
            '["app","second"]': { ...alias, extra: { column: 'PAYLOAD' } },
        } }, 'app', 'registry-test');
        await assert.rejects(reservedConflict.connect(), { code: 'MAPPING_INVALID' }); await reservedConflict.close();
        assert.deepEqual((await host.execute("SELECT name FROM sqlite_schema WHERE name GLOB '__msq_*'")).rows, []);
        const equivalentExtra = new SQLiteSourceRegistry({ source: { connection: host }, mappings: {
            '["app","first"]': { ...base, extra: { column: 'payload' } },
            '["app","second"]': { ...alias, fields: { label: { column: 'WORD', type: 'string' } }, extra: { column: 'PAYLOAD' } },
        } }, 'app', 'registry-test');
        await equivalentExtra.connect(); await equivalentExtra.close();
        const valid = run(alias);
        try {
            await valid.connect();
            assert.equal(valid.scope().mapping('second').layout?.physicalName, 'existing');
            assert.equal(valid.scope().mapping('second').layout?.fields.renamed.column, 'word');
        } finally { await valid.close(); }
    } finally { await host.close(); }
});

test('SQLite registry preserves readonly legacy schema and groups its connection-local identity once', options, async t => {
    const filename = path.join(directory(t), 'legacy.sqlite');
    const host = await companion().open({ filename });
    await host.execute('CREATE TABLE legacy(id INTEGER PRIMARY KEY,value TEXT)'); await host.close();
    const registry = new SQLiteSourceRegistry({ source: { filename }, readonly: true, journalMode: 'delete', databases: { alias: { filename } },
        mappings: { '["app","items"]': { mode: 'table', table: 'legacy', key: { columns: ['id'], kind: 'scalar' } } } }, 'app', 'registry-test');
    try {
        await registry.connect();
        assert.equal(registry.scope().source, registry.scope('alias').source);
        assert.equal(registry.scope().source.source.proof, 'connection-local');
        assert.deepEqual((await (registry.scope().source.raw('app') as NativeConnection).execute("SELECT name FROM sqlite_schema WHERE name GLOB '__msq_*'")).rows, []);
    } finally { await registry.close(); }
});

test('SQLite registry invalidates an in-flight connect on close and releases late native resources', options, async t => {
    const filename = path.join(directory(t), 'race.sqlite');
    const registry = new SQLiteSourceRegistry({ source: { filename } }, 'app', 'registry-test');
    const connecting = registry.connect();
    const rejected = assert.rejects(connecting, { code: 'CONNECTION_CLOSED' });
    const closing = registry.close(); assert.equal(registry.close(), closing);
    await Promise.all([rejected, closing]);
    const host = await companion().open({ filename, create: false });
    try {
        assert.deepEqual((await host.execute("SELECT name FROM sqlite_schema WHERE name GLOB '__msq_*'")).rows, []);
        await host.execute('CREATE TABLE still_usable(n INTEGER)');
    } finally { await host.close(); }
});

test('SQLite registry validates persisted document guards on startup and keeps document creation lazy', options, async t => {
    const filename = path.join(directory(t), 'documents.sqlite');
    const config: SQLiteConnectConfig = { source: { filename }, mappings: { '["app","docs"]': { mode: 'document', table: 'documents' } } };
    let registry = new SQLiteSourceRegistry(config, 'app', 'registry-test');
    try {
        await registry.connect();
        let scope = registry.scope();
        const raw = scope.source.raw('app') as NativeConnection;
        assert.deepEqual((await raw.execute("SELECT name FROM sqlite_schema WHERE name='documents'")).rows, []);
        const store = new SQLiteDocumentStore(scope.source, { database: 'app', collection: 'docs', mappingContext: scope.mappingContext, table: 'documents' }, scope.limits);
        await store.insertOne(context(scope), { _id: 'one', value: 9 });
        await registry.close();
        registry = new SQLiteSourceRegistry(config, 'app', 'registry-test'); await registry.connect(); scope = registry.scope();
        const reopened = new SQLiteDocumentStore(scope.source, { database: 'app', collection: 'docs', mappingContext: scope.mappingContext, table: 'documents' }, scope.limits);
        assert.deepEqual(await reopened.findEqual(context(scope), { _id: 'one' }), { _id: 'one', value: 9 });
        const secondRaw = scope.source.raw('app') as NativeConnection;
        const trigger = (await secondRaw.execute("SELECT name FROM sqlite_schema WHERE type='trigger' AND tbl_name='documents'")).rows[0][0];
        await secondRaw.execute(`DROP TRIGGER "${String(trigger).replace(/"/g, '""')}"`);
        await registry.close();
        registry = new SQLiteSourceRegistry(config, 'app', 'registry-test');
        await assert.rejects(registry.connect(), { code: 'MAPPING_STALE' });
    } finally { await registry.close(); }
});

for (const corruption of ['empty-part', 'blank-database', 'blank-collection', 'unknown-part', 'nul-part', 'duplicate-alias', 'cross-object-alias', 'cross-page-alias', 'nul-object', 'nul-physical'] as const) {
    test('SQLite catalog alias integrity rejects ' + corruption + ' before publishing or changing business data', options, async t => {
        const host = await companion().open({ memory: true, busyTimeoutMS: 5000 }); t.after(() => host.close());
        await host.execute('PRAGMA foreign_keys=ON');
        const configuration: SQLiteConnectConfig = { source: { connection: host } };
        const initial = new SQLiteSourceRegistry(configuration, 'app', 'registry-test');
        await initial.connect(); await initial.close();
        await host.execute('CREATE TABLE one(value INTEGER)');
        await host.execute('INSERT INTO one VALUES(73)');
        await host.execute('CREATE TABLE two(value INTEGER)');
        await host.execute(sqliteDirectoryDefinition);
        const alias = { context: 'mapping-context', database: 'app', collection: 'orders' };
        const aliases = corruption === 'empty-part' ? [{ ...alias, context: '' }]
            : corruption === 'blank-database' ? [{ ...alias, database: '  ' }]
                : corruption === 'blank-collection' ? [{ ...alias, collection: '\t' }]
                    : corruption === 'unknown-part' ? [{ ...alias, unknown: 'unregistered metadata' }]
            : corruption === 'nul-part' ? [{ ...alias, collection: 'order\0s' }]
                : corruption === 'duplicate-alias' ? [alias, { ...alias }] : [alias];
        await host.execute('INSERT INTO __msq_catalog VALUES(?,?,?,\'table\',?,?,NULL)',
            [corruption === 'nul-object' ? 'object\0id' : 'object-one', JSON.stringify(aliases), corruption === 'nul-physical' ? 'one\0' : 'one', 'a'.repeat(64), 'b'.repeat(64)]);
        if (corruption === 'cross-page-alias') for (let index = 0; index < 63; index++) {
            await host.execute(`CREATE TABLE "filler-${index}"(value INTEGER)`);
            await host.execute('INSERT INTO __msq_catalog VALUES(?,?,?,\'table\',?,?,NULL)',
                ['filler-' + index, '[]', 'filler-' + index, 'a'.repeat(64), 'b'.repeat(64)]);
        }
        if (corruption === 'cross-object-alias' || corruption === 'cross-page-alias') await host.execute('INSERT INTO __msq_catalog VALUES(?,?,?,\'table\',?,?,NULL)',
            ['object-two', JSON.stringify([alias]), 'two', 'c'.repeat(64), 'd'.repeat(64)]);
        const registry = new SQLiteSourceRegistry(configuration, 'app', 'registry-test');
        try { await assert.rejects(registry.connect(), { code: 'MAPPING_STALE' }); }
        finally { await registry.close(); }
        assert.equal(host.closed, false);
        assert.deepEqual((await host.execute('SELECT value FROM one')).rows, [[73n]]);
    });
}

test('SQLite catalog keeps separate mapping contexts, escaped logical names and whitespace physical names', options, async t => {
    const host = await companion().open({ memory: true, busyTimeoutMS: 5000 }); t.after(() => host.close());
    await host.execute('PRAGMA foreign_keys=ON');
    const configuration: SQLiteConnectConfig = { source: { connection: host } };
    const initial = new SQLiteSourceRegistry(configuration, 'app', 'registry-test');
    await initial.connect(); await initial.close();
    await host.execute('CREATE TABLE "  "(value INTEGER)');
    await host.execute('CREATE TABLE other(value INTEGER)');
    await host.execute(sqliteDirectoryDefinition);
    const aliases = [{ context: 'context-one', database: 'app', collection: 'odd\ud800' }, { context: 'context-two', database: 'app', collection: 'odd\ud800' }];
    await host.execute('INSERT INTO __msq_catalog VALUES(?,?,?,\'table\',?,?,NULL)',
        ['object-one', JSON.stringify(aliases), '  ', 'a'.repeat(64), 'b'.repeat(64)]);
    await host.execute('INSERT INTO __msq_catalog VALUES(?,?,?,\'table\',?,?,NULL)',
        ['object-two', JSON.stringify([{ context: 'context-three', database: 'app', collection: 'odd\ud800' }]), 'other', 'c'.repeat(64), 'd'.repeat(64)]);
    const registry = new SQLiteSourceRegistry(configuration, 'app', 'registry-test');
    try { await registry.connect(); }
    finally { await registry.close(); }
    const stored = JSON.parse(String((await host.execute('SELECT logicalAliases FROM __msq_catalog WHERE physicalName=?', ['  '])).rows[0][0]));
    assert.deepEqual(stored, aliases);
    assert.equal(host.closed, false);
});

test('SQLite registry acquires multiple startup files in the same physical order across logical declarations', options, async t => {
    const scratch = directory(t);
    const first = path.join(scratch, 'first.sqlite'); const second = path.join(scratch, 'second.sqlite');
    for (const filename of [first, second]) { const native = await companion().open({ filename }); await native.close(); }
    for (let attempt = 0; attempt < 3; attempt++) {
        // This proves lock order, not a 150ms startup performance guarantee.
        // Give Windows worker scheduling time; inverse lock acquisition still fails.
        const left = new SQLiteSourceRegistry({ source: { filename: first }, databases: { other: { filename: second } }, journalMode: 'delete', busyTimeoutMS: 2000 }, 'app', 'registry-test');
        const right = new SQLiteSourceRegistry({ source: { filename: second }, databases: { other: { filename: first } }, journalMode: 'delete', busyTimeoutMS: 2000 }, 'app', 'registry-test');
        try {
            await Promise.all([left.connect(), right.connect()]);
            assert.equal(left.scope().source.source.physicalSourceId, right.scope('other').source.source.physicalSourceId);
            assert.equal(left.scope('other').source.source.physicalSourceId, right.scope().source.source.physicalSourceId);
        } finally { await Promise.all([left.close(), right.close()]); }
    }
});

test('SQLite registry rejects malformed common table catalog records during startup', options, async () => {
    const host = await companion().open({ memory: true, busyTimeoutMS: 5000 });
    await host.execute('PRAGMA foreign_keys=ON');
    const config: SQLiteConnectConfig = { source: { connection: host }, mappings: {
        '["app","rows"]': { mode: 'table', table: 'existing', key: { columns: ['id'], kind: 'scalar' } },
    } };
    try {
        const initial = new SQLiteSourceRegistry({ source: { connection: host } }, 'app', 'registry-test');
        await initial.connect(); await initial.close();
        await host.execute('CREATE TABLE existing(id INTEGER PRIMARY KEY,value TEXT)');
        await host.execute(sqliteDirectoryDefinition);
        await host.execute("INSERT INTO __msq_catalog VALUES('object-id','[]','existing','table',?,?,NULL)", ['a'.repeat(64), 'b'.repeat(64)]);
        for (const aliases of ['invalid JSON', '{}', '[null]', '[{"context":1}]']) {
            await host.execute('UPDATE __msq_catalog SET logicalAliases=?', [aliases]);
            const registry = new SQLiteSourceRegistry(config, 'app', 'registry-test');
            try { await assert.rejects(registry.connect(), { code: 'MAPPING_STALE' }); }
            finally { await registry.close(); }
            assert.equal(host.closed, false);
            assert.deepEqual((await host.execute('SELECT count(*) FROM existing')).rows, [[0n]]);
        }
        await host.execute("UPDATE __msq_catalog SET logicalAliases='[]'");
        await host.execute("INSERT INTO __msq_catalog VALUES('different-object-id','[]','EXISTING','table',?,?,NULL)", ['a'.repeat(64), 'b'.repeat(64)]);
        const ambiguous = new SQLiteSourceRegistry(config, 'app', 'registry-test');
        try { await assert.rejects(ambiguous.connect(), { code: 'MAPPING_STALE' }); }
        finally { await ambiguous.close(); }
        assert.equal(host.closed, false);
    } finally { await host.close(); }
});
