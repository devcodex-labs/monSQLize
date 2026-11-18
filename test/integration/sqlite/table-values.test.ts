import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ObjectId } from 'bson';
import { inspectSQLiteTable } from '../../../src/adapters/sqlite/mapping';
import { decodeSQLiteTableRow, planSQLiteTableInsert } from '../../../src/adapters/sqlite/table-values';
import type { NativeConnection, NativeResult } from '../../../src/adapters/sqlite/native';
import { normalizeSQLiteConfig } from '../../../src/adapters/sqlite/config';
import { columnState } from '../../../src/core/runtime/row-presence';

const installed = (() => { try { require.resolve('@monsqlize/sqlite-native'); return true; } catch { return false; } })();
const options = { skip: !installed };
function companion(): { open(options: Record<string, unknown>): Promise<NativeConnection> } { return require('@monsqlize/sqlite-native'); }
function record(result: NativeResult, index = 0): Record<string, unknown> { return Object.fromEntries(result.columns.map((name, column) => [name, result.rows[index][column]])); }

test('SQLite data fields retain prototype-related names through implicit physical column mapping', options, async () => {
    const host = await companion().open({ memory: true });
    try {
        await host.execute('CREATE TABLE names(id INTEGER PRIMARY KEY,"__proto__" TEXT,"constructor" TEXT,"prototype" TEXT)');
        const names = ['__proto__', 'constructor', 'prototype'];
        const config = normalizeSQLiteConfig({ source: { memory: true }, mappings: {
            '["app","items"]': { mode: 'table', table: 'names', key: { kind: 'scalar', columns: ['id'] } },
        } }, 'app');
        const mapping = config.mappings!['["app","items"]'];
        if (mapping.mode !== 'table') throw new Error('expected table mapping');
        const layout = await inspectSQLiteTable((text, bindings) => host.execute(text, bindings), mapping);
        const document = Object.fromEntries([['_id', 1], ...names.map(name => [name, `${name}-value`])]);
        const plan = planSQLiteTableInsert(layout, document);
        const actual = decodeSQLiteTableRow(layout, record(await host.execute(plan.text, plan.bindings)), plan.presence);
        assert.deepEqual(actual, document); assert.equal(Object.getPrototypeOf(actual), Object.prototype);
        assert.equal(Object.getPrototypeOf({}), Object.prototype);
    } finally { await host.close(); }
});

test('SQLite table values decode the independent manual codec fixture and retain presence separately', options, async () => {
    const host = await companion().open({ memory: true });
    try {
        await host.execute('CREATE TABLE orders_table(id INTEGER PRIMARY KEY,n INTEGER NOT NULL,enabled INTEGER,at_ms INTEGER,oid TEXT,big TEXT,x TEXT)');
        const layout = await inspectSQLiteTable((text, values) => host.execute(text, values), { mode: 'table', table: 'orders_table',
            key: { columns: ['id'], kind: 'scalar', codecs: ['number'] }, fields: {
                n: { column: 'n', type: 'number' }, enabled: { column: 'enabled', type: 'boolean' }, at: { column: 'at_ms', type: 'date' },
                oid: { column: 'oid', type: 'objectId' }, big: { column: 'big', type: 'bigint' }, x: { column: 'x', type: 'string' },
            } });
        await host.execute("INSERT INTO orders_table VALUES(10,2,1,0,'000000000000000000000001','9007199254740993',NULL)");
        const decoded = decodeSQLiteTableRow(layout, record(await host.execute('SELECT * FROM orders_table WHERE id=10')));
        assert.deepEqual(decoded, { _id: 10, n: 2, enabled: true, at: new Date(0), oid: new ObjectId('000000000000000000000001'), big: 9007199254740993n, x: null });
        const plan = planSQLiteTableInsert(layout, { _id: 11, n: 2 });
        const inserted = await host.execute(plan.text, plan.bindings);
        const logical = decodeSQLiteTableRow(layout, record(inserted), plan.presence);
        assert.deepEqual(logical, { _id: 11, n: 2 });
        assert.deepEqual((await host.execute('SELECT x,typeof(x) FROM orders_table WHERE id=11')).rows, [[null, 'null']]);
        const explicit = planSQLiteTableInsert(layout, { _id: 12, n: 2, x: undefined });
        const undefinedRow = decodeSQLiteTableRow(layout, record(await host.execute(explicit.text, explicit.bindings)), explicit.presence);
        assert.equal(Object.prototype.hasOwnProperty.call(undefinedRow, 'x'), true); assert.equal(undefinedRow.x, undefined);
    } finally { await host.close(); }
});

test('SQLite table values preserve DEFAULT and generated presence and honor native constraints', options, async () => {
    const host = await companion().open({ memory: true });
    try {
        await host.execute("CREATE TABLE defaults(id INTEGER PRIMARY KEY,n INTEGER NOT NULL DEFAULT 2,word TEXT DEFAULT 'kept',nil TEXT DEFAULT NULL,computed INTEGER GENERATED ALWAYS AS(n*2) STORED)");
        const layout = await inspectSQLiteTable((text, values) => host.execute(text, values), { mode: 'table', table: 'defaults', key: { columns: ['id'], kind: 'scalar' } });
        assert.equal(layout.rowidColumn, 'id');
        const plan = planSQLiteTableInsert(layout, {});
        const result = await host.execute(plan.text, plan.bindings);
        assert.deepEqual(decodeSQLiteTableRow(layout, record(result), plan.presence), { _id: 1, n: 2, word: 'kept', nil: null, computed: 4 });
        assert.throws(() => planSQLiteTableInsert(layout, { computed: null }), { code: 'MAPPING_INVALID' });
        assert.throws(() => planSQLiteTableInsert(layout, { _id: null }), { code: 'VALUE_ENCODE_FAILED' });
        assert.throws(() => planSQLiteTableInsert(layout, { _id: undefined }), { code: 'VALUE_ENCODE_FAILED' });
        const invalid = planSQLiteTableInsert(layout, { n: undefined });
        await assert.rejects(host.execute(invalid.text, invalid.bindings), (error: unknown) => (error as { extendedCode: number }).extendedCode === 1299);
    } finally { await host.close(); }
});

test('SQLite table values normalize compound key order and keep extra data out of mapped columns', options, async () => {
    const host = await companion().open({ memory: true });
    try {
        await host.execute('CREATE TABLE compound(tenant TEXT NOT NULL,code TEXT NOT NULL,n INTEGER,extra TEXT,PRIMARY KEY(tenant,code))');
        const layout = await inspectSQLiteTable((text, values) => host.execute(text, values), { mode: 'table', table: 'compound',
            key: { columns: ['tenant', 'code'], kind: 'compound' }, fields: { value: { column: 'n', type: 'number' } }, extra: { column: 'extra' } });
        const plan = planSQLiteTableInsert(layout, { _id: { code: 'c', tenant: 't' }, value: 7, dynamic: { present: undefined, n: 1n } });
        const result = await host.execute(plan.text, plan.bindings);
        const decoded = decodeSQLiteTableRow(layout, record(result), plan.presence);
        assert.deepEqual(decoded, { _id: { tenant: 't', code: 'c' }, value: 7, dynamic: { present: undefined, n: 1n } });
        assert.deepEqual(Object.keys(decoded._id as object), ['tenant', 'code']);
        assert.throws(() => planSQLiteTableInsert(layout, { _id: { tenant: 't' } }), { code: 'VALUE_ENCODE_FAILED' });
        assert.throws(() => planSQLiteTableInsert(layout, { _id: { tenant: 't', code: undefined } }), { code: 'VALUE_ENCODE_FAILED' });
        const corrupted = { ...record(result), extra: '{"value":99}' };
        assert.throws(() => decodeSQLiteTableRow(layout, corrupted), { code: 'VALUE_DECODE_FAILED' });
    } finally { await host.close(); }
});

test('SQLite table values never substitute SQL DEFAULT for a missing logical identity', options, async () => {
    const host = await companion().open({ memory: true });
    try {
        await host.execute("CREATE TABLE text_key(id TEXT PRIMARY KEY NOT NULL DEFAULT 'auto',n INTEGER)");
        const text = await inspectSQLiteTable((sql, values) => host.execute(sql, values), { mode: 'table', table: 'text_key', key: { columns: ['id'], kind: 'scalar' } });
        assert.throws(() => planSQLiteTableInsert(text, { n: 1 }), { code: 'VALUE_ENCODE_FAILED' });
        await host.execute("CREATE TABLE default_compound(a TEXT NOT NULL DEFAULT 'a',b TEXT NOT NULL DEFAULT 'b',PRIMARY KEY(a,b))");
        const compound = await inspectSQLiteTable((sql, values) => host.execute(sql, values), { mode: 'table', table: 'default_compound', key: { columns: ['a', 'b'], kind: 'compound' } });
        assert.throws(() => planSQLiteTableInsert(compound, {}), { code: 'VALUE_ENCODE_FAILED' });
        assert.deepEqual((await host.execute('SELECT count(*) FROM text_key')).rows, [[0n]]);
        assert.deepEqual((await host.execute('SELECT count(*) FROM default_compound')).rows, [[0n]]);
    } finally { await host.close(); }
});

test('SQLite table values keep generated rowid columns present when another unique key defines identity', options, async () => {
    const host = await companion().open({ memory: true });
    try {
        await host.execute('CREATE TABLE alternate_key(id INTEGER PRIMARY KEY,code TEXT NOT NULL UNIQUE,v TEXT)');
        const layout = await inspectSQLiteTable((sql, values) => host.execute(sql, values), { mode: 'table', table: 'alternate_key', key: { columns: ['code'], kind: 'scalar' } });
        const plan = planSQLiteTableInsert(layout, { _id: 'A', v: 'a' });
        const result = await host.execute(plan.text, plan.bindings);
        assert.equal(columnState(plan.presence, layout.columns.findIndex(column => column.column === 'id')), 'present');
        assert.deepEqual(decodeSQLiteTableRow(layout, record(result), plan.presence), { _id: 'A', id: 1, v: 'a' });
        assert.throws(() => planSQLiteTableInsert(layout, { _id: 'B', id: undefined, v: 'b' }), { code: 'VALIDATION_ERROR' });
        assert.deepEqual((await host.execute('SELECT count(*) FROM alternate_key')).rows, [[1n]]);
    } finally { await host.close(); }
});
