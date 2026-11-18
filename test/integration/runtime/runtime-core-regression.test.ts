import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createReplSetBootstrap } from '../../bootstrap/replset-server';

const MonSQLize = require('../../../dist/cjs/index.cjs');

describe('P5 runtime-core regression', () => {
    const bootstrap = createReplSetBootstrap({ dbName: 'monsqlize_p5_runtime_core' });
    const resumeTokenPath = path.join(os.tmpdir(), `monsqlize-runtime-core-${Date.now()}.json`);
    let uri = '';

    before(async () => {
        const context = await bootstrap.setup();
        uri = context.uri;
    });

    after(async () => {
        MonSQLize.Model._clear();
        await bootstrap.teardown();
        await fs.rm(resumeTokenPath, { force: true });
    });

    beforeEach(() => {
        MonSQLize.Model._clear();
    });

    it('keeps connect/use/pool/model/sync/poolStats combined path stable', async () => {
        MonSQLize.Model.define('events', {
            schema: {},
            connection: { pool: 'analytics', database: 'reporting' },
        });

        const runtime = new MonSQLize({
            type: 'mongodb',
            databaseName: 'primary_app',
            config: { uri },
            pools: [
                { name: 'primary', uri, role: 'primary' },
                { name: 'analytics', uri, databaseName: 'reporting', role: 'analytics', tags: ['reporting'] },
            ],
            poolStrategy: 'auto',
            sync: {
                enabled: true,
                collections: ['events'],
                resumeToken: { storage: 'file', path: resumeTokenPath },
                targets: [{ name: 'noop-target', apply: async () => {} }],
            },
        });

        try {
            const accessors = await runtime.connect();
            assert.strictEqual(accessors.instance, runtime);
            assert.equal(typeof accessors.collection, 'function');
            assert.equal(typeof accessors.db, 'function');
            assert.equal(typeof accessors.use, 'function');

            await accessors.collection('users').deleteMany({});
            await accessors.collection('users').insertOne({ name: 'Ada' });
            const defaultUsers = await runtime.collection('users').find({});
            assert.equal(defaultUsers.length, 1);
            assert.equal(defaultUsers[0].name, 'Ada');

            const reportingUsers = runtime.use('tenant_reporting').collection('users');
            await reportingUsers.deleteMany({});
            await reportingUsers.insertOne({ name: 'Grace' });
            const tenantRows = await runtime.use('tenant_reporting').collection('users').find({});
            assert.equal(tenantRows.length, 1);
            assert.equal(tenantRows[0].name, 'Grace');

            const pooledEvents = runtime.pool('analytics').use('reporting').collection('events');
            const pooledDb = runtime.pool('analytics').db('reporting');
            const pooledDefault = runtime.pool('analytics').db();
            assert.equal(pooledDefault.collection('events').getNamespace().db, 'reporting');
            assert.equal(runtime.pool('primary').db().collection('events').getNamespace().db, 'primary_app');
            assert.equal(runtime.pool('analytics').db('explicit_pool_db').collection('events').getNamespace().db, 'explicit_pool_db');
            const pooledDbEvents = pooledDb.collection('events');
            assert.equal(pooledDbEvents.getNamespace().pool, 'analytics');
            assert.equal(pooledDbEvents.getNamespace().db, 'reporting');
            await pooledEvents.deleteMany({});
            await pooledEvents.insertOne({ kind: 'report_ready' });
            assert.equal((await pooledDbEvents.findOne({ kind: 'report_ready' })).kind, 'report_ready');
            assert.equal((await pooledDefault.collection('events').findOne({ kind: 'report_ready' })).kind, 'report_ready');
            assert.equal(await runtime.collection('events').findOne({ kind: 'report_ready' }), null);
            await pooledDbEvents.insertOne({ _id: 'pool-db', kind: 'same-source' });
            assert.equal((await pooledEvents.findOne({ _id: 'pool-db' })).kind, 'same-source');
            await pooledDbEvents.deleteOne({ _id: 'pool-db' });
            await assert.rejects(pooledDb.sql('SELECT 1'), { code: 'UNSUPPORTED_OPERATION' });
            const model = runtime.model('events');
            assert.equal(model.poolName, 'analytics');
            assert.equal(model.dbName, 'reporting');
            const rows = await model.find({});
            assert.equal(rows.length, 1);
            assert.equal(rows[0].kind, 'report_ready');

            const poolStats = runtime.getPoolStats();
            const poolEntries = Object.values(poolStats) as any[];
            assert.equal(poolEntries.length >= 2, true);
            assert.equal(poolEntries.every((entry) => typeof entry.totalRequests === 'number'), true);

            const syncManager = runtime.getSyncManager();
            assert.notEqual(syncManager, null);
            assert.equal(runtime.getSyncStats()?.isRunning, true);
            await runtime.stopSync();
            assert.equal(runtime.getSyncStats()?.isRunning, false);
            await runtime.startSync();
            assert.equal(runtime.getSyncStats()?.isRunning, true);
        } finally {
            await runtime.close();
        }
    });

    it('retains default document identity generation for omitted, null and undefined keys', async () => {
        const runtime = new MonSQLize({ type: 'mongodb', databaseName: 'identity_baseline', config: { uri }, cursorSecret: 'actual-private-cursor-key', requireCursorSecret: true });
        try {
            await runtime.connect();
            const collection = runtime.collection('identity_inputs');
            await collection.deleteMany({});
            const documents = [{ marker: 'omitted' }, { marker: 'null', _id: null }, { marker: 'undefined', _id: undefined }];
            const ids: string[] = [];
            for (const document of documents) {
                const result = await collection.insertOne(document);
                assert.match(result.insertedId.toHexString(), /^[0-9a-f]{24}$/);
                const stored = await collection.findOne({ marker: document.marker });
                assert.equal(stored._id.toHexString(), result.insertedId.toHexString());
                ids.push(stored._id.toHexString());
            }
            assert.equal(new Set(ids).size, 3);
            const firstPage = await collection.findPage({ query: {}, sort: { _id: 1 }, limit: 1 });
            assert.equal(firstPage.items.length, 1);
            assert.equal(typeof firstPage.pageInfo.endCursor, 'string');
            const secondPage = await collection.findPage({ query: {}, sort: { _id: 1 }, limit: 1, after: firstPage.pageInfo.endCursor });
            assert.equal(secondPage.items.length, 1);
            assert.notEqual(secondPage.items[0]._id.toHexString(), firstPage.items[0]._id.toHexString());
            assert.equal(runtime.defaults.cursorSecret, '***');
            assert.equal(runtime.getDefaults().cursorSecret, '***');
            assert.equal(runtime._runtimeDefaults.cursorSecret, 'actual-private-cursor-key');
            assert.doesNotMatch(JSON.stringify(runtime), /actual-private-cursor-key|_client|_runtimeDefaults/);
        } finally { await runtime.close(); }
    });

    it('keeps admin facade and runtime delegation entry stable', async () => {
        const runtime = new MonSQLize({
            type: 'mongodb',
            databaseName: 'p5_runtime_admin_facade',
            config: { uri },
            pools: [
                { name: 'primary', uri, role: 'primary' },
                { name: 'analytics', uri, role: 'analytics' },
            ],
        });

        try {
            await runtime.connect();

            const adapter = runtime._adapter;
            assert.notEqual(adapter, null);
            assert.equal(typeof adapter.ping, 'function');
            assert.equal(await adapter.ping(), true);

            const pingResult = await runtime.runCommand({ ping: 1 });
            assert.equal(pingResult.ok, 1);

            const databases = await runtime.listDatabases({ nameOnly: true });
            assert.equal(Array.isArray(databases), true);

            const collections = await runtime.listCollections({}, {});
            assert.equal(Array.isArray(collections), true);
            assert.deepEqual(runtime.getPoolNames().sort(), ['analytics', 'primary']);
        } finally {
            await runtime.close();
        }
    });
});
