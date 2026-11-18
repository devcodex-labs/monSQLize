import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { NativeConnection } from '../../../src/adapters/sqlite/native';
import { formatSQLiteSqlResult, validateSQLiteSqlColumns } from '../../../src/adapters/sqlite/sql-result';

const installed = (() => { try { require.resolve('@monsqlize/sqlite-native'); return true; } catch { return false; } })();
const options = { skip: !installed };
async function open(): Promise<NativeConnection> { return require('@monsqlize/sqlite-native').open({ memory: true }); }

test('SQLite SQL result keeps true native types, exact integers, copied blobs and literal object labels', options, async t => {
    const db = await open(); t.after(() => db.close());
    const actual = await db.execute('SELECT 9007199254740991 AS "__proto__", -7 AS "constructor", 7.0 AS "prototype", NULL AS "", X\'AB00CD\' AS bytes, \'7\' AS text');
    const formatted = formatSQLiteSqlResult(actual, { rowMode: 'object', integers: 'safe-number' });
    const row = formatted.rows[0] as Record<string, unknown>;
    assert.equal(Object.getPrototypeOf(row), Object.prototype);
    assert.equal(Object.prototype.hasOwnProperty.call(row, '__proto__'), true);
    assert.equal(row.__proto__, 9007199254740991); assert.equal(row.constructor, -7);
    assert.equal(row.prototype, 7); assert.equal(row[''], null); assert.equal(row.text, '7');
    assert.deepEqual(row.bytes, new Uint8Array([0xab, 0, 0xcd]));
    (actual.rows[0][4] as Uint8Array).fill(0);
    assert.deepEqual(row.bytes, new Uint8Array([0xab, 0, 0xcd]));
    const integers = formatSQLiteSqlResult(await db.execute('SELECT -9223372036854775808,9223372036854775807,1.0'), { rowMode: 'array', integers: 'bigint' });
    assert.deepEqual(integers.rows, [[-9223372036854775808n, 9223372036854775807n, 1]]);
    assert.equal(integers.changes, 0n); assert.equal(integers.lastInsertRowid, null);
});

test('SQLite SQL result rejects object ambiguity even for zero rows and preserves array order', options, async t => {
    const db = await open(); t.after(() => db.close());
    for (const text of ['SELECT 1 AS same,2 AS same', 'SELECT 1 AS same,2 AS same WHERE 0']) {
        const actual = await db.execute(text);
        assert.throws(() => validateSQLiteSqlColumns(actual.columns, 'object'), { code: 'SQL_RESULT_AMBIGUOUS' });
        assert.throws(() => formatSQLiteSqlResult(actual, { rowMode: 'object', integers: 'safe-number' }), { code: 'SQL_RESULT_AMBIGUOUS' });
        const array = formatSQLiteSqlResult(actual, { rowMode: 'array', integers: 'safe-number' });
        assert.deepEqual(array.columns, ['same', 'same']); assert.deepEqual(array.rows, text.endsWith('0') ? [] : [[1, 2]]);
    }
});

test('SQLite SQL result decoding remains inside the actual write transaction and preserves statement counts', options, async t => {
    const db = await open(); t.after(() => db.close());
    await db.execute('CREATE TABLE rows(value INTEGER PRIMARY KEY)');
    await db.execute('CREATE TABLE audit(value INTEGER)');
    await db.execute('CREATE TRIGGER user_after AFTER INSERT ON rows BEGIN INSERT INTO audit VALUES(NEW.value); END');
    await db.execute('BEGIN');
    try {
        const result = await db.execute('INSERT INTO rows VALUES(9223372036854775807) RETURNING value');
        assert.equal(result.changes, 1n); assert.equal(result.lastInsertRowid, 9223372036854775807n);
        assert.throws(() => formatSQLiteSqlResult(result, { rowMode: 'object', integers: 'safe-number' }), { code: 'VALUE_DECODE_FAILED' });
    } finally { await db.execute('ROLLBACK'); }
    assert.deepEqual((await db.execute('SELECT * FROM rows')).rows, []);
    assert.deepEqual((await db.execute('SELECT * FROM audit')).rows, []);
    const inserted = formatSQLiteSqlResult(await db.execute('INSERT INTO rows VALUES(5) RETURNING value'), { rowMode: 'object', integers: 'safe-number' });
    assert.deepEqual(inserted.rows, [{ value: 5 }]); assert.equal(inserted.changes, 1n); assert.equal(inserted.lastInsertRowid, 5n);
    const updated = formatSQLiteSqlResult(await db.execute('UPDATE rows SET value=5'), { rowMode: 'array', integers: 'bigint' });
    assert.deepEqual(updated.rows, []); assert.deepEqual(updated.columns, []); assert.equal(updated.changes, 1n); assert.equal(updated.lastInsertRowid, null);
});
