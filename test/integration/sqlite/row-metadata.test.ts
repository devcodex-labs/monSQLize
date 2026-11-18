import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { initializeSQLiteCatalog } from '../../../src/adapters/sqlite/catalog';
import { normalizeSQLiteConfig } from '../../../src/adapters/sqlite/config';
import { attachSQLiteSource } from '../../../src/adapters/sqlite/connection';
import { inspectSQLiteTable } from '../../../src/adapters/sqlite/mapping';
import { openSQLiteResources, type NativeConnection } from '../../../src/adapters/sqlite/native';
import { withSQLiteUnit } from '../../../src/adapters/sqlite/operation';
import { decodeSQLiteDescriptor, describeSQLiteRow } from '../../../src/adapters/sqlite/row-descriptor';
import { SQLiteRowMetadata, verifySQLiteRowMetadata } from '../../../src/adapters/sqlite/row-metadata';
import { decodeSQLiteDescriptorRow, planSQLiteTableInsert } from '../../../src/adapters/sqlite/table-values';
import { createRowPresence } from '../../../src/core/runtime/row-presence';
import type { SqlExecutionContext } from '../../../src/core/runtime/sql-port';

const installed = (() => { try { require.resolve('@monsqlize/sqlite-native'); return true; } catch { return false; } })();
const options = { skip: !installed };
function companion(): { open(options: Record<string, unknown>): Promise<NativeConnection> } { return require('@monsqlize/sqlite-native'); }
function hash(text: string): string { return createHash('sha256').update(text).digest('hex'); }

async function fixture(t: TestContext, filename?: string, readonly = false) {
    const config = normalizeSQLiteConfig({ source: filename ? { filename } : { memory: { name: randomUUID() } }, readonly,
        ...(filename ? { journalMode: 'delete' as const } : {}), capture: { mode: 'off' } }, 'app');
    const resources = await openSQLiteResources(config.source, config);
    const binding = await initializeSQLiteCatalog(resources);
    const source = attachSQLiteSource(resources, binding, 'metadata-runtime', 'app');
    const context: SqlExecutionContext = { source: binding, runtimeId: 'metadata-runtime', scopeGeneration: 1, leaseId: source.leaseId,
        policyFingerprint: 'metadata', projectionFingerprint: 'metadata', operationId: randomUUID(), readOnly: readonly };
    t.after(() => source.close());
    return { resources, source, context };
}

test('SQLite durable presence keeps 65 actual column positions across reversed logical projections', options, async t => {
    const { resources, source, context } = await fixture(t);
    const names = Array.from({ length: 64 }, (_, index) => `c${String(index + 1).padStart(2, '0')}`);
    await resources.business.execute(`CREATE TABLE wide(id INTEGER PRIMARY KEY,${names.map(name => `${name} TEXT`).join(',')})`);
    const fields = Object.fromEntries(names.map(name => [`f${name.slice(1)}`, { column: name, type: 'string' as const }]));
    const read = (text: string, bindings?: readonly unknown[]) => resources.business.execute(text, bindings);
    const layout = await inspectSQLiteTable(read, { mode: 'table', table: 'wide', key: { kind: 'scalar', columns: ['id'] }, fields });
    const reversed = await inspectSQLiteTable(read, { ...layout.declaration, fields: Object.fromEntries(Object.entries(fields).reverse()) });
    assert.deepEqual(layout.columns.map(column => column.id), Array.from({ length: 65 }, (_, index) => index));
    const descriptor = describeSQLiteRow(layout);
    assert.equal(describeSQLiteRow(reversed).hash, descriptor.hash);
    const document = Object.fromEntries([['_id', 10], ...names.flatMap((name, index) => {
        const ordinal = index + 1;
        if ([1, 32, 64].includes(ordinal)) return [];
        return [[`f${name.slice(1)}`, [2, 31, 63].includes(ordinal) ? undefined : null]];
    })]);
    const plan = planSQLiteTableInsert(layout, document);
    await withSQLiteUnit(source, context, async unit => {
        const metadata = new SQLiteRowMetadata(unit, context);
        await metadata.prepare(true); await metadata.putDescriptor('object-wide', descriptor);
        const result = await unit.execute(context, plan);
        await metadata.putPresence('object-wide', 'ten', descriptor, plan.presence, { insertSeq: 7n, allocatedLogicalBytes: 120n });
        const persisted = await metadata.presence('object-wide', 'ten', describeSQLiteRow(reversed));
        assert.ok(persisted);
        assert.equal(persisted.presence.missing, `01${'0'.repeat(30)}1${'0'.repeat(31)}1`);
        assert.equal(persisted.presence.undefined, `001${'0'.repeat(28)}1${'0'.repeat(31)}10`);
        const values = Object.fromEntries(result.columns.map((column, index) => [column.name, result.rows[0][index]]));
        assert.deepEqual(decodeSQLiteDescriptorRow(persisted.descriptor.descriptor, values, persisted.presence), document);
    });
    assert.deepEqual((await read('SELECT count(*) FROM __msq_presence')).rows, [[1n]]);
});

test('SQLite row descriptors remain immutable and object-bound across new aliases and rollback', options, async t => {
    const { resources, source, context } = await fixture(t);
    const read = (text: string, bindings?: readonly unknown[]) => resources.business.execute(text, bindings);
    await read('CREATE TABLE items(id INTEGER PRIMARY KEY,x TEXT,y TEXT)');
    const first = describeSQLiteRow(await inspectSQLiteTable(read, { mode: 'table', table: 'items', key: { kind: 'scalar', columns: ['id'] }, fields: { value: { column: 'x', type: 'string' } } }));
    const second = describeSQLiteRow(await inspectSQLiteTable(read, { mode: 'table', table: 'items', key: { kind: 'scalar', columns: ['id'] }, fields: { renamed: { column: 'x', type: 'string' }, other: { column: 'y', type: 'string' } } }));
    await withSQLiteUnit(source, context, async unit => {
        const metadata = new SQLiteRowMetadata(unit, context); await metadata.prepare(true);
        await metadata.putDescriptor('one', first);
        for (const invalid of ['\0bad', 'bad\0', '']) {
            await assert.rejects(metadata.putDescriptor(invalid, first), { code: 'MAPPING_STALE' });
            await assert.rejects(metadata.presence(invalid, 'identity', first), { code: 'MAPPING_STALE' });
            await assert.rejects(metadata.presence('one', invalid, first), { code: 'MAPPING_STALE' });
        }
        await metadata.putPresence('one', 'identity', first, createRowPresence(['present', 'missing', 'undefined']), { insertSeq: 1n, allocatedLogicalBytes: 20n });
        await metadata.putDescriptor('one', second);
        assert.equal((await metadata.descriptor('one', first.hash)).payload, first.payload);
        const old = await metadata.presence('one', 'identity', second); assert.ok(old);
        assert.equal(old.descriptor.hash, first.hash);
        assert.deepEqual(decodeSQLiteDescriptorRow(old.descriptor.descriptor, { id: 1n, x: null, y: null }, old.presence), { _id: 1 });
        await assert.rejects(metadata.descriptor('another-object', first.hash), { code: 'MAPPING_STALE' });
    });
    await assert.rejects(withSQLiteUnit(source, context, async unit => {
        const metadata = new SQLiteRowMetadata(unit, context); await metadata.prepare(true);
        await unit.execute(context, { text: 'INSERT INTO items VALUES(1,NULL,NULL)', bindings: [] });
        await metadata.putPresence('one', 'identity', second, createRowPresence(['present', 'present', 'present']), { insertSeq: 2n, allocatedLogicalBytes: 40n });
        throw new Error('rollback oracle');
    }), /rollback oracle/);
    assert.deepEqual((await read('SELECT count(*) FROM items')).rows, [[0n]]);
    assert.deepEqual((await read('SELECT descriptorHash,missingBits,undefinedBits,insertSeq FROM __msq_presence')).rows, [[first.hash, '010', '001', 1n]]);
    assert.deepEqual((await read('SELECT payload FROM __msq_descriptors WHERE hash=?', [first.hash])).rows, [[first.payload]]);
});

test('SQLite descriptor decoding rejects future versions, hash damage and ambiguous physical positions', options, async t => {
    const { resources } = await fixture(t);
    await resources.business.execute('CREATE TABLE items(id INTEGER PRIMARY KEY,x TEXT)');
    const descriptor = describeSQLiteRow(await inspectSQLiteTable((text, bindings) => resources.business.execute(text, bindings), { mode: 'table', table: 'items', key: { kind: 'scalar', columns: ['id'] } }));
    assert.throws(() => decodeSQLiteDescriptor(`${descriptor.payload} `, descriptor.hash), { code: 'MAPPING_STALE' });
    for (const change of [
        (value: unknown[]) => { value[0] = 2; },
        (value: unknown[]) => { value[1] = 2; },
    ]) {
        const value = JSON.parse(descriptor.payload); change(value); const payload = JSON.stringify(value);
        assert.throws(() => decodeSQLiteDescriptor(payload, hash(payload)), { code: 'CODEC_VERSION_UNSUPPORTED' });
    }
    for (const change of [
        (value: any[]) => { value[4][1][0] = 0; },
        (value: any[]) => { value[7][0][1] = 2; },
        (value: any[]) => { value[7].push(value[7][0]); },
        (value: any[]) => { value[6][0][1] = 1; },
        (value: any[]) => { value[5] = 'compound'; },
    ]) {
        const value = JSON.parse(descriptor.payload); change(value); const payload = JSON.stringify(value);
        assert.throws(() => decodeSQLiteDescriptor(payload, hash(payload)), { code: 'MAPPING_STALE' });
    }
    const logicalName = '\uD800';
    const logical = describeSQLiteRow(await inspectSQLiteTable((text, bindings) => resources.business.execute(text, bindings), {
        mode: 'table', table: 'items', key: { kind: 'scalar', columns: ['id'] }, fields: { [logicalName]: { column: 'x', type: 'string' } },
    }));
    assert.deepEqual(decodeSQLiteDescriptorRow(logical.descriptor, { id: 1n, x: 'kept' }), { _id: 1, [logicalName]: 'kept' });
});

test('SQLite persisted presence survives readonly reopen without DDL, repair or fallback', options, async t => {
    const root = realpathSync(os.tmpdir()); const scratch = mkdtempSync(path.join(root, 'msq-row-metadata-'));
    t.after(() => { assert.equal(path.dirname(scratch), root); rmSync(scratch, { recursive: true, force: true }); });
    const filename = path.join(scratch, 'records.sqlite');
    const writable = await fixture(t, filename);
    await writable.resources.business.execute('CREATE TABLE items(id INTEGER PRIMARY KEY,x TEXT,y TEXT)');
    const descriptor = describeSQLiteRow(await inspectSQLiteTable((text, bindings) => writable.resources.business.execute(text, bindings), { mode: 'table', table: 'items', key: { kind: 'scalar', columns: ['id'] } }));
    await withSQLiteUnit(writable.source, writable.context, async unit => {
        const metadata = new SQLiteRowMetadata(unit, writable.context); await metadata.prepare(true);
        await metadata.putDescriptor('object', descriptor);
        await metadata.putPresence('object', 'one', descriptor, createRowPresence(['present', 'missing', 'undefined']), { insertSeq: 1n, allocatedLogicalBytes: 20n });
    });
    await writable.source.close(); const before = hash(readFileSync(filename).toString('hex'));
    const readonly = await fixture(t, filename, true);
    await withSQLiteUnit(readonly.source, readonly.context, async unit => {
        const metadata = new SQLiteRowMetadata(unit, readonly.context); assert.equal(await metadata.prepare(false), true);
        const actual = await metadata.presence('object', 'one', descriptor); assert.ok(actual);
        assert.deepEqual(actual.presence, { version: 1, missing: '010', undefined: '001' });
        await assert.rejects(metadata.putDescriptor('new-object', descriptor), { code: 'SQLITE_READONLY' });
        assert.equal(await metadata.presence('object', 'legacy-row', descriptor), undefined);
    });
    await readonly.source.close(); assert.equal(hash(readFileSync(filename).toString('hex')), before);
});

test('SQLite startup refuses malformed row metadata before journal changes', options, async t => {
    const root = realpathSync(os.tmpdir()); const scratch = mkdtempSync(path.join(root, 'msq-row-metadata-invalid-'));
    t.after(() => { assert.equal(path.dirname(scratch), root); rmSync(scratch, { recursive: true, force: true }); });
    for (const [index, sql, expected] of [
        [0, "UPDATE __msq_presence SET missingBits='11'", 'MAPPING_STALE'],
        [1, "UPDATE __msq_presence SET missingBits='01',undefinedBits='01'", 'MAPPING_STALE'],
        [2, 'UPDATE __msq_presence SET formatVersion=9', 'CODEC_VERSION_UNSUPPORTED'],
        [3, "UPDATE __msq_descriptors SET payload='[]'", 'MAPPING_STALE'],
        [4, "UPDATE __msq_presence SET descriptorHash='missing'", 'MAPPING_STALE'],
    ] as const) {
        const filename = path.join(scratch, `${index}.sqlite`);
        const fixtureValue = await fixture(t, filename);
        const { source, context, resources } = fixtureValue;
        await resources.business.execute('CREATE TABLE items(id INTEGER PRIMARY KEY,x TEXT)');
        const descriptor = describeSQLiteRow(await inspectSQLiteTable((text, bindings) => resources.business.execute(text, bindings), { mode: 'table', table: 'items', key: { kind: 'scalar', columns: ['id'] } }));
        await withSQLiteUnit(source, context, async unit => {
            const metadata = new SQLiteRowMetadata(unit, context); await metadata.prepare(true); await metadata.putDescriptor('object', descriptor);
            await metadata.putPresence('object', 'one', descriptor, createRowPresence(['present', 'present']), { insertSeq: 1n, allocatedLogicalBytes: 20n });
        });
        await source.close();
        const host = await companion().open({ filename }); await host.execute('PRAGMA foreign_keys=OFF'); await host.execute(sql); await host.close();
        const before = hash(readFileSync(filename).toString('hex'));
        const config = normalizeSQLiteConfig({ source: { filename }, journalMode: 'wal' }, 'app');
        await assert.rejects(openSQLiteResources(config.source, config), { code: expected });
        assert.equal(hash(readFileSync(filename).toString('hex')), before);
        const oracle = await companion().open({ filename });
        try {
            assert.deepEqual((await oracle.execute('PRAGMA journal_mode')).rows, [['delete']]);
            await assert.rejects(verifySQLiteRowMetadata((text, bindings) => oracle.execute(text, bindings)), { code: expected });
        } finally { await oracle.close(); }
    }
});
