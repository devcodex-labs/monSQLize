import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { BSON, Decimal128, ObjectId } from 'mongodb';
import { createReplSetBootstrap } from '../../bootstrap/replset-server';

const MonSQLize = require('../../../dist/cjs/index.cjs');
const requireMemoryServer = createRequire(require.resolve('mongodb-memory-server-core/package.json'));
const legacy = requireMemoryServer('bson') as typeof BSON;
const versionMarker = Symbol.for('@@mdb.bson.version');

function assertDecimal(actual: Decimal128, expected: Decimal128): void {
    assert.ok(actual instanceof Decimal128);
    assert.deepEqual(Buffer.from(actual.bytes), Buffer.from(expected.bytes));
}

describe('legacy BSON 6 Decimal128 through the MongoDB adapter', () => {
    const bootstrap = createReplSetBootstrap();
    const runtimes: any[] = [];

    before(async () => {
        assert.equal(Reflect.get(legacy.Decimal128.fromString('1'), versionMarker), 6);
        const { uri } = await bootstrap.setup();
        for (const autoConvertObjectId of [false, true]) {
            const runtime = new MonSQLize({ type: 'mongodb', databaseName: `legacy_decimal_${autoConvertObjectId}`,
                config: { uri },
                cache: new MonSQLize.MemoryCache(), autoConvertObjectId });
            runtimes.push(runtime);
            await runtime.connect();
        }
    });

    after(async () => {
        try { await Promise.all(runtimes.map(runtime => runtime.close())); }
        finally {
            await bootstrap.teardown();
            MonSQLize.Model._clear();
        }
    });

    for (const [index, autoConvertObjectId] of [false, true].entries()) {
        it(`keeps exact nested Decimal128 bytes and driver-generated IDs with autoConvertObjectId=${autoConvertObjectId}`, async () => {
            const collection = runtimes[index].collection('single');
            const decimals = ['123.4500', '1234567890123456789012345678901234', '1E-6176',
                '9.999999999999999999999999999999999E+6144', '-0E-6176', 'NaN', 'Infinity', '-Infinity']
                .map(text => legacy.Decimal128.fromString(text));
            const native = Decimal128.fromString('0.00100');
            const date = new Date('2026-01-01T00:00:00Z');
            const buffer = Buffer.from([1, 2, 3]);
            const ordinary = { type: 'Decimal128', value: '22.33' };
            const oid = new ObjectId();
            const input = { _id: undefined as ObjectId | undefined, nested: { decimals, native },
                oid, date, buffer, bigint: 9007199254740993n, ordinary, empty: null };
            const { insertedId } = await collection.insertOne(input, { ignoreUndefined: true });
            assert.equal(input._id, insertedId);
            assert.equal(input.nested.decimals, decimals);
            assert.equal(input.nested.native, native);
            assert.equal(input.ordinary, ordinary);
            assert.equal(input.buffer, buffer);
            const stored = await collection.findOne({ _id: insertedId }, { promoteLongs: false, promoteBuffers: true });
            decimals.forEach((value, i) => assertDecimal(stored.nested.decimals[i], value));
            assertDecimal(stored.nested.native, native);
            assert.deepEqual(stored.oid, oid);
            assert.deepEqual(stored.date, date);
            assert.deepEqual(stored.buffer, buffer);
            assert.equal(stored.bigint.toString(), input.bigint.toString());
            assert.deepEqual(stored.ordinary, ordinary);
            assert.equal(stored.empty, null);
            if (autoConvertObjectId) {
                const oldId = new legacy.ObjectId();
                await collection.insertOne({ _id: oldId, amount: decimals[0] });
                const compatible = await collection.findOne({ _id: oldId });
                assert.equal(compatible._id.toHexString(), oldId.toHexString());
                assertDecimal(compatible.amount, decimals[0]);
            }
        });
    }

    it('preserves IDs, positions and duplicates across insertMany, replace and insertBatch', async () => {
        const collection = runtimes[0].collection('bulk');
        const amount = legacy.Decimal128.fromString('3.500');
        const inputs = [{ amount }, { amount }];
        const many = await collection.insertMany(inputs);
        assert.deepEqual(inputs.map(doc => (doc as { _id?: unknown })._id), Object.values(many.insertedIds));
        await collection.replaceOne({ _id: many.insertedIds[1] }, { amount, replaced: true });
        const batch = [{ amount }, { _id: many.insertedIds[0], amount }, { amount }];
        const result = await collection.insertBatch(batch, { batchSize: 2, onError: 'collect' });
        assert.equal(result.insertedCount, 2);
        assert.equal(result.errors.length, 1);
        assert.deepEqual(Object.keys(result.insertedIds), ['0', '2']);
        assert.equal(batch[0]._id, result.insertedIds[0]);
        assert.equal(batch[2]._id, result.insertedIds[2]);
        assert.equal(await collection.count({}), 4);
        const saved = await collection.findOne({ _id: many.insertedIds[1] });
        assert.equal(saved.replaced, true);
        assertDecimal(saved.amount, amount);
    });

    it('leaves server-generated IDs and existing BSON converters under driver control', async () => {
        const collection = runtimes[0].collection('driver_options');
        const amount = legacy.Decimal128.fromString('6.25');
        const input = { amount, serverId: true };
        await collection.insertOne(input, { forceServerObjectId: true });
        assert.equal(Object.prototype.hasOwnProperty.call(input, '_id'), false);
        assertDecimal((await collection.findOne({ serverId: true })).amount, amount);
        const converter = Object.assign(legacy.Decimal128.fromString('1.0'), {
            toBSON() { return Decimal128.fromString('9.0'); },
        });
        const result = await collection.insertOne({ amount: converter });
        assertDecimal((await collection.findOne({ _id: result.insertedId })).amount, Decimal128.fromString('9.0'));
    });

    it('uses the same normalized representation for filter execution and the read cache', async () => {
        const collection = runtimes[0].collection('filters');
        const amount = legacy.Decimal128.fromString('7.00');
        await collection.raw().insertOne({ amount: Decimal128.fromString('7.00'), marker: 'before' });
        const first = await collection.find({ amount }, { cache: 10000 });
        assert.equal(first[0].marker, 'before');
        // A native update bypasses managed invalidation, making a cache hit observable.
        await collection.raw().updateOne({}, { $set: { marker: 'after' } });
        const cached = await collection.find({ amount: Decimal128.fromString('7.00') }, { cache: 10000 });
        assert.equal(cached[0].marker, 'before');
        const fresh = await collection.findOne({ amount });
        assert.equal(fresh.marker, 'after');
        assertDecimal(fresh.amount, amount);
    });

    it('handles legacy Decimal128 in update filters, operators, array filters and pipelines', async () => {
        const collection = runtimes[0].collection('updates');
        const oldAmount = legacy.Decimal128.fromString('2.00');
        const newAmount = legacy.Decimal128.fromString('3.00');
        await collection.raw().insertOne({ amount: Decimal128.fromString('2.00'), entries: [{ amount: Decimal128.fromString('2.00') }] });
        const modified = await collection.updateOne({ amount: oldAmount }, {
            $set: { 'entries.$[entry].amount': newAmount },
        }, { arrayFilters: [{ 'entry.amount': oldAmount }] });
        assert.equal(modified.modifiedCount, 1);
        const piped = await collection.updateOne({ amount: oldAmount }, [{ $set: { amount: '$$nextAmount' } }],
            { let: { nextAmount: newAmount } });
        assert.equal(piped.modifiedCount, 1);
        const [row] = await collection.aggregate([{ $match: { amount: newAmount } }]);
        assertDecimal(row.entries[0].amount, newAmount);
        assertDecimal(row.amount, newAmount);
    });

    it('preserves Model write and transaction commit and rollback boundaries, while raw uses driver BSON', async () => {
        const runtime = runtimes[1];
        const collection = runtime.collection('model_tx');
        MonSQLize.Model.define('model_tx', { schema: {} });
        const model = runtime.model('model_tx');
        const amount = legacy.Decimal128.fromString('8.500');
        await runtime.withTransaction(async (transaction: any) => {
            await model.insertOne({ name: 'committed', amount }, { session: transaction.session });
        });
        await assert.rejects(runtime.withTransaction(async (transaction: any) => {
            await model.insertOne({ name: 'aborted', amount }, { session: transaction.session });
            throw new Error('Requested rollback');
        }), /Requested rollback/);
        assertDecimal((await collection.findOne({ name: 'committed' })).amount, amount);
        assert.equal(await collection.count({}), 1);
        await assert.rejects(collection.raw().insertOne({ amount }), { name: 'BSONVersionError' });
        await assert.rejects(collection.insertOne({ value: {
            _bsontype: 'Decimal128', bytes: Buffer.from(amount.bytes), [versionMarker]: 6,
        } }), (error: any) => error.code === 'WRITE_ERROR' && error.cause?.name === 'BSONVersionError');
        assert.equal(await collection.count({}), 1);
    });
});
