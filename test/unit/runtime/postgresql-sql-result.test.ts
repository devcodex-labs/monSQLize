import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatPostgreSQLSqlResult, postgreSQLChanges, type PostgreSQLResultField } from '../../../src/adapters/postgresql/sql-result';
import type { PgResult } from '../../../src/adapters/postgresql/driver-protocol';

function query(fields: readonly PostgreSQLResultField[], rows: unknown[][] = []): PgResult & { fields: readonly PostgreSQLResultField[] } {
    return { fields, rows, command: 'SELECT', rowCount: rows.length };
}
const field = (name: string, type: number, format: 'text' | 'binary' = 'text'): PostgreSQLResultField => ({ name, dataTypeID: type, format });
const object = { rowMode: 'object', integers: 'safe-number' } as const;
const array = { rowMode: 'array', integers: 'bigint' } as const;

test('PostgreSQL native results retain physical integer, decimal, boolean and original text domains', () => {
    const input = query([field('small', 21), field('int', 23), field('big', 20), field('money', 1700), field('bool', 16), field('text', 25)],
        [['-32768', '2147483647', '9007199254740991', '9007199254740993.12345678901234567890', 't', '001.20']]);
    assert.deepEqual(formatPostgreSQLSqlResult(input, object).rows[0], {
        small: -32768, int: 2147483647, big: 9007199254740991, money: '9007199254740993.12345678901234567890', bool: true, text: '001.20',
    });
    input.rows[0][2] = '9007199254740992';
    assert.throws(() => formatPostgreSQLSqlResult(input, object), { code: 'VALUE_DECODE_FAILED' });
    assert.deepEqual(formatPostgreSQLSqlResult(input, array).rows[0], [-32768n, 2147483647n, 9007199254740992n, '9007199254740993.12345678901234567890', true, '001.20']);
});

test('PostgreSQL zero rows retain metadata and duplicate columns require array mode', () => {
    const input = query([field('duplicate', 23), field('duplicate', 25)]);
    assert.throws(() => formatPostgreSQLSqlResult(input, object), { code: 'SQL_RESULT_AMBIGUOUS' });
    const result = formatPostgreSQLSqlResult(input, array);
    assert.deepEqual(result.columns, ['duplicate', 'duplicate']); assert.deepEqual(result.rows, []);
    assert.deepEqual(result.columnTypes, [{ backend: 'postgresql', type: 23, encoding: 'text' }, { backend: 'postgresql', type: 25, encoding: 'text' }]);
    assert.equal(result.changes, 0n); assert.equal(result.lastInsertId, null); assert.equal(result.lastInsertRowid, null);
});

test('PostgreSQL special and unknown native types carry exact text or copied bytes', () => {
    const raw = new Uint8Array([0, 255, 3]);
    const input = query([field('__proto__', 701), field('constructor', 3802), field('custom', 80000, 'binary'), field('null', 25)],
        [['NaN', '{"exact":9007199254740993}', raw, null]]);
    const row = formatPostgreSQLSqlResult(input, object).rows[0] as Record<string, unknown>;
    assert.equal(Object.getPrototypeOf(row), Object.prototype);
    assert.deepEqual(row.__proto__, { backend: 'postgresql', type: 701, encoding: 'text', value: 'NaN' });
    assert.deepEqual(row.constructor, { backend: 'postgresql', type: 3802, encoding: 'text', value: '{"exact":9007199254740993}' });
    raw.fill(1);
    assert.deepEqual(row.custom, { backend: 'postgresql', type: 80000, encoding: 'binary', value: new Uint8Array([0, 255, 3]) });
    assert.equal(row.null, null);
});

test('PostgreSQL bytea supports both actual native output formats and rejects malformed escapes', () => {
    for (const text of ['\\x005cff7e', '\\000\\\\\\377~']) {
        const row = formatPostgreSQLSqlResult(query([field('b', 17)], [[text]]), array).rows[0];
        assert.deepEqual(row, [new Uint8Array([0, 92, 255, 126])]);
    }
    for (const text of ['\\x0', '\\xzz', '\\400', '\\00', '\\q', '😀']) {
        assert.throws(() => formatPostgreSQLSqlResult(query([field('b', 17)], [[text]]), array), { code: 'VALUE_DECODE_FAILED' });
    }
});

test('PostgreSQL UTC conversion retains microseconds, calendar rollover, BC and extended years', () => {
    for (const [raw, expected] of [
        ['2024-03-01 00:00:00.123456+05:30', '2024-02-29T18:30:00.123456Z'],
        ['1900-03-01 00:00:00+01', '1900-02-28T23:00:00Z'],
        ['2000-12-31 23:59:59.999999-00:00:01', '2001-01-01T00:00:00.999999Z'],
        ['294276-01-01 00:00:00.000001+00', '+294276-01-01T00:00:00.000001Z'],
        ['0001-01-01 00:00:00+01 BC', '-000001-12-31T23:00:00Z'],
        ['0001-01-01 00:00:00.1+00 BC', '0000-01-01T00:00:00.1Z'],
    ]) {
        assert.deepEqual(formatPostgreSQLSqlResult(query([field('t', 1184)], [[raw]]), array).rows[0], [expected]);
    }
    assert.deepEqual(formatPostgreSQLSqlResult(query([field('d', 1082), field('t', 1114)], [['2024-01-01', '2024-01-01 12:34:56.123456']]), array).rows[0],
        ['2024-01-01', '2024-01-01 12:34:56.123456']);
});

test('PostgreSQL decoding refuses corrupted values and cannot invent a DML count from Number rowCount', () => {
    for (const [type, value] of [[21, '32768'], [23, '2147483648'], [20, '9223372036854775808'], [20, '1.0'], [16, 'true'], [701, '1e999'], [1184, '2024-02-30 00:00:00+00']] as const) {
        assert.throws(() => formatPostgreSQLSqlResult(query([field('x', type)], [[value]]), array), { code: 'VALUE_DECODE_FAILED' });
    }
    assert.throws(() => formatPostgreSQLSqlResult(query([field('x', 23)], [[]]), array), { code: 'VALUE_DECODE_FAILED' });
    assert.throws(() => postgreSQLChanges({ fields: [], rows: [], command: 'INSERT', rowCount: 9007199254740992 }), { code: 'VALUE_DECODE_FAILED' });
    assert.equal(postgreSQLChanges({ fields: [], rows: [], command: 'SELECT', rowCount: 30 }), 0n);
});
