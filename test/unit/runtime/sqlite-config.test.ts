import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { normalizeSQLiteConfig } from '../../../src/adapters/sqlite/config';
import { validateSqlMappingSemantics } from '../../../src/core/runtime/config-mapping';

function rejects(config: unknown, expectedPath?: string) {
    assert.throws(() => normalizeSQLiteConfig(config, 'shop'), (error: unknown) => {
        const actual = error as { code: string; details: { path: string }; context: unknown };
        assert.equal(actual.code, 'INVALID_CONFIG');
        assert.deepEqual(actual.context, { backend: 'sqlite', phase: 'validate', outcome: 'not-started' });
        if (expectedPath) assert.equal(actual.details.path, expectedPath);
        return true;
    });
}

test('SQLite config defaults use private memory without forcing a file journal', () => {
    const actual = normalizeSQLiteConfig({ source: { memory: true } }, 'shop');
    assert.deepEqual(actual.source, { memory: true });
    assert.equal(actual.journalMode, undefined);
    assert.equal(actual.readonly, false);
    assert.equal(actual.create, true);
    assert.equal(actual.foreignKeys, true);
    assert.equal(actual.busyTimeoutMS, 5000);
    assert.equal(actual.synchronous, 'full');
    assert.deepEqual(actual.capture, { mode: 'on-demand', pollIntervalMS: 100, maxLagMS: 2000,
        retentionMS: 604800000, maxBytes: 1073741824 });
    assert.deepEqual(actual.maintenance, { intervalMS: 1000, maxRowsPerTick: 1000, maxLagMS: 10000 });
    assert.deepEqual(actual.execution, { maxRows: 100000, maxBytes: 67108864, spillBytes: 1073741824 });
});

test('SQLite config snapshots named memory, files, mapping arrays and extension declarations', () => {
    const key = JSON.stringify(['shop', 'items']);
    const input = { source: { filename: './shop.sqlite' }, databases: { scratch: { memory: { name: 'scratch-name' } } },
        mappings: { [key]: { mode: 'table', table: 'inventory', key: { columns: ['tenant', 'sku'], kind: 'compound', codecs: ['string', 'string'] },
            fields: { quantity: { column: 'qty', type: 'number' } }, extra: { column: 'details' }, ddl: { alter: false } } },
        extensions: [{ id: 'custom', path: path.resolve('custom.dll'), sha256: 'a'.repeat(64) }] };
    const actual = normalizeSQLiteConfig(input, 'shop');
    input.databases.scratch.memory.name = 'changed';
    input.mappings[key].key.columns[0] = 'changed';
    input.mappings[key].fields.quantity.column = 'changed';
    input.extensions[0].id = 'changed';
    assert.deepEqual(actual.source, { filename: path.resolve('./shop.sqlite') });
    assert.deepEqual(actual.databases!.scratch, { memory: { name: 'scratch-name' } });
    const mapped = actual.mappings![key];
    assert.equal(mapped.mode, 'table');
    if (mapped.mode !== 'table') throw new Error('expected a table mapping');
    assert.deepEqual(mapped.key.columns, ['tenant', 'sku']);
    assert.equal(mapped.fields!.quantity.column, 'qty');
    assert.equal(actual.extensions![0].id, 'custom');
});

test('SQLite config rejects invalid source branches and readonly creation', () => {
    for (const source of [undefined, null, {}, { filename: 'a', memory: true }, { filename: ':memory:' },
        { filename: 'file:a.sqlite' }, { filename: 'a\0b' }, { memory: false }, { memory: {} },
        { memory: { name: '' } }, { filename: 'a', ownership: 'owned' }, { connection: null }]) {
        rejects({ source });
    }
    rejects({ source: { memory: true }, readonly: true, create: true }, 'config.create');
    rejects({ source: { memory: true }, journalMode: 'wal' }, 'config.journalMode');
    const readonly = normalizeSQLiteConfig({ source: { filename: 'readonly.sqlite' }, readonly: true }, 'shop');
    assert.equal(readonly.create, false);
    assert.equal(readonly.journalMode, 'wal');
    assert.deepEqual(normalizeSQLiteConfig({ source: { filename: ' ' } }, 'shop').source, { filename: path.resolve(' ') });
    assert.deepEqual(normalizeSQLiteConfig({ source: { memory: { name: ' ' } } }, 'shop').source, { memory: { name: ' ' } });
    rejects({ source: { memory: true }, databases: { shop: { memory: true } } }, 'config.databases');
});

test('SQLite config never invokes accessors or proxy traps while rejecting config input', () => {
    let accessed = 0;
    const input = Object.defineProperty({}, 'source', { enumerable: true, get() { accessed++; return { memory: true }; } });
    rejects(input, 'config.source');
    const proxy = new Proxy({}, { ownKeys() { accessed++; return []; }, getPrototypeOf() { accessed++; return null; } });
    rejects(proxy, 'config');
    const columns = ['id'];
    Object.defineProperty(columns, '0', { get() { accessed++; return 'id'; } });
    rejects({ source: { memory: true }, mappings: { '["shop","items"]': { mode: 'table', table: 'items', key: { kind: 'scalar', columns } } } });
    const revoked = Proxy.revocable({}, {}); revoked.revoke();
    rejects(revoked.proxy, 'config');
    rejects({ source: { memory: true }, databases: revoked.proxy }, 'config.databases');
    const revokedArray = Proxy.revocable([], {}); revokedArray.revoke();
    rejects({ source: { memory: true }, extensions: revokedArray.proxy }, 'config.extensions');
    assert.equal(accessed, 0);
});

test('SQLite config rejects control keys in every configuration map without mutating callers', () => {
    const names = ['__proto__', 'constructor', 'prototype'];
    for (const name of names) {
        const fields = Object.fromEntries([[name, { column: name, type: 'string' }]]);
        rejects({ source: { memory: true }, mappings: {
            '["shop","items"]': { mode: 'table', table: 'items', key: { kind: 'scalar', columns: ['id'] }, fields },
        } }, `config.mappings.["shop","items"].fields.${name}`);
        const databases = Object.fromEntries([[name, { memory: true }]]);
        rejects({ source: { memory: true }, databases }, `config.databases.${name}`);
        assert.equal(Object.getPrototypeOf(fields), Object.prototype); assert.equal(Object.prototype.hasOwnProperty.call(fields, name), true);
        assert.deepEqual(fields[name], { column: name, type: 'string' });
    }
    assert.equal(Object.getPrototypeOf({}), Object.prototype);
    rejects({ source: { memory: true }, constructor: {} }, 'config.constructor');
});

test('SQLite config rejects inherited fields, control keys, unknown fields and sparse arrays', () => {
    rejects(Object.create({ source: { memory: true } }));
    rejects(JSON.parse('{"source":{"memory":true},"__proto__":{}}'));
    rejects({ source: { memory: true }, unexpected: 'value' }, 'config.unexpected');
    rejects({ source: { memory: true }, unexpected: undefined }, 'config.unexpected');
    rejects({ source: { memory: true, unexpected: undefined } }, 'config.source.unexpected');
    rejects({ source: { memory: true }, extensions: new Array(1) }, 'config.extensions[0]');
    const extensions = Object.assign([], { extra: true });
    rejects({ source: { memory: true }, extensions }, 'config.extensions');
    rejects({ source: { memory: true }, readonly: null }, 'config.readonly');
    assert.equal(normalizeSQLiteConfig({ source: { memory: true }, readonly: undefined }, 'shop').readonly, false);
});

test('SQLite config validates mapping keys, key shape, collisions and document-only fields', () => {
    const table = { mode: 'table', table: 'inventory', key: { columns: ['id'], kind: 'scalar' } };
    for (const key of ['shop.items', '["shop", "items"]', '["other","items"]', '["shop"]']) {
        rejects({ source: { memory: true }, mappings: { [key]: table } }, 'config.mappings');
    }
    for (const value of [
        { mode: 'document', key: table.key },
        { ...table, table: '__msq_internal' },
        { ...table, key: { columns: [], kind: 'scalar' } },
        { ...table, key: { columns: ['id', 'id'], kind: 'compound' } },
        { ...table, key: { ...table.key, codecs: ['string', 'string'] } },
        { ...table, fields: { other: { column: 'other', type: 'unknown' } } },
    ]) rejects({ source: { memory: true }, mappings: { '["shop","items"]': value } });
    for (const value of [
        { ...table, fields: { _id: { column: 'other', type: 'string' } } },
        { ...table, fields: { other: { column: 'id', type: 'string' } } },
        { ...table, fields: { first: { column: 'same', type: 'string' }, second: { column: 'same', type: 'string' } } },
        { ...table, extra: { column: 'id' } },
    ]) {
        const config = normalizeSQLiteConfig({ source: { memory: true }, mappings: { '["shop","items"]': value } }, 'shop');
        assert.throws(() => validateSqlMappingSemantics(config.mappings!['["shop","items"]']), { code: 'MAPPING_INVALID' });
    }
    const whitespace = normalizeSQLiteConfig({ source: { memory: true }, mappings: {
        '["shop","items"]': { mode: 'table', table: ' ', key: { columns: ['  '], kind: 'scalar' },
            fields: { label: { column: '   ', type: 'string' } } },
    } }, 'shop').mappings!['["shop","items"]'];
    assert.equal(whitespace.table, ' ');
    assert.equal(whitespace.mode, 'table');
    if (whitespace.mode !== 'table') throw new Error('expected table mapping');
    assert.deepEqual(whitespace.key.columns, ['  ']);
    assert.equal(whitespace.fields!.label.column, '   ');
});

test('SQLite config enforces linked capture limits and independently bounded execution inputs', () => {
    for (const value of [-1, 300001, 1.5, Infinity, null]) rejects({ source: { memory: true }, busyTimeoutMS: value }, 'config.busyTimeoutMS');
    rejects({ source: { memory: true }, capture: { pollIntervalMS: 5000 } }, 'config.capture.maxLagMS');
    rejects({ source: { memory: true }, capture: { maxBytes: 1048575 } }, 'config.capture.maxBytes');
    rejects({ source: { memory: true }, maintenance: { intervalMS: 9 } }, 'config.maintenance.intervalMS');
    rejects({ source: { memory: true }, execution: { spillBytes: 0 } }, 'config.execution.spillBytes');
    const actual = normalizeSQLiteConfig({ source: { memory: true }, busyTimeoutMS: 0,
        capture: { pollIntervalMS: 5000, maxLagMS: 5000, maxBytes: 9007199254740992 }, execution: { maxRows: Number.MAX_SAFE_INTEGER } }, 'shop');
    assert.equal(actual.busyTimeoutMS, 0);
    assert.equal(actual.capture!.maxLagMS, 5000);
    assert.equal(actual.capture!.maxBytes, 9007199254740992);
    assert.equal(actual.execution!.maxRows, Number.MAX_SAFE_INTEGER);
});
