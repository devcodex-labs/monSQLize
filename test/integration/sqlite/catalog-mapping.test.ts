import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { initializeSQLiteCatalog } from '../../../src/adapters/sqlite/catalog';
import { inspectSQLiteTable } from '../../../src/adapters/sqlite/mapping';
import { normalizeSQLiteConfig } from '../../../src/adapters/sqlite/config';
import { openSQLiteResources, type NativeConnection } from '../../../src/adapters/sqlite/native';

const installed = (() => { try { require.resolve('@monsqlize/sqlite-native'); return true; } catch { return false; } })();
const options = { skip: !installed };
function companion(): { open(options: Record<string, unknown>): Promise<NativeConnection> } { return require('@monsqlize/sqlite-native'); }

test('SQLite catalog identity persists on reopen and copied physical files are rejected', options, async () => {
    const root = realpathSync(os.tmpdir()); const scratch = mkdtempSync(path.join(root, 'monsqlize-catalog-'));
    const filename = path.join(scratch, 'data.sqlite');
    const config = normalizeSQLiteConfig({ source: { filename }, journalMode: 'delete' }, 'app');
    let resources = await openSQLiteResources(config.source, config);
    try {
        const first = await initializeSQLiteCatalog(resources);
        assert.equal(first.proof, 'verified'); assert.equal(first.generation, '1');
        assert.deepEqual(await initializeSQLiteCatalog(resources), first);
        await resources.close();
        resources = await openSQLiteResources(config.source, config);
        assert.deepEqual(await initializeSQLiteCatalog(resources), first);
        await resources.close();
        const clone = path.join(scratch, 'clone.sqlite'); copyFileSync(filename, clone);
        const copied = normalizeSQLiteConfig({ source: { filename: clone }, journalMode: 'delete' }, 'copy');
        await assert.rejects(openSQLiteResources(copied.source, copied), { code: 'FILE_IDENTITY_COLLISION' });
    } finally { await resources.close(); assert.equal(path.dirname(scratch), root); rmSync(scratch, { recursive: true, force: true }); }
});

test('SQLite read-only legacy files keep connection-local identity and receive no internal schema', options, async () => {
    const root = realpathSync(os.tmpdir()); const scratch = mkdtempSync(path.join(root, 'monsqlize-readonly-catalog-'));
    const filename = path.join(scratch, 'legacy.sqlite'); const host = await companion().open({ filename });
    await host.execute('CREATE TABLE original(id INTEGER PRIMARY KEY,value TEXT)'); await host.close();
    const config = normalizeSQLiteConfig({ source: { filename }, readonly: true, journalMode: 'delete' }, 'legacy');
    const resources = await openSQLiteResources(config.source, config);
    try {
        const source = await initializeSQLiteCatalog(resources); assert.equal(source.proof, 'connection-local');
        assert.deepEqual((await resources.business.execute("SELECT name FROM sqlite_schema WHERE name GLOB '__msq_*'")).rows, []);
        const layout = await inspectSQLiteTable((text, values) => resources.business.execute(text, values),
            { mode: 'table', table: 'original', key: { columns: ['id'], kind: 'scalar' } });
        assert.equal(layout.keys[0].nullable, false); assert.equal(layout.fields.value.type, 'string');
    } finally { await resources.close(); assert.equal(path.dirname(scratch), root); rmSync(scratch, { recursive: true, force: true }); }
});

test('SQLite table mapping proves actual keys, codecs, nullability, generated columns and defaults without altering schema', options, async () => {
    const host = await companion().open({ memory: true });
    const read = (text: string, values?: readonly unknown[]) => host.execute(text, values);
    try {
        await host.execute('CREATE TABLE "order details"(tenant TEXT NOT NULL,code TEXT NOT NULL,price REAL DEFAULT 1.5,flag INTEGER,extra TEXT,computed INTEGER GENERATED ALWAYS AS(length(code)) STORED,UNIQUE(tenant,code))');
        const before = (await host.execute('SELECT sql FROM sqlite_schema ORDER BY name')).rows;
        const layout = await inspectSQLiteTable(read, { mode: 'table', table: 'order details', key: { columns: ['code', 'tenant'], kind: 'compound' },
            fields: { amount: { column: 'price', type: 'number' }, enabled: { column: 'flag', type: 'boolean', nullable: true },
                length: { column: 'computed', type: 'number', generated: true } }, extra: { column: 'extra' } });
        assert.deepEqual(layout.keys.map(key => key.column), ['code', 'tenant']);
        assert.equal(layout.fields.amount.defaultSql, '1.5'); assert.equal(layout.fields.length.generated, true);
        assert.equal(layout.fields.enabled.type, 'boolean'); assert.equal(layout.extra, 'extra');
        for (const declaration of [
            { mode: 'table' as const, table: 'order details', key: { columns: ['code'], kind: 'scalar' as const } },
            { mode: 'table' as const, table: 'order details', key: { columns: ['tenant', 'code'], kind: 'compound' as const }, fields: { p: { column: 'price', type: 'date' as const } } },
            { mode: 'table' as const, table: 'order details', key: { columns: ['tenant', 'code'], kind: 'compound' as const }, fields: { p: { column: 'computed', type: 'number' as const, generated: false } } },
        ]) await assert.rejects(inspectSQLiteTable(read, declaration), { code: 'MAPPING_INVALID' });
        assert.deepEqual((await host.execute('SELECT sql FROM sqlite_schema ORDER BY name')).rows, before);
        await host.execute('CREATE TABLE nullable_key(id TEXT PRIMARY KEY)');
        await assert.rejects(inspectSQLiteTable(read, { mode: 'table', table: 'nullable_key', key: { columns: ['id'], kind: 'scalar' } }), { code: 'MAPPING_INVALID' });
        await host.execute('CREATE TABLE descending_key(id INTEGER PRIMARY KEY DESC)');
        await assert.rejects(inspectSQLiteTable(read, { mode: 'table', table: 'descending_key', key: { columns: ['id'], kind: 'scalar' } }), { code: 'MAPPING_INVALID' });
    } finally { await host.close(); }
});

test('SQLite mapping resolves ASCII identifier aliases and permits explicit lossless storage classes', options, async () => {
    const host = await companion().open({ memory: true });
    const read = (text: string, values?: readonly unknown[]) => host.execute(text, values);
    try {
        await host.execute('CREATE TABLE orders(id INTEGER PRIMARY KEY,word BLOB,bytes TEXT)');
        const layout = await inspectSQLiteTable(read, { mode: 'table', table: 'ORDERS', key: { columns: ['ID'], kind: 'scalar' },
            fields: { label: { column: 'WORD', type: 'string' }, content: { column: 'BYTES', type: 'binary' } } });
        assert.equal(layout.physicalName, 'orders'); assert.equal(layout.keys[0].column, 'id');
        assert.equal(layout.fields.label.column, 'word'); assert.equal(layout.fields.content.column, 'bytes');
        await host.execute('INSERT INTO orders VALUES(1,?,?)', ['123', Buffer.from([0, 255])]);
        assert.deepEqual((await host.execute('SELECT typeof(word),word,typeof(bytes),bytes FROM orders')).rows,
            [['text', '123', 'blob', Buffer.from([0, 255])]]);
        await assert.rejects(inspectSQLiteTable(read, { mode: 'table', table: 'orders', key: { columns: ['id'], kind: 'scalar' },
            fields: { a: { column: 'word', type: 'string' }, b: { column: 'WORD', type: 'string' } } }), { code: 'MAPPING_INVALID' });
        await host.execute('CREATE TABLE strict_values(id INTEGER PRIMARY KEY,value ANY) STRICT');
        const strict = await inspectSQLiteTable(read, { mode: 'table', table: 'strict_values', key: { columns: ['id'], kind: 'scalar' },
            fields: { data: { column: 'value', type: 'json' } } });
        assert.equal(strict.fields.data.type, 'json');
        await host.execute('INSERT INTO strict_values VALUES(1,?)', ['{"n":1}']);
        assert.deepEqual((await host.execute('SELECT typeof(value),value FROM strict_values')).rows, [['text', '{"n":1}']]);
    } finally { await host.close(); }
});

test('SQLite mapping accepts non-minimal unique keys and fingerprints actual indexes, FK and triggers', options, async () => {
    const host = await companion().open({ memory: true });
    const read = (text: string, values?: readonly unknown[]) => host.execute(text, values);
    try {
        await host.execute('CREATE TABLE parent(id INTEGER PRIMARY KEY)');
        await host.execute('CREATE TABLE records(id INTEGER PRIMARY KEY,tenant TEXT NOT NULL,code TEXT,other TEXT,parent_id INTEGER REFERENCES parent(id))');
        await host.execute('CREATE UNIQUE INDEX by_code ON records(code)');
        const mapping = { mode: 'table' as const, table: 'records', key: { columns: ['id', 'tenant'], kind: 'compound' as const } };
        const before = await inspectSQLiteTable(read, mapping);
        assert.equal(before.keys.length, 2); assert.equal(before.foreignKeys.length, 1); assert.equal(before.triggers.length, 0);
        await host.execute('DROP INDEX by_code'); await host.execute('CREATE UNIQUE INDEX by_code ON records(other)');
        const changed = await inspectSQLiteTable(read, mapping); assert.notEqual(changed.schemaHash, before.schemaHash);
        await host.execute('CREATE TRIGGER records_update AFTER UPDATE ON records BEGIN SELECT 1; END');
        const withTrigger = await inspectSQLiteTable(read, mapping); assert.notEqual(withTrigger.schemaHash, changed.schemaHash);
        assert.equal(withTrigger.triggers[0].name, 'records_update');
        await host.execute('CREATE TABLE no_rowid(id TEXT PRIMARY KEY,value TEXT) WITHOUT ROWID');
        assert.equal((await inspectSQLiteTable(read, { mode: 'table', table: 'no_rowid', key: { columns: ['id'], kind: 'scalar' } })).keys[0].nullable, false);
    } finally { await host.close(); }
});
