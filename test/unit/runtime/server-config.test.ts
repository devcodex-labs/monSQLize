import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { normalizePostgreSQLConfig } from '../../../src/adapters/postgresql/config';
import { normalizeMySQLConfig } from '../../../src/adapters/mysql/config';

test('PostgreSQL separates native whitespace names from logical aliases',()=>{
    const endpoint={host:'localhost',database:'   ',user:' ',tls:{mode:'disable' as const}};
    const config=normalizePostgreSQLConfig({source:{endpoint},schema:'  ',databases:{other:{source:{endpoint},schema:'    '}}},'app');
    assert.ok(config.source.endpoint);assert.equal(config.source.endpoint.database,'   ');assert.equal(config.source.endpoint.user,' ');
    assert.equal(config.schema,'  ');assert.equal(config.databases!.other!.schema,'    ');
    assert.throws(()=>normalizePostgreSQLConfig({source:{endpoint}},' '),{code:'INVALID_CONFIG'});
    assert.equal(normalizePostgreSQLConfig({source:{endpoint}}).source.endpoint!.database,'   ');
});

test('PostgreSQL physical names preserve quoting but reject truncation and UTF-8 replacement before admission',()=>{
    const endpoint={host:'localhost',database:'shop',user:'app'};
    for(const invalid of ['', 'x'.repeat(64), '\ud800', 'bad\0name']){
        for(const field of ['database','user'])assert.throws(()=>normalizePostgreSQLConfig({source:{endpoint:{...endpoint,[field]:invalid}}},'app'),{code:'INVALID_CONFIG'});
        assert.throws(()=>normalizePostgreSQLConfig({source:{endpoint},schema:invalid},'app'),{code:'INVALID_CONFIG'});
    }
    assert.throws(()=>normalizePostgreSQLConfig({source:{endpoint},schema:null},'app'),{code:'INVALID_CONFIG'});
    const actual=normalizePostgreSQLConfig({source:{endpoint},schema:'\t \n',capture:{publication:' '}},'app');
    assert.equal(actual.schema,'\t \n');assert.equal(actual.capture!.publication,' ');
    for(const valid of ['x'.repeat(63),'\ufffd','quoted"name','\ud83d\ude00'.repeat(15)+'abc'])assert.equal(normalizePostgreSQLConfig({source:{endpoint},schema:valid},'app').schema,valid);
    assert.throws(()=>normalizePostgreSQLConfig({source:{endpoint},schema:'\ud83d\ude00'.repeat(16)},'app'),{code:'INVALID_CONFIG'});
    const physical={...endpoint,database:' '};assert.ok(normalizePostgreSQLConfig({source:{endpoint:physical},mappings:{'[" ","items"]':{mode:'document'}}}).mappings);
    assert.throws(()=>normalizePostgreSQLConfig({source:{endpoint:physical},mappings:{'[" ","items"]':{mode:'document'}}},'app'),{code:'INVALID_CONFIG'});
});

for (const profile of [
    { backend: 'postgresql', normalize: normalizePostgreSQLConfig, port: 5432 },
    { backend: 'mysql', normalize: normalizeMySQLConfig, port: 3306 },
] as const) {
    const endpoint = { host: 'localhost', database: 'shop', user: 'application', password: '' };

    function rejects(value: unknown, expectedPath?: string) {
        assert.throws(() => profile.normalize(value), (error: unknown) => {
            const actual = error as { code: string; details: { path: string }; context: unknown };
            assert.equal(actual.code, 'INVALID_CONFIG');
            assert.deepEqual(actual.context, { backend: profile.backend, phase: 'validate', outcome: 'not-started' });
            if (expectedPath) assert.equal(actual.details.path, expectedPath);
            return true;
        });
    }

    test(`${profile.backend} config keeps precise endpoint defaults and capture off`, () => {
        const actual = profile.normalize({ source: { endpoint } });
        assert.ok('endpoint' in actual.source);
        assert.deepEqual(actual.source.endpoint, { ...endpoint, port: profile.port, tls: { mode: 'verify-full' } });
        assert.equal(actual.maxConnections, 10);
        assert.equal(actual.connectTimeoutMS, 10000);
        assert.equal(actual.capture!.mode, 'off');
        assert.equal(actual.readonly, false);
        if (profile.backend === 'postgresql') assert.equal((actual as { schema?: string }).schema, 'public');
        else assert.equal('schema' in actual, false);
        assert.deepEqual(profile.normalize({ source: { endpoint: { ...endpoint, host: '::1' } } }).source,
            { endpoint: { ...endpoint, host: '::1', port: profile.port, tls: { mode: 'verify-full' } } });
    });

    test(`${profile.backend} config rejects endpoint ambiguity, invalid TLS and unknown fields`, () => {
        for (const changes of [
            { host: 'https://localhost' }, { host: 'localhost:5432' }, { host: ' ' },
            { user: null }, { database: '' }, { password: null }, { password: 'hidden\0password' },
            { port: 0 }, { port: 65536 }, { port: 1.5 }, { socketPath: path.resolve('socket') },
            { tls: null }, { tls: {} }, { tls: { mode: 'disable', ca: 'certificate' } },
            { tls: { mode: 'verify-full', cert: 'certificate' } }, { tls: { mode: 'unknown' } },
            { unexpected: undefined },
        ]) rejects({ source: { endpoint: { ...endpoint, ...changes } } });
        rejects({ source: { endpoint }, unexpected: undefined }, 'config.unexpected');
        rejects({ source: { endpoint }, connectTimeoutMS: 0 }, 'config.connectTimeoutMS');
        rejects({ source: { endpoint }, maxConnections: 1001 }, 'config.maxConnections');
        rejects({ source: { endpoint, ownership: 'borrowed' } }, 'config.source.ownership');
        rejects({ source: { endpoint, connection: {} } }, 'config.source');
    });

    test(`${profile.backend} config distinguishes socket port and schema rules`, () => {
        const socket = { socketPath: path.resolve('database-socket'), database: 'shop', user: 'application' };
        const actual = profile.normalize({ source: { endpoint: socket } });
        assert.ok('endpoint' in actual.source);
        assert.equal(actual.source.endpoint!.tls, undefined);
        rejects({ source: { endpoint: { ...socket, tls: { mode: 'disable' } } } });
        rejects({ source: { endpoint: { ...socket, socketPath: './relative' } } });
        if (profile.backend === 'postgresql') {
            assert.equal(profile.normalize({ source: { endpoint: { ...socket, port: 5433 } } }).source.endpoint!.port, 5433);
            rejects({ source: { endpoint }, schema: null }, 'config.schema');
            rejects({ source: { endpoint }, databases: { archive: { source: { endpoint }, schema: null } } }, 'config.databases.archive.schema');
        } else {
            rejects({ source: { endpoint: { ...socket, port: 3307 } } }, 'config.source.endpoint.port');
            rejects({ source: { endpoint }, schema: 'public' }, 'config.schema');
        }
    });

    test(`${profile.backend} config snapshots native references and logical alias declarations`, () => {
        const connection = {};
        const injected = profile.normalize({ source: { connection } });
        assert.equal(injected.source.connection, connection);
        assert.equal(injected.source.ownership, 'borrowed');
        assert.equal(injected.maxConnections, 1);
        rejects({ source: { connection }, maxConnections: 2 }, 'config.maxConnections');
        rejects({ source: { connection: null } });
        const input = { source: { endpoint: { ...endpoint } },
            databases: { archive: { source: { endpoint: { ...endpoint, database: 'other' } } } } };
        const snapshot = profile.normalize(input);
        input.databases.archive.source.endpoint.database = 'changed';
        assert.equal(snapshot.databases!.archive.source.endpoint!.database, 'other');
        assert.equal(snapshot.databases!.archive.capture!.mode, 'off');
        rejects({ source: { endpoint }, databases: { shop: { source: { endpoint } } } }, 'config.databases');
        let invoked = 0;
        const accessor = Object.defineProperty({}, 'host', { get() { invoked++; return 'localhost'; }, enumerable: true });
        rejects({ source: { endpoint: accessor } });
        const revoked = Proxy.revocable({}, {}); revoked.revoke();
        rejects(revoked.proxy, 'config');
        rejects({ source: { endpoint }, databases: revoked.proxy }, 'config.databases');
        const revokedArray = Proxy.revocable([], {}); revokedArray.revoke();
        rejects({ source: { endpoint }, mappings: { '["shop","items"]': {
            mode: 'table', table: 'items', key: { kind: 'scalar', columns: revokedArray.proxy, codecs: ['number'] },
        } } });
        assert.equal(invoked, 0);
    });

    test(`${profile.backend} capture uses a direct independent endpoint and backend-specific fields`, () => {
        const specific = profile.backend === 'postgresql' ? { publication: 'publication_name', slot: 'slot_name' } : { serverId: 4123 };
        const config = { source: { endpoint }, capture: { mode: 'on-demand', source: { ...endpoint, user: 'replication' },
            collections: ['orders'], ...specific } };
        const actual = profile.normalize(config);
        assert.equal(actual.capture!.mode, 'on-demand');
        assert.equal(actual.capture!.source!.user, 'replication');
        assert.equal(actual.source.endpoint!.user, 'application');
        assert.deepEqual(actual.capture!.collections, ['orders']);
        rejects({ ...config, capture: { ...config.capture, source: { endpoint } } }, 'config.capture.source.endpoint');
        rejects({ ...config, capture: { ...config.capture, source: undefined } }, 'config.capture.source');
        rejects({ ...config, capture: { ...config.capture, collections: [] } }, 'config.capture.collections');
        rejects({ ...config, capture: { ...config.capture, collections: ['orders', 'orders'] } }, 'config.capture.collections');
        const foreign = profile.backend === 'postgresql' ? { serverId: 123 } : { slot: 'slot_name' };
        rejects({ ...config, capture: { ...config.capture, ...foreign } });
        if (profile.backend === 'postgresql') rejects({ ...config, capture: { ...config.capture, slot: undefined } }, 'config.capture.slot');
        else rejects({ ...config, capture: { ...config.capture, serverId: 4294967296 } }, 'config.capture.serverId');
    });

    test(`${profile.backend} mappings require explicit key codecs and support exact server value types`, () => {
        const key = '["shop","inventory"]';
        const table = { mode: 'table', table: 'inventory', key: { kind: 'scalar', columns: ['sku'], codecs: ['string'] },
            fields: { price: { column: 'price', type: 'decimal-string' } }, writable: false };
        const actual = profile.normalize({ source: { endpoint }, mappings: { [key]: table } });
        const mapped = actual.mappings![key];
        assert.equal(mapped.mode, 'table');
        if (mapped.mode !== 'table') throw new Error('expected table mapping');
        assert.equal(mapped.table, 'inventory');
        assert.deepEqual(mapped.key, table.key);
        assert.deepEqual({ ...mapped.fields }, table.fields);
        assert.equal(mapped.writable, false);
        rejects({ source: { endpoint }, mappings: { [key]: { ...table, key: { kind: 'scalar', columns: ['sku'] } } } });
        rejects({ source: { endpoint }, mappings: { [key]: { mode: 'document', writable: true } } });
        rejects({ source: { endpoint }, mappings: { [key]: { ...table, table: ' ' } } });
    });

    test(`${profile.backend} config rejects control keys in nested configuration maps without caller mutation`, () => {
        const names = ['__proto__', 'constructor', 'prototype'];
        for (const name of names) {
            const fields = Object.fromEntries([[name, { column: name, type: 'string' }]]);
            rejects({ source: { endpoint }, mappings: {
                '["shop","items"]': { mode: 'table', table: 'items', key: { kind: 'scalar', columns: ['id'], codecs: ['number'] }, fields },
            } }, `config.mappings.["shop","items"].fields.${name}`);
            const databases = Object.fromEntries([[name, { source: { endpoint: { ...endpoint, database: name } } }]]);
            rejects({ source: { endpoint }, databases }, `config.databases.${name}`);
            assert.equal(Object.prototype.hasOwnProperty.call(fields, name), true); assert.equal(Object.getPrototypeOf(fields), Object.prototype);
            assert.deepEqual(fields[name], { column: name, type: 'string' });
        }
        rejects({ source: { endpoint }, constructor: {} }, 'config.constructor');
        assert.equal(Object.getPrototypeOf({}), Object.prototype);
    });
}
