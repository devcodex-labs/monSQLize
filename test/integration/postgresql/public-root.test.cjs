'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { resolve } = require('node:path');
const { pathToFileURL } = require('node:url');
const { before, after, test } = require('node:test');
const pg = require('pg');
const { runPublicBusiness } = require('../../contracts/public-business.cjs');

// This explicit real-server suite must fail, rather than skip, without a fixture.
const address = process.env.MONSQLIZE_TEST_PG_URL;
assert.ok(address, 'MONSQLIZE_TEST_PG_URL must identify a dedicated PostgreSQL fixture');
const url = new URL(address);
const role = 'b02_sdk_' + randomUUID().replaceAll('-', '');
const oracle = new pg.Client({ connectionString: address, ssl: false });
oracle.on('error', () => {});
const schemas = [];
let roleCreated = false;
let priorPublicExecute;

async function publicControlExecute() {
    const { rows } = await oracle.query(`SELECT a.grantor::text AS grantor, a.grantor = p.proowner AS owner_grant, a.is_grantable
        FROM pg_catalog.pg_proc p CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))) a
        WHERE p.oid = 'pg_catalog.pg_control_system()'::regprocedure AND a.grantee = 0 AND a.privilege_type = 'EXECUTE'`);
    return rows;
}

before(async () => {
    await oracle.connect();
    assert.equal((await oracle.query("SELECT current_setting('monsqlize.b02_nonce') AS n")).rows[0].n,
        process.env.MONSQLIZE_TEST_PG_NONCE, 'Fixture identity changed');
    await oracle.query('CREATE ROLE ' + role + ' LOGIN');
    roleCreated = true;
    await require('./fixture-guard.cjs').prepareGuardRole(oracle,role);
    const acl = await publicControlExecute();
    if (acl.length) {
        assert.equal(acl.length, 1);
        assert.equal(acl[0].owner_grant, true);
        assert.equal(acl[0].is_grantable, false);
        priorPublicExecute = acl;
        await oracle.query('REVOKE EXECUTE ON FUNCTION pg_catalog.pg_control_system() FROM PUBLIC');
    }
});
after(async () => {
    const failures = [];
    const settle = async action => { try { await action(); } catch (error) { failures.push(error); } };
    for (const schema of schemas) await settle(() => oracle.query('DROP SCHEMA ' + schema + ' CASCADE'));
    if (schemas.length) await settle(async () => {
        assert.deepEqual((await oracle.query('SELECT nspname FROM pg_catalog.pg_namespace WHERE nspname=ANY($1::text[])', [schemas])).rows, []);
    });
    if (roleCreated) await settle(async () => {
        await oracle.query('DROP OWNED BY ' + role);
        await oracle.query('DROP ROLE ' + role);
        assert.deepEqual((await oracle.query('SELECT rolname FROM pg_catalog.pg_roles WHERE rolname=$1', [role])).rows, []);
    });
    if (priorPublicExecute) await settle(async () => {
        await oracle.query('GRANT EXECUTE ON FUNCTION pg_catalog.pg_control_system() TO PUBLIC');
        assert.deepEqual(await publicControlExecute(), priorPublicExecute);
    });
    await settle(() => oracle.end());
    if (failures.length) throw new AggregateError(failures, 'PostgreSQL public fixture cleanup failed');
});

async function fixture(t, format) {
    const schema = 'b02_' + randomUUID().replaceAll('-', '');
    await oracle.query('CREATE SCHEMA ' + schema);
    schemas.push(schema);
    await oracle.query('GRANT USAGE,CREATE ON SCHEMA ' + schema + ' TO ' + role);
    const api = format === 'cjs' ? require('../../../dist/cjs/index.cjs')
        : (await import(pathToFileURL(resolve(__dirname, '../../../dist/esm/index.mjs')).href)).default;
    const endpoint = { host: url.hostname, port: Number(url.port), database: url.pathname.slice(1), user: role, tls: { mode: 'disable' } };
    const options = extra => ({ type: 'postgresql', database: 'shop', maxTimeMS: 5000,
        config: { source: { endpoint }, schema, connectTimeoutMS: 10000, ...extra } });
    const runtimes = [], clients = [];
    t.after(async () => {
        const failures = [];
        for (const runtime of runtimes.reverse()) try { await runtime.close(); } catch (error) { failures.push(error); }
        for (const client of clients) try { await client.end(); } catch (error) { failures.push(error); }
        if (failures.length) throw new AggregateError(failures, 'PostgreSQL fixture cleanup failed');
    });
    return { api, schema, endpoint, options,
        root(extra, top = {}) { const root = new api({ ...options(extra), ...top }); runtimes.push(root); return root; },
        async native() {
            const client = new pg.Client({ host: endpoint.host, port: endpoint.port, database: endpoint.database, user: role, ssl: false });
            clients.push(client); client.on('error', () => {}); await client.connect(); return client;
        },
        async absent(name) { assert.equal((await oracle.query('SELECT to_regclass($1) AS t', [schema + '.' + name])).rows[0].t, null); },
    };
}

for (const format of ['cjs', 'esm']) {
    test(format + ' existing PostgreSQL table keeps exact bound values and same-lease settlement', async t => {
        const f = await fixture(t, format);
        const table = `${f.schema}."Physical Inventory"`;
        await oracle.query(`CREATE TABLE ${table} (tenant text COLLATE pg_catalog."C" NOT NULL, sku varchar(16) NOT NULL,
            qty bigint NOT NULL, price numeric(20,4) NOT NULL, note text, ok boolean, bytes bytea, PRIMARY KEY(tenant,sku))`);
        await oracle.query(`GRANT SELECT,INSERT ON ${table} TO ${role}`);
        const mapping = { mode: 'table', table: 'Physical Inventory', key: { columns: ['tenant', 'sku'], kind: 'compound', codecs: ['string', 'string'] }, fields: {
            quantity: { column: 'qty', type: 'bigint', nullable: false }, price: { column: 'price', type: 'decimal-string' },
            note: { column: 'note', type: 'string', nullable: true }, enabled: { column: 'ok', type: 'boolean' }, blob: { column: 'bytes', type: 'binary' },
        } };
        const native = await f.native();
        const root = f.root({ source: { connection: native, ownership: 'borrowed' }, databases: { other: { source: { connection: native }, schema: f.schema } }, mappings: {
            '["shop","stock"]': mapping, '["other","stock"]': mapping,
        } });
        const access = await root.connect(), stock = access.collection('stock'), alias = access.db('other').collection('stock');
        await f.absent('__msq_catalog');
        const _id = { sku: 'x01', tenant: "O'Connor" }, blob = Buffer.from([0, 255, 61]);
        const item = { _id, quantity: 9007199254740993n, price: '12.3400', enabled: true, blob };
        const tx = await root.startSession();
        try {
            await tx.start();
            assert.deepEqual(await stock.insertOne(item, { session: tx.session }), { acknowledged: true, insertedId: { tenant: _id.tenant, sku: _id.sku } });
            assert.deepEqual(await alias.findOne({ _id, price: '12.3400' }, { session: tx.session }), { ...item, price: '12.34', note: null });
            const held = await oracle.query('SELECT mode FROM pg_catalog.pg_locks WHERE pid=$1 AND relation=to_regclass($2) AND granted', [native.processID, table]);
            assert(held.rows.some(row => row.mode === 'AccessExclusiveLock'));
            await tx.abort();
        } finally { await tx.end(); }
        assert.deepEqual((await oracle.query(`SELECT * FROM ${table}`)).rows, []);

        await root.withTransaction(async tx => { await alias.insertOne(item, { session: tx.session }); });
        const nativeResult = await oracle.query(`SELECT tenant,sku,qty::text,price::text,note,ok,bytes FROM ${table}`);
        assert.deepEqual(nativeResult.rows, [{ tenant: _id.tenant, sku: _id.sku, qty: '9007199254740993', price: '12.3400', note: null, ok: true, bytes: blob }]);
        await oracle.query(`INSERT INTO ${table} (tenant,sku,qty,price,note) VALUES ($1,$2,$3,$4,$5)`, ['native', 'x02', '-9223372036854775808', '0.1250', 'native row']);
        assert.deepEqual(await stock.findOne({ '_id.tenant': 'native', price: '0.125' }), {
            _id: { tenant: 'native', sku: 'x02' }, quantity: -9223372036854775808n, price: '0.125', note: 'native row', enabled: null, blob: null,
        });
        const rejected = error => error.code === 'VALUE_ENCODE_FAILED' && error.context.phase === 'validate' && error.context.outcome === 'not-started';
        await assert.rejects(stock.insertOne({ ...item, _id: { tenant: 'invalid', sku: 'x03' }, price: '12.34567' }), rejected);
        await assert.rejects(stock.insertOne({ ...item, _id: { tenant: 'missing' } }), rejected);
        await assert.rejects(stock.insertOne({ ...item, _id: { tenant: 'invalid', sku: 'x03' }, quantity: null }), rejected);
        assert.equal((await oracle.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n, 2);

        await oracle.query(`ALTER TABLE ${table} RENAME TO original_inventory`);
        await oracle.query(`CREATE TABLE ${table} (LIKE ${f.schema}.original_inventory INCLUDING ALL)`);
        await oracle.query(`GRANT SELECT,INSERT ON ${table} TO ${role}`);
        const stale = error => error.code === 'MAPPING_STALE' && error.context.phase === 'validate' && error.context.outcome === 'not-started';
        await assert.rejects(stock.findOne({ _id }), stale);
        await assert.rejects(alias.insertOne(item), stale);
        await root.close(); await f.absent('__msq_catalog');
        assert.deepEqual((await oracle.query(`SELECT * FROM ${table}`)).rows, []);
        assert.equal((await oracle.query(`SELECT count(*)::int AS n FROM ${f.schema}.original_inventory`)).rows[0].n, 2);
        assert.equal((await native.query('SELECT 41::int AS n')).rows[0].n, 41);
    });

    test(format + ' PostgreSQL mapped omission reaches only the current native literal default', async t => {
        const f = await fixture(t, format), table = f.schema + '.literal_defaults';
        await oracle.query(`CREATE TABLE ${table} (id integer PRIMARY KEY,
            amount bigint NOT NULL DEFAULT 9007199254741010, enabled boolean NOT NULL DEFAULT true,
            label text DEFAULT 'native', payload bytea DEFAULT '\\x00ff')`);
        await oracle.query(`GRANT SELECT,INSERT ON ${table} TO ${role}`);
        const mapping = { mode: 'table', table: 'literal_defaults', key: { columns: ['id'], kind: 'scalar', codecs: ['number'] },
            fields: { amount: { column: 'amount', type: 'bigint' }, enabled: { column: 'enabled', type: 'boolean' },
                label: { column: 'label', type: 'string' }, payload: { column: 'payload', type: 'binary' } } };
        const settings = { mappings: { '["shop","items"]': mapping } };
        const root = f.root(settings), items = (await root.connect()).collection('items');
        if (process.env.MONSQLIZE_TEST_PG_GUARD_BUILD === 'metadata-4') {
            await assert.rejects(items.insertOne({ _id: 1 }), { code: 'VALUE_ENCODE_FAILED' });
            assert.deepEqual((await oracle.query(`SELECT id FROM ${table}`)).rows, []);
            assert.deepEqual(await items.insertOne({ _id: 2, amount: 3n, enabled: true, label: null, payload: null }),
                { acknowledged: true, insertedId: 2 });
            return;
        }
        assert.deepEqual(await items.insertOne({ _id: 1 }), { acknowledged: true, insertedId: 1 });
        assert.deepEqual(await items.findOne({ _id: 1 }), { _id: 1, amount: 9007199254741010n, enabled: true,
            label: 'native', payload: Buffer.from([0, 255]) });
        assert.deepEqual(await items.insertOne({ _id: 2, label: null, enabled: false }), { acknowledged: true, insertedId: 2 });
        await oracle.query(`INSERT INTO ${table} (id) VALUES (3)`);
        assert.deepEqual(await items.findOne({ _id: 3 }), { _id: 3, amount: 9007199254741010n, enabled: true,
            label: 'native', payload: Buffer.from([0, 255]) });
        assert.deepEqual((await oracle.query(`SELECT id,amount::text,enabled,label,encode(payload,'hex') AS bytes FROM ${table} ORDER BY id`)).rows, [
            { id: 1, amount: '9007199254741010', enabled: true, label: 'native', bytes: '00ff' },
            { id: 2, amount: '9007199254741010', enabled: false, label: null, bytes: '00ff' },
            { id: 3, amount: '9007199254741010', enabled: true, label: 'native', bytes: '00ff' },
        ]);
        await oracle.query(`ALTER TABLE ${table} ALTER COLUMN label SET DEFAULT 'changed'`);
        await assert.rejects(items.insertOne({ _id: 4 }), error => error.code === 'MAPPING_STALE'
            && error.context?.phase === 'validate' && error.context?.outcome === 'not-started');
        assert.deepEqual((await oracle.query(`SELECT id FROM ${table} WHERE id=4`)).rows, []);
        const fresh = (await f.root(settings).connect()).collection('items');
        assert.deepEqual(await fresh.insertOne({ _id: 5 }), { acknowledged: true, insertedId: 5 });
        assert.deepEqual((await oracle.query(`SELECT label FROM ${table} WHERE id=5`)).rows, [{ label: 'changed' }]);
    });

    test(format + ' PostgreSQL default omission requires a representable mapped value', async t => {
        const f = await fixture(t, format), table = f.schema + '.codec_defaults';
        const definition = `id int PRIMARY KEY, wide bigint DEFAULT 9007199254740992, safe bigint DEFAULT 9007199254740991,
            nan numeric DEFAULT 'NaN'::numeric, above numeric DEFAULT 'Infinity'::numeric, below numeric DEFAULT '-Infinity'::numeric, finite numeric DEFAULT 1.2300`;
        await oracle.query(`CREATE TABLE ${table} (${definition})`);
        await oracle.query(`GRANT SELECT,INSERT ON ${table} TO ${role}`);
        const mapping = { mode: 'table', table: 'codec_defaults', key: { columns: ['id'], kind: 'scalar', codecs: ['number'] },
            fields: { wide: { column: 'wide', type: 'number' }, safe: { column: 'safe', type: 'number' },
                nan: { column: 'nan', type: 'decimal-string' }, above: { column: 'above', type: 'decimal-string' },
                below: { column: 'below', type: 'decimal-string' }, finite: { column: 'finite', type: 'decimal-string' } } };
        const root = f.root({ mappings: { '["shop","items"]': mapping } });
        const items = (await root.connect()).collection('items');
        const fields = { wide: 7, safe: 8, nan: '0', above: '0', below: '0', finite: '2.5' };
        const rejectsOmission = error => error.code === 'VALUE_ENCODE_FAILED' && error.context?.phase === 'validate'
            && error.context?.outcome === 'not-started';
        for (const [index, field] of ['wide', 'nan', 'above', 'below'].entries()) {
            const row = { _id: index + 1, ...fields }; delete row[field];
            await assert.rejects(items.insertOne(row), rejectsOmission);
        }
        assert.deepEqual((await oracle.query('SELECT id FROM ' + table)).rows, []);
        const old = process.env.MONSQLIZE_TEST_PG_GUARD_BUILD === 'metadata-4';
        const { safe, finite, ...overrides } = fields;
        const input = { _id: 5, ...(old ? fields : overrides) };
        await root.withTransaction(async transaction => {
            assert.deepEqual(await items.insertOne(input, { session: transaction.session }), { acknowledged: true, insertedId: 5 });
            assert.deepEqual(await items.findOne({ _id: 5 }, { session: transaction.session }), {
                ...input, safe: old ? safe : 9007199254740991, finite: old ? finite : '1.23',
            });
        });
        assert.deepEqual((await oracle.query(`SELECT id,wide::text,safe::text,finite::text FROM ${table}`)).rows, [
            { id: 5, wide: '7', safe: old ? '8' : '9007199254740991', finite: old ? '2.5' : '1.2300' },
        ]);
    });

    test(format + ' PostgreSQL stored constant generation stays readable in a readonly mapping', async t => {
        const f = await fixture(t, format), table = f.schema + '.stored_generation';
        await oracle.query(`CREATE TABLE ${table} (id int PRIMARY KEY, calculated int GENERATED ALWAYS AS (7) STORED)`);
        await oracle.query('GRANT SELECT ON ' + table + ' TO ' + role);
        await oracle.query('INSERT INTO ' + table + '(id) VALUES(1)');
        const mapping = { mode: 'table', table: 'stored_generation', writable: false,
            key: { columns: ['id'], kind: 'scalar', codecs: ['number'] },
            fields: { calculated: { column: 'calculated', type: 'number', generated: true } } };
        const items = (await f.root({ mappings: { '["shop","items"]': mapping } }).connect()).collection('items');
        assert.deepEqual(await items.findOne({ _id: 1 }), { _id: 1, calculated: 7 });
        await assert.rejects(items.insertOne({ _id: 2 }), error => error.code === 'INVALID_OPERATION' && error.details.reason === 'READ_ONLY_MAPPING');
        assert.deepEqual((await oracle.query('SELECT id,calculated FROM ' + table)).rows, [{ id: 1, calculated: 7 }]);
    });

    test(format + ' PostgreSQL table admission rejects unproved keys and prevents opaque default effects', async t => {
        const f = await fixture(t, format), table = `${f.schema}.plain_items`, sequence = `${f.schema}.outside_counter`;
        await oracle.query(`CREATE SEQUENCE ${sequence}`);
        await oracle.query(`CREATE TABLE ${table} (id integer PRIMARY KEY, value integer DEFAULT nextval('${sequence}'))`);
        await oracle.query(`GRANT SELECT,INSERT ON ${table} TO ${role}`);
        await oracle.query(`GRANT USAGE ON SEQUENCE ${sequence} TO ${role}`);
        const mapping = { mode: 'table', table: 'plain_items', key: { columns: ['id'], kind: 'scalar', codecs: ['number'] } };
        const settings = declaration => ({ mappings: { '["shop","items"]': declaration } });
        const invalid = f.root(settings({ ...mapping, key: { ...mapping.key, columns: ['value'] } }));
        await assert.rejects(invalid.connect(), { code: 'MAPPING_INVALID' });
        const root = f.root(settings(mapping)), items = (await root.connect()).collection('items');
        await assert.rejects(items.insertOne({ _id: 7 }), error => error.code === 'VALUE_ENCODE_FAILED' && error.context.outcome === 'not-started');
        assert.equal((await oracle.query(`SELECT is_called FROM ${sequence}`)).rows[0].is_called, false);
        assert.deepEqual(await items.insertOne({ _id: 7, value: null }), { acknowledged: true, insertedId: 7 });
        await root.close();
        const readonly = f.root(settings({ ...mapping, writable: false }));
        const read = (await readonly.connect()).collection('items');
        assert.deepEqual(await read.findOne({ value: null }), { _id: 7, value: null });
        await assert.rejects(read.insertOne({ _id: 8, value: 1 }), { code: 'INVALID_OPERATION' });
        assert.deepEqual((await oracle.query(`SELECT * FROM ${table}`)).rows, [{ id: 7, value: null }]);
        assert.equal((await oracle.query(`SELECT is_called FROM ${sequence}`)).rows[0].is_called, false);
    });

    test(format + ' PostgreSQL table orders by a physical key that shares a decoder result name', async t => {
        const f = await fixture(t, format), table = `${f.schema}.encode_items`;
        await oracle.query(`CREATE TABLE ${table} (encode integer NOT NULL, "$shard" bigint NOT NULL, payload bytea NOT NULL, label text, PRIMARY KEY (encode,"$shard"))`);
        await oracle.query(`GRANT SELECT,INSERT ON ${table} TO ${role}`);
        const mapping = { mode: 'table', table: 'encode_items', key: { columns: ['encode', '$shard'], kind: 'compound', codecs: ['number', 'bigint'] },
            fields: { payload: { column: 'payload', type: 'binary' }, 'label.short': { column: 'label', type: 'string' } } };
        const narrow = f.root({ mappings: { '["shop","rows"]': { ...mapping, key: { ...mapping.key, codecs: ['number', 'number'] } } } });
        await assert.rejects(narrow.connect(), error => error.code === 'MAPPING_INVALID' && error.details.reason === 'TABLE_KEY_NOT_PROVED');
        const root = f.root({ mappings: { '["shop","rows"]': mapping } });
        const rows = (await root.connect()).collection('rows');
        await rows.insertOne({ _id: { encode: 7, $shard: 1n }, payload: Buffer.from([0]) });
        const row = { _id: { encode: 5, $shard: 9223372036854775807n }, payload: Buffer.from([255]), 'label.short': 'physical order' };
        const inserted = await rows.insertOne(row);
        assert.deepEqual(await rows.findOne(), row);
        assert.deepEqual(await rows.findOne({ _id: inserted.insertedId }), row);
        assert.deepEqual(await rows.findOne({ 'label.short': 'physical order' }), row);
        await assert.rejects(rows.findOne({ unmatched: 'value', $unknown: 1 }), { code: 'SQL_POLICY_UNRESOLVED' });
    });

    test(format + ' existing PostgreSQL table verifies non-null keys and native write permission before dispatch', async t => {
        const f = await fixture(t, format), table = `${f.schema}.permission_items`;
        await oracle.query(`CREATE TABLE ${table} (id integer UNIQUE, label text NOT NULL)`);
        await oracle.query(`INSERT INTO ${table} (label) VALUES ('historic null')`);
        await oracle.query(`ALTER TABLE ${table} ADD CONSTRAINT valid_id NOT NULL id NOT VALID`);
        await oracle.query(`GRANT SELECT,INSERT ON ${table} TO ${role}`);
        const mapping = { mode: 'table', table: 'permission_items', key: { columns: ['id'], kind: 'scalar', codecs: ['number'] } };
        const settings = declaration => ({ mappings: { '["shop","items"]': declaration } });
        const historical = await oracle.query(`SELECT id,label FROM ${table}`);
        assert.deepEqual(historical.rows, [{ id: null, label: 'historic null' }]);
        await assert.rejects(f.root(settings(mapping)).connect(), error => error.code === 'MAPPING_INVALID' && error.details.reason === 'TABLE_NATIVE_CONSTRAINT');
        await oracle.query(`UPDATE ${table} SET id=1`);
        await oracle.query(`ALTER TABLE ${table} VALIDATE CONSTRAINT valid_id`);
        await oracle.query(`REVOKE INSERT ON ${table} FROM ${role}`);
        await assert.rejects(f.root(settings(mapping)).connect(), error => error.code === 'MAPPING_INVALID' && error.details.reason === 'TABLE_INSERT_PERMISSION');
        const readonly = f.root(settings({ ...mapping, writable: false }));
        assert.deepEqual(await (await readonly.connect()).collection('items').findOne({ _id: 1 }), { _id: 1, label: 'historic null' });
        await readonly.close();
        await oracle.query(`GRANT INSERT ON ${table} TO ${role}`);
        const root = f.root(settings(mapping)), mapped = (await root.connect()).collection('items');
        await oracle.query(`REVOKE INSERT ON ${table} FROM ${role}`);
        await assert.rejects(mapped.insertOne({ _id: 2, label: 'denied' }), error => error.code === 'MAPPING_STALE'
            && error.details.reason === 'TABLE_INSERT_PERMISSION' && error.context.phase === 'validate' && error.context.outcome === 'not-started');
        assert.deepEqual((await oracle.query(`SELECT id,label FROM ${table}`)).rows, [{ id: 1, label: 'historic null' }]);
    });

    test(format + ' PostgreSQL table aliases share a proved key and enforce the strictest policy', async t => {
        const f = await fixture(t, format), table = `${f.schema}.alias_items`, native = await f.native();
        await oracle.query(`CREATE TABLE ${table} (id integer PRIMARY KEY, alt integer NOT NULL UNIQUE, label text)`);
        await oracle.query(`GRANT SELECT,INSERT ON ${table} TO ${role}`);
        const options = connection => ({ source: { connection }, databases: { other: { source: { connection }, schema: f.schema } } });
        const mapping = { mode: 'table', table: 'alias_items', key: { columns: ['id'], kind: 'scalar', codecs: ['number'] } };
        const incompatible = f.root({ ...options(native), mappings: {
            '["shop","items"]': mapping, '["other","strict"]': { ...mapping, key: { ...mapping.key, columns: ['alt'] } },
        } });
        await assert.rejects(incompatible.connect(), { code: 'MAPPING_INVALID', message: 'PostgreSQL aliases declare different identities for the same physical table' });
        await incompatible.close();
        const strict = f.root({ ...options(await f.native()), mappings: { '["shop","items"]': mapping, '["other","strict"]': mapping } }, {
            writePathPolicy: { namespaces: { 'other.strict': 'model-only' } },
        });
        const items = (await strict.connect()).collection('items');
        await assert.rejects(items.insertOne({ _id: 1, alt: 2 }), error => error.code === 'INVALID_OPERATION'
            && error.details[0].reason === 'WRITE_PATH_POLICY' && error.context.phase === 'validate' && error.context.outcome === 'not-started');
        assert.deepEqual((await oracle.query(`SELECT * FROM ${table}`)).rows, []);
        await f.absent('__msq_catalog');
    });

    test(format + ' PostgreSQL aliases preserve the exact range of shared non-key integer columns', async t => {
        const f = await fixture(t, format), table = f.schema + '.alias_ranges';
        await oracle.query(`CREATE TABLE ${table} (id integer PRIMARY KEY, wide bigint NOT NULL, small integer)`);
        await oracle.query(`GRANT SELECT,INSERT ON ${table} TO ${role}`);
        const scope = connection => ({ source: { connection }, databases: { other: { source: { connection }, schema: f.schema } } });
        const mapping = { mode: 'table', table: 'alias_ranges', key: { columns: ['id'], kind: 'scalar', codecs: ['number'] } };
        const wide = { ...mapping, fields: { value: { column: 'wide', type: 'bigint' }, small: { column: 'small', type: 'number' } } };
        const narrow = { ...mapping, fields: { observed: { column: 'wide', type: 'number' } } };
        const observer = await f.native();
        const invalid = f.root({ ...scope(observer),
            mappings: { '["shop","items"]': wide, '["other","items"]': narrow },
        });
        await assert.rejects(invalid.connect(), { code: 'MAPPING_INVALID', details: { reason: 'TABLE_ALIAS_CODEC_RANGE', column: 'wide' } });
        await invalid.close();
        assert.deepEqual((await observer.query(`SELECT id FROM ${table}`)).rows, []);
        await f.absent('__msq_catalog');

        const readWide = { ...mapping, fields: {
            observed: { column: 'wide', type: 'bigint' }, smaller: { column: 'small', type: 'bigint' },
        } };
        const validNative = await f.native();
        const valid = f.root({ ...scope(validNative),
            mappings: { '["shop","items"]': wide, '["other","items"]': readWide },
        });
        const db = await valid.connect(), write = db.collection('items'), read = db.db('other').collection('items');
        const input = { _id: 1, value: 9223372036854775807n, small: -2147483648 };
        const aliasResult = { _id: 1, observed: input.value, smaller: -2147483648n };
        const nativeRows = async () => (await oracle.query(`SELECT id,wide::text,small FROM ${table}`)).rows;
        const transaction = await valid.startSession();
        try {
            await transaction.start();
            await write.insertOne(input, { session: transaction.session });
            assert.deepEqual(await read.findOne({ _id: 1 }, { session: transaction.session }), aliasResult);
            const activity = await oracle.query(
                'SELECT state,xact_start IS NOT NULL AS active FROM pg_stat_activity WHERE pid=$1 AND usename=$2',
                [validNative.processID, role],
            );
            assert.deepEqual(activity.rows, [{ state: 'idle in transaction', active: true }]);
            assert.equal(transaction.state, 'active');
            await transaction.abort();
        } finally { await transaction.end(); }
        assert.deepEqual(await nativeRows(), []);
        await valid.withTransaction(async tx => {
            await write.insertOne(input, { session: tx.session });
            assert.deepEqual(await read.findOne({ _id: 1 }, { session: tx.session }), aliasResult);
        });
        assert.deepEqual(await nativeRows(), [{ id: 1, wide: '9223372036854775807', small: -2147483648 }]);
        await valid.close();
    });

    test(format + ' PostgreSQL aliases reject an unprojected default that exceeds a sibling number range', async t => {
        const f = await fixture(t, format), table = f.schema + '.alias_defaults';
        await oracle.query(`CREATE TABLE ${table} (id integer PRIMARY KEY, wide bigint DEFAULT 9007199254740992)`);
        await oracle.query(`GRANT SELECT,INSERT ON ${table} TO ${role}`);
        const mapping = { mode: 'table', table: 'alias_defaults', key: { columns: ['id'], kind: 'scalar', codecs: ['number'] } };
        const omitted = { ...mapping, fields: {} };
        const narrow = { ...mapping, fields: { observed: { column: 'wide', type: 'number' } } };
        const scope = connection => ({ source: { connection }, databases: { other: { source: { connection }, schema: f.schema } } });
        const rows = async () => (await oracle.query(`SELECT id,wide::text FROM ${table} ORDER BY id`)).rows;
        for (const [first, second] of [[omitted, narrow], [narrow, omitted]]) {
            const native = await f.native();
            const root = f.root({ ...scope(native), mappings: { '["shop","items"]': first, '["other","items"]': second } });
            try {
                await assert.rejects(root.connect(), { code: 'MAPPING_INVALID', details: { reason: 'TABLE_ALIAS_CODEC_RANGE', column: 'wide' } });
            } finally { await root.close(); }
            assert.deepEqual((await native.query('SELECT 1 AS value')).rows, [{ value: 1 }]);
            assert.deepEqual(await rows(), []);
        }

        const readonlyOmitted = f.root({ ...scope(await f.native()),
            mappings: { '["shop","items"]': narrow, '["other","items"]': { ...omitted, writable: false } },
        });
        try {
            const db = await readonlyOmitted.connect();
            await db.collection('items').insertOne({ _id: 1, observed: 42 });
            assert.deepEqual(await db.db('other').collection('items').findOne({ _id: 1 }), { _id: 1 });
            assert.deepEqual(await rows(), [{ id: 1, wide: '42' }]);
            await oracle.query(`INSERT INTO ${table} (id,wide) VALUES (2,43)`);
            assert.deepEqual(await db.collection('items').findOne({ _id: 2 }), { _id: 2, observed: 43 });
        } finally { await readonlyOmitted.close(); }

        const maxSafe = Number.MAX_SAFE_INTEGER;
        await oracle.query(`ALTER TABLE ${table} ALTER COLUMN wide SET DEFAULT ${maxSafe}`);
        const safeDefault = f.root({ ...scope(await f.native()),
            mappings: { '["shop","items"]': omitted, '["other","items"]': narrow },
        });
        try {
            const db = await safeDefault.connect();
            await db.collection('items').insertOne({ _id: 3 });
            assert.deepEqual(await db.db('other').collection('items').findOne({ _id: 3 }), { _id: 3, observed: maxSafe });
            assert.deepEqual(await rows(), [{ id: 1, wide: '42' }, { id: 2, wide: '43' }, { id: 3, wide: String(maxSafe) }]);
        } finally { await safeDefault.close(); }
        await f.absent('__msq_catalog');
    });

    test(format + ' PostgreSQL table binds a standalone write profile and canonical binary output', async t => {
        const f = await fixture(t, format), table = `${f.schema}.binary_items`, db = f.endpoint.database;
        await oracle.query(`CREATE TABLE ${table} (id integer PRIMARY KEY, blob bytea NOT NULL)`);
        await oracle.query(`GRANT SELECT,INSERT ON ${table} TO ${role}`);
        await oracle.query(`ALTER ROLE ${role} IN DATABASE ${db} SET default_transaction_read_only=on`);
        await oracle.query(`ALTER ROLE ${role} IN DATABASE ${db} SET bytea_output=escape`);
        const mapping = { mode: 'table', table: 'binary_items', key: { columns: ['id'], kind: 'scalar', codecs: ['number'] } };
        try {
            const observer = await f.native();
            assert.deepEqual((await observer.query('SHOW transaction_read_only')).rows, [{ transaction_read_only: 'on' }]);
            assert.deepEqual((await observer.query('SHOW bytea_output')).rows, [{ bytea_output: 'escape' }]);
            const native = await f.native();
            const root = f.root({ source: { connection: native }, mappings: { '["shop","items"]': mapping } });
            const items = (await root.connect()).collection('items'), blob = Buffer.from([92, 0, 255]);
            assert.deepEqual(await items.insertOne({ _id: 1, blob }), { acknowledged: true, insertedId: 1 });
            assert.deepEqual(await items.findOne({ _id: 1 }), { _id: 1, blob });
            assert.deepEqual((await oracle.query(`SELECT id,blob FROM ${table}`)).rows, [{ id: 1, blob }]);
            await root.close();
            assert.deepEqual((await native.query('SHOW transaction_read_only')).rows, [{ transaction_read_only: 'on' }]);
            assert.deepEqual((await native.query('SHOW bytea_output')).rows, [{ bytea_output: 'escape' }]);
        } finally {
            await oracle.query(`ALTER ROLE ${role} IN DATABASE ${db} RESET default_transaction_read_only`);
            await oracle.query(`ALTER ROLE ${role} IN DATABASE ${db} RESET bytea_output`);
        }
    });

    test(format + ' PostgreSQL ordinary mapping refuses the native OID of a renamed managed object', async t => {
        const f = await fixture(t, format), original = f.root();
        await (await original.connect()).collection('document_items').insertOne({ _id: 'managed' });
        await original.close();
        await oracle.query(`ALTER TABLE ${f.schema}.document_items RENAME TO renamed_items`);
        const registration = await oracle.query(`SELECT physical_name,object_oid=to_regclass($1)::oid AS same_object FROM ${f.schema}.__msq_catalog`, [`${f.schema}.renamed_items`]);
        assert.deepEqual(registration.rows, [{ physical_name: 'document_items', same_object: true }]);
        const ordinary = f.root({ mappings: { '["shop","rows"]': { mode: 'table', table: 'renamed_items',
            key: { columns: ['row_key'], kind: 'scalar', codecs: ['bigint'] } } } });
        await assert.rejects(ordinary.connect(), error => error.code === 'MAPPING_INVALID' && /managed document directory/.test(error.message));
        assert.equal((await oracle.query(`SELECT count(*)::int AS n FROM ${f.schema}.renamed_items`)).rows[0].n, 1);
    });

    test(format + ' PostgreSQL table admission verifies the database encoding', async t => {
        const f = await fixture(t, format), database = 'b02_ascii_' + randomUUID().replaceAll('-', '');
        await oracle.query(`CREATE DATABASE ${database} TEMPLATE template0 ENCODING 'SQL_ASCII' LC_COLLATE 'C' LC_CTYPE 'C'`);
        const address = new URL(url);
        address.pathname = '/' + database;
        const admin = new pg.Client({ connectionString: address.href, ssl: false });
        admin.on('error', () => {});
        const endpoint = { ...f.endpoint, database };
        const root = f.root({ schema: 'public', source: { endpoint }, mappings: { '["shop","rows"]': {
            mode: 'table', table: 'encoded_items', key: { columns: ['id'], kind: 'scalar', codecs: ['number'] },
        } } });
        try {
            await admin.connect();
            assert.deepEqual((await admin.query('SHOW server_encoding')).rows, [{ server_encoding: 'SQL_ASCII' }]);
            await require('./fixture-guard.cjs').prepareGuardRole(admin,role);
            await admin.query(`CREATE TABLE public.encoded_items (id integer PRIMARY KEY, label text)`);
            await admin.query(`GRANT SELECT,INSERT ON public.encoded_items TO ${role}`);
            await assert.rejects(root.connect(), error => error.code === 'MAPPING_INVALID' && error.details.reason === 'TABLE_ENCODING_UNQUALIFIED');
            assert.deepEqual((await admin.query('SELECT * FROM public.encoded_items')).rows, []);
        } finally {
            await root.close();
            await admin.end();
            await oracle.query(`DROP DATABASE ${database}`);
        }
        assert.deepEqual((await oracle.query('SELECT datname FROM pg_catalog.pg_database WHERE datname=$1', [database])).rows, []);
    });

    for (const caseId of ['public.document-roundtrip', 'public.transaction-abort', 'public.transaction-commit', 'public.with-transaction', 'public.transaction-opaque']) {
        test(format + ' default PostgreSQL entry: ' + caseId, async t => {
            const f = await fixture(t, format);
            const native = await f.native();
            await assert.rejects(native.query('SELECT * FROM pg_control_system()'), { code: '42501' });
            const result = await runPublicBusiness({ Constructor: f.api, config: f.options(), caseId });
            assert.equal(result.namespace.db, 'shop');
            if (result.visibility === 'present') {
                const rows = (await oracle.query('SELECT canonical_key,document_payload FROM ' + f.schema + '.w10_public_items')).rows;
                assert.equal(rows.length, 1);
                assert.deepEqual(rows[0].canonical_key, Buffer.from('msq1:' + Buffer.from(JSON.stringify(result.documentId)).toString('base64url')));
                assert.deepEqual(JSON.parse(rows[0].document_payload.toString('utf8')), result.document);
            } else await f.absent('w10_public_items');
        });
    }

    test(format + ' lazy catalog and first document DDL roll back with the real transaction', async t => {
        const f = await fixture(t, format), root = f.root();
        const access = await root.connect(), items = access.collection('items');
        assert.equal(await items.findOne({ _id: 'none' }), null);
        await f.absent('__msq_catalog');
        const tx = await root.startSession();
        try {
            await tx.start(); await items.insertOne({ _id: 'abort' }, { session: tx.session });
            assert.equal((await items.findOne({ _id: 'abort' }, { session: tx.session }))._id, 'abort');
            await tx.abort(); await f.absent('items'); await f.absent('__msq_catalog');
        } finally { await tx.end(); }
        await items.insertOne({ _id: 'retry' });
        assert.deepEqual((await oracle.query('SELECT row_key::text AS k FROM ' + f.schema + '.items')).rows, [{ k: '1' }]);
    });

    test(format + ' identical endpoint configs retain independent session scopes', async t => {
        const f = await fixture(t, format), root = f.root({ databases: { other: { source: { endpoint: f.endpoint }, schema: f.schema } } });
        const access = await root.connect(), tx = await root.startSession();
        try {
            await tx.start(); await access.collection('items').insertOne({ _id: 'pending' }, { session: tx.session });
            await assert.rejects(access.db('other').collection('items').insertOne({ _id: 'wrong' }, { session: tx.session }), { code: 'TRANSACTION_SCOPE_MISMATCH' });
            await tx.abort(); await f.absent('items');
        } finally { await tx.end(); }
    });

    test(format + ' exact native Client aliases share a transaction and borrowed close returns the handle', async t => {
        const f = await fixture(t, format), native = await f.native(); let ended = 0;
        native.on('end', () => ended++);
        const root = f.root({ source: { connection: native }, databases: { other: { source: { connection: native }, schema: f.schema } } });
        const access = await root.connect(), tx = await root.startSession();
        try {
            await tx.start(); await access.collection('items').insertOne({ _id: 'alias' }, { session: tx.session });
            assert.equal((await access.db('other').collection('items').findOne({ _id: 'alias' }, { session: tx.session }))._id, 'alias');
            await tx.commit();
        } finally { await tx.end(); }
        await root.close(); assert.equal(ended, 0);
        assert.equal((await native.query('SELECT 31::int AS n')).rows[0].n, 31);
    });

    for (const first of ['owned', 'borrowed']) test(format + ' native alias ownership conflict rejects before handoff: ' + first, async t => {
        const f = await fixture(t, format), native = await f.native(); let ended = 0;
        native.on('end', () => ended++);
        const root = f.root({ source: { connection: native, ownership: first }, databases: { other: {
            source: { connection: native, ownership: first === 'owned' ? 'borrowed' : 'owned' }, schema: f.schema,
        } } });
        await assert.rejects(root.connect(), { code: 'INVALID_CONFIG' });
        await root.close(); assert.equal(ended, 0);
        assert.equal((await native.query('SELECT 41::int AS n')).rows[0].n, 41);
        await f.absent('__msq_catalog');
    });

    test(format + ' accepted owned Client closes exactly once', async t => {
        const f = await fixture(t, format), native = await f.native(); let ended = 0;
        native.on('end', () => ended++);
        const root = f.root({ source: { connection: native, ownership: 'owned' } });
        const access = await root.connect(); await access.collection('items').insertOne({ _id: 'owned' });
        await root.close(); await root.close(); assert.equal(ended, 1);
    });

    test(format + ' later mapping rejection transfers neither of two owned native Clients', async t => {
        const f = await fixture(t, format), first = await f.native(), second = await f.native(); let ended = 0;
        first.on('end', () => ended++); second.on('end', () => ended++);
        await oracle.query('CREATE TABLE ' + f.schema + '.foreign_table(id int)');
        const root = f.root({ source: { connection: first, ownership: 'owned' }, databases: {
            other: { source: { connection: second, ownership: 'owned' }, schema: f.schema },
        }, mappings: { '["other","invalid"]': { mode: 'document', table: 'foreign_table' } } });
        await assert.rejects(root.connect(), { code: 'MAPPING_INVALID' });
        await root.close(); assert.equal(ended, 0);
        for (const native of [first, second]) assert.equal((await native.query('SELECT 71::int AS n')).rows[0].n, 71);
        await f.absent('__msq_catalog');
    });

    test(format + ' failed owned mapping admission returns the original native Client without end', async t => {
        const f = await fixture(t, format), native = await f.native(); let ended = 0;
        native.on('end', () => ended++);
        await oracle.query('CREATE TABLE ' + f.schema + '.foreign_table(id int)');
        const root = f.root({ source: { connection: native, ownership: 'owned' }, mappings: {
            '["shop","mapped"]': { mode: 'document', table: 'foreign_table' },
        } });
        await assert.rejects(root.connect(), { code: 'MAPPING_INVALID' });
        await root.close(); assert.equal(ended, 0);
        assert.equal((await native.query('SELECT 51::int AS n')).rows[0].n, 51);
        await f.absent('__msq_scope_source');
    });

    test(format + ' same-source strict alias blocks writes before any catalog DDL', async t => {
        const f = await fixture(t, format), native = await f.native();
        const root = f.root({ source: { connection: native }, databases: { other: { source: { connection: native }, schema: f.schema } }, mappings: {
            '["shop","items"]': { mode: 'document', table: 'shared_items' },
            '["other","strict"]': { mode: 'document', table: 'shared_items' },
        } }, { writePathPolicy: { namespaces: { 'other.strict': 'model-only' } } });
        const access = await root.connect();
        await assert.rejects(access.collection('items').insertOne({ _id: 'denied' }), { code: 'INVALID_OPERATION' });
        await f.absent('shared_items'); await f.absent('__msq_catalog');
    });

    test(format + ' prior runtime aliases do not import private write policies into the current runtime', async t => {
        const f = await fixture(t, format);
        const prior = f.root({ mappings: { '["old","oldItems"]': { mode: 'document', table: 'shared_items' } } }, { database: 'old' });
        const priorAccess = await prior.connect(); await priorAccess.collection('oldItems').insertOne({ _id: 'prior' }); await prior.close();
        const current = f.root({ mappings: { '["new","public"]': { mode: 'document', table: 'shared_items' } } }, {
            database: 'new', writePathPolicy: { default: 'model-only', namespaces: { 'new.public': 'allow-both' } },
        });
        const access = await current.connect(); await access.collection('public').insertOne({ _id: 'current' });
        assert.equal((await access.collection('public').findOne({ _id: 'current' }))._id, 'current');
        assert.equal((await oracle.query('SELECT count(*)::int AS n FROM ' + f.schema + '.shared_items')).rows[0].n, 2);
    });

    test(format + ' transaction admission errors retain validate context without invoking callbacks', async t => {
        const f = await fixture(t, format), root = f.root(); await root.connect();
        const check = code => error => {
            assert.equal(error.code, code); assert.equal(error.context.backend, 'postgresql');
            assert.equal(error.context.phase, 'validate'); assert.equal(error.context.outcome, 'not-started');
            assert.equal(typeof error.context.operationId, 'string'); return true;
        };
        await assert.rejects(root.startSession({ readConcern: { level: 'majority' } }), check('INVALID_ARGUMENT'));
        await assert.rejects(root.startSession({ pool: 'unknown' }), check('POOL_NOT_FOUND'));
        await assert.rejects(root.startSession({ database: 'unknown' }), check('INVALID_DATABASE_NAME'));
        await assert.rejects(root.withTransaction(null), check('INVALID_ARGUMENT'));
        let invoked = false;
        await assert.rejects(root.withTransaction(async () => { invoked = true; }, { timeout: -1 }), check('INVALID_ARGUMENT'));
        assert.equal(invoked, false); await f.absent('__msq_catalog');
    });

    test(format + ' public transaction defaults override role RR and readonly defaults', async t => {
        const f = await fixture(t, format);
        const seed = f.root(), seedAccess = await seed.connect();
        await seedAccess.collection('items').insertOne({ _id: 'visible', value: 'before' });
        await seed.close();
        let root, tx;
        let primary, failed = false;
        const failures = [];
        try {
            await oracle.query("ALTER ROLE " + role + " SET default_transaction_isolation TO 'repeatable read'");
            await oracle.query('ALTER ROLE ' + role + ' SET default_transaction_read_only TO on');
            const native = await f.native();
            assert.deepEqual((await native.query("SELECT current_setting('transaction_isolation') AS isolation,current_setting('transaction_read_only') AS readonly")).rows,
                [{ isolation: 'repeatable read', readonly: 'on' }]);
            root = f.root();
            const access = await root.connect();
            tx = await root.startSession({ timeout: 2147483648 });
            await tx.start();
            assert.equal((await access.collection('items').findOne({ _id: 'visible' }, { session: tx.session })).value, 'before');
            await oracle.query('UPDATE ' + f.schema + '.items SET document_payload=convert_to($1,\'UTF8\')',
                [JSON.stringify({ _id: 'visible', value: 'after' })]);
            assert.equal((await access.collection('items').findOne({ _id: 'visible' }, { session: tx.session })).value, 'after',
                'READ COMMITTED must see a native commit after the first transaction read');
            await access.collection('items').insertOne({ _id: 'explicit-write' }, { session: tx.session });
            assert.equal((await access.collection('items').findOne({ _id: 'explicit-write' }, { session: tx.session }))._id, 'explicit-write');
            await tx.abort();
            assert.equal(Number((await oracle.query('SELECT count(*) AS n FROM ' + f.schema + '.items')).rows[0].n), 1);
        } catch (error) {
            primary = error;
            failed = true;
        } finally {
            for (const action of [() => tx?.end(), () => root?.close(),
                () => oracle.query('ALTER ROLE ' + role + ' RESET default_transaction_isolation'),
                () => oracle.query('ALTER ROLE ' + role + ' RESET default_transaction_read_only')]) {
                try { await action(); } catch (error) { failures.push(error); }
            }
        }
        if (failures.length) throw new AggregateError(failed ? [primary, ...failures] : failures, 'Role default restoration failed');
        if (failed) throw primary;
    });

    for (const [sourceReadonly, transactionReadonly] of [[false, true], [true, true], [true, false]]) test(format + ' readonly precedence: source=' + sourceReadonly + ', transaction=' + transactionReadonly, async t => {
        const f = await fixture(t, format), root = f.root({ readonly: sourceReadonly }), access = await root.connect();
        const tx = await root.startSession({ readOnly: transactionReadonly, isolationLevel: 'serializable' });
        try {
            await tx.start();
            await assert.rejects(access.collection('items').insertOne({ _id: 'denied' }, { session: tx.session }), error => {
                assert.equal(error.code, 'INVALID_OPERATION');
                assert.equal(error.details.reason, sourceReadonly ? 'READ_ONLY_SOURCE' : 'READ_ONLY_TRANSACTION');
                assert.equal(error.context.phase, 'validate'); assert.equal(error.context.outcome, 'not-started'); return true;
            });
            assert.equal(tx.state, 'active');
            assert.equal(await access.collection('items').findOne({ _id: 'denied' }, { session: tx.session }), null);
            await tx.commit(); await f.absent('items'); await f.absent('__msq_catalog');
        } finally { await tx.end(); }
    });

    test(format + ' repeatable read retains the first snapshot across a native commit', async t => {
        const f = await fixture(t, format), root = f.root(), access = await root.connect(), items = access.collection('items');
        await items.insertOne({ _id: 'visible', value: 'before' });
        const tx = await root.startSession({ isolationLevel: 'repeatable-read' });
        try {
            await tx.start(); assert.equal((await items.findOne({ _id: 'visible' }, { session: tx.session })).value, 'before');
            await oracle.query('UPDATE ' + f.schema + '.items SET document_payload=convert_to($1,\'UTF8\')', [JSON.stringify({ _id: 'visible', value: 'after' })]);
            assert.equal((await items.findOne({ _id: 'visible' }, { session: tx.session })).value, 'before');
            await tx.abort();
        } finally { await tx.end(); }
        assert.equal((await items.findOne({ _id: 'visible' })).value, 'after');
    });

    test(format + ' confirmed serializable conflict retries the whole public callback once', async t => {
        const f = await fixture(t, format), root = f.root(), access = await root.connect(), items = access.collection('items'), native = await f.native();
        await items.insertOne({ _id: 'visible', value: 0 }); let calls = 0;
        const marker = {};
        const result = await root.withTransaction(async tx => {
            calls++;
            if (calls === 1) {
                await native.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
                await native.query('SELECT count(*) FROM ' + f.schema + '.items');
                assert.equal((await items.findOne({ _id: 'visible' }, { session: tx.session })).value, 0);
                await native.query('UPDATE ' + f.schema + '.items SET document_payload=convert_to($1,\'UTF8\')', [JSON.stringify({ _id: 'visible', value: 1 })]);
                await native.query('COMMIT');
            } else assert.equal((await items.findOne({ _id: 'visible' }, { session: tx.session })).value, 1);
            await items.insertOne({ _id: 'committed' }, { session: tx.session }); return marker;
        }, { isolationLevel: 'serializable', maxRetries: 1, retryDelay: 0, enableRetry: true });
        assert.strictEqual(result, marker); assert.equal(calls, 2);
        assert.equal((await oracle.query('SELECT count(*)::int AS n FROM ' + f.schema + '.items')).rows[0].n, 2);
    });

    test(format + ' commit-time serializable conflict confirms rollback before callback retry', async t => {
        const f = await fixture(t, format), root = f.root(), access = await root.connect(), items = access.collection('items'), native = await f.native();
        const readItems = access.collection('read_items');
        await items.insertOne({ _id: 'seed' }); await readItems.insertOne({ _id: 'visible', value: 0 }); let calls = 0, firstCallbackCompleted = false;
        const result = await root.withTransaction(async tx => {
            calls++;
            if (calls === 1) {
                await native.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
                await native.query('SAVEPOINT read_probe');
                await native.query('SELECT count(*) FROM ' + f.schema + '.items');
                await native.query('ROLLBACK TO SAVEPOINT read_probe');
                const locks = (await native.query('SELECT mode FROM pg_locks WHERE pid=pg_backend_pid() AND relation=to_regclass($1)', [f.schema + '.items'])).rows.map(row => row.mode);
                assert(locks.includes('SIReadLock'), 'The native transaction must retain a real SSI predicate dependency');
                assert.equal(locks.includes('AccessShareLock'), false, 'Release the ordinary relation lock before SDK exclusive document protection');
                assert.equal((await readItems.findOne({ _id: 'visible' }, { session: tx.session })).value, 0);
                await native.query('UPDATE ' + f.schema + '.read_items SET document_payload=convert_to($1,\'UTF8\')', [JSON.stringify({ _id: 'visible', value: 1 })]);
            }
            await items.insertOne({ _id: 'committed' }, { session: tx.session });
            if (calls === 1) { await native.query('COMMIT'); firstCallbackCompleted = true; }
            else assert.equal(firstCallbackCompleted, true, 'The original callback completed before the SDK COMMIT conflict');
            return 'committed';
        }, { isolationLevel: 'serializable', maxRetries: 1, retryDelay: 0, enableRetry: true });
        assert.equal(result, 'committed'); assert.equal(calls, 2); assert.equal(firstCallbackCompleted, true);
        assert.equal((await oracle.query('SELECT count(*)::int AS n FROM ' + f.schema + '.items')).rows[0].n, 2);
    });

    test(format + ' callback failures preserve their identity and real rollback', async t => {
        const f = await fixture(t, format), root = f.root(), access = await root.connect();
        const sentinel = Object.assign(new Error('application callback failed'), { code: 'WRITE_CONFLICT' }); let calls = 0;
        await assert.rejects(root.withTransaction(async tx => {
            calls++;
            await access.collection('items').insertOne({ _id: 'rollback' }, { session: tx.session });
            throw sentinel;
        }), error => error === sentinel);
        assert.equal(calls, 1, 'A user error code cannot fabricate native retry authority');
        await f.absent('items'); await f.absent('__msq_catalog');
    });

    test(format + ' public inputs snapshot before queueing and closed accessors reject', async t => {
        const f = await fixture(t, format), root = f.root(), access = await root.connect(), items = access.collection('items');
        const tx = await root.startSession(); await tx.start();
        const document = { _id: 'before', nested: { value: 'before' } }, pending = items.insertOne(document);
        document._id = 'after'; document.nested.value = 'after';
        await tx.abort(); await tx.end(); await pending;
        assert.equal((await items.findOne({ _id: 'before' })).nested.value, 'before');
        assert.equal(await items.findOne({ _id: 'after' }), null);
        await root.close(); assert.throws(() => items.findOne({}), { code: 'CONNECTION_CLOSED' });
    });

    test(format+' empty connect and session allocation do not install or require a metadata module',async t=>{
        const f=await fixture(t,format),unqualified='plain_'+randomUUID().replaceAll('-','');
        await oracle.query('CREATE ROLE '+unqualified+' LOGIN');
        t.after(async()=>{await oracle.query('DROP OWNED BY '+unqualified);await oracle.query('DROP ROLE '+unqualified);});
        await oracle.query('GRANT USAGE,CREATE ON SCHEMA '+f.schema+' TO '+unqualified);
        const root=f.root({source:{endpoint:{...f.endpoint,user:unqualified}}}),db=await root.connect();
        await assert.rejects(db.collection('items').findOne({}),error=>error.code==='EXTENSION_UNAVAILABLE'&&error.details.reason==='PG_METADATA_GUARD_REQUIRED'&&error.context.phase==='validate'&&error.context.outcome==='not-started');
        await f.absent('__msq_scope_source');await f.absent('__msq_catalog');
        const tx=await root.startSession();await tx.start();await tx.commit();await tx.end();
    });

    for(const stop of ['sdk-signal','sdk-deadline','external-cancel'])test(format+' guard lock wait '+stop+' preserves cancellation attribution and session recovery',async t=>{
        const f=await fixture(t,format),native=await f.native(),root=f.root({source:{connection:native,ownership:'borrowed'}}),db=await root.connect();
        const items=db.collection('items'),prior=db.collection('prior');await items.insertOne({_id:'kept',value:1});
        const tx=await root.startSession({isolationLevel:'repeatable-read',timeout:15000});await tx.start();
        let pending,locked=false,committed=false;
        try{
            await prior.insertOne({_id:'previous',value:7},{session:tx.session});
            await oracle.query('BEGIN');await oracle.query('LOCK TABLE '+f.schema+'.items IN ACCESS EXCLUSIVE MODE');locked=true;
            const controller=new globalThis.AbortController();
            pending=items.findOne({_id:'kept'},{session:tx.session,signal:controller.signal,maxTimeMS:stop==='sdk-deadline'?1000:5000}).then(value=>({value}),error=>({error}));
            let waiting=false;
            for(let attempt=0;attempt<100;attempt++){
                waiting=(await oracle.query("SELECT EXISTS(SELECT 1 FROM pg_catalog.pg_locks l JOIN pg_catalog.pg_stat_activity a ON a.pid=l.pid WHERE l.pid=$1 AND l.relation=$2::regclass AND NOT l.granted AND a.query LIKE '%WITH request AS MATERIALIZED%' AND a.query LIKE '%monsqlize_guard.reply%') AS waiting",[native.processID,f.schema+'.items'])).rows[0].waiting;
                if(waiting)break;await new Promise(resolve=>setTimeout(resolve,20));
            }
            assert.equal(waiting,true,'The actual guard must be waiting for the protected target lock');
            if(stop==='sdk-signal')controller.abort();
            if(stop==='external-cancel')assert.equal((await oracle.query('SELECT pg_catalog.pg_cancel_backend($1) AS cancelled',[native.processID])).rows[0].cancelled,true);
            const {error}=await pending;
            assert.equal(error?.code,stop==='sdk-signal'?'OPERATION_CANCELLED':stop==='sdk-deadline'?'QUERY_TIMEOUT':'DATABASE_ERROR');
            assert.equal(error.context.nativeCode,'57014');assert.equal(error.context.phase,'execute');assert.equal(error.context.outcome,'rolled-back');
            await oracle.query('ROLLBACK');locked=false;
            assert.equal((await items.findOne({_id:'kept'},{session:tx.session})).value,1);
            await tx.commit();committed=true;assert.equal((await prior.findOne({_id:'previous'})).value,7);
        }finally{
            if(locked)await oracle.query('ROLLBACK');
            if(pending)await pending;
            if(!committed)await tx.abort();await tx.end();
        }
    });
    test(format + ' PostgreSQL queued session writes settle while the predecessor waits on a real lock', async t => {
        const f = await fixture(t, format), native = await f.native();
        const root = f.root({ source: { connection: native, ownership: 'borrowed' } });
        const items = (await root.connect()).collection('items');
        await items.insertOne({ _id: 'kept', value: 1 });
        const tx = await root.startSession({ timeout: 10000 });
        await tx.start();
        let first, observed, locked = false, committed = false;
        try {
            await oracle.query('BEGIN');
            locked = true;
            await oracle.query('LOCK TABLE ' + f.schema + '.items IN ACCESS EXCLUSIVE MODE');
            first = items.findOne({ _id: 'kept' }, { session: tx.session, maxTimeMS: 5000 });
            observed = first.catch(() => {});
            let waiting = false;
            for (let attempt = 0; attempt < 100 && !waiting; attempt++) {
                waiting = (await oracle.query(`SELECT EXISTS(SELECT 1 FROM pg_catalog.pg_locks
                    WHERE pid=$1 AND relation=$2::regclass AND NOT granted) AS waiting`, [native.processID, f.schema + '.items'])).rows[0].waiting;
                if (!waiting) await new Promise(resolve => setTimeout(resolve, 20));
            }
            assert.equal(waiting, true, 'The fixture guard must be waiting on the native table lock');
            const check = (work, code) => assert.rejects(work, error => error.code === code && error.context?.backend === 'postgresql'
                && error.context.phase === 'queue' && error.context.outcome === 'not-started' && error.context.transactionId === tx.session.id);
            const controller = new globalThis.AbortController();
            const cancelled = check(items.insertOne({ _id: 'cancelled' }, { session: tx.session, signal: controller.signal }), 'OPERATION_CANCELLED');
            const expired = check(items.insertOne({ _id: 'expired' }, { session: tx.session, maxTimeMS: 50 }), 'QUERY_TIMEOUT');
            controller.abort();
            await Promise.race([Promise.all([cancelled, expired]), new Promise((_, reject) =>
                setTimeout(() => reject(new Error('Queued writes waited for the blocked native read')), 700))]);
            await oracle.query('ROLLBACK');
            locked = false;
            assert.deepEqual(await first, { _id: 'kept', value: 1 });
            await items.insertOne({ _id: 'after', value: 4 }, { session: tx.session });
            await tx.commit();
            committed = true;
            assert.deepEqual((await oracle.query(`SELECT encode(document_payload,'escape') AS doc FROM ${f.schema}.items ORDER BY row_key`))
                .rows.map(row => JSON.parse(row.doc)), [{ _id: 'kept', value: 1 }, { _id: 'after', value: 4 }]);
        } finally {
            try { if (locked) await oracle.query('ROLLBACK'); }
            finally { await observed; try { if (!committed) await tx.abort(); } finally { await tx.end(); } }
        }
    });
    test(format+' catalog generation committed during guard wait invalidates the old runtime before business dispatch',async t=>{
        const f=await fixture(t,format),native=await f.native(),root=f.root({source:{connection:native,ownership:'borrowed'}}),db=await root.connect();
        const items=db.collection('items');await items.insertOne({_id:'kept',value:3});await items.findOne({_id:'kept'});
        const tx=await root.startSession({isolationLevel:'repeatable-read',timeout:15000});await tx.start();
        const table=f.schema+'."__msq_scope_source"';let locked=false,pending;
        try{
            await oracle.query('BEGIN');locked=true;await oracle.query('UPDATE '+table+' SET source_generation=$1',[randomUUID()]);
            pending=items.findOne({_id:'kept'},{session:tx.session}).then(value=>({value}),error=>({error}));
            let waiting=false;
            for(let attempt=0;attempt<100;attempt++){
                waiting=(await oracle.query("SELECT EXISTS(SELECT 1 FROM pg_catalog.pg_locks l JOIN pg_catalog.pg_stat_activity a ON a.pid=l.pid WHERE l.pid=$1 AND l.relation=$2::regclass AND NOT l.granted AND a.query LIKE '%monsqlize_guard.reply%') AS waiting",[native.processID,table])).rows[0].waiting;
                if(waiting)break;await new Promise(resolve=>setTimeout(resolve,20));
            }
            assert.equal(waiting,true);await oracle.query('COMMIT');locked=false;
            const {error}=await pending;assert.equal(error?.code,'MAPPING_STALE');assert.equal(error.context.phase,'validate');assert.equal(error.context.outcome,'not-started');
            await tx.abort();await tx.end();
            const fresh=f.root(),access=await fresh.connect();assert.equal((await access.collection('items').findOne({_id:'kept'})).value,3);
        }finally{if(locked)await oracle.query('ROLLBACK');if(pending)await pending;}
    });
    test(format+' first managed DDL refuses an enabled callback before the same-role side effect',async t=>{
        const f=await fixture(t,format),event='sdk_event_'+randomUUID().replaceAll('-',''),sequence=f.schema+'.counter';
        await oracle.query('CREATE SEQUENCE '+sequence);await oracle.query('GRANT USAGE ON SEQUENCE '+sequence+' TO '+role);
        await oracle.query('CREATE FUNCTION '+f.schema+'.audit_ddl() RETURNS event_trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_catalog.nextval(\''+sequence+'\'::regclass); END $$');
        await oracle.query('CREATE EVENT TRIGGER '+event+' ON ddl_command_start EXECUTE FUNCTION '+f.schema+'.audit_ddl()');
        try{
            await oracle.query('SET ROLE '+role);await oracle.query('BEGIN');
            try{await oracle.query('CREATE TABLE '+f.schema+'.positive(value int)');}finally{await oracle.query('ROLLBACK');await oracle.query('RESET ROLE');}
            assert.equal((await oracle.query('SELECT is_called FROM '+sequence)).rows[0].is_called,true);
            await oracle.query('ALTER SEQUENCE '+sequence+' RESTART WITH 1');assert.equal((await oracle.query('SELECT is_called FROM '+sequence)).rows[0].is_called,false);
            const root=f.root(),db=await root.connect();
            await assert.rejects(db.collection('items').insertOne({_id:'blocked'}),error=>error.code==='SQL_POLICY_UNRESOLVED'&&error.context.phase==='validate'&&error.context.outcome==='not-started');
            assert.equal((await oracle.query('SELECT is_called FROM '+sequence)).rows[0].is_called,false);
            await f.absent('__msq_scope_source');await f.absent('__msq_catalog');await f.absent('items');
        }finally{await oracle.query('DROP EVENT TRIGGER '+event);}
    });
}
