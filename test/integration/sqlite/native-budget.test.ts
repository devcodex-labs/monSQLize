import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { SQLiteSourceRegistry } from '../../../src/adapters/sqlite/source-registry';
import { withSQLiteUnit } from '../../../src/adapters/sqlite/operation';
import type { NativeConnection } from '../../../src/adapters/sqlite/native';
import type { SqlExecutionContext } from '../../../src/core/runtime/sql-port';

const installed = (() => { try { require.resolve('@monsqlize/sqlite-native'); return true; } catch { return false; } })();
const options = { skip: !installed };
function companion(): { open(options: Record<string, unknown>): Promise<NativeConnection> } { return require('@monsqlize/sqlite-native'); }

test('SQLite native bounds result rows and cumulative physical cell bytes before copying another row', options, async () => {
    const connection = await companion().open({ memory: true });
    try {
        const query = 'SELECT 1 AS n UNION ALL SELECT 2 UNION ALL SELECT 3';
        assert.deepEqual((await connection.execute(query, [], { maxRows: 3, maxBytes: 24 })).rows, [[1n], [2n], [3n]]);
        for (const limits of [{ maxRows: 2 }, { maxBytes: 23 }]) {
            await assert.rejects(connection.execute(query, [], limits), { codecCode: 'RESOURCE_LIMIT' });
        }
        // Six UTF-8 bytes, three BLOB bytes, two eight-byte numbers and one NULL byte.
        const mixed = "SELECT '\u4e2d\u6587',x'00ff01',1,1.5,NULL";
        assert.deepEqual((await connection.execute(mixed, [], { maxBytes: 26 })).rows, [['\u4e2d\u6587', Buffer.from([0, 255, 1]), 1n, 1.5, null]]);
        await assert.rejects(connection.execute(mixed, [], { maxBytes: 25 }), { codecCode: 'RESOURCE_LIMIT' });
        assert.deepEqual((await connection.execute("SELECT '',x''", [], { maxBytes: 1 })).rows, [['', Buffer.alloc(0)]]);
        assert.deepEqual((await connection.execute('SELECT 7')).rows, [[7n]]);
    } finally { await connection.close(); }
});

test('SQLite native rejects an oversized cell and retains an idle reusable connection', options, async () => {
    const connection = await companion().open({ memory: true });
    try {
        for (const query of ['SELECT zeroblob(4194304)', "SELECT printf('%.*c',4194304,'x')"]) {
            await assert.rejects(connection.execute(query, [], { maxBytes: 64 }), error => {
                const failure = error as { codecCode: string; nativeState: { autocommit: boolean; transactionState: number } };
                assert.equal(failure.codecCode, 'RESOURCE_LIMIT'); assert.equal(failure.nativeState.autocommit, true);
                assert.equal(failure.nativeState.transactionState, 0); return true;
            });
        }
        assert.deepEqual((await connection.execute('SELECT 11')).rows, [[11n]]);
    } finally { await connection.close(); }
});

test('SQLite native snapshots queued limits and rejects invalid budgets without leaking admission', options, async () => {
    const connection = await companion().open({ memory: true });
    try {
        const limits = { maxRows: 1, maxBytes: 8 };
        const pending = connection.execute('SELECT 1 UNION ALL SELECT 2', [], limits);
        limits.maxRows = 100; limits.maxBytes = 1000;
        await assert.rejects(pending, { codecCode: 'RESOURCE_LIMIT' });
        for (const value of [0, -1, 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
            await assert.rejects(connection.execute('SELECT 1', [], { maxRows: value }), TypeError);
            await assert.rejects(connection.execute('SELECT 1', [], { maxBytes: value }), TypeError);
        }
        assert.deepEqual((await connection.execute('SELECT 13')).rows, [[13n]]);
    } finally { await connection.close(); }
});

test('SQLite native preserves valid Unicode and rejects lossy physical text in both directions', options, async () => {
    const connection = await companion().open({ memory: true });
    try {
        const text = '\u4e2d\u6587😀\0';
        assert.deepEqual((await connection.execute('SELECT ?', [text])).rows, [[text]]);
        for (const value of ['\ud800', '\udfff', 'before\ud800after']) {
            await assert.rejects(connection.execute('SELECT ?', [value]), { code: 'VALUE_ENCODE_FAILED' });
        }
        for (const bytes of ['c080', 'eda080', 'f4908080', 'ff', 'e282']) {
            await assert.rejects(connection.execute(`SELECT CAST(x'${bytes}' AS TEXT)`), { codecCode: 'VALUE_DECODE_FAILED' });
        }
        assert.deepEqual((await connection.execute('SELECT CAST(x\'f09f9880\' AS TEXT)')).rows, [['😀']]);
        assert.deepEqual((await connection.execute('SELECT monsqlize_document_identity(?)', ['{"_id":"\\ud800"}'])).rows, [['msq1:Ilx1ZDgwMCI']]);
    } finally { await connection.close(); }
});

test('SQLite native validates original UTF16 text before conversion and measures its UTF8 result budget', options, async () => {
    for (const encoding of ['UTF-16le', 'UTF-16be']) {
        const connection = await companion().open({ memory: true });
        try {
            await connection.execute(`PRAGMA encoding='${encoding}'`);
            await connection.execute('CREATE TABLE text_values(value TEXT)');
            const valid = encoding === 'UTF-16le' ? '2d4e87653dd800de0000' : '4e2d6587d83dde000000';
            const invalid = encoding === 'UTF-16le' ? '00d80000' : 'd8000000';
            assert.deepEqual((await connection.execute(`SELECT CAST(x'${valid}' AS TEXT)`, [], { maxBytes: 11 })).rows, [['\u4e2d\u6587😀\0']]);
            await assert.rejects(connection.execute(`SELECT CAST(x'${valid}' AS TEXT)`, [], { maxBytes: 10 }), { codecCode: 'RESOURCE_LIMIT' });
            await connection.execute(`INSERT INTO text_values VALUES(CAST(x'${invalid}' AS TEXT))`);
            // The independent BLOB read preserves the exact malformed native bytes.
            assert.deepEqual((await connection.execute('SELECT hex(CAST(value AS BLOB)) FROM text_values')).rows, [[invalid.toUpperCase()]]);
            await assert.rejects(connection.execute('SELECT value FROM text_values'), { codecCode: 'VALUE_DECODE_FAILED' });
            const prefix = Buffer.from('{"_id":"', 'utf16le'); const suffix = Buffer.from('"}', 'utf16le');
            const malformed = Buffer.concat([prefix, Buffer.from('00d80000', 'hex'), suffix]);
            if (encoding === 'UTF-16be') malformed.swap16();
            await assert.rejects(connection.execute(`SELECT monsqlize_document_identity(CAST(x'${malformed.toString('hex')}' AS TEXT))`), { codecCode: 'VALUE_DECODE_FAILED' });
            await assert.rejects(connection.execute(`SELECT monsqlize_document_valid(CAST(x'${invalid}' AS TEXT),?)`, ['{"_id":1}']), { codecCode: 'VALUE_DECODE_FAILED' });
            assert.deepEqual((await connection.execute('SELECT 29')).rows, [[29n]]);
        } finally { await connection.close(); }
    }
});

test('SQLite managed RETURNING budget failures roll back actual business changes and permit the next operation', options, async () => {
    const root = realpathSync(os.tmpdir()); const scratch = mkdtempSync(path.join(root, 'monsqlize-native-budget-'));
    const registry = new SQLiteSourceRegistry({ source: { filename: path.join(scratch, 'data.sqlite') } }, 'app', 'budget-runtime');
    try {
        await registry.connect(); const scope = registry.scope(); const source = scope.source;
        const context: SqlExecutionContext = { source: source.source, leaseId: source.leaseId, runtimeId: 'budget-runtime', scopeGeneration: 1,
            operationId: 'budget-op', policyFingerprint: 'test', projectionFingerprint: 'test' };
        const raw = source.raw('app') as NativeConnection;
        await raw.execute('CREATE TABLE effects(n INTEGER PRIMARY KEY,payload BLOB)');
        await assert.rejects(withSQLiteUnit(source, context, async unit => unit.execute(context, {
            text: 'INSERT INTO effects VALUES(1,zeroblob(4096)),(2,zeroblob(4096)) RETURNING n,payload', bindings: [], limits: { maxBytes: 128 },
        })), error => {
            const failure = error as { code: string; context: { outcome: string } };
            assert.equal(failure.code, 'RESOURCE_LIMIT'); assert.equal(failure.context.outcome, 'rolled-back'); return true;
        });
        assert.deepEqual((await raw.execute('SELECT n FROM effects')).rows, []);
        await withSQLiteUnit(source, context, async unit => unit.execute(context, { text: "INSERT INTO effects VALUES(3,x'01')", bindings: [] }));
        assert.deepEqual((await raw.execute('SELECT n FROM effects')).rows, [[3n]]);
        await assert.rejects(withSQLiteUnit(source, context, async unit => {
            await unit.execute(context, { text: "INSERT INTO effects VALUES(4,x'02')", bindings: [] });
            await unit.execute(context, { text: 'INSERT INTO effects VALUES(5,?)', bindings: ['\ud800'] });
        }), error => {
            const failure = error as { code: string; context: { outcome: string }; cause: { beforeDispatch: boolean } };
            assert.equal(failure.code, 'VALUE_ENCODE_FAILED'); assert.equal(failure.context.outcome, 'rolled-back');
            assert.equal(failure.cause.beforeDispatch, true); return true;
        });
        assert.deepEqual((await raw.execute('SELECT n FROM effects')).rows, [[3n]]);
        await withSQLiteUnit(source, context, async unit => unit.execute(context, { text: "INSERT INTO effects VALUES(6,x'03')", bindings: [] }));
        assert.deepEqual((await raw.execute('SELECT n FROM effects ORDER BY n')).rows, [[3n], [6n]]);
        let stale: Error | undefined;
        try { await raw.execute("SELECT CAST(x'ff' AS TEXT)"); }
        catch (error) { stale = error as Error; }
        assert.ok(stale); assert.equal(Reflect.get(stale, 'nativeState').autocommit, true);
        const rethrown: unknown[] = [];
        Object.defineProperty(rethrown, '0', { enumerable: true, get() { throw stale; } });
        await assert.rejects(withSQLiteUnit(source, context, async unit => {
            await unit.execute(context, { text: "INSERT INTO effects VALUES(7,x'04')", bindings: [] });
            await unit.execute(context, { text: 'INSERT INTO effects VALUES(8,?)', bindings: rethrown });
        }), error => {
            assert.equal(Reflect.get(error as Error, 'cause'), stale);
            assert.equal(Reflect.get(error as Error, 'context').outcome, 'rolled-back'); return true;
        });
        assert.deepEqual((await raw.execute('SELECT n FROM effects ORDER BY n')).rows, [[3n], [6n]]);
    } finally { await registry.close(); assert.equal(path.dirname(scratch), root); rmSync(scratch, { recursive: true, force: true }); }
});
