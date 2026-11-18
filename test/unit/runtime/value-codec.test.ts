import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { Binary, BSONRegExp, Decimal128, Double, Int32, Long, MaxKey, MinKey, ObjectId, Timestamp } from 'bson';
import { decodeExportValue, decodeLogicalValue, encodeExportValue, encodeLogicalValue, logicalIdentity } from '../../../src/core/runtime/value-codec';

test('codec preserves ordered fields, missing, explicit undefined and reserved user objects', () => {
    const value = { z: undefined, a: null, nested: { y: 2, x: 1 }, collision: { $msq: [1, 'date', '0'] } };
    const expected = '{"z":{"$msq":[1,"undefined"]},"a":null,"nested":{"y":2,"x":1},"collision":{"$msq":[1,"escaped",{"$msq":[1,"date","0"]}]}}';
    assert.equal(encodeLogicalValue(value), expected);
    const decoded = decodeLogicalValue(expected) as typeof value;
    assert.deepEqual(decoded, value);
    assert.equal(Object.prototype.hasOwnProperty.call(decoded, 'z'), true);
    assert.equal(Object.prototype.hasOwnProperty.call(decoded, 'missing'), false);
    assert.deepEqual(Object.keys(decoded.nested), ['y', 'x']);
    assert.equal(encodeLogicalValue({ _bsontype: 'Long', value: 'user' }), '{"_bsontype":"Long","value":"user"}');
    const customized = [1];
    Object.defineProperty(customized, 'map', { value: () => [2] });
    assert.equal(encodeLogicalValue(customized), '[1]');
    assert.equal(encodeLogicalValue({ items: customized }), '{"items":[1]}');
});

test('codec has independent exact primitive and BSON payloads', () => {
    const cases: Array<[unknown, string]> = [
        [undefined, '{"$msq":[1,"undefined"]}'],
        [new Date(0), '{"$msq":[1,"date","0"]}'],
        [9007199254740993n, '{"$msq":[1,"bigint","9007199254740993"]}'],
        [new ObjectId('000000000000000000000001'), '{"$msq":[1,"oid","000000000000000000000001"]}'],
        [new Uint8Array([0, 255]), '{"$msq":[1,"binary","AP8="]}'],
        [new Int32(1), '{"$msq":[1,"int32",{"$numberInt":"1"}]}'],
        [new Double(-0), '{"$msq":[1,"double",{"$numberDouble":"-0.0"}]}'],
        [Long.fromString('9007199254740993'), '{"$msq":[1,"long",{"$numberLong":"9007199254740993"}]}'],
        [Decimal128.fromString('1.20'), '{"$msq":[1,"decimal128",{"$numberDecimal":"1.20"}]}'],
        [new Binary(Buffer.from([1, 2]), 128), '{"$msq":[1,"bsonBinary",{"$binary":{"base64":"AQI=","subType":"80"}}]}'],
        [new Timestamp({ t: 42, i: 2 }), '{"$msq":[1,"timestamp",{"$timestamp":{"t":42,"i":2}}]}'],
        [new BSONRegExp('x', 'im'), '{"$msq":[1,"regexp",{"$regularExpression":{"pattern":"x","options":"im"}}]}'],
        [new MinKey(), '{"$msq":[1,"minkey",{"$minKey":1}]}'],
        [new MaxKey(), '{"$msq":[1,"maxkey",{"$maxKey":1}]}'],
    ];
    for (const [value, expected] of cases) {
        assert.equal(encodeLogicalValue(value), expected);
        const decoded = decodeLogicalValue(expected);
        assert.equal(encodeLogicalValue(decoded), expected);
        if (value && typeof value === 'object' && '_bsontype' in value) {
            assert.equal((decoded as { _bsontype: string })._bsontype, value._bsontype);
        }
    }
});

test('codec keeps JS special numbers distinct from BSON Double and copies bytes', () => {
    for (const [value, payload] of [[-0, '-0'], [NaN, 'NaN'], [Infinity, 'Infinity'], [-Infinity, '-Infinity']] as const) {
        const text = `{"$msq":[1,"number","${payload}"]}`;
        assert.equal(encodeLogicalValue(value), text);
        assert.ok(Object.is(decodeLogicalValue(text), value));
        assert.notEqual(encodeLogicalValue(value), encodeLogicalValue(new Double(value)));
    }
    const bytes = new Uint8Array([3, 4]);
    const text = encodeLogicalValue(bytes);
    bytes[0] = 9;
    const restored = decodeLogicalValue(text) as Uint8Array;
    assert.deepEqual([...restored], [3, 4]);
    restored[0] = 8;
    assert.deepEqual([...(decodeLogicalValue(text) as Uint8Array)], [3, 4]);
});

test('codec preserves JS-only regexp flags and pattern domains', () => {
    for (const expression of [/a/gimy, new RegExp('\0', 'i'), new RegExp('a', 'd')]) {
        const decoded = decodeLogicalValue(encodeLogicalValue(expression)) as RegExp;
        assert.ok(decoded instanceof RegExp);
        assert.equal(decoded.source, expression.source);
        assert.equal(decoded.flags, expression.flags);
    }
    assert.equal(encodeLogicalValue(/a/i), '{"$msq":[1,"regexp",{"$regularExpression":{"pattern":"a","options":"i"}}]}');
});

test('codec identities distinguish types and nested field order', () => {
    const ids = ['1', 1, 1n, new Int32(1), new Double(1), Long.ONE, new ObjectId('000000000000000000000001')];
    assert.equal(new Set(ids.map(logicalIdentity)).size, ids.length);
    assert.equal(logicalIdentity('1'), 'msq1:IjEi');
    assert.notEqual(logicalIdentity({ x: { a: 1, b: 2 } }), logicalIdentity({ x: { b: 2, a: 1 } }));
});

test('codec rejects malformed, future and lossy inputs without prototype mutation', () => {
    const cycle: { self?: unknown } = {}; cycle.self = cycle;
    const malformedInt32 = new Int32(1); malformedInt32.value = 1.5;
    for (const value of [cycle, new Date(NaN), { nested: [new Date(NaN)] }, () => {}, Symbol('x'), new Map(), Array(1),
        Long.MAX_UNSIGNED_VALUE, malformedInt32]) {
        assert.throws(() => encodeLogicalValue(value), { code: 'VALUE_ENCODE_FAILED' });
    }
    for (const text of ['{"$msq":[1,"unknown",0]}', '{"$msq":[1,"undefined",0]}', '{"$msq":[1,"bigint","01"]}',
        '{"$msq":[1,"binary","invalid"]}', '{"$msq":[1,"date","8640000000000001"]}',
        '{"$msq":[1,"int32",{"$numberInt":"01"}]}', '{"$msq":[1,"escaped",{}]}', '1e400', '-0']) {
        assert.throws(() => decodeLogicalValue(text), { code: 'VALUE_DECODE_FAILED' });
    }
    assert.throws(() => decodeLogicalValue('{"$msq":[2,"undefined"]}'), { code: 'CODEC_VERSION_UNSUPPORTED' });
    const decoded = decodeLogicalValue('{"__proto__":{"polluted":true},"constructor":"user"}') as Record<string, unknown>;
    assert.equal(Object.getPrototypeOf(decoded), Object.prototype);
    assert.equal(Object.prototype.hasOwnProperty.call(decoded, '__proto__'), true);
    assert.equal(({} as { polluted?: boolean }).polluted, undefined);
    assert.equal(decoded.constructor, 'user');
});

test('codec export envelope requires explicit supported version and exact shape', () => {
    assert.equal(encodeExportValue({ n: 1n }), '{"version":1,"value":{"n":{"$msq":[1,"bigint","1"]}}}');
    assert.deepEqual(decodeExportValue('{"version":1,"value":{"n":{"$msq":[1,"bigint","1"]}}}'), { n: 1n });
    assert.throws(() => decodeExportValue('{"version":2,"value":null}'), { code: 'CODEC_VERSION_UNSUPPORTED' });
    assert.throws(() => decodeExportValue('{"version":1,"value":null,"extra":0}'), { code: 'VALUE_DECODE_FAILED' });
});

test('codec accepts cross-realm intrinsic values and plain documents without admitting custom classes', () => {
    assert.equal(encodeLogicalValue(runInNewContext('({d:new Date(0),r:/a/i,b:new Uint8Array([0,255]),x:1})')),
        '{"d":{"$msq":[1,"date","0"]},"r":{"$msq":[1,"regexp",{"$regularExpression":{"pattern":"a","options":"i"}}]},"b":{"$msq":[1,"binary","AP8="]},"x":1}');
    assert.equal(encodeLogicalValue(runInNewContext('({_bsontype:"Long",value:"user"})')), '{"_bsontype":"Long","value":"user"}');
    assert.throws(() => encodeLogicalValue(runInNewContext('new (class Example { constructor() { this.x = 1; } })()')), { code: 'VALUE_ENCODE_FAILED' });
});
