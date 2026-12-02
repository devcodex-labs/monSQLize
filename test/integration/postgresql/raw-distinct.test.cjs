'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { randomUUID } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { resolve, join } = require('node:path');
const { pathToFileURL } = require('node:url');
const { Client } = require('pg');
const { prepareGuardRole } = require('./fixture-guard.cjs');

const artifacts = process.env.MONSQLIZE_TEST_PG_ARTIFACTS;
assert.ok(artifacts, 'A real PostgreSQL fixture must supply its artifact directory');

function fixture(suffix) {
    const env = name => {
        const key = 'MONSQLIZE_TEST_PG_' + name + suffix;
        assert.ok(process.env[key], key + ' is required');
        return process.env[key];
    };
    const address = new URL(env('URL'));
    const endpoint = user => ({ host: address.hostname, port: Number(address.port), database: address.pathname.slice(1), user, tls: { mode: 'disable' } });
    return { endpoint, data: env('DATA'), executable: env('EXECUTABLE'), nonce: env('NONCE'), admin: new Client({ connectionString: address.href, ssl: false }) };
}

for (const format of ['cjs', 'esm']) test(`${format} raw uses the verified identity of same-named physical databases`, async t => {
    const first = fixture('');
    const second = fixture('_PEER');
    const deployments = [first, second];
    const token = randomUUID().replaceAll('-', '');
    const schema = 'raw_' + token;
    const role = 'raw_role_' + token;
    const Root = format === 'cjs' ? require('../../../dist/cjs/index.cjs') : (await import(pathToFileURL(resolve('dist/esm/index.mjs')).href)).default;
    const api = format === 'cjs' ? require('../../../dist/cjs/administration.cjs') : await import(pathToFileURL(resolve('dist/esm/administration.mjs')).href);
    const peerAlias = 'archive:app';
    const options = {
        type: 'postgresql', database: 'app',
        writePathPolicy: { namespaces: { [`${peerAlias}.items`]: { raw: 'block' } } },
        config: {
            schema, source: { endpoint: first.endpoint(role) }, maxConnections: 2, connectTimeoutMS: 30000,
            databases: { [peerAlias]: { schema, source: { endpoint: second.endpoint(role) } } },
        },
    };
    const root = new Root(options);
    let faultHost;
    t.after(async () => {
        const errors = [];
        try { await root.close(); } catch (error) { errors.push(error); }
        try { await faultHost?.close(); } catch (error) { errors.push(error); }
        for (const deployment of deployments) {
            try {
                if (deployment.schemaCreated) await deployment.admin.query('DROP SCHEMA ' + schema + ' CASCADE');
                if (deployment.roleCreated) {
                    await deployment.admin.query('DROP OWNED BY ' + role);
                    await deployment.admin.query('DROP ROLE ' + role);
                }
            } catch (error) { errors.push(error); }
            try { await deployment.admin.end(); } catch (error) { errors.push(error); }
        }
        if (errors.length) throw new AggregateError(errors, 'Raw fixture cleanup failed');
    });

    const installations = [];
    for (const [index, deployment] of deployments.entries()) {
        const admin = deployment.admin;
        admin.on('error', () => {});
        await admin.connect();
        const identity = (await admin.query("SELECT current_database() AS database, current_user AS role, current_setting('monsqlize.b02_nonce') AS nonce, (SELECT system_identifier::text FROM pg_catalog.pg_control_system()) AS system")).rows[0];
        assert.equal(identity.nonce, deployment.nonce);
        deployment.identity = identity;
        await admin.query('CREATE ROLE ' + role + ' LOGIN');
        deployment.roleCreated = true;
        await admin.query('CREATE SCHEMA ' + schema);
        deployment.schemaCreated = true;
        await prepareGuardRole(admin, identity.role);
        await prepareGuardRole(admin, role);
        const manifestPath = join(artifacts, `raw-distinct-${format}-${index}.json`);
        await api.installLocalPostgreSQL({
            endpoint: deployment.endpoint(identity.role), schema, businessRole: role,
            approvedDataDirectory: deployment.data, approvedExecutable: deployment.executable,
            manifestPath, grantInstalledAuthorization: true, connectTimeoutMS: 30000,
        });
        installations.push({ type: 'postgresql', manifestPath, scopes: [{ pool: null, database: index === 0 ? 'app' : peerAlias }] });
    }
    assert.equal(first.identity.database, second.identity.database);
    assert.notEqual(first.identity.system, second.identity.system);
    assert.notEqual(first.nonce, second.nonce);
    await api.bootstrapLocalInstallations(root, { installations, timeoutMS: 30000 });
    await root.connect();

    for (const deployment of deployments) {
        const admitted = await deployment.admin.query('SELECT pid, state FROM pg_catalog.pg_stat_activity WHERE usename=$1 ORDER BY pid', [role]);
        assert.equal(admitted.rowCount, 2, 'Each physical database must get its own connection allowance');
        assert.ok(admitted.rows.every(row => row.state === 'idle'));
    }
    const raw = root.db('app').raw();
    assert.strictEqual(root.use('app').collection('items').raw(), raw);
    const selected = (await raw.query("SELECT current_database() AS database, current_schema() AS schema, current_setting('monsqlize.b02_nonce') AS nonce")).rows[0];
    assert.deepEqual(selected, { database: first.identity.database, schema, nonce: first.nonce });
    const blocked = error => error.code === 'INVALID_OPERATION' && error.details[0].reason === 'WRITE_PATH_POLICY';
    assert.throws(() => root.db(peerAlias).raw(), blocked);
    // The same policy key can name a known literal collection in this database.
    const literal = root.db('app').collection(`${peerAlias}.items`);
    await literal.insertOne({ _id: 'policy-name' });
    assert.throws(() => literal.raw(), blocked);
    assert.throws(() => root.db('app').raw(), blocked);
    await root.close();
    for (const deployment of deployments) {
        const admitted = await deployment.admin.query('SELECT pid FROM pg_catalog.pg_stat_activity WHERE usename=$1', [role]);
        assert.equal(admitted.rowCount, 0);
    }
    await root.connect();
    assert.throws(() => root.db('app').raw(), blocked);
    assert.deepEqual(await root.db('app').collection(`${peerAlias}.items`).findOne({ _id: 'policy-name' }), { _id: 'policy-name' });
    await root.close();

    const { PostgreSQLPublicRootHost } = require('../../../.generated/test-dist/src/entry/runtime-postgresql-public.js');
    const { PostgreSQLInstallationRegistry } = require('../../../.generated/test-dist/src/adapters/postgresql/installation-registry.js');
    const { reopenLocalInstallationRecord } = require('../../../.generated/test-dist/src/adapters/postgresql/catalog.js');
    const { reserveClient } = require('../../../.generated/test-dist/src/adapters/postgresql/driver-gate.js');
    const approvals = new PostgreSQLInstallationRegistry();
    for (const { manifestPath, scopes: [scope] } of installations) {
        approvals.register(scope, reopenLocalInstallationRecord(JSON.parse(readFileSync(manifestPath, 'utf8'))));
    }
    let sessionsOpened = 0;
    let disconnected = false;
    faultHost = new PostgreSQLPublicRootHost(options, randomUUID(), 1, approvals, { owner: {
        gateFactory(driver, client) {
            const gate = reserveClient(driver, client);
            if (++sessionsOpened !== 1) return gate;
            let sawPolicyScan = false;
            return Object.freeze({ ...gate, async query(text, bindings, control) {
                const result = await gate.query(text, bindings, control);
                if (text.includes('monsqlize_guard.reply') && JSON.parse(bindings[0]).opcode === 'registry-alias-page') sawPolicyScan = true;
                if (sawPolicyScan && text === 'COMMIT') {
                    assert.equal(result.command, 'COMMIT');
                    assert.equal(gate.status(), 'I');
                    const stopped = await first.admin.query('SELECT pg_catalog.pg_terminate_backend($1,3000) AS stopped', [client.processID]);
                    assert.equal(stopped.rows[0].stopped, true);
                    for (let calls = 0; calls < 100 && gate.status() !== null; calls++) await new Promise(ready => setTimeout(ready, 10));
                    assert.equal(gate.status(), null);
                    disconnected = true;
                }
                return result;
            } });
        },
    } });
    await assert.rejects(faultHost.connect(), error => error.code === 'DATABASE_ERROR'
        && error.context.phase === 'post' && error.context.outcome === 'committed');
    assert.equal(disconnected, true);
    await faultHost.close();
    for (const deployment of deployments) {
        const held = await deployment.admin.query('SELECT pid FROM pg_catalog.pg_stat_activity WHERE usename=$1', [role]);
        assert.equal(held.rowCount, 0);
    }
});
