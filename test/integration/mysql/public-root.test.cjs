'use strict';

const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { dirname, join } = require('node:path');
const { inspect } = require('node:util');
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
    assert.equal((await oracle.query("SELECT ENABLED FROM performance_schema.setup_consumers WHERE NAME='events_transactions_current'"))[0][0].ENABLED, 'YES');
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
    const password = options.password ?? '';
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
    await oracle.query('CREATE USER ' + account + ' IDENTIFIED BY ?', [password]);
    madeUser = true;
    const privileges = options.readonlyPrivileges ? 'SELECT' : 'SELECT, INSERT, UPDATE';
    if (!options.tableOnlyPrivileges) await oracle.query('GRANT ' + privileges + ' ON ' + quote(database) + '.* TO ' + account);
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
    const endpoint = { ...input.endpoint, database, user, password, tls: { mode: 'disable' } };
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
        async native(track = true) {
            const { tls: _tls, ...driverOptions } = endpoint;
            const native = await mysql.createConnection(driverOptions);
            if (track) natives.push(native);
            await native.reset();
            return native;
        },
        async rows() { return (await oracle.query('SELECT document_payload FROM ' + quote(database) + '.' + quote(table)))[0]; },
        async transactionProfile() {
            return (await oracle.query("SELECT e.ISOLATION_LEVEL AS isolation, e.ACCESS_MODE AS mode FROM performance_schema.events_transactions_current e JOIN performance_schema.threads t ON t.THREAD_ID=e.THREAD_ID WHERE t.PROCESSLIST_USER=? AND e.STATE='ACTIVE'", [user]))[0];
        },
        async waitForRowLock() {
            for (let attempt = 0; attempt < 100; attempt++) {
                const [[row]] = await oracle.query('SELECT COUNT(*) AS n FROM performance_schema.data_lock_waits w JOIN performance_schema.threads t ON t.THREAD_ID=w.REQUESTING_THREAD_ID WHERE t.PROCESSLIST_USER=?', [user]);
                if (Number(row.n) > 0) return;
                await new Promise(resolve => setTimeout(resolve, 20));
            }
            assert.fail('The actual SDK connection did not reach the row lock');
        },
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
    test(format + ' MySQL raw uses a separate native session and supplies its live scope', async t => {
        const password = randomUUID();
        const f = await fixture(t, format, { password });
        await oracle.query('CREATE TABLE ' + quote(f.database) + '.raw_receipt(id INT PRIMARY KEY) ENGINE=InnoDB');
        const root = f.root();
        const db = (await root.connect()).db();
        const raw = db.raw();
        assert(raw instanceof mysql.PromiseConnection);
        assert.equal(db.collection('items').raw(), raw);
        assert.equal(Object.getOwnPropertyDescriptor(raw, 'connection').enumerable, false);
        assert.equal(Reflect.set(raw, 'connection', oracle.connection), false);
        assert.equal([JSON.stringify(raw), JSON.stringify(raw.connection.config), inspect(raw),
            inspect(raw, { showHidden: true, depth: 5 }), inspect(raw.config, { showHidden: true, depth: 8 })]
            .some(text => text.includes(password)), false);
        const [[identity]] = await raw.execute('SELECT @@server_uuid AS uuid,DATABASE() AS db,CONNECTION_ID() AS id');
        assert.deepEqual([identity.uuid, identity.db], [input.serverUUID, f.database]);
        assert.equal(db.raw(), raw);
        const tx = await root.startSession();
        try {
            await tx.start();
            const items = db.collection('items');
            await items.insertOne({ _id: 'raw-separate', value: 'pending' }, { session: tx.session });
            const [[native]] = await raw.query('SELECT COUNT(*) AS n FROM items');
            assert.equal(Number(native.n), 0);
            await raw.execute('INSERT INTO raw_receipt VALUES (?)', [1]);
            assert.deepEqual((await oracle.query('SELECT id FROM ' + quote(f.database) + '.raw_receipt'))[0], [{ id: 1 }]);
            const [[locks]] = await oracle.query("SELECT COUNT(*) AS n FROM performance_schema.metadata_locks WHERE LOCK_TYPE='EXCLUSIVE' AND OBJECT_TYPE='USER LEVEL LOCK' AND OBJECT_NAME LIKE 'msq_raw_%'");
            assert.equal(Number(locks.n), 0);
            await raw.end();
            assert.throws(() => db.raw(), { code: 'INVALID_OPERATION', details: { reason: 'RAW_SCOPE_UNAVAILABLE' } });
            assert.deepEqual(await items.findOne({ _id: 'raw-separate' }, { session: tx.session }), { _id: 'raw-separate', value: 'pending' });
            await tx.abort();
        } finally { await tx.end(); }
        assert.deepEqual(await f.rows(), []);
        assert.deepEqual((await oracle.query('SELECT id FROM ' + quote(f.database) + '.raw_receipt'))[0], [{ id: 1 }]);

        const other = f.root();
        const second = (await other.connect()).db();
        const reserved = second.raw();
        await reserved.query('USE performance_schema');
        assert.throws(() => second.raw(), { code: 'INVALID_OPERATION', details: { reason: 'RAW_SCOPE_UNAVAILABLE' } });
        assert.equal((await reserved.query('SELECT DATABASE() AS db'))[0][0].db, 'performance_schema');
        assert.deepEqual(await second.collection('items').findOne({ _id: 'raw-separate' }), null);
        const [[rawIdentity]] = await reserved.query('SELECT CONNECTION_ID() AS id');
        await reserved.beginTransaction();
        await other.close();
        assert.throws(() => second.raw(), { code: 'INVALID_OPERATION', details: { reason: 'RAW_SCOPE_UNAVAILABLE' } });
        for (let attempt = 0; ; attempt++) {
            const [[present]] = await oracle.query('SELECT COUNT(*) AS n FROM performance_schema.threads WHERE PROCESSLIST_ID=?', [rawIdentity.id]);
            if (Number(present.n) === 0) break;
            assert(attempt < 100, 'Runtime close did not release the raw native session');
            await new Promise(resolve => setTimeout(resolve, 10));
        }
        await assert.rejects(reserved.query('SELECT 1'));
    });

    test(format + ' MySQL raw policy covers aliases, definer views and grants that change on a live connection', async t => {
        const f = await fixture(t, format, { alias: 'app:west' });
        const other = await fixture(t, format, { alias: 'other', tableOnlyPrivileges: true });
        const account = target => "'" + target.endpoint.user + "'@'127.0.0.1'";
        const tables = async target => {
            for (const table of ['items', '__msq_scope_catalog', '__msq_row_counters']) {
                await oracle.query('GRANT SELECT, INSERT, UPDATE ON ' + quote(target.database) + '.' + quote(table) + ' TO ' + account(target));
            }
        };
        await tables(other);
        const root = f.root({ databases: { sibling: { source: { endpoint: f.endpoint } },
            other: { source: { endpoint: other.endpoint } } } }, { writePathPolicy: { namespaces: {
            'app:west.protected': 'model-only',
        } } });
        const access = await root.connect();
        for (const name of ['app:west', 'sibling']) {
            const db = access.db(name);
            assert.throws(() => db.raw(), /writePathPolicy blocked/);
            assert.throws(() => db.collection('ordinary').raw(), /writePathPolicy blocked/);
        }
        assert.throws(() => access.db('other').raw(), /writePathPolicy blocked/);
        assert.throws(() => access.db('other').collection('ordinary').raw(), /writePathPolicy blocked/);
        await root.close();
        await oracle.query('CREATE TABLE ' + quote(f.database) + '.' + quote('other.protected') + '(id INT PRIMARY KEY) ENGINE=InnoDB');
        const dottedRoot = f.root({ databases: { other: { source: { endpoint: other.endpoint } } } }, { writePathPolicy: {
            namespaces: { 'other.protected': 'model-only' },
        } });
        const dotted = (await dottedRoot.connect()).db();
        assert.throws(() => dotted.raw(), /writePathPolicy blocked/);
        assert.throws(() => dotted.collection('items').raw(), /writePathPolicy blocked/);
        await dottedRoot.close();

        const oneTable = await fixture(t, format, { tableOnlyPrivileges: true });
        await tables(oneTable);
        const addOther = source => ({ databases: { other: { source: { endpoint: source.endpoint } } } });
        const policy = { writePathPolicy: { namespaces: { 'other.protected': 'model-only' } } };
        const isolated = oneTable.root(addOther(other), policy);
        const limitedByPolicy = (await isolated.connect()).db();
        assert.throws(() => limitedByPolicy.raw(), /writePathPolicy blocked/);
        assert.throws(() => limitedByPolicy.collection('items').raw(), /writePathPolicy blocked/);
        await isolated.close();
        const allowed = oneTable.root(addOther(other), { writePathPolicy: { namespaces: {
            'other.protected': { mode: 'model-only', raw: 'allow' },
        } } });
        const operational = (await allowed.connect()).db().collection('items').raw();
        assert.equal((await operational.query('SELECT DATABASE() AS db'))[0][0].db, oneTable.database);
        await allowed.close();
        await oracle.query('CREATE TABLE ' + quote(other.database) + '.protected(id INT PRIMARY KEY) ENGINE=InnoDB');
        await oracle.query('INSERT INTO ' + quote(other.database) + '.protected VALUES (17)');
        await oracle.query('CREATE SQL SECURITY DEFINER VIEW ' + quote(oneTable.database)
            + '.visible_effect AS SELECT id FROM ' + quote(other.database) + '.protected');
        await oracle.query('GRANT SELECT ON ' + quote(oneTable.database) + '.visible_effect TO ' + account(oneTable));
        const liveChange = oneTable.root(addOther(other), policy);
        const stillConnected = (await liveChange.connect()).db();
        const native = await oneTable.native();
        const [[oldIdentity]] = await native.query('SELECT CONNECTION_ID() AS id');
        const target = 'SELECT id FROM ' + quote(other.database) + '.protected';
        await assert.rejects(native.query(target), { code: 'ER_TABLEACCESS_DENIED_ERROR' });
        assert.equal(Number((await native.query('SELECT id FROM visible_effect'))[0][0].id), 17);
        await oracle.query('GRANT SELECT ON ' + quote(other.database) + '.protected TO ' + account(oneTable));
        const [[newIdentity]] = await native.query('SELECT CONNECTION_ID() AS id');
        assert.equal(newIdentity.id, oldIdentity.id);
        assert.equal(Number((await native.query(target))[0][0].id), 17);
        const observed = [() => stillConnected.raw(), () => stillConnected.collection('items').raw()].map(acquire => {
            try { return acquire() ? 'returned-handle' : 'missing-handle'; }
            catch (error) { return error.code + '/' + error.details?.[0]?.reason; }
        });
        assert.deepEqual(observed, ['INVALID_OPERATION/WRITE_PATH_POLICY', 'INVALID_OPERATION/WRITE_PATH_POLICY']);
        await liveChange.close();
        const wider = oneTable.root(addOther(other), policy);
        const limited = (await wider.connect()).db();
        assert.throws(() => limited.raw(), /writePathPolicy blocked/);
        await wider.close();
    });

    test(format + ' MySQL raw retires mutated and active reservations without moving the business lease', async t => {
        const f = await fixture(t, format);
        const open = async () => {
            const root = f.root();
            return { root, db: (await root.connect()).db() };
        };
        const unavailable = { code: 'INVALID_OPERATION', details: { reason: 'RAW_SCOPE_UNAVAILABLE' } };
        const a = await open();
        const raw = a.db.raw();
        const lock = 'test_raw_' + randomUUID();
        assert.equal(Number((await raw.execute('SELECT GET_LOCK(?,0) AS acquired', [lock]))[0][0].acquired), 1);
        assert.throws(() => a.db.raw(), unavailable);
        assert.equal(Number((await raw.execute('SELECT RELEASE_LOCK(?) AS released', [lock]))[0][0].released), 1);
        await a.root.close();
        const b = await open();
        const transactional = b.db.raw();
        await transactional.beginTransaction();
        assert.throws(() => b.db.raw(), unavailable);
        await transactional.rollback();
        await b.root.close();
        const c = await open();
        Object.defineProperty(c.db.raw(), 'query', { value: oracle.query, configurable: true });
        assert.throws(() => c.db.raw(), unavailable);
        await c.root.close();
        const d = await open();
        const original = d.db.raw();
        Object.defineProperty(original.connection, 'query', { value: oracle.connection.query, configurable: true });
        assert.throws(() => d.db.raw(), unavailable);
        await d.root.close();
        for (const change of [
            raw => { raw.connection.format = () => 'SELECT 2 AS value'; },
            raw => { raw.config.queryFormat = () => 'SELECT 2 AS value'; },
            raw => { raw.connection.writePacket = oracle.connection.writePacket.bind(oracle.connection); },
            raw => { raw.connection.stream._write = oracle.connection.stream._write.bind(oracle.connection.stream); },
            raw => { raw.connection.stream._writev = oracle.connection.stream._writev.bind(oracle.connection.stream); },
            raw => { raw.connection.stream._handle.writeBuffer = oracle.connection.stream._handle.writeBuffer.bind(oracle.connection.stream._handle); },
        ]) {
            const altered = await open();
            change(altered.db.raw());
            assert.throws(() => altered.db.raw(), unavailable);
            assert.throws(() => altered.db.collection('items').raw(), unavailable);
            await altered.root.close();
        }
        const e = await open();
        const ownedRaw = e.db.raw();
        await ownedRaw.reset();
        for (const ownership of ['borrowed', 'owned']) {
            const claimant = f.root({ source: { connection: ownedRaw, ownership } });
            await assert.rejects(claimant.connect(), { code: 'CONNECTION_FAILED' });
            await claimant.close();
            assert.equal(Number((await ownedRaw.query('SELECT 1 AS result'))[0][0].result), 1);
        }
        await e.root.close();
        const f2 = await open();
        const withVariable = f2.db.raw();
        await withVariable.query('SELECT 1 INTO @raw_marker');
        assert.equal(Number((await withVariable.query('SELECT @raw_marker AS value'))[0][0].value), 1);
        assert.throws(() => f2.db.raw(), unavailable);
        await f2.root.close();
        const single = f.root({ maxConnections: 1 });
        const singleDb = (await single.connect()).db();
        assert.throws(() => singleDb.raw(), unavailable);
        const [[sessions]] = await oracle.query('SELECT COUNT(*) AS n FROM performance_schema.threads WHERE PROCESSLIST_USER=?', [f.endpoint.user]);
        assert.equal(Number(sessions.n), 1);
        await single.close();
    });

    test(format + ' MySQL raw refuses an injected, readonly or policy-denied scope', async t => {
        const f = await fixture(t, format);
        const native = await f.native();
        const borrowed = f.root({ source: { connection: native } });
        const borrowedAccess = (await borrowed.connect()).db();
        assert.throws(() => borrowedAccess.raw(), { code: 'INVALID_OPERATION', details: { reason: 'RAW_SCOPE_UNAVAILABLE' } });
        await borrowed.close();
        assert.equal((await native.query('SELECT DATABASE() AS db'))[0][0].db, f.database);
        const ro = (await f.root({ readonly: true }).connect()).db();
        assert.throws(() => ro.raw(), { code: 'INVALID_OPERATION', details: { reason: 'READ_ONLY_SOURCE' } });
        const policy = f.root({}, { writePathPolicy: { default: 'model-only' } });
        const limited = (await policy.connect()).db();
        const denied = error => error.code === 'INVALID_OPERATION'
            && [error.details].flat().some(detail => detail?.reason === 'WRITE_PATH_POLICY');
        assert.throws(() => limited.raw(), denied);
        assert.throws(() => limited.collection('items').raw(), denied);
    });

    test(format + ' existing InnoDB table proves identity, bound native values and same-lease settlement', async t => {
        const f = await fixture(t, format, { empty: true }), table = quote(f.database) + '.catalog_items';
        const tenant = quote('$tenant');
        await oracle.query(`CREATE TABLE ${table} (${tenant} varchar(20) NOT NULL, sku int unsigned NOT NULL, quantity bigint unsigned NOT NULL,
            note varchar(20), payload varbinary(32), PRIMARY KEY (${tenant},sku)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin`);
        const mapping = { mode: 'table', table: 'catalog_items', key: { columns: ['$tenant', 'sku'], kind: 'compound', codecs: ['string', 'number'] }, fields: {
            quantity: { column: 'quantity', type: 'bigint', nullable: false }, 'note.short': { column: 'note', type: 'string' }, payload: { column: 'payload', type: 'binary' },
        } };
        const bootstrap = f.root();
        await bootstrap.connect(); await bootstrap.close();
        const native = await f.native();
        const root = f.root({ source: { connection: native }, databases: { other: { source: { connection: native } } }, mappings: {
            '["app","items"]': mapping, '["other","rows"]': mapping,
        } });
        const access = await root.connect(), items = access.collection('items'), alias = access.db('other').collection('rows');
        const _id = { sku: 4294967295, $tenant: 'North ' }, binary = Buffer.from([0, 255, 48]);
        const input = { _id, quantity: 18446744073709551615n, payload: binary };
        const tx = await root.startSession();
        try {
            await tx.start();
            const inserted = await items.insertOne(input, { session: tx.session });
            assert.deepEqual(inserted, { acknowledged: true, insertedId: { $tenant: 'North ', sku: 4294967295 } });
            assert.deepEqual(await alias.findOne({ _id: inserted.insertedId }, { session: tx.session }), { ...input, 'note.short': null });
            assert.deepEqual(await alias.findOne({ _id, quantity: input.quantity }, { session: tx.session }), { ...input, 'note.short': null });
            const [[invisible]] = await oracle.query(`SELECT COUNT(*) AS n FROM ${table}`);
            assert.equal(Number(invisible.n), 0);
            await tx.abort();
        } finally { await tx.end(); }
        assert.deepEqual((await oracle.query(`SELECT ${tenant} FROM ${table}`))[0], []);
        await root.withTransaction(async active => { await alias.insertOne(input, { session: active.session }); });
        const [persisted] = await oracle.query(`SELECT ${tenant} AS tenant,sku,CAST(quantity AS CHAR) AS quantity,payload FROM ${table}`);
        assert.deepEqual(persisted, [{ tenant: 'North ', sku: 4294967295, quantity: '18446744073709551615', payload: binary }]);
        await oracle.query(`INSERT INTO ${table} (${tenant},sku,quantity,note) VALUES (?,?,?,?)`, ['North', 4294967295, '9007199254740993', 'native']);
        assert.deepEqual(await items.findOne({ '_id.$tenant': 'North', 'note.short': 'native' }), {
            _id: { $tenant: 'North', sku: 4294967295 }, quantity: 9007199254740993n, 'note.short': 'native', payload: null,
        });
        const mutable = { _id: { $tenant: 'Snapshot', sku: 4 }, quantity: 7n, payload: Buffer.from([16]) };
        const pendingInsert = items.insertOne(mutable);
        mutable._id.$tenant = 'Changed'; mutable.quantity = 8n; mutable.payload[0] = 32;
        const savedKey = { $tenant: 'Snapshot', sku: 4 };
        assert.deepEqual(await pendingInsert, { acknowledged: true, insertedId: savedKey });
        const query = { _id: { ...savedKey } }, pendingFind = alias.findOne(query);
        query._id.$tenant = 'Changed';
        assert.deepEqual(await pendingFind, { _id: savedKey, quantity: 7n, 'note.short': null, payload: Buffer.from([16]) });
        await assert.rejects(items.findOne({ unmatched: 'value', $unknown: 1 }), { code: 'SQL_POLICY_UNRESOLVED' });
        assert.deepEqual((await oracle.query(`SELECT ${tenant} AS tenant,CAST(quantity AS CHAR) AS quantity,payload FROM ${table} WHERE sku=4`))[0],
            [{ tenant: 'Snapshot', quantity: '7', payload: Buffer.from([16]) }]);
        await assert.rejects(items.insertOne({ ...input, quantity: 18446744073709551616n }), error => error.code === 'VALUE_ENCODE_FAILED'
            && error.context.phase === 'validate' && error.context.outcome === 'not-started');
        await oracle.query(`RENAME TABLE ${table} TO ${quote(f.database)}.old_catalog_items`);
        await oracle.query(`CREATE TABLE ${table} LIKE ${quote(f.database)}.old_catalog_items`);
        await assert.rejects(items.findOne({ _id }), { code: 'MAPPING_STALE' });
        await assert.rejects(items.insertOne(input), { code: 'MAPPING_STALE' });
        assert.deepEqual((await oracle.query(`SELECT ${tenant} FROM ${table}`))[0], []);
        assert.deepEqual((await f.tableNames()).sort(), ['catalog_items', 'old_catalog_items']);
        await root.close();
        assert.deepEqual((await native.query('SELECT 41 AS n'))[0], [{ n: 41 }]);
    });

    test(format + ' existing MySQL table admits only proved keys and rejects newly visible trigger effects', async t => {
        const f = await fixture(t, format, { empty: true }), table = quote(f.database) + '.plain_items', audit = quote(f.database) + '.audit_items';
        await oracle.query(`CREATE TABLE ${table} (id int NOT NULL, candidate int, value int NOT NULL, PRIMARY KEY (id)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
        await oracle.query(`CREATE TABLE ${audit} (id int NOT NULL) ENGINE=InnoDB`);
        const mapping = { mode: 'table', table: 'plain_items', key: { columns: ['id'], kind: 'scalar', codecs: ['number'] } };
        const config = declaration => ({ mappings: { '["app","items"]': declaration } });
        const invalid = f.root(config({ ...mapping, key: { ...mapping.key, columns: ['candidate'] } }));
        await assert.rejects(invalid.connect(), error => error.code === 'MAPPING_INVALID' && error.details.reason === 'TABLE_KEY_NOT_PROVED');
        const root = f.root(config(mapping)), items = (await root.connect()).collection('items');
        assert.deepEqual(await items.insertOne({ _id: 1, value: 8 }), { acknowledged: true, insertedId: 1 });
        await oracle.query(`CREATE TRIGGER ${quote(f.database)}.record_insert AFTER INSERT ON ${table} FOR EACH ROW INSERT INTO ${audit} VALUES (NEW.id)`);
        await assert.rejects(items.insertOne({ _id: 2, value: 9 }), error => ['MAPPING_INVALID', 'MAPPING_STALE'].includes(error.code)
            && error.context.phase === 'validate' && error.context.outcome === 'not-started');
        const reopened = f.root(config(mapping));
        await assert.rejects(reopened.connect(), error => error.code === 'MAPPING_INVALID' && error.details.reason === 'MYSQL_METADATA_TRIGGER_PRESENT');
        assert.deepEqual((await oracle.query(`SELECT id,candidate,value FROM ${table}`))[0], [{ id: 1, candidate: null, value: 8 }]);
        assert.deepEqual((await oracle.query(`SELECT id FROM ${audit}`))[0], []);
    });

    test(format + ' MySQL table aliases preserve one identity and check native write privileges', async t => {
        const f = await fixture(t, format, { empty: true, readonlyPrivileges: true });
        const table = quote(f.database) + '.alias_items', account = "'" + f.endpoint.user + "'@'127.0.0.1'";
        await oracle.query(`CREATE TABLE ${table} (id int NOT NULL PRIMARY KEY, alt int NOT NULL UNIQUE) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
        const mapping = { mode: 'table', table: 'alias_items', key: { columns: ['id'], kind: 'scalar', codecs: ['number'] } };
        const settings = declaration => ({ mappings: { '["app","items"]': declaration } });
        await assert.rejects(f.root(settings(mapping)).connect(), error => error.code === 'MAPPING_INVALID' && /permissions/.test(error.message));
        const readonly = f.root(settings({ ...mapping, writable: false }));
        assert.equal(await (await readonly.connect()).collection('items').findOne({ _id: 1 }), null);
        await readonly.close();
        await oracle.query(`GRANT INSERT ON ${table} TO ${account}`);
        const alternate = f.root(settings({ ...mapping, key: { ...mapping.key, columns: ['alt'] } }));
        await assert.rejects(alternate.connect(), error => error.code === 'MAPPING_INVALID' && error.details.reason === 'TABLE_KEY_NOT_PROVED');
        const alias = connection => ({ source: { connection }, databases: { other: { source: { connection } } } });
        const conflicting = f.root({ ...alias(await f.native()), mappings: {
            '["app","items"]': mapping, '["other","view"]': { ...mapping, key: { ...mapping.key, codecs: ['bigint'] } },
        } });
        await assert.rejects(conflicting.connect(), { code: 'MAPPING_INVALID', message: 'MySQL aliases declare different identities for the same physical table' });
        await conflicting.close();
        const strict = f.root({ ...alias(await f.native()), mappings: { '["app","items"]': mapping, '["other","strict"]': mapping } }, {
            writePathPolicy: { namespaces: { 'other.strict': 'model-only' } },
        });
        const items = (await strict.connect()).collection('items');
        await assert.rejects(items.insertOne({ _id: 2, alt: 10 }), error => error.code === 'INVALID_OPERATION'
            && error.details[0].reason === 'WRITE_PATH_POLICY' && error.context.phase === 'validate' && error.context.outcome === 'not-started');
        await strict.close();
        const separate = f.root({ databases: { other: { source: { endpoint: f.endpoint } } }, mappings: {
            '["app","items"]': mapping, '["other","strict"]': mapping,
        } }, { writePathPolicy: { namespaces: { 'other.strict': 'model-only' } } });
        const separateItems = (await separate.connect()).collection('items');
        await assert.rejects(separateItems.insertOne({ _id: 2, alt: 10 }), error => error.code === 'INVALID_OPERATION'
            && error.details[0].reason === 'WRITE_PATH_POLICY' && error.context.phase === 'validate' && error.context.outcome === 'not-started');
        await separate.close();
        const root = f.root(settings(mapping)), ordinary = (await root.connect()).collection('items');
        await oracle.query(`REVOKE INSERT ON ${table} FROM ${account}`);
        await assert.rejects(ordinary.insertOne({ _id: 3, alt: 11 }), error => error.code === 'MAPPING_STALE'
            && error.context.phase === 'validate' && error.context.outcome === 'not-started');
        assert.deepEqual((await oracle.query(`SELECT id FROM ${table}`))[0], []);
    });

    test(format + ' MySQL mapped DECIMAL binds exact precision and scale in keys and values', async t => {
        const f = await fixture(t, format, { empty: true }), table = quote(f.database) + '.decimal_items';
        await oracle.query(`CREATE TABLE ${table} (id INT NOT NULL, native_key DECIMAL(65,30) NOT NULL,
            whole_key DECIMAL(65,0) NOT NULL,
            price DECIMAL(20,4) DEFAULT NULL, fraction DECIMAL(3,3) DEFAULT NULL, units DECIMAL(4,0) DEFAULT NULL,
            PRIMARY KEY(id,native_key,whole_key)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
        const mapping = { mode: 'table', table: 'decimal_items', key: { columns: ['id', 'native_key', 'whole_key'], kind: 'compound',
            codecs: ['number', 'decimal-string', 'decimal-string'] }, fields: { price: { column: 'price', type: 'decimal-string' },
            fraction: { column: 'fraction', type: 'decimal-string' }, units: { column: 'units', type: 'decimal-string' } } };
        const root = f.root({ mappings: { '["app","items"]': mapping } });
        const items = (await root.connect()).collection('items');
        const prefix = '9'.repeat(35) + '.' + '1'.repeat(29), maximum = '9'.repeat(65);
        const first = { id: 1, native_key: prefix + '2', whole_key: maximum };
        const adjacent = { ...first, native_key: prefix + '3' };
        const negative = { id: 1, native_key: '-' + adjacent.native_key, whole_key: '-' + maximum };
        const zero = { id: 1, native_key: '0', whole_key: '0' };
        const equivalent = { id: 1, native_key: '0' + first.native_key + '00', whole_key: '00' + maximum + '.000' };
        assert.deepEqual(await items.insertOne({ _id: equivalent,
            price: '00012.340000', fraction: '-0.01000', units: '-0.000' }), { acknowledged: true, insertedId: first });
        await assert.rejects(items.insertOne({ _id: first }), { code: 'DUPLICATE_KEY' });
        assert.deepEqual(await items.insertOne({ _id: { id: 1, native_key: '-00.00', whole_key: '-0.0' } }),
            { acknowledged: true, insertedId: zero });
        await oracle.query(`INSERT INTO ${table}(id,native_key,whole_key,price,fraction,units) VALUES (?,?,?,?,?,?)`,
            [adjacent.id, adjacent.native_key, adjacent.whole_key, '9999999999999999.9999', '0.999', '-9999']);
        await oracle.query(`INSERT INTO ${table}(id,native_key,whole_key) VALUES (?,?,?)`, [negative.id, negative.native_key, negative.whole_key]);
        assert.deepEqual((await oracle.query(`SELECT id,CAST(native_key AS CHAR) AS value,CAST(price AS CHAR) AS price,
            CAST(whole_key AS CHAR) AS whole_key,CAST(fraction AS CHAR) AS fraction,CAST(units AS CHAR) AS units
            FROM ${table} ORDER BY id,native_key,whole_key`))[0], [
            { id: 1, value: negative.native_key, whole_key: negative.whole_key, price: null, fraction: null, units: null },
            { id: 1, value: '0.' + '0'.repeat(30), whole_key: '0', price: null, fraction: null, units: null },
            { id: 1, value: first.native_key, whole_key: maximum, price: '12.3400', fraction: '-0.010', units: '0' },
            { id: 1, value: adjacent.native_key, whole_key: maximum, price: '9999999999999999.9999', fraction: '0.999', units: '-9999' },
        ]);
        assert.deepEqual(await items.findOne({ _id: equivalent, price: '12.34000', fraction: '-0.0100' }),
            { _id: first, price: '12.34', fraction: '-0.01', units: '0' });
        assert.deepEqual(await items.findOne({ _id: adjacent }),
            { _id: adjacent, price: '9999999999999999.9999', fraction: '0.999', units: '-9999' });
        assert.deepEqual(await items.findOne({ _id: negative }), { _id: negative, price: null, fraction: null, units: null });
        assert.equal(await items.findOne({ _id: first, price: '12.3401' }), null);
        for (const fields of [{ price: '12.34567' }, { price: '10000000000000000' }, { price: '1e3' }, { price: 12.34 },
            { fraction: '1.001' }, { units: '1.001' }, { _id: { ...adjacent, id: 2, native_key: adjacent.native_key + '5' } },
            { _id: { ...first, id: 2, whole_key: '1' + '0'.repeat(65) } }]) {
            await assert.rejects(items.insertOne({ _id: { id: 2, native_key: '1', whole_key: '1' }, ...fields }), error => error.code === 'VALUE_ENCODE_FAILED'
                && error.context.phase === 'validate' && error.context.outcome === 'not-started');
        }
        assert.deepEqual((await oracle.query(`SELECT id FROM ${table} WHERE id=2`))[0], []);
        await assert.rejects(items.findOne({ price: '12.34567' }), error => error.code === 'VALUE_ENCODE_FAILED'
            && error.context.phase === 'validate' && error.context.outcome === 'not-started');
        await oracle.query(`ALTER TABLE ${table} MODIFY price DECIMAL(21,4) DEFAULT NULL`);
        await assert.rejects(items.findOne({ _id: first }), error => error.code === 'MAPPING_STALE'
            && error.context.phase === 'validate' && error.context.outcome === 'not-started');
        const refreshed = f.root({ mappings: { '["app","items"]': mapping } });
        assert.equal((await (await refreshed.connect()).collection('items').findOne({ _id: first })).price, '12.34');
    });

    test(format + ' MySQL mapped table lets native literal defaults fill omitted columns in the same unit', async t => {
        const f = await fixture(t, format, { empty: true }), table = quote(f.database) + '.literal_defaults';
        await oracle.query(`CREATE TABLE ${table} (id INT PRIMARY KEY, qty BIGINT NOT NULL DEFAULT -9007199254740993,
            safe_count BIGINT NOT NULL DEFAULT 9007199254740991, payload VARBINARY(4) DEFAULT X'00ff',
            price DECIMAL(20,4) NOT NULL DEFAULT 12.3400, label VARCHAR(40) NOT NULL DEFAULT 'O''Brien\u{1f4e6}',
            note VARCHAR(20) DEFAULT 'pending', active TINYINT(1) NOT NULL DEFAULT 1, hidden INT NOT NULL DEFAULT 79)
            ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin`);
        const mapping = { mode: 'table', table: 'literal_defaults', key: { columns: ['id'], kind: 'scalar', codecs: ['number'] },
            fields: { qty: { column: 'qty', type: 'bigint' }, safeCount: { column: 'safe_count', type: 'number' }, payload: { column: 'payload', type: 'binary' },
                price: { column: 'price', type: 'decimal-string' }, label: { column: 'label', type: 'string' },
                note: { column: 'note', type: 'string' }, active: { column: 'active', type: 'boolean' } } };
        const settings = { mappings: { '["app","items"]': mapping } };
        const root = f.root(settings), items = (await root.connect()).collection('items');
        const defaults = { qty: -9007199254740993n, safeCount: 9007199254740991, payload: Buffer.from([0, 255]),
            price: '12.34', label: "O'Brien\u{1f4e6}", note: 'pending', active: true };
        for (const commit of [false, true]) {
            const id = commit ? 1 : 8;
            const tx = await root.startSession();
            try {
                await tx.start();
                assert.deepEqual(await items.insertOne({ _id: id }, { session: tx.session }), { acknowledged: true, insertedId: id });
                assert.deepEqual(await items.findOne({ _id: id }, { session: tx.session }), { _id: id, ...defaults });
                assert.deepEqual((await oracle.query(`SELECT id FROM ${table} WHERE id=?`, [id]))[0], []);
                if (commit) await tx.commit(); else await tx.abort();
            } finally { await tx.end(); }
        }
        await items.insertOne({ _id: 2, note: null, active: false, price: '8.99' });
        assert.deepEqual(await items.findOne({ _id: 2 }), { _id: 2, ...defaults, note: null, active: false, price: '8.99' });
        await assert.rejects(items.insertOne({ _id: 3, label: null }), error => error.code === 'VALUE_ENCODE_FAILED'
            && error.context.phase === 'validate' && error.context.outcome === 'not-started');
        await oracle.query(`INSERT INTO ${table}(id) VALUES(?)`, [5]);
        assert.deepEqual(await items.findOne({ _id: 5 }), { _id: 5, ...defaults });
        assert.deepEqual((await oracle.query(`SELECT id,CAST(qty AS CHAR) AS qty,CAST(safe_count AS CHAR) AS safe_count,
            HEX(payload) AS payload,CAST(price AS CHAR) AS price,label,note,active,hidden
            FROM ${table} ORDER BY id`))[0], [
            { id: 1, qty: '-9007199254740993', safe_count: '9007199254740991', payload: '00FF', price: '12.3400', label: "O'Brien\u{1f4e6}", note: 'pending', active: 1, hidden: 79 },
            { id: 2, qty: '-9007199254740993', safe_count: '9007199254740991', payload: '00FF', price: '8.9900', label: "O'Brien\u{1f4e6}", note: null, active: 0, hidden: 79 },
            { id: 5, qty: '-9007199254740993', safe_count: '9007199254740991', payload: '00FF', price: '12.3400', label: "O'Brien\u{1f4e6}", note: 'pending', active: 1, hidden: 79 },
        ]);
        const narrow = f.root({ mappings: { '["app","items"]': { ...mapping,
            fields: { ...mapping.fields, qty: { column: 'qty', type: 'number' } } } } });
        await assert.rejects(narrow.connect(), error => error.code === 'MAPPING_INVALID' && error.details.reason === 'COLUMN_DEFAULT_CODEC_MISMATCH');
        const oldReader = (await f.root(settings).connect()).collection('items');
        const stale = error => error.code === 'MAPPING_STALE' && error.context.phase === 'validate' && error.context.outcome === 'not-started';
        await oracle.query(`ALTER TABLE ${table} ALTER COLUMN note SET DEFAULT 'changed'`);
        await assert.rejects(oldReader.findOne({ _id: 1 }), stale);
        await assert.rejects(items.insertOne({ _id: 4 }), stale);
        assert.deepEqual((await oracle.query(`SELECT id FROM ${table} WHERE id=4`))[0], []);
        const changed = (await f.root(settings).connect()).collection('items');
        await changed.insertOne({ _id: 6 });
        assert.equal((await changed.findOne({ _id: 6 })).note, 'changed');
        assert.equal((await oracle.query(`SELECT note FROM ${table} WHERE id=6`))[0][0].note, 'changed');
        await oracle.query(`ALTER TABLE ${table} ALTER COLUMN note SET DEFAULT (CONCAT('pend','ing'))`);
        await assert.rejects(changed.insertOne({ _id: 4 }), stale);
        const unproved = f.root(settings);
        await assert.rejects(unproved.connect(), error => error.code === 'MAPPING_INVALID' && error.details.reason === 'COLUMN_DEFAULT_NOT_LITERAL');
        assert.deepEqual((await oracle.query(`SELECT id FROM ${table} ORDER BY id`))[0], [{ id: 1 }, { id: 2 }, { id: 5 }, { id: 6 }]);
    });

    test(format + ' MySQL literal default admission rejects incompatible and dynamically produced columns', async t => {
        const f = await fixture(t, format, { empty: true });
        for (const [name, definition, fields, reason] of [
            ['wrong_boolean', 'n TINYINT NOT NULL DEFAULT 2', { n: { column: 'n', type: 'boolean' } }, 'COLUMN_DEFAULT_CODEC_MISMATCH'],
            ['unsafe_number', 'n BIGINT NOT NULL DEFAULT 9007199254740992', { n: { column: 'n', type: 'number' } }, 'COLUMN_DEFAULT_CODEC_MISMATCH'],
            ['generated_column', 'n INT GENERATED ALWAYS AS (id+1) STORED', {}, 'COLUMN_NATIVE_DEPENDENCIES'],
            ['on_update_column', 'n TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP', {}, 'COLUMN_DEFAULT_NOT_LITERAL'],
        ]) {
            const table = quote(f.database) + '.' + name;
            await oracle.query(`CREATE TABLE ${table} (id INT PRIMARY KEY,${definition}) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
            const mapping = { mode: 'table', table: name, key: { columns: ['id'], kind: 'scalar', codecs: ['number'] }, fields };
            const root = f.root({ mappings: { '["app","items"]': mapping } });
            await assert.rejects(root.connect(), error => {
                assert.equal(error.code, 'MAPPING_INVALID', name);
                assert.equal(error.details.reason, reason, name);
                assert.equal(error.context.phase, 'validate', name);
                assert.equal(error.context.outcome, 'not-started', name);
                return true;
            });
            assert.deepEqual((await oracle.query(`SELECT id FROM ${table}`))[0], []);
        }
    });

    test(format + ' MySQL mapped literal default keeps an unknown outcome after an observed native INSERT disconnects', async t => {
        const f = await fixture(t, format, { empty: true }), table = quote(f.database) + '.default_transport';
        await oracle.query(`CREATE TABLE ${table} (id INT PRIMARY KEY,n INT NOT NULL DEFAULT 9) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
        const mapping = { mode: 'table', table: 'default_transport', key: { columns: ['id'], kind: 'scalar', codecs: ['number'] },
            fields: { n: { column: 'n', type: 'number' } } };
        const root = f.root({ mappings: { '["app","items"]': mapping } });
        const items = (await root.connect()).collection('items');
        const blocker = await mysql.createConnection(input.endpoint);
        let pending;
        try {
            await blocker.beginTransaction();
            await blocker.query(`INSERT INTO ${table}(id) VALUES(17)`);
            pending = items.insertOne({ _id: 17 }).then(value => ({ value }), error => ({ error }));
            await f.waitForRowLock();
            const [[blocked]] = await oracle.query(`SELECT t.PROCESSLIST_ID AS id
                FROM performance_schema.data_lock_waits w
                JOIN performance_schema.threads t ON t.THREAD_ID=w.REQUESTING_THREAD_ID
                JOIN performance_schema.data_locks l ON l.ENGINE=w.ENGINE AND l.ENGINE_LOCK_ID=w.REQUESTING_ENGINE_LOCK_ID
                WHERE t.PROCESSLIST_USER=? AND l.OBJECT_SCHEMA=? AND l.OBJECT_NAME='default_transport' LIMIT 1`,
                [f.endpoint.user, f.database]);
            assert.ok(Number.isSafeInteger(blocked?.id) && blocked.id > 0);
            await oracle.query('KILL CONNECTION ?', [blocked.id]);
        } finally {
            try { await blocker.rollback(); } finally { await blocker.end(); }
        }
        const { error } = await pending;
        assert.equal(error?.context?.backend, 'mysql');
        assert.equal(error.context.phase, 'execute');
        assert.equal(error.context.outcome, 'unknown');
        assert.deepEqual((await oracle.query(`SELECT id FROM ${table}`))[0], []);
    });

    test(format + ' MySQL ordinary mapped inserts return the current native generated identity', async t => {
        const f = await fixture(t, format, { empty: true }), table = quote(f.database) + '.generated_key';
        await oracle.query(`CREATE TABLE ${table} (id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY, n INT NOT NULL DEFAULT 9)
            ENGINE=InnoDB AUTO_INCREMENT=9007199254741010 DEFAULT CHARSET=utf8mb4`);
        const mapping = { mode: 'table', table: 'generated_key', key: { columns: ['id'], kind: 'scalar', codecs: ['bigint'] },
            fields: { n: { column: 'n', type: 'number' } } };
        const root = f.root({ mappings: { '["app","items"]': mapping } });
        const items = (await root.connect()).collection('items');
        assert.deepEqual(await items.insertOne({}), { acknowledged: true, insertedId: 9007199254741010n });
        assert.deepEqual(await items.insertOne({ _id: 110n, n: 2 }), { acknowledged: true, insertedId: 110n });
        assert.deepEqual(await items.insertOne({ n: 11 }), { acknowledged: true, insertedId: 9007199254741011n });
        assert.deepEqual(await items.findOne({ _id: 9007199254741011n }), { _id: 9007199254741011n, n: 11 });
        for (const value of [null, undefined, 0n]) {
            await assert.rejects(items.insertOne({ _id: value, n: 40 }), error => {
                assert.equal(error.code, 'VALUE_ENCODE_FAILED');
                assert.equal(error.context.phase, 'validate');
                assert.equal(error.context.outcome, 'not-started');
                return true;
            });
        }
        const tx = await root.startSession();
        await tx.start();
        try {
            for (const document of [{ n: 42 }, { _id: 9007199254741999n, n: 43 }]) {
                await assert.rejects(items.insertOne(document, { session: tx.session }), error => {
                    assert.equal(error.code, 'INVALID_OPERATION');
                    assert.equal(error.details.reason, 'ATOMICITY_UNAVAILABLE');
                    assert.equal(error.context.phase, 'validate');
                    assert.equal(error.context.outcome, 'not-started');
                    return true;
                });
            }
            assert.deepEqual(await items.findOne({ _id: 110n }, { session: tx.session }), { _id: 110n, n: 2 });
            await tx.commit();
        } finally { await tx.end(); }
        assert.deepEqual(await items.insertOne({ n: 12 }), { acknowledged: true, insertedId: 9007199254741012n });
        assert.deepEqual((await oracle.query(`SELECT CAST(id AS CHAR) AS id,n FROM ${table} ORDER BY id`))[0], [
            { id: '110', n: 2 }, { id: '9007199254741010', n: 9 }, { id: '9007199254741011', n: 11 }, { id: '9007199254741012', n: 12 },
        ]);
    });

    test(format + ' MySQL strict collection insert admits a signed key outside the allocator domain', async t => {
        const f = await fixture(t, format, { empty: true });
        const [[audit]] = await oracle.query('SELECT @@global.general_log AS enabled,@@global.log_output AS destination');
        t.after(async () => {
            try { await oracle.query('SET GLOBAL log_output=?', [audit.destination]); }
            finally { await oracle.query('SET GLOBAL general_log=?', [Number(audit.enabled)]); }
        });
        await oracle.query("SET GLOBAL log_output='TABLE'");
        await oracle.query('SET GLOBAL general_log=1');
        const insertStatements = async name => {
            const prefix = 'INSERT INTO ' + quote(f.database) + '.' + quote(name) + ' ';
            const [[row]] = await oracle.query(`SELECT COUNT(*) AS inserts FROM mysql.general_log
                WHERE command_type='Execute' AND LOCATE(?,argument)=1`, [prefix]);
            return BigInt(row.inserts);
        };
        const count = async table => {
            const [[row]] = await oracle.query('SHOW CREATE TABLE ' + table);
            return / AUTO_INCREMENT=([0-9]+)/.exec(row['Create Table'])[1];
        };
        for (const [name, key, safe] of [['allocator_safe', -3, true], ['allocator_high', 100, false], ['allocator_positive', 9, false]]) {
            const table = quote(f.database) + '.' + name;
            await oracle.query(`CREATE TABLE ${table} (id INT NOT NULL AUTO_INCREMENT PRIMARY KEY)
                ENGINE=InnoDB AUTO_INCREMENT=10 DEFAULT CHARSET=utf8mb4`);
            assert.equal(await count(table), '10');
            assert.deepEqual((await oracle.query('SELECT id FROM ' + table))[0], []);
            const mapping = { mode: 'table', table: name, key: { columns: ['id'], kind: 'scalar', codecs: ['number'] } };
            const root = f.root({ mappings: { '["app","items"]': mapping } });
            const items = (await root.connect()).collection('items');
            const tx = await root.startSession();
            await tx.start();
            const beforeInserts = await insertStatements(name);
            try {
                if (safe) assert.deepEqual(await items.insertOne({ _id: key }, { session: tx.session }), { acknowledged: true, insertedId: key });
                else await assert.rejects(items.insertOne({ _id: key }, { session: tx.session }), error => error.code === 'INVALID_OPERATION'
                    && error.details.reason === 'ATOMICITY_UNAVAILABLE' && error.context.phase === 'validate' && error.context.outcome === 'not-started');
                await tx.commit();
            } finally { await tx.end(); }
            assert.equal(await insertStatements(name), beforeInserts + (safe ? 1n : 0n));
            assert.deepEqual((await oracle.query('SELECT id FROM ' + table))[0], safe ? [{ id: key }] : []);
            assert.equal(await count(table), '10');
            await root.close();
        }
        const changed = quote(f.database) + '.allocator_step';
        await oracle.query(`CREATE TABLE ${changed} (id INT NOT NULL AUTO_INCREMENT PRIMARY KEY)
            ENGINE=InnoDB AUTO_INCREMENT=10 DEFAULT CHARSET=utf8mb4`);
        const mapping = { mode: 'table', table: 'allocator_step', key: { columns: ['id'], kind: 'scalar', codecs: ['number'] } };
        const [[settings]] = await oracle.query('SELECT @@global.auto_increment_increment AS increment_value,@@global.auto_increment_offset AS offset_value');
        try {
            await oracle.query('SET GLOBAL auto_increment_increment=4,auto_increment_offset=3');
            const root = f.root({ mappings: { '["app","items"]': mapping } });
            const items = (await root.connect()).collection('items'), tx = await root.startSession();
            try {
                await tx.start();
                const [profile] = await oracle.query(`SELECT v.VARIABLE_NAME AS name,v.VARIABLE_VALUE AS value
                    FROM performance_schema.variables_by_thread v JOIN performance_schema.threads th ON th.THREAD_ID=v.THREAD_ID
                    JOIN performance_schema.events_transactions_current tx ON tx.THREAD_ID=th.THREAD_ID AND tx.STATE='ACTIVE'
                    WHERE th.PROCESSLIST_USER=? AND v.VARIABLE_NAME IN ('auto_increment_increment','auto_increment_offset')
                    ORDER BY v.VARIABLE_NAME`, [f.endpoint.user]);
                assert.deepEqual(profile, [{ name: 'auto_increment_increment', value: '4' }, { name: 'auto_increment_offset', value: '3' }]);
                await assert.rejects(items.insertOne({ _id: 9 }, { session: tx.session }), error => error.code === 'INVALID_OPERATION'
                    && error.details.reason === 'ATOMICITY_UNAVAILABLE' && error.context.phase === 'validate' && error.context.outcome === 'not-started');
                assert.equal(await insertStatements('allocator_step'), 0n);
                assert.deepEqual(await items.insertOne({ _id: -9 }, { session: tx.session }), { acknowledged: true, insertedId: -9 });
                await tx.commit();
            } finally { try { await tx.end(); } finally { await root.close(); } }
        } finally { await oracle.query('SET GLOBAL auto_increment_increment=?,auto_increment_offset=?', [settings.increment_value, settings.offset_value]); }
        assert.deepEqual((await oracle.query('SELECT id FROM ' + changed))[0], [{ id: -9 }]);
        assert.equal(await count(changed), '10');
        assert.equal(await insertStatements('allocator_step'), 1n);
    });

    test(format + ' MySQL generated insert rollback reports possible allocator advance', async t => {
        const f = await fixture(t, format, { empty: true, tableOnlyPrivileges: true });
        const table = quote(f.database) + '.allocator_rollback', account = "'" + f.endpoint.user + "'@'127.0.0.1'";
        await oracle.query(`CREATE TABLE ${table} (id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,n INT NOT NULL, UNIQUE KEY(n))
            ENGINE=InnoDB AUTO_INCREMENT=10 DEFAULT CHARSET=utf8mb4`);
        await oracle.query(`GRANT SELECT,INSERT ON ${table} TO ${account}`);
        const mapping = { mode: 'table', table: 'allocator_rollback', key: { columns: ['id'], kind: 'scalar', codecs: ['bigint'] },
            fields: { n: { column: 'n', type: 'number' } } };
        const warnings = [], noop = () => {};
        const logger = { warn(message, context) { warnings.push({ message, context }); }, debug: noop, info: noop, error: noop };
        const root = f.root({ mappings: { '["app","items"]': mapping } }, { logger });
        const items = (await root.connect()).collection('items'), blocker = await mysql.createConnection(input.endpoint);
        let pending;
        try {
            await blocker.beginTransaction();
            await blocker.query(`INSERT INTO ${table}(id,n) VALUES(1,2)`);
            pending = items.insertOne({ n: 2 }).then(value => ({ value }), error => ({ error }));
            await f.waitForRowLock();
            await oracle.query(`REVOKE SELECT ON ${table} FROM ${account}`);
        } finally { try { await blocker.rollback(); } finally { await blocker.end(); } }
        const { error } = await pending;
        assert.equal(error.code, 'MAPPING_STALE');
        assert.equal(error.details.reason, 'MYSQL_MAPPED_PERMISSION_CHANGED');
        assert.equal(error.details.autoIncrementMayHaveAdvanced, true);
        assert.equal(error.context.phase, 'execute');
        assert.equal(error.context.outcome, 'rolled-back');
        assert.deepEqual(warnings.filter(event => event.message === 'MySQL AUTO_INCREMENT allocator may have advanced'), [{
            message: 'MySQL AUTO_INCREMENT allocator may have advanced',
            context: { backend: 'mysql', operationId: error.context.operationId, phase: 'execute', outcome: 'rolled-back' },
        }]);
        assert.deepEqual((await oracle.query('SELECT id FROM ' + table))[0], []);
        const [[row]] = await oracle.query('SHOW CREATE TABLE ' + table);
        assert.ok(BigInt(/ AUTO_INCREMENT=([0-9]+)/.exec(row['Create Table'])[1]) > 10n);
    });

    test(format + ' MySQL confirmed native insert rolls back if its generated key is missing or out of range', async t => {
        const f = await fixture(t, format, { empty: true });
        const packets = require(join(dirname(require.resolve('mysql2')), 'lib/packets/index.js'));
        const NativeResult = packets.ResultSetHeader;
        for (const [name, fault] of [['allocator_missing', 0], ['allocator_overflow', '9223372036854775808']]) {
            const table = quote(f.database) + '.' + name;
            await oracle.query(`CREATE TABLE ${table} (id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY)
                ENGINE=InnoDB AUTO_INCREMENT=10 DEFAULT CHARSET=utf8mb4`);
            const mapping = { mode: 'table', table: name, key: { columns: ['id'], kind: 'scalar', codecs: ['bigint'] } };
            const root = f.root({ mappings: { '["app","items"]': mapping } });
            const items = (await root.connect()).collection('items');
            const observed = [];
            // Alter only the generated-key field after mysql2 parses the real
            // server acknowledgement for this isolated fixture connection.
            packets.ResultSetHeader = class extends NativeResult {
                constructor(packet, connection) {
                    super(packet, connection);
                    if (connection.config.user === f.endpoint.user && this.affectedRows === 1 && String(this.insertId) === '10') {
                        observed.push(this.insertId);
                        this.insertId = fault;
                    }
                }
            };
            try {
                await assert.rejects(items.insertOne({}), error => error.code === 'VALUE_DECODE_FAILED'
                    && error.details.autoIncrementMayHaveAdvanced === true && error.context.phase === 'execute' && error.context.outcome === 'rolled-back');
            } finally { packets.ResultSetHeader = NativeResult; }
            assert.deepEqual(observed.map(String), ['10']);
            assert.deepEqual((await oracle.query('SELECT id FROM ' + table))[0], []);
            const [[row]] = await oracle.query('SHOW CREATE TABLE ' + table);
            assert.equal(/ AUTO_INCREMENT=([0-9]+)/.exec(row['Create Table'])[1], '11');
            await root.close();
        }
    });

    test(format + ' MySQL table admission charges unmapped metadata rows and observes uniqueness settings', async t => {
        const f = await fixture(t, format, { empty: true }), table = quote(f.database) + '.budget_items';
        const columns = Array.from({ length: 40 }, (_, index) => `extra${index} int`).join(',');
        await oracle.query(`CREATE TABLE ${table} (id bigint PRIMARY KEY, ${columns}) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
        const mapping = { mode: 'table', table: 'budget_items', key: { columns: ['id'], kind: 'scalar', codecs: ['bigint'] }, fields: {} };
        const settings = { mappings: { '["app","items"]': mapping } };
        for (const maxRows of [24, 65]) {
            const tight = f.root({ ...settings, execution: { maxRows } });
            await assert.rejects(tight.connect(), error => error.code === 'RESOURCE_LIMIT' && error.details.resource === 'metadata'
                && error.context.phase === 'validate' && error.context.outcome === 'not-started');
        }
        const narrow = f.root({ mappings: { '["app","items"]': { ...mapping, key: { ...mapping.key, codecs: ['number'] } } } });
        await assert.rejects(narrow.connect(), error => error.code === 'MAPPING_INVALID' && error.details.reason === 'TABLE_KEY_NOT_PROVED');
        const [[{ checks }]] = await oracle.query('SELECT @@global.unique_checks AS checks');
        assert.equal(Number(checks), 1);
        try {
            await oracle.query('SET GLOBAL unique_checks=0');
            const unproved = f.root(settings);
            await assert.rejects(unproved.connect(), error => error.code === 'MAPPING_INVALID' && /uniqueness checks/.test(error.message));
        } finally { await oracle.query('SET GLOBAL unique_checks=1'); }
        const [[{ mode }]] = await oracle.query('SELECT @@global.sql_mode AS mode');
        try {
            await oracle.query('SET GLOBAL sql_mode=?', ['NO_BACKSLASH_ESCAPES']);
            const unproved = f.root(settings);
            await assert.rejects(unproved.connect(), error => error.code === 'MAPPING_INVALID' && /parser profile/.test(error.message));
        } finally { await oracle.query('SET GLOBAL sql_mode=?', [mode]); }
        const root = f.root(settings);
        const items = (await root.connect()).collection('items');
        assert.deepEqual(await items.insertOne({ _id: 9223372036854775807n }), { acknowledged: true, insertedId: 9223372036854775807n });
        assert.deepEqual((await oracle.query(`SELECT CAST(id AS CHAR) AS id FROM ${table}`))[0], [{ id: '9223372036854775807' }]);
    });

    test(format + ' MySQL mapped ACL changes before dispatch and native readback preserve the actual outcome', async t => {
        const f = await fixture(t, format, { empty: true, tableOnlyPrivileges: true });
        const table = quote(f.database) + '.permission_race', account = "'" + f.endpoint.user + "'@'127.0.0.1'";
        await oracle.query(`CREATE TABLE ${table} (id int NOT NULL PRIMARY KEY) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
        await oracle.query(`GRANT SELECT,INSERT ON ${table} TO ${account}`);
        const mapping = { mode: 'table', table: 'permission_race', key: { columns: ['id'], kind: 'scalar', codecs: ['number'] } };
        const settings = { mappings: { '["app","items"]': mapping } };
        const former = f.root(settings), formerlyReadable = (await former.connect()).collection('items');
        await oracle.query(`REVOKE SELECT ON ${table} FROM ${account}`);
        await assert.rejects(formerlyReadable.findOne({ _id: 15 }), error => error.code === 'MAPPING_STALE'
            && error.context.phase === 'validate' && error.context.outcome === 'not-started');
        await former.close();
        await oracle.query(`GRANT SELECT ON ${table} TO ${account}`);
        const beforeDispatch = f.root(settings), ready = (await beforeDispatch.connect()).collection('items');
        const observerLock = await mysql.createConnection(input.endpoint);
        let observing;
        try {
            await observerLock.beginTransaction();
            await observerLock.query('SELECT name FROM mysql.func WHERE name=? FOR UPDATE', ['__msq_mysql_document_v1']);
            observing = ready.insertOne({ _id: 16 }).then(value => ({ value }), error => ({ error }));
            await f.waitForRowLock();
            await oracle.query(`REVOKE SELECT ON ${table} FROM ${account}`);
        } finally {
            await observerLock.rollback();
            await observerLock.end();
        }
        const { error: preDispatchError } = await observing;
        assert.equal(preDispatchError?.code, 'MAPPING_STALE');
        assert.equal(preDispatchError.details.reason, 'MYSQL_MAPPED_PERMISSION_CHANGED');
        assert.equal(preDispatchError.context.phase, 'validate');
        assert.equal(preDispatchError.context.outcome, 'not-started');
        assert.ok([1142, 1143].includes(preDispatchError.context.nativeCode));
        assert.deepEqual((await oracle.query(`SELECT id FROM ${table}`))[0], []);
        await beforeDispatch.close();
        await oracle.query(`GRANT SELECT ON ${table} TO ${account}`);
        const root = f.root(settings);
        const items = (await root.connect()).collection('items'), blocker = await mysql.createConnection(input.endpoint);
        let pending;
        try {
            await blocker.beginTransaction();
            await blocker.query(`INSERT INTO ${table} (id) VALUES (17)`);
            pending = items.insertOne({ _id: 17 }).then(value => ({ value }), error => ({ error }));
            await f.waitForRowLock();
            await oracle.query(`REVOKE SELECT ON ${table} FROM ${account}`);
        } finally {
            await blocker.rollback();
            await blocker.end();
        }
        const { error } = await pending;
        assert.equal(error.code, 'MAPPING_STALE');
        assert.equal(error.details.reason, 'MYSQL_MAPPED_PERMISSION_CHANGED');
        assert.equal(error.context.phase, 'execute');
        assert.equal(error.context.outcome, 'rolled-back');
        assert.deepEqual((await oracle.query(`SELECT id FROM ${table}`))[0], []);
    });

    test(format + ' MySQL queued session writes settle before a blocked predecessor completes', async t => {
        const f = await fixture(t, format, { empty: true }), table = quote(f.database) + '.queue_items';
        await oracle.query(`CREATE TABLE ${table} (id INT PRIMARY KEY) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
        const mapping = { mode: 'table', table: 'queue_items', key: { columns: ['id'], kind: 'scalar', codecs: ['number'] } };
        const root = f.root({ mappings: { '["app","items"]': mapping } });
        const items = (await root.connect()).collection('items');
        const tx = await root.startSession({ timeout: 10000 });
        await tx.start();
        const blocker = await mysql.createConnection(input.endpoint);
        let first, observed, committed = false;
        try {
            await blocker.beginTransaction();
            await blocker.query('INSERT INTO ' + table + '(id) VALUES(1)');
            first = items.insertOne({ _id: 1 }, { session: tx.session, maxTimeMS: 5000 });
            observed = first.catch(() => {});
            try {
                await f.waitForRowLock();
                const check = (work, code) => assert.rejects(work, error => error.code === code && error.context?.backend === 'mysql'
                    && error.context.phase === 'queue' && error.context.outcome === 'not-started' && error.context.transactionId === tx.session.id);
                const controller = new globalThis.AbortController();
                const cancelled = check(items.insertOne({ _id: 2 }, { session: tx.session, signal: controller.signal }), 'OPERATION_CANCELLED');
                const expired = check(items.insertOne({ _id: 3 }, { session: tx.session, maxTimeMS: 50 }), 'QUERY_TIMEOUT');
                controller.abort();
                await Promise.race([Promise.all([cancelled, expired]), new Promise((_, reject) =>
                    setTimeout(() => reject(new Error('Queued writes waited for the blocked native INSERT')), 700))]);
            } finally { await blocker.rollback(); }
            assert.deepEqual(await first, { acknowledged: true, insertedId: 1 });
            assert.deepEqual(await items.insertOne({ _id: 4 }, { session: tx.session }), { acknowledged: true, insertedId: 4 });
            await tx.commit();
            committed = true;
            assert.deepEqual((await oracle.query('SELECT id FROM ' + table + ' ORDER BY id'))[0], [{ id: 1 }, { id: 4 }]);
        } finally {
            try { await blocker.end(); }
            finally { await observed; try { if (!committed) await tx.abort(); } finally { await tx.end(); } }
        }
    });

    test(format + ' default MySQL entry: public.document-roundtrip', async t => {
        const collection = 'w10_public_items';
        const f = await fixture(t, format, { collection });
        const result = await runPublicBusiness({ Constructor: f.Constructor, config: f.sdkOptions(),
            caseId: 'public.document-roundtrip', names: { collection } });
        assert.equal(result.namespace.db, 'app');
        assert.deepEqual((await f.rows()).map(row => JSON.parse(row.document_payload)), [result.document]);
        assert.equal(await f.counter(), '2');
    });

    for (const [caseId, visible] of [['public.transaction-abort', false], ['public.transaction-commit', true],
        ['public.with-transaction', true], ['public.transaction-opaque', false]]) {
        test(format + ' default MySQL entry: ' + caseId, async t => {
            const collection = 'w10_public_items';
            const f = await fixture(t, format, { collection });
            const result = await runPublicBusiness({ Constructor: f.Constructor, config: f.sdkOptions(), caseId, names: { collection } });
            assert.deepEqual((await f.rows()).map(row => JSON.parse(row.document_payload)), visible ? [result.document] : []);
            assert.equal(await f.counter(), visible ? '2' : '1');
            assert.deepEqual(await f.transactionProfile(), []);
        });
    }

    test(format + ' transaction checks the native profile, visibility and session scope', async t => {
        const f = await fixture(t, format);
        const secondary = await fixture(t, format, { alias: 'secondary' });
        const root = f.root({ databases: { secondary: { source: { endpoint: secondary.endpoint } } } });
        const { collection } = await root.connect();
        const items = collection('items');
        const otherItems = root.db('secondary').collection('items');
        assert.equal(root.getTransactionStats(), null);
        const external = secondary.root();
        await external.connect();
        const foreign = await external.startSession();
        try {
            for (const [level, isolation] of [[undefined, 'READ COMMITTED'], ['repeatable-read', 'REPEATABLE READ'], ['serializable', 'SERIALIZABLE']]) {
                const tx = await root.startSession({ isolationLevel: level, readOnly: level !== undefined,
                    timeout: level === 'serializable' ? 2147483648 : undefined });
                try {
                    await tx.start();
                    const options = { session: tx.session };
                    assert.deepEqual((await f.transactionProfile()).map(row => ({ ...row })), [{ isolation, mode: level ? 'READ ONLY' : 'READ WRITE' }]);
                    await assert.rejects(otherItems.findOne({}, options), { code: 'TRANSACTION_SCOPE_MISMATCH' });
                    await assert.rejects(items.findOne({}, { session: { ...tx.session } }), { code: 'TRANSACTION_SCOPE_MISMATCH' });
                    await assert.rejects(items.findOne({}, { session: foreign.session }), { code: 'TRANSACTION_SCOPE_MISMATCH' });
                    if (level === undefined) {
                        const input = { _id: 1, nested: { value: 'before' } };
                        const inserting = items.insertOne(input, options);
                        input._id = 99;
                        input.nested.value = 'after';
                        const query = { _id: 1, nested: { value: 'before' } };
                        const reading = items.findOne(query, options);
                        query._id = 99;
                        query.nested.value = 'after';
                        assert.deepEqual(await inserting, { acknowledged: true, insertedId: 1 });
                        assert.deepEqual(await reading, { _id: 1, nested: { value: 'before' } });
                        assert.equal((await f.rows()).length, 0);
                        assert.equal(await f.counter(), '1');
                        assert.equal(tx.getStats().operationCount, 1);
                    } else {
                        await assert.rejects(items.insertOne({ _id: 2 }, options), error => error.code === 'INVALID_OPERATION' &&
                            error.details.reason === 'READ_ONLY_TRANSACTION' && error.context.outcome === 'not-started');
                    }
                    assert.deepEqual(await items.findOne({ _id: 1 }, options), { _id: 1, nested: { value: 'before' } });
                    await tx.commit();
                } finally { await tx.end(); }
            }
        } finally { await foreign.end(); }
        assert.equal((await f.rows()).length, 1);
        assert.equal(await f.counter(), '2');
        assert.equal((await secondary.rows()).length, 0);
        const stats = root.getTransactionStats();
        assert.equal(stats.activeTransactions, 0);
        assert.equal(stats.successfulTransactions, 3);
        assert.equal(stats.writeTransactions, 1);
        assert.equal(stats.readOnlyTransactions, 2);
    });

    test(format + ' transaction cannot start when its actual profile is unobservable', async t => {
        const f = await fixture(t, format);
        const root = f.root();
        const { collection } = await root.connect();
        await oracle.query("UPDATE performance_schema.setup_consumers SET ENABLED='NO' WHERE NAME='events_transactions_current'");
        try {
            const tx = await root.startSession();
            try {
                await assert.rejects(tx.start(), error => error.code === 'SQL_POLICY_UNRESOLVED' && error.context.outcome === 'rolled-back');
                assert.equal(tx.state, 'aborted');
            } finally { await tx.end(); }
        } finally {
            await oracle.query("UPDATE performance_schema.setup_consumers SET ENABLED='YES' WHERE NAME='events_transactions_current'");
        }
        assert.equal(await collection('items').findOne({ _id: 1 }), null);
        await root.withTransaction(tx => Promise.resolve(assert.equal(tx.state, 'active')));
        assert.deepEqual(await f.rows(), []);
    });

    test(format + ' retries only the callback of the actual MySQL deadlock victim', async t => {
        const f = await fixture(t, format);
        const root = f.root();
        const { collection } = await root.connect();
        const items = collection('items');
        const schema = quote(f.database);
        const blocker = await mysql.createConnection(input.endpoint);
        t.after(() => blocker.end());
        await blocker.query('CREATE TABLE ' + schema + '.peer_work (id INT PRIMARY KEY, value INT NOT NULL) ENGINE=InnoDB');
        await blocker.query('INSERT INTO ' + schema + '.peer_work VALUES ?', [Array.from({ length: 24 }, (_, i) => [i, 0])]);
        await blocker.beginTransaction();
        await blocker.query('UPDATE ' + schema + '.peer_work SET value=1');
        await blocker.query('SELECT next_row FROM ' + schema + '.__msq_row_counters FOR UPDATE');
        const unblock = async () => {
            try {
                await f.waitForRowLock();
                await blocker.query('SELECT format FROM ' + schema + '.__msq_scope_catalog WHERE format=1 FOR UPDATE');
            } finally { await blocker.rollback(); }
        };
        let nativeError;
        const attempts = [];
        const options = { maxRetries: 1 };
        const work = root.withTransaction(async tx => {
            attempts.push(tx.id);
            try { return await items.insertOne({ _id: 'deadlock-retry' }, { session: tx.session }); }
            catch (error) { nativeError = error; options.database = 'unregistered'; throw error; }
        }, options);
        const [peer, retried] = await Promise.allSettled([unblock(), work]);
        if (peer.status === 'rejected') throw peer.reason;
        if (retried.status === 'rejected') throw retried.reason;
        assert.deepEqual(retried.value, { acknowledged: true, insertedId: 'deadlock-retry' });
        assert.equal(new Set(attempts).size, 2);
        assert.equal(nativeError.code, 'WRITE_CONFLICT');
        assert.equal(nativeError.context.nativeCode, 1213);
        assert.equal(nativeError.context.outcome, 'rolled-back');
        assert.equal(nativeError.context.transactionId, attempts[0]);
        for (const failure of [nativeError, Object.assign(new Error('callback'), { code: nativeError.code, context: nativeError.context })]) {
            let calls = 0;
            await assert.rejects(root.withTransaction(() => { calls++; return Promise.reject(failure); }), error => error === failure);
            assert.equal(calls, 1);
        }
        const thrown = Proxy.revocable({}, {});
        thrown.revoke();
        await root.withTransaction(() => Promise.reject(thrown.proxy)).then(
            () => assert.fail('The callback must reject'), error => assert.equal(error === thrown.proxy, true));
        assert.deepEqual((await f.rows()).map(row => JSON.parse(row.document_payload)), [{ _id: 'deadlock-retry' }]);
        assert.equal(await f.counter(), '2');
    });

    test(format + ' closes and restores an active readonly borrowed transaction without waiting for its callback', async t => {
        const f = await fixture(t, format);
        const native = await f.native();
        const [[before]] = await native.query('SELECT CONNECTION_ID() AS id, @@transaction_isolation AS isolation, @@transaction_read_only AS readonly');
        await native.reset();
        const root = f.root({ source: { connection: native, ownership: 'borrowed' }, readonly: true });
        const { collection } = await root.connect();
        await assert.rejects(root.withTransaction(async tx => {
            assert.deepEqual((await f.transactionProfile()).map(row => ({ ...row })), [{ isolation: 'SERIALIZABLE', mode: 'READ ONLY' }]);
            await assert.rejects(collection('items').insertOne({ _id: 1 }, { session: tx.session }),
                error => error.code === 'INVALID_OPERATION' && error.details.reason === 'READ_ONLY_SOURCE');
            await root.close();
            assert.equal(tx.state, 'aborted');
        }, { isolationLevel: 'serializable', readOnly: false, timeout: 4000 }), { code: 'INVALID_OPERATION' });
        const [[after]] = await native.query('SELECT CONNECTION_ID() AS id, @@transaction_isolation AS isolation, @@transaction_read_only AS readonly');
        assert.deepEqual(after, before);
        assert.deepEqual(await f.transactionProfile(), []);
        assert.deepEqual(await f.rows(), []);
    });

    test(format + ' an unlimited session can end while waiting for the active source lease', { timeout: 5000 }, async t => {
        const f = await fixture(t, format);
        const root = f.root();
        const { collection } = await root.connect();
        const active = await root.startSession({ timeout: 0 });
        const queued = await root.startSession({ timeout: 0 });
        await active.start();
        try {
            const rejected = assert.rejects(queued.start(), { code: 'OPERATION_CANCELLED' });
            let timer;
            try {
                await Promise.race([queued.end(), new Promise((_, reject) => {
                    timer = setTimeout(() => reject(new Error('The queued session did not end')), 1000);
                })]);
                await rejected;
            } finally { clearTimeout(timer); }
            assert.equal(queued.state, 'aborted');
            assert.deepEqual((await f.transactionProfile()).map(row => ({ ...row })), [{ isolation: 'READ COMMITTED', mode: 'READ WRITE' }]);
            assert.equal(await collection('items').findOne({ _id: 1 }, { session: active.session }), null);
        } finally { await active.abort(); await queued.end(); }
        assert.deepEqual(await f.transactionProfile(), []);
    });

    test(format + ' a timed out borrowed transaction can be recovered by its native owner', { timeout: 10000 }, async t => {
        const f = await fixture(t, format);
        const native = await f.native(false);
        const root = f.root({ source: { connection: native, ownership: 'borrowed' } });
        const { collection } = await root.connect();
        let notice;
        root.on('nativeIsolation', item => { notice = item; });
        const tx = await root.startSession();
        await tx.start();
        const unlock = await f.lockCatalog();
        try {
            const blocked = assert.rejects(collection('items').findOne({ _id: 1 }, { session: tx.session, maxTimeMS: 1200 }), error =>
                error.code === 'QUERY_TIMEOUT' && error.context?.outcome === 'unknown');
            await f.waitCatalogPending();
            await blocked;
        } finally { await unlock(); }
        try {
            await assert.rejects(tx.end());
            assert.equal(tx.outcome, 'unknown');
            assert.equal(root.getTransactionStats().activeTransactions, 0);
            await assert.rejects(root.close());
            assert.equal(notice?.reason, 'NATIVE_SESSION_UNCLEAN');
            await assert.rejects(native.query('SELECT 1'), { code: 'CONNECTION_IN_USE' });
        } finally { if (notice) await notice.ownerClose(); }
        await root.close();
        assert.deepEqual(await f.rows(), []);
        assert.deepEqual(await f.transactionProfile(), []);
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
        for (const input of [{ isolationLevel: null }, { isolationLevel: 'read-uncommitted' }, { readOnly: null }, { readConcern: {} }]) {
            await assert.rejects(runtime.startSession(input), { code: 'INVALID_ARGUMENT' });
            await assert.rejects(runtime.withTransaction(() => assert.fail('Invalid transaction callback started'), input), error =>
                error.code === 'INVALID_ARGUMENT' && error.context?.backend === 'mysql' && error.context.phase === 'validate' && error.context.outcome === 'not-started');
        }
        await assert.rejects(runtime.withTransaction(null), error => error.code === 'INVALID_ARGUMENT' && error.context?.outcome === 'not-started');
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
