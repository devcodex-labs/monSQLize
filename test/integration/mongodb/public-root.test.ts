import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { after, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { MongoClient, type CommandStartedEvent } from 'mongodb';
import { createMemoryServerBootstrap } from '../../bootstrap/memory-server';
import { createReplSetBootstrap } from '../../bootstrap/replset-server';

const { runPublicBusiness } = require('../../contracts/public-business.cjs');
const standalone = createMemoryServerBootstrap({ useEnvironmentUri: false });
const replSet = createReplSetBootstrap({ useEnvironmentUri: false });
after(async () => {
    const results = await Promise.allSettled([standalone.teardown(), replSet.teardown()]);
    const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (failures.length) throw new AggregateError(failures.map(result => result.reason), 'MongoDB public fixture cleanup failed');
});

for (const format of ['cjs', 'esm'] as const) {
    for (const caseId of ['public.document-roundtrip', 'public.transaction-abort', 'public.transaction-commit', 'public.with-transaction']) {
        test(format + ' default MongoDB entry: ' + caseId, async t => {
            const fixture = caseId === 'public.document-roundtrip' ? standalone : replSet;
            const { external, uri } = await fixture.setup();
            assert.equal(external, false);
            const Constructor = format === 'cjs' ? require('../../../dist/cjs/index.cjs')
                : (await import(pathToFileURL(resolve(__dirname, '../../../dist/esm/index.mjs')).href)).default;
            const databaseName = 'b02_business_' + randomUUID().replaceAll('-', '');
            const oracle = new MongoClient(uri);
            const db = oracle.db(databaseName);
            let connected = false;
            t.after(async () => {
                try { if (connected) await db.dropDatabase(); } finally { await oracle.close(); }
            });
            await oracle.connect();
            connected = true;
            const result = await runPublicBusiness({ Constructor, caseId,
                config: { type: 'mongodb', databaseName, config: { uri } } });
            assert.equal(result.namespace.db, databaseName);
            const expected = caseId === 'public.transaction-abort' ? [] : [result.document];
            assert.deepEqual(await db.collection('w10_public_items').find({}).toArray(), expected);
        });
    }

    test(format + ' default MongoDB entry: mongodb-native-sql-boundary', async t => {
        const { external, uri } = await standalone.setup();
        assert.equal(external, false);
        const Constructor = format === 'cjs' ? require('../../../dist/cjs/index.cjs')
            : (await import(pathToFileURL(resolve(__dirname, '../../../dist/esm/index.mjs')).href)).default;
        const databaseName = 'b02_sql_boundary_' + randomUUID().replaceAll('-', '');
        const oracle = new MongoClient(uri);
        const db = oracle.db(databaseName);
        const nativeItems = db.collection<{ _id: string; value: number }>('items');
        let connected = false;
        const runtime = new Constructor({ type: 'mongodb', databaseName, config: {
            uri, options: { monitorCommands: true, heartbeatFrequencyMS: 60000 },
        } });
        t.after(async () => {
            try { await runtime.close(); } finally {
                try { if (connected) await db.dropDatabase(); } finally { await oracle.close(); }
            }
        });
        await oracle.connect();
        connected = true;
        const accessor = (await runtime.connect()).db();
        const items = accessor.collection('items');
        const raw = accessor.raw();
        await db.setProfilingLevel('all');
        const commands: string[] = [];
        const closing = new AsyncLocalStorage<boolean>();
        const cleanupRequests = new Set<number>();
        raw.client.on('commandStarted', (event: CommandStartedEvent) => {
            commands.push(event.commandName);
            if (closing.getStore() && event.commandName === 'endSessions') cleanupRequests.add(event.requestId);
        });
        for (const value of [1, 2]) {
            const item = { _id: 'id-' + value, value };
            const inserted = await items.insertOne(item);
            assert.equal(inserted.acknowledged, true);
            assert.equal(inserted.insertedId, item._id);
            assert.deepEqual(await items.findOne({ _id: item._id }), item);
        }
        assert.equal((await items.updateOne({ _id: 'id-2' }, { $set: { value: 3 } })).modifiedCount, 1);
        assert.equal((await nativeItems.findOne({ _id: 'id-2' }))?.value, 3);
        assert.equal((await items.deleteOne({ _id: 'id-2' })).deletedCount, 1);
        assert.equal(await nativeItems.findOne({ _id: 'id-2' }), null);
        await items.insertOne({ _id: 'id-2', value: 2 });
        const readNative = () => raw.collection('items').find({}).sort({ _id: 1 }).batchSize(1).toArray();
        const snapshot = async () => ({
            rows: await nativeItems.find({}).sort({ _id: 1 }).toArray(),
            collections: (await db.listCollections().toArray()).sort((a, b) => a.name.localeCompare(b.name)),
            indexes: await db.collection('items').listIndexes().toArray(),
        });
        const before = await snapshot();
        assert.deepEqual(before.rows, [{ _id: 'id-1', value: 1 }, { _id: 'id-2', value: 2 }]);
        assert.deepEqual(await readNative(), before.rows);
        assert(['insert', 'find', 'getMore', 'update', 'delete'].every(command => commands.includes(command)));
        const profile = () => db.collection('system.profile').find({ ns: { $ne: databaseName + '.system.profile' } })
            .sort({ $natural: 1 }).toArray();
        const beforeCommands = await profile();
        assert(beforeCommands.some(event => event.command?.find === 'items'));
        assert(beforeCommands.some(event => event.command?.insert === 'items'));
        type WireRequest = { databaseName: string; requestId: number; command?: object; query?: object };
        const { Connection }: { Connection: { prototype: { writeCommand(request: WireRequest, ...args: unknown[]): Promise<void> } } } =
            require('mongodb/lib/cmap/connection.js');
        const nativeWrite = Connection.prototype.writeCommand;
        const sent: string[] = [];
        const alternate = new MongoClient(uri, { monitorCommands: false, heartbeatFrequencyMS: 60000 });
        t.after(() => alternate.close());
        await alternate.connect();
        await alternate.db('admin').command({ ping: 1 });
        Connection.prototype.writeCommand = function(request, ...args) {
            const name = Object.keys(request.command ?? request.query ?? {})[0] ?? 'unknown';
            const ordinaryCleanup = closing.getStore() && name === 'endSessions' && cleanupRequests.delete(request.requestId);
            if (!ordinaryCleanup) sent.push(request.databaseName + '.' + name);
            return nativeWrite.call(this, request, ...args);
        };
        try {
            // This client uses another database and has monitoring disabled.
            await alternate.db('admin').collection('monsqlize_boundary_control').findOne({});
            assert.deepEqual(sent, ['admin.find']);
            sent.length = 0;
            for (const call of [
                () => accessor.sql('SELECT value FROM items WHERE value = ?', [1]),
                () => accessor.sql([{ text: 'SELECT value FROM items WHERE value = ?', bindings: [1] }], { atomic: true }),
                () => accessor.prepare('SELECT value FROM items WHERE value = ?'),
            ]) {
                const count = commands.length;
                const result = call();
                assert(result instanceof Promise);
                await assert.rejects(result, {
                    code: 'UNSUPPORTED_OPERATION',
                    details: { nativeBoundary: 'mongodb-native-input' },
                });
                const error = await result.catch(failure => failure);
                assert.equal(error.context.backend, 'mongodb');
                assert.equal(error.context.phase, 'validate');
                assert.equal(error.context.outcome, 'not-started');
                assert.equal(commands.length, count);
            }
            const snippet = pathToFileURL(resolve(__dirname,
                '../../../config/capabilities/snippets/mongodb-scalar-sql-boundary.mjs')).href;
            const { verifyMongoScalarBoundary } = await import(snippet);
            let snippetCalls = 0;
            const commandsBeforeSnippet = commands.length;
            await verifyMongoScalarBoundary({
                sql(text: string, bindings: readonly number[]) {
                    snippetCalls++;
                    assert.equal(text, 'SELECT value FROM items WHERE value = ?');
                    assert.deepEqual(bindings, [1]);
                    return accessor.sql(text, bindings);
                },
            });
            assert.equal(snippetCalls, 1);
            assert.equal(commands.length, commandsBeforeSnippet);
            await closing.run(true, () => runtime.close());
            assert.deepEqual(sent, []);
        } finally {
            Connection.prototype.writeCommand = nativeWrite;
        }
        assert.deepEqual(await profile(), beforeCommands);
        assert.deepEqual(await snapshot(), before);
        const server = db.admin();
        const { version } = await server.buildInfo();
        const { pid } = await server.serverStatus();
        const { port } = new URL(uri);
        t.diagnostic(`monsqlize-native-mongo ${format} ${version} ${require('mongodb/package.json').version} ${Number(pid)} ${port}`);
    });
}
