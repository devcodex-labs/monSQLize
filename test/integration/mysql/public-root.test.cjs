'use strict';

const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { test, before, after } = require('node:test');
const mysql = require('mysql2/promise');
const { runPublicBusiness } = require('../../contracts/public-business.cjs');

const config = process.env.MONSQLIZE_TEST_MYSQL_CONFIG;
assert.ok(config, 'MONSQLIZE_TEST_MYSQL_CONFIG must identify an isolated MySQL fixture');
const input = JSON.parse(config);
const format = process.env.MONSQLIZE_TEST_MYSQL_ROOT_FORMAT;
const formats = format ? [format] : ['cjs', 'esm'];
assert.ok(formats.every(value => value === 'cjs' || value === 'esm'));
const functions = ['__msq_mysql_guard_v1', '__msq_mysql_catalog_v1', '__msq_mysql_document_v1'];
const installed = [];
const quote = name => '\x60' + name.replaceAll('\x60', '\x60\x60') + '\x60';
let oracle;

before(async () => {
    oracle = await mysql.createConnection(input.endpoint);
    const [[identity]] = await oracle.query('SELECT @@server_uuid AS uuid, nonce FROM fixture_identity');
    assert.equal(identity.uuid, input.serverUUID);
    assert.equal(identity.nonce, input.nonce);
    for (const name of functions) {
        assert.equal((await oracle.query('SELECT name FROM mysql.func WHERE name=?', [name]))[0].length, 0);
        await oracle.query("CREATE FUNCTION " + name + " RETURNS INTEGER SONAME 'monsqlize_mysql_guard_v1.dll'");
        installed.push(name);
    }
});

after(async () => {
    if (!oracle) return;
    try {
        for (const name of installed.reverse()) await oracle.query('DROP FUNCTION ' + name);
    } finally { await oracle.end(); }
});

function logicalAlias(database, alias, collection, mappings) {
    const definitions = Object.entries(mappings).filter(([key]) => JSON.parse(key)[0] === alias);
    const context = createHash('sha256').update(
        JSON.stringify(['mysql-logical-context-v1', input.serverUUID, database, alias, definitions]),
    ).digest('hex');
    return { context, database: alias, collection };
}

async function fixture(t, format, options = {}) {
    const suffix = randomUUID().replaceAll('-', '').slice(0, 9);
    const database = 'pub_' + suffix;
    const user = 'root_test_' + suffix;
    const account = "'" + user + "'@'127.0.0.1'";
    const collection = options.collection ?? 'items';
    const table = options.table ?? collection;
    const alias = options.alias ?? 'app';
    const mappings = options.mappings ?? {};
    const generation = randomUUID();
    const runtimes = [];
    const natives = [];
    let madeDatabase = false;
    let madeUser = false;
    t.after(async () => {
        const failures = [];
        const settle = async work => { try { await work(); } catch (error) { failures.push(error); } };
        for (const runtime of runtimes.reverse()) await settle(() => runtime.close());
        for (const native of natives) await settle(() => native.end());
        if (madeUser) await settle(() => oracle.query('DROP USER ' + account));
        if (madeDatabase) await settle(() => oracle.query('DROP DATABASE ' + quote(database)));
        if (failures.length) throw new AggregateError(failures, 'MySQL public root fixture cleanup');
    });
    await oracle.query('CREATE DATABASE ' + quote(database));
    madeDatabase = true;
    await oracle.query('CREATE USER ' + account + " IDENTIFIED BY ''");
    madeUser = true;
    await oracle.query('GRANT SELECT, INSERT, UPDATE ON ' + quote(database) + '.* TO ' + account);
    await oracle.query('GRANT SELECT ON performance_schema.* TO ' + account);
    await oracle.query('GRANT SELECT ON mysql.func TO ' + account);

    const scripts = readFileSync(require.resolve('./registered-directory.sql'), 'utf8').trim().split(/;\s*(?:\r?\n|$)/);
    if (!options.empty) {
        for (const script of scripts.filter(Boolean)) await oracle.query(script
            .replaceAll('__FIXTURE_DB__', quote(database)).replaceAll('__FIXTURE_TABLE__', quote(table)));
        const manifest = {
            format: 1, generation: randomUUID(), serverUUID: input.serverUUID, database,
            objects: [{ physicalName: table, codecVersion: 1, generation,
                aliases: [logicalAlias(database, alias, collection, mappings)] }],
        };
        await oracle.query('INSERT INTO ' + quote(database) + '.__msq_scope_catalog VALUES (1, ?)', [Buffer.from(JSON.stringify(manifest))]);
        await oracle.query('INSERT INTO ' + quote(database) + '.__msq_row_counters VALUES (?, 1)', [generation]);
    }
    const load = async selected => selected === 'cjs' ? require('../../../dist/cjs/index.cjs')
        : (await import('../../../dist/esm/index.mjs')).default;
    const Constructor = await load(format);
    const endpoint = { ...input.endpoint, database, user, tls: { mode: 'disable' } };
    const sdkOptions = (extra = {}) => ({ type: 'mysql', database: alias, maxTimeMS: 10000,
        config: { source: { endpoint }, mappings, connectTimeoutMS: 15000, ...extra } });
    return {
        database, generation, table, endpoint, Constructor, sdkOptions,
        root(extra = {}, top = {}, Entry = Constructor) {
            const runtime = new Entry({ ...sdkOptions(extra), ...top });
            runtimes.push(runtime);
            return runtime;
        },
        otherFormat: () => load(format === 'cjs' ? 'esm' : 'cjs'),
        async native() {
            const { tls: _tls, ...driverOptions } = endpoint;
            const native = await mysql.createConnection(driverOptions);
            natives.push(native);
            await native.reset();
            return native;
        },
        async rows() { return (await oracle.query('SELECT document_payload FROM ' + quote(database) + '.' + quote(table)))[0]; },
        async manifest() {
            const [[row]] = await oracle.query('SELECT manifest FROM ' + quote(database) + '.__msq_scope_catalog');
            return JSON.parse(row.manifest.toString());
        },
        async tableNames() {
            return (await oracle.query('SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA=?', [database]))[0].map(row => row.name);
        },
        async counter() {
            return (await oracle.query('SELECT CAST(next_row AS CHAR) AS n FROM ' + quote(database) + '.__msq_row_counters'))[0][0].n;
        },
        async lockCatalog() {
            const blocker = await mysql.createConnection(input.endpoint);
            natives.push(blocker);
            await blocker.query('LOCK TABLES ' + quote(database) + '.__msq_scope_catalog WRITE');
            return () => blocker.query('UNLOCK TABLES');
        },
        async waitCatalogPending() {
            const deadline = Date.now() + 5000;
            while (Date.now() < deadline) {
                const [[{ n }]] = await oracle.query(
                    "SELECT COUNT(*) AS n FROM performance_schema.metadata_locks l JOIN performance_schema.threads t ON t.THREAD_ID=l.OWNER_THREAD_ID WHERE l.OBJECT_SCHEMA=? AND l.OBJECT_NAME='__msq_scope_catalog' AND l.LOCK_STATUS='PENDING' AND t.PROCESSLIST_USER=?",
                    [database, user],
                );
                if (Number(n) > 0) return;
                await new Promise(resolve => setTimeout(resolve, 20));
            }
            assert.fail('The actual SDK connection did not reach the catalog lock');
        },
    };
}

for (const format of formats) {
    test(format + ' default MySQL entry: public.document-roundtrip', async t => {
        const collection = 'w10_public_items';
        const f = await fixture(t, format, { collection });
        const result = await runPublicBusiness({ Constructor: f.Constructor, config: f.sdkOptions(),
            caseId: 'public.document-roundtrip', names: { collection } });
        assert.equal(result.namespace.db, 'app');
        assert.deepEqual((await f.rows()).map(row => JSON.parse(row.document_payload)), [result.document]);
        assert.equal(await f.counter(), '2');
    });

    test(format + ' default MySQL root dispatches registered documents and closes old accessors', async t => {
        const f = await fixture(t, format);
        const root = f.root();
        const { collection } = await root.connect();
        const items = collection('items');
        assert.deepEqual({ ...items.getNamespace(), iid: null }, { iid: null, type: 'mysql', db: 'app', collection: 'items' });
        const document = { _id: 7, nested: { count: 2 } };
        assert.deepEqual(await items.insertOne(document), { acknowledged: true, insertedId: 7 });
        assert.deepEqual(await items.findOne({ 'nested.count': 2 }), document);
        assert.equal(await items.findOne({ _id: 8 }), null);
        await assert.rejects(items.insertOne(document), { code: 'DUPLICATE_KEY' });
        await assert.rejects(items.findOne({ _id: { $gt: 0 } }), { code: 'SQL_POLICY_UNRESOLVED' });
        assert.deepEqual((await f.rows()).map(row => JSON.parse(row.document_payload)), [document]);
        assert.equal(await f.counter(), '2');
        await root.close();
        assert.throws(() => items.getNamespace(), { code: 'CONNECTION_CLOSED' });
        const reopened = await root.connect();
        assert.deepEqual(await reopened.collection('items').findOne({ _id: 7 }), document);
        assert.throws(() => items.insertOne({ _id: 9 }), { code: 'CONNECTION_CLOSED' });
        await assert.rejects(items.updateOne({ _id: 7 }, {}), { code: 'CONNECTION_CLOSED' });
    });

    test(format + ' current explicit alias validates before startup and isolated physical read is opt-in', async t => {
        const mappings = { '["app","items"]': { mode: 'document', table: 'physical_items' } };
        const f = await fixture(t, format, { table: 'physical_items', mappings });
        const root = f.root();
        const access = await root.connect();
        await access.collection('items').insertOne({ _id: 'known' });
        assert.deepEqual(await access.collection('items').findOne({ _id: 'known' }), { _id: 'known' });
        await assert.rejects(access.collection('physical_items').findOne({ _id: 'known' }), { code: 'MAPPING_INVALID' });
        const invalid = f.root({ mappings: { '["app","items"]': { mode: 'document', table: 'missing' } } });
        await assert.rejects(invalid.connect(), { code: 'MAPPING_INVALID' });
        assert.deepEqual((await f.tableNames()).sort(), ['__msq_row_counters', '__msq_scope_catalog', 'physical_items']);
    });

    test(format + ' first write registers a configured alias for an existing document table', async t => {
        const mappings = { '["app","items"]': { mode: 'document', table: 'physical_items' },
            '["app","orders"]': { mode: 'document', table: 'physical_items' } };
        const f = await fixture(t, format, { table: 'physical_items', mappings });
        const original = await f.manifest();
        const root = f.root();
        const access = await root.connect();
        const explicit = access.collection('orders');
        const implicit = access.collection('physical_items');
        assert.equal(await explicit.findOne({ _id: 1 }), null);
        assert.deepEqual(await f.manifest(), original);
        await assert.rejects(implicit.insertOne({ _id: 2 }), { code: 'MAPPING_INVALID' });
        assert.deepEqual(await f.manifest(), original);
        await explicit.insertOne({ _id: 1 });
        const current = await f.manifest();
        assert.equal(current.generation, original.generation);
        assert.equal(current.objects[0].generation, original.objects[0].generation);
        assert.deepEqual(current.objects[0].aliases, [...original.objects[0].aliases, logicalAlias(f.database, 'app', 'orders', mappings)]);
        assert.equal(await f.counter(), '2');
        await root.close();
        const reopened = await root.connect();
        assert.deepEqual(await reopened.collection('orders').findOne({ _id: 1 }), { _id: 1 });
        await assert.rejects(reopened.collection('physical_items').findOne({ _id: 1 }), { code: 'MAPPING_INVALID' });
    });

    test(format + ' matching mappings on the same borrowed lease enforce the most restrictive write policy', async t => {
        const mappings = {
            '["app","items"]': { mode: 'document', table: 'items' },
            '["app","orders"]': { mode: 'document', table: 'items' },
            '["alias","restricted"]': { mode: 'document', table: 'ITEMS' },
        };
        const f = await fixture(t, format, { mappings });
        const owned = f.root({ mappings: { '["app","items"]': mappings['["app","items"]'] } });
        await owned.connect();
        await owned.close();
        const native = await f.native();
        const source = { connection: native, ownership: 'borrowed' };
        const invalid = f.root({ source, mappings: { '["app","items"]': { mode: 'document', table: 'missing' } } });
        await assert.rejects(invalid.connect(), { code: 'MAPPING_INVALID' });
        assert.equal((await native.query('SELECT 1 AS alive'))[0][0].alive, 1);
        await native.reset();
        const runtime = f.root({ source, databases: { alias: { source } } }, {
            writePathPolicy: { namespaces: { 'alias.restricted': 'model-only' } },
        });
        const access = await runtime.connect();
        const original = await f.manifest();
        assert.equal(await runtime.db('alias').collection('restricted').findOne({ _id: 1 }), null);
        await assert.rejects(access.collection('items').insertOne({ _id: 1 }), error =>
            error.code === 'INVALID_OPERATION' && error.context?.phase === 'validate');
        await assert.rejects(access.collection('orders').insertOne({ _id: 1 }), error =>
            error.code === 'INVALID_OPERATION' && error.context?.phase === 'validate');
        assert.equal((await f.rows()).length, 0);
        assert.equal(await f.counter(), '1');
        assert.deepEqual(await f.manifest(), original);
        await runtime.close();
        assert.equal((await native.query('SELECT 1 AS alive'))[0][0].alive, 1);
    });

    test(format + ' readonly source and empty catalog keep business changes at zero', async t => {
        const f = await fixture(t, format);
        const readonly = await f.root({ readonly: true }).connect();
        assert.equal(await readonly.collection('items').findOne({ _id: 1 }), null);
        await assert.rejects(readonly.collection('items').insertOne({ _id: 1 }), { code: 'INVALID_OPERATION' });
        assert.equal(await f.counter(), '1');
        const empty = await fixture(t, format, { empty: true });
        const access = await empty.root().connect();
        const bootstrapPending = error =>
            error.code === 'SQL_POLICY_UNRESOLVED' && error.details.reason === 'MYSQL_DIRECTORY_BOOTSTRAP_PENDING'
            && error.context.outcome === 'not-started';
        await assert.rejects(access.collection('items').findOne({ _id: 1 }), bootstrapPending);
        await assert.rejects(access.collection('items').insertOne({ _id: 1 }), bootstrapPending);
        const mapped = empty.root({ mappings: { '["app","items"]': { mode: 'document', table: 'items' } } });
        await assert.rejects(mapped.connect(), bootstrapPending);
        assert.deepEqual(await empty.tableNames(), []);
    });

    test(format + ' same table name on two sources keeps policy and writes isolated', async t => {
        const first = await fixture(t, format);
        const second = await fixture(t, format, { alias: 'secondary' });
        const root = first.root({ databases: { secondary: { source: { endpoint: second.endpoint } } } },
            { writePathPolicy: { namespaces: { 'secondary.items': 'model-only' } } });
        const access = await root.connect();
        await access.collection('items').insertOne({ _id: 'primary' });
        const other = root.db('secondary').collection('items');
        assert.equal(await other.findOne({ _id: 'primary' }), null);
        await assert.rejects(other.insertOne({ _id: 'secondary' }), { code: 'INVALID_OPERATION' });
        assert.equal((await first.rows()).length, 1);
        assert.equal((await second.rows()).length, 0);
        assert.equal(await second.counter(), '1');
    });

    test(format + ' invalid deadline and pending API calls refuse before business dispatch', async t => {
        const f = await fixture(t, format);
        const runtime = f.root();
        const { collection, db } = await runtime.connect();
        const items = collection('items');
        const pending = error => error.code === 'SQL_POLICY_UNRESOLVED' && error.context?.outcome === 'not-started';
        await assert.rejects(items.insertOne({ _id: 1 }, { maxTimeMS: null }), { code: 'INVALID_ARGUMENT' });
        await assert.rejects(items.findOne({}, { maxTimeMS: null }), { code: 'INVALID_ARGUMENT' });
        await assert.rejects(items.updateOne({ _id: 1 }, { $set: { value: 2 } }), pending);
        assert.throws(() => items.find({}), pending);
        assert.throws(() => items.findPage({ stream: true }), pending);
        await assert.rejects(items.findPage(), pending);
        await assert.rejects(db().dropDatabase({ confirm: true }), pending);
        await assert.rejects(db().sql('SELECT 1'), pending);
        await assert.rejects(db().prepare('SELECT 1'), pending);
        await assert.rejects(runtime.startSession(), { code: 'SQL_POLICY_UNRESOLVED' });
        let reads = 0;
        const hostileRule = Object.defineProperty({}, 'mode', { enumerable: true, get: () => { reads++; return 'allow-both'; } });
        await assert.rejects(f.root({}, { writePathPolicy: { default: hostileRule } }).connect(), { code: 'INVALID_CONFIG' });
        assert.equal(reads, 0);
        assert.equal((await f.rows()).length, 0);
        assert.equal(await f.counter(), '1');
    });

    test(format + ' persistent capture rejects both configured scopes and on-demand rejects the actual consumer', async t => {
        const f = await fixture(t, format);
        const capture = { mode: 'persistent', source: f.endpoint, serverId: 18701, collections: ['items'] };
        const pending = error => error.code === 'SQL_POLICY_UNRESOLVED' && error.context?.outcome === 'not-started';
        await assert.rejects(f.root({ capture }).connect(), pending);
        await assert.rejects(f.root({ databases: { secondary: { source: { endpoint: f.endpoint }, capture } } }).connect(), pending);
        const access = await f.root({ capture: { ...capture, mode: 'on-demand' } }).connect();
        assert.throws(() => access.collection('items').watch(), pending);
        assert.equal((await f.rows()).length, 0);
        assert.equal(await f.counter(), '1');
    });

    test(format + ' close stops catalog admission and pending document writes, then a new generation can reopen', async t => {
        const f = await fixture(t, format);
        const runtime = f.root();
        let unlock = await f.lockCatalog();
        try {
            const connecting = runtime.connect();
            const blocked = assert.rejects(connecting);
            await f.waitCatalogPending();
            await runtime.close();
            await blocked;
        } finally { await unlock(); }
        const { collection } = await runtime.connect();
        const items = collection('items');
        unlock = await f.lockCatalog();
        try {
            const blocked = assert.rejects(items.insertOne({ _id: 'blocked' }));
            await f.waitCatalogPending();
            await runtime.close();
            await blocked;
        } finally { await unlock(); }
        assert.equal((await f.rows()).length, 0);
        assert.equal(await f.counter(), '1');
        assert.throws(() => items.findOne({}), { code: 'CONNECTION_CLOSED' });
        const reopened = await runtime.connect();
        assert.equal(await reopened.collection('items').findOne({}), null);
    });

    test(format + ' a second package format cannot claim the same borrowed connection', async t => {
        const f = await fixture(t, format);
        const warm = f.root();
        await warm.connect();
        await warm.close();
        const native = await f.native();
        const source = { connection: native, ownership: 'borrowed' };
        const owner = f.root({ source });
        const { collection } = await owner.connect();
        const other = f.root({ source }, {}, await f.otherFormat());
        await assert.rejects(other.connect(), error =>
            error.code === 'CONNECTION_FAILED' && error.cause?.code === 'CONNECTION_IN_USE');
        assert.equal(await collection('items').findOne({}), null);
        await owner.close();
        assert.equal((await native.query('SELECT 1 AS alive'))[0][0].alive, 1);
    });
}
