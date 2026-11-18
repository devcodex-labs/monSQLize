import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { NativeConnection } from '../../../src/adapters/sqlite/native';
import { validateSQLiteSqlColumns } from '../../../src/adapters/sqlite/sql-result';
import { SQLiteSourceRegistry } from '../../../src/adapters/sqlite/source-registry';
import type { SqlExecutionContext } from '../../../src/core/runtime/sql-port';
import { randomUUID } from 'node:crypto';

const installed = (() => { try { require.resolve('@monsqlize/sqlite-native'); return true; } catch { return false; } })();
const options = { skip: !installed };
async function open(): Promise<NativeConnection> { return require('@monsqlize/sqlite-native').open({ memory: true }); }

test('SQLite compilation returns actual prefixed parameter slots, duplicate columns and dependencies without stepping', options, async t => {
    const db = await open(); t.after(() => db.close());
    await db.execute('CREATE TABLE rows(id INTEGER PRIMARY KEY,value TEXT)');
    const before = (await db.execute('PRAGMA schema_version')).rows[0][0];
    const metadata = await db.inspectSql('INSERT INTO rows VALUES(?3,:value) RETURNING id AS same,value AS same');
    assert.deepEqual(metadata.parameterNames, [null, null, '?3', ':value']);
    assert.deepEqual(metadata.columns, ['same', 'same']);
    assert.equal(metadata.readonly, false); assert.equal(metadata.schemaVersion, before);
    assert(metadata.actions.some(action => action.action === 18 && action.first === 'rows' && action.schema === 'main' && action.origin === null));
    assert.throws(() => validateSQLiteSqlColumns(metadata.columns, 'object'), { code: 'SQL_RESULT_AMBIGUOUS' });
    assert.deepEqual((await db.execute('SELECT * FROM rows')).rows, []);
    const select = await db.inspectSql('WITH c AS (SELECT id FROM rows) SELECT :x,@x,$x,?,id FROM c');
    assert.deepEqual(select.parameterNames, [':x', '@x', '$x', null]); assert.equal(select.readonly, true);
    assert(select.actions.some(action => action.action === 20 && action.first === 'rows' && action.second === 'id'));
});

test('SQLite compilation observes trigger and view origins without running their bodies or authorizing them', options, async t => {
    const db = await open(); t.after(() => db.close());
    await db.execute('CREATE TABLE rows(id INTEGER PRIMARY KEY,value TEXT)');
    await db.execute('CREATE TABLE audit(value TEXT)');
    await db.execute('CREATE VIEW visible AS SELECT value FROM rows');
    await db.execute('CREATE TRIGGER user_after AFTER INSERT ON rows BEGIN INSERT INTO audit VALUES(NEW.value); END');
    const write = await db.inspectSql("INSERT INTO rows VALUES(1,'one')");
    assert(write.actions.some(action => action.action === 18 && action.first === 'audit' && action.origin === 'user_after'));
    const read = await db.inspectSql('SELECT * FROM visible');
    assert(read.actions.some(action => action.action === 20 && action.first === 'rows' && action.origin === 'visible'));
    assert.deepEqual((await db.execute('SELECT count(*) FROM audit')).rows, [[0n]]);
    assert.deepEqual((await db.execute('SELECT count(*) FROM rows')).rows, [[0n]]);
    const ddl = await db.inspectSql('CREATE TABLE prepared_only(value TEXT)');
    assert.equal(ddl.readonly, false);
    assert.deepEqual((await db.execute("SELECT name FROM sqlite_schema WHERE name='prepared_only'")).rows, []);
});

test('SQLite compilation accepts engine-valid parameter suffixes and BOM trigger bodies without stepping', options, async t => {
    const db = await open(); t.after(() => db.close());
    const parameters = await db.inspectSql('SELECT :a(x;y),:a(x;y)');
    assert.deepEqual(parameters.parameterNames, [':a(x;y)']);
    await db.execute('CREATE TABLE rows(value)');
    await db.execute('CREATE TABLE audit(value)');
    const trigger = await db.inspectSql('\ufeffCREATE TRIGGER trial AFTER INSERT ON rows BEGIN INSERT INTO audit VALUES(NEW.value); UPDATE audit SET value=value; END;');
    assert.equal(trigger.readonly, false);
    assert.deepEqual((await db.execute("SELECT name FROM sqlite_schema WHERE name='trial'")).rows, []);
    await assert.rejects(db.inspectSql('SELECT :a(x;y); PRAGMA writable_schema=ON'));
    assert.deepEqual((await db.execute('PRAGMA writable_schema')).rows, [[0n]]);
});

test('SQLite compilation rejects prepare-time controls and forbidden operations with zero database changes', options, async t => {
    const db = await open(); t.after(() => db.close());
    await db.execute('CREATE TABLE rows(id INTEGER)');
    const writable = (await db.execute('PRAGMA writable_schema')).rows;
    const foreign = (await db.execute('PRAGMA foreign_keys')).rows;
    for (const text of ['PRAGMA writable_schema=ON', 'PRAGMA foreign_keys=ON', 'PRAGMA journal_mode=OFF',
        "ATTACH ':memory:' AS extra", 'DETACH main', 'BEGIN', 'SAVEPOINT escaped', "SELECT load_extension('missing')"]) {
        await assert.rejects(db.inspectSql(text), { code: text.startsWith('SELECT') ? 1 : 23, codecCode: 'SQL_OPERATION_FORBIDDEN' });
    }
    assert.deepEqual((await db.execute('PRAGMA writable_schema')).rows, writable);
    assert.deepEqual((await db.execute('PRAGMA foreign_keys')).rows, foreign);
    assert.equal((await db.execute('PRAGMA database_list')).rows.length, 1);
    assert.deepEqual((await db.inspectSql("PRAGMA table_info('rows')")).columns, ['cid', 'name', 'type', 'notnull', 'dflt_value', 'pk']);
    await assert.rejects(db.inspectSql('CREATE TABLE escaped(value); SELECT 1'));
    await assert.rejects(db.inspectSql('SELECT 1\0;CREATE TABLE escaped(value)'));
    await assert.rejects(db.inspectSql('SELECT 1;;'));
    await assert.rejects(db.inspectSql('SELECT 1;\v'));
    assert.deepEqual((await db.execute("SELECT name FROM sqlite_schema WHERE name='escaped'")).rows, []);
    await db.execute('INSERT INTO rows VALUES(8)');
    assert.deepEqual((await db.execute('SELECT * FROM rows')).rows, [[8n]]);
});

test('SQLite execution rejects malformed or multiple PRAGMA inputs before prepare-time settings change', options, async t => {
    const db = await open(); t.after(() => db.close());
    await db.execute('PRAGMA cache_size=-2000');
    const invalid = [
        'PRAGMA cache_size=41 SELECT 1', 'PRAGMA cache_size=41 garbage',
        'PRAGMA cache_size=41garbage', 'PRAGMA cache_size=41, SELECT 1',
        'PRAGMA cache_size=41(SELECT 1)', "PRAGMA cache_size='41' garbage",
        'PRAGMA cache_size="41" garbage', 'PRAGMA cache_size=41 PRAGMA cache_size=42',
        'PRAGMA cache_size=41 -- comment\n SELECT 1', 'PRAGMA cache_size=41 /*',
        'PRAGMA cache_size=41; SELECT 1', '\ufeffPRAGMA cache_size=41;;',
    ];
    for (const text of invalid) {
        await assert.rejects(db.execute(text), text);
        assert.deepEqual((await db.execute('PRAGMA cache_size')).rows, [[-2000n]], text);
    }
    await assert.rejects(db.execute('PRAGMA cache_size=41', [1n]));
    await assert.rejects(db.execute('PRAGMA cache_size=?1', [41n]));
    assert.deepEqual((await db.execute('PRAGMA cache_size')).rows, [[-2000n]]);
    await db.execute('\ufeffPRAGMA cache_size=41; /* trailing comment */');
    assert.deepEqual((await db.execute('PRAGMA cache_size')).rows, [[41n]]);
    assert.deepEqual((await db.execute('SELECT :a(x;y),:a(x;y)', [7n])).rows, [[7n, 7n]]);
    await db.execute('CREATE TABLE rows(value)');
    await db.execute('CREATE TABLE audit(value)');
    await db.execute('\ufeffCREATE TRIGGER trial AFTER INSERT ON rows BEGIN INSERT INTO audit VALUES(NEW.value); UPDATE audit SET value=value; END;');
    await db.execute('INSERT INTO rows VALUES(8)');
    assert.deepEqual((await db.execute('SELECT * FROM audit')).rows, [[8n]]);
});

test('SQLite compilation shares the actual exclusive unit, scope checks and public error boundary', options, async t => {
    const registry = new SQLiteSourceRegistry({ source: { memory: { name: randomUUID() } }, capture: { mode: 'off' } }, 'app', 'compile-runtime');
    await registry.connect(); t.after(() => registry.close());
    const source = registry.scope().source;
    const raw = source.raw('app') as NativeConnection;
    await raw.execute('CREATE TABLE rows(id INTEGER PRIMARY KEY)');
    const context: SqlExecutionContext = { source: source.source, leaseId: source.leaseId, runtimeId: 'compile-runtime', scopeGeneration: 1,
        operationId: randomUUID(), policyFingerprint: 'test', projectionFingerprint: 'test' };
    const unit = await source.acquire(context);
    try {
        await unit.begin(context);
        const metadata = await unit.inspect(context, 'INSERT INTO rows VALUES(?2) RETURNING id');
        assert.equal(metadata.backend, 'sqlite'); assert.equal(metadata.readonly, false);
        assert.deepEqual(metadata.parameters, [{ name: null }, { name: '?2' }]);
        assert.deepEqual(metadata.columns, [{ name: 'id' }]);
        await assert.rejects(unit.inspect({ ...context, leaseId: 'other' }, 'SELECT 1'), { code: 'TRANSACTION_SCOPE_MISMATCH' });
        await assert.rejects(unit.inspect(context, 'PRAGMA writable_schema=ON'), (error: unknown) => {
            const actual = error as { code?: unknown; context?: { phase?: unknown; outcome?: unknown } };
            assert.equal(actual.code, 'SQL_OPERATION_FORBIDDEN'); assert.equal(actual.context?.phase, 'validate');
            assert.equal(actual.context?.outcome, 'not-started'); return true;
        });
        assert.equal(unit.transactionState, 'active');
        await unit.execute(context, { text: 'INSERT INTO rows VALUES(?)', bindings: [8n] });
        await unit.rollback(context);
    } finally { await unit.release(); }
    assert.deepEqual((await raw.execute('SELECT * FROM rows')).rows, []);
});

test('SQLite compilation cancellation settles the native lease and retains shared queue order', options, async t => {
    const db = await open(); t.after(() => db.close());
    const controller = new AbortController(); controller.abort();
    await assert.rejects(db.inspectSql('SELECT 1', { signal: controller.signal }), { name: 'AbortError' });
    await assert.rejects(db.inspectSql('SELECT 1', { deadlineEpochMilliseconds: BigInt(Date.now() - 1) }));
    const creating = db.execute('CREATE TABLE rows(id INTEGER)');
    const metadata = db.inspectSql('SELECT id FROM rows');
    await creating;
    assert.deepEqual((await metadata).columns, ['id']);
    const runtime = require('@monsqlize/sqlite-native').runtime;
    const lease = await runtime.claimConnection(db);
    assert.deepEqual((await lease.inspectSql('SELECT id FROM rows')).columns, ['id']);
    await lease.close();
    assert.equal(db.closed, false);
    await db.execute('INSERT INTO rows VALUES(9)');
    assert.deepEqual((await db.execute('SELECT * FROM rows')).rows, [[9n]]);
});
