import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MongoClient } from 'mongodb';
import { MongoDbAccessor } from '../../../src/adapters/mongodb/common/db-accessor';

test('MongoDB SQL and prepared entrances reject asynchronously without consuming input or connecting', async () => {
    const client = new MongoClient('mongodb://127.0.0.1:1');
    const db = new MongoDbAccessor('boundary', client.db('boundary'));
    let reads = 0;
    const input = new Proxy({}, { get() { reads++; throw new Error('MongoDB must not interpret SQL input'); } });
    const pending: Promise<never>[] = [];
    assert.doesNotThrow(() => {
        pending.push(db.sql('SELECT 1'), db.sql(input, input, input), db.prepare(input, input));
    });
    for (const operation of pending) await assert.rejects(operation, error => {
        assert.equal((error as { code?: unknown }).code, 'UNSUPPORTED_OPERATION');
        const context = (error as { context?: Record<string, unknown> }).context;
        assert.equal(context?.backend, 'mongodb');
        assert.equal(context?.phase, 'validate');
        assert.equal(context?.outcome, 'not-started');
        assert.equal(typeof context?.operationId, 'string');
        return true;
    });
    assert.equal(reads, 0);
    await client.close();
});
