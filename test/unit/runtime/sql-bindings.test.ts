import assert from 'node:assert/strict';
import { test } from 'node:test';
import { snapshotSqlBindings, type SqlBindingLayout } from '../../../src/core/query/sql-bindings';

function positional(backend: SqlBindingLayout['backend'], length: number): SqlBindingLayout {
    return { backend, style: 'positional', slots: Array.from({ length }, () => ({ name: null, used: true })) };
}

test('physical SQL bindings preserve signed limits and require proven MySQL unsigned context', () => {
    for (const backend of ['sqlite', 'postgresql', 'mysql'] as const) {
        const layout = positional(backend, 2);
        assert.deepEqual(snapshotSqlBindings([-9223372036854775808n, 9223372036854775807n], layout), [-9223372036854775808n, 9223372036854775807n]);
        for (const value of [-9223372036854775809n, 9223372036854775808n]) {
            assert.throws(() => snapshotSqlBindings([value, 0], layout), { code: 'SQL_BINDING_INVALID' });
        }
    }
    const unsigned: SqlBindingLayout = { backend: 'mysql', style: 'positional', slots: [{ name: null, used: true, unsigned: true }] };
    assert.deepEqual(snapshotSqlBindings([18446744073709551615n], unsigned), [18446744073709551615n]);
    assert.throws(() => snapshotSqlBindings([18446744073709551616n], unsigned), { code: 'SQL_BINDING_INVALID' });
    assert.deepEqual(snapshotSqlBindings([true, false], positional('postgresql', 2)), [true, false]);
    assert.deepEqual(snapshotSqlBindings([false], positional('mysql', 1)), [false]);
    assert.throws(() => snapshotSqlBindings([true], positional('sqlite', 1)), { code: 'SQL_BINDING_INVALID' });
});

test('physical SQL bindings reject implicit driver conversions without running user code', () => {
    let calls = 0;
    const getter = Object.defineProperty([1], '0', { get() { calls++; return 1; } });
    const object = { toPostgres() { calls++; return 'converted'; }, toJSON() { calls++; return '{}'; } };
    const { proxy, revoke } = Proxy.revocable([], {}); revoke();
    const inputs: unknown[] = [null, [undefined], [new Date()], [object], [NaN], [Infinity], [-Infinity],
        [9007199254740992], new Array(1), getter, [proxy], proxy];
    for (const input of inputs) assert.throws(() => snapshotSqlBindings(input, positional('postgresql', 1)), { code: 'SQL_BINDING_INVALID' });
    assert.equal(calls, 0);
    const extended = Object.assign([1], { other: 2 });
    assert.throws(() => snapshotSqlBindings(extended, positional('mysql', 1)), { code: 'SQL_BINDING_INVALID' });
    assert.throws(() => snapshotSqlBindings([1, 2], positional('sqlite', 1)), { code: 'SQL_BINDING_INVALID' });
    assert.deepEqual(snapshotSqlBindings(undefined, positional('sqlite', 0)), []);
    assert.deepEqual(snapshotSqlBindings([], positional('postgresql', 0)), []);
});

test('SQLite SQL bindings keep full named prefixes and explicit null for unused numbered slots', () => {
    const layout: SqlBindingLayout = { backend: 'sqlite', style: 'named', slots: [
        { name: ':name', used: true }, { name: '@name', used: true }, { name: '$scope::x(y)', used: true },
    ] };
    assert.deepEqual(snapshotSqlBindings({ ':name': 'first', '@name': 'second', '$scope::x(y)': 3 }, layout), ['first', 'second', 3]);
    for (const input of [{ name: 'first', '@name': 'second', '$scope::x(y)': 3 },
        { ':name': 'first', '@name': 'second' }, { ':name': 'first', '@name': 'second', '$scope::x(y)': 3, ':other': 4 }]) {
        assert.throws(() => snapshotSqlBindings(input, layout), { code: 'SQL_BINDING_INVALID' });
    }
    let calls = 0;
    const accessors = Object.defineProperty({ '@name': 2, '$scope::x(y)': 3 }, ':name', { get() { calls++; return 1; } });
    assert.throws(() => snapshotSqlBindings(accessors, layout), { code: 'SQL_BINDING_INVALID' }); assert.equal(calls, 0);
    const numbered: SqlBindingLayout = { backend: 'sqlite', style: 'positional', slots: [{ name: null, used: false }, { name: '?2', used: true }, { name: null, used: true }] };
    assert.deepEqual(snapshotSqlBindings([null, 7, 8], numbered), [null, 7, 8]);
    assert.throws(() => snapshotSqlBindings([0, 7, 8], numbered), { code: 'SQL_BINDING_INVALID' });
});

test('physical SQL byte snapshots ignore subclass accessors and detach from caller memory', () => {
    let calls = 0;
    class InputBytes extends Uint8Array {
        override get length(): number { calls++; throw new Error('must not access'); }
        static get [Symbol.species]() { calls++; throw new Error('must not construct'); }
    }
    const input = new InputBytes([0, 255, 12]);
    const values = snapshotSqlBindings([input, Buffer.from([1, 2])], positional('sqlite', 2));
    input[0] = 99;
    assert.deepEqual(values, [new Uint8Array([0, 255, 12]), new Uint8Array([1, 2])]); assert.equal(calls, 0);
    const detached = new Uint8Array([1]); structuredClone(detached, { transfer: [detached.buffer] });
    assert.throws(() => snapshotSqlBindings([detached], positional('postgresql', 1)), { code: 'SQL_BINDING_INVALID' });
});

test('physical SQL strings preserve NUL and supplementary characters but reject isolated surrogates', () => {
    const layout = positional('sqlite', 1);
    assert.deepEqual(snapshotSqlBindings(['a\0𐀀\ufeff'], layout), ['a\0𐀀\ufeff']);
    for (const text of ['\ud800', '\udc00', 'a\ud800b']) assert.throws(() => snapshotSqlBindings([text], layout), { code: 'SQL_BINDING_INVALID' });
    assert.deepEqual(snapshotSqlBindings([-0], layout), [-0]);
    assert.deepEqual(snapshotSqlBindings([Number.MIN_VALUE], layout), [Number.MIN_VALUE]);
});
