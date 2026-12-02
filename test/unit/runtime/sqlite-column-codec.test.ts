import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { ObjectId } from 'bson';
import { decodeSQLiteColumn, encodeSQLiteColumn } from '../../../src/adapters/sqlite/column-codec';
import type { SQLiteValueKind } from '../../../types/sqlite';

test('SQLite column codecs follow the exact physical storage classes', () => {
    const cases: Array<[SQLiteValueKind, unknown, unknown]> = [
        ['string', '\u6587\u672c😀\0', '\u6587\u672c😀\0'], ['number', 12, 12n], ['number', 1.25, 1.25],
        ['bigint', 900719925474099300000n, '900719925474099300000'], ['boolean', true, 1n], ['boolean', false, 0n],
        ['date', new Date(0), 0n], ['objectId', new ObjectId('000000000000000000000001'), '000000000000000000000001'],
        ['binary', new Uint8Array([0, 255]), Buffer.from([0, 255])],
        ['json', { n: 1n, present: undefined }, '{"n":{"$msq":[1,"bigint","1"]},"present":{"$msq":[1,"undefined"]}}'],
    ];
    for (const [kind, logical, physical] of cases) {
        assert.deepEqual(encodeSQLiteColumn(logical, kind), physical);
        const decoded = decodeSQLiteColumn(physical, kind);
        if (kind === 'binary') assert.deepEqual([...(decoded as Uint8Array)], [0, 255]);
        else assert.deepEqual(decoded, logical);
        assert.equal(encodeSQLiteColumn(null, kind), null); assert.equal(decodeSQLiteColumn(null, kind), null);
    }
});

test('SQLite column encoders reject values outside their declared codec domain', () => {
    const invalidDate = new Date(NaN); Object.defineProperty(invalidDate, 'getTime', { value: () => 0 });
    for (const [kind, value] of [['string', 1], ['string', '\ud800'], ['string', '\udfff'], ['number', -0], ['number', NaN], ['number', Infinity], ['number', 9007199254740992],
        ['bigint', '1'], ['boolean', 1], ['date', invalidDate], ['date', '1970-01-01'],
        ['objectId', '000000000000000000000001'], ['binary', 'AP8='], ['json', () => {}]] as Array<[SQLiteValueKind, unknown]>) {
        assert.throws(() => encodeSQLiteColumn(value, kind), { code: 'VALUE_ENCODE_FAILED' });
    }
    assert.throws(() => encodeSQLiteColumn(Object.create({ _bsontype: 'ObjectId' }), 'objectId'), { code: 'VALUE_ENCODE_FAILED' });
    assert.equal(encodeSQLiteColumn(runInNewContext('new Date(0)'), 'date'), 0n);
    assert.deepEqual(encodeSQLiteColumn(runInNewContext('new Uint8Array([0,255])'), 'binary'), Buffer.from([0, 255]));
});

test('SQLite column decoders preserve strict integers, canonical text and failure types', () => {
    for (const [kind, value] of [['string', 1n], ['string', '\ud800'], ['string', '\udfff'], ['number', 9007199254740992n], ['number', -0], ['bigint', '+1'],
        ['bigint', '01'], ['bigint', ' 1'], ['boolean', 2n], ['boolean', 1], ['boolean', 'true'],
        ['date', 8640000000000001n], ['date', 0], ['objectId', 'ABCDEFABCDEFABCDEFABCDEF'], ['binary', '00ff'], ['json', 'invalid']] as Array<[SQLiteValueKind, unknown]>) {
        assert.throws(() => decodeSQLiteColumn(value, kind), { code: 'VALUE_DECODE_FAILED' });
    }
    assert.throws(() => decodeSQLiteColumn('{"$msq":[2,"undefined"]}', 'json'), { code: 'CODEC_VERSION_UNSUPPORTED' });
});
