import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { normalizeSQLiteConfig } from '../../../src/adapters/sqlite/config';
import { openSQLiteResources, sqliteCleanupOwner, type NativeConnection, type NativeSnapshot, type SQLiteCleanupOwner } from '../../../src/adapters/sqlite/native';
import { initializeSQLiteCatalog, sqliteDirectoryDefinition } from '../../../src/adapters/sqlite/catalog';

const installed = (() => { try { require.resolve('@monsqlize/sqlite-native'); return true; } catch { return false; } })();
const options = { skip: !installed };

test('SQLite named memory has real per-connection readonly enforcement and retains its live generation', options, async t => {
    const name = `readonly-${randomUUID()}`;
    const writer = await companion().open({ memory: { name } }); t.after(() => writer.close());
    await writer.execute('CREATE TABLE sample(value INTEGER)');
    await writer.execute('INSERT INTO sample VALUES(73)');
    const reader = await companion().open({ memory: { name }, readonly: true }); t.after(() => reader.close());
    const { runtime } = require('@monsqlize/sqlite-native');
    const lease = await runtime.claimConnection(reader);
    const identity = lease.info.identity;
    assert.equal(lease.info.readonly, true);
    assert.equal(lease.info.sourceKind, 'named-memory');
    assert.equal(lease.info.filename, '');
    assert.deepEqual((await lease.execute('SELECT * FROM sample')).rows, [[73n]]);
    await assert.rejects(lease.execute('INSERT INTO sample VALUES(99)'), (error: unknown) => (error as { extendedCode: number }).extendedCode === 8);
    await writer.close();
    await lease.close();
    const successor = await companion().open({ memory: { name } }); t.after(() => successor.close());
    assert.deepEqual((await successor.execute('SELECT * FROM sample')).rows, [[73n]]);
    const nextLease = await runtime.claimConnection(successor);
    assert.equal(nextLease.info.identity, identity);
    await nextLease.close(); await successor.close(); await reader.close();
    const recreated = await companion().open({ memory: { name } }); t.after(() => recreated.close());
    assert.deepEqual((await recreated.execute('SELECT name FROM sqlite_schema')).rows, []);
    const recreatedLease = await runtime.claimConnection(recreated);
    assert.notEqual(recreatedLease.info.identity, identity); await recreatedLease.close();
});

test('SQLite private readonly memory is physically readonly with zero internal schema and independent raw unavailable', options, async () => {
    const config = normalizeSQLiteConfig({ source: { memory: true }, readonly: true }, 'app');
    const resources = await openSQLiteResources(config.source, config);
    try {
        assert.equal(resources.info.readonly, true); assert.equal(resources.info.sourceKind, 'private-memory');
        assert.equal(resources.info.filename, ''); assert.equal(resources.info.journalMode, 'memory');
        assert.deepEqual((await resources.business.execute('SELECT name FROM sqlite_schema')).rows, []);
        await assert.rejects(resources.business.execute('CREATE TABLE forbidden(value)'), (error: unknown) => (error as { extendedCode: number }).extendedCode === 8);
        await resources.reserveRaw('app', config);
        assert.throws(() => resources.raw('app'), { code: 'INVALID_OPERATION' });
    } finally { await resources.close(); }
});

function companion(): { open(options: Record<string, unknown>): Promise<NativeConnection> } { return require('@monsqlize/sqlite-native'); }

test('SQLite resources reserve independent native raw connections and close all owned resources', options, async () => {
    const root = realpathSync(os.tmpdir());
    const scratch = mkdtempSync(path.join(root, 'monsqlize-native-resources-'));
    const config = normalizeSQLiteConfig({ source: { filename: path.join(scratch, 'data.sqlite') }, journalMode: 'delete' }, 'app');
    const resources = await openSQLiteResources(config.source, config);
    try {
        assert.equal(resources.info.foreignKeys, true);
        assert.equal(resources.info.busyTimeoutMS, 5000n);
        assert.equal(resources.info.journalMode, 'delete');
        const reserved = resources.reserveRaw('default', config);
        assert.equal(resources.reserveRaw('default', config), reserved);
        await reserved;
        const raw = resources.raw('default');
        assert.notEqual(raw, resources.business);
        const reclaim = normalizeSQLiteConfig({ source: { connection: raw }, journalMode: 'delete' }, 'other');
        await assert.rejects(openSQLiteResources(reclaim.source, reclaim), { code: 'CONNECTION_IN_USE' });
        assert.deepEqual((await raw.execute('PRAGMA foreign_keys')).rows, [[1n]]);
        await resources.business.execute('CREATE TABLE rows(n INTEGER)');
        await resources.business.execute('BEGIN IMMEDIATE');
        await resources.business.execute('INSERT INTO rows VALUES (1)');
        assert.deepEqual((await raw.execute('SELECT n FROM rows')).rows, []);
        await raw.close();
        assert.throws(() => resources.raw('default'), { code: 'INVALID_OPERATION' });
        await resources.reserveRaw('default', config);
        assert.notEqual(resources.raw('default'), raw); assert.equal(raw.closed, true);
        assert.equal(resources.business.closed, false);
        await resources.business.execute('ROLLBACK');
        await resources.reserveRaw('second', config);
        assert.deepEqual((await resources.raw('second').execute('SELECT n FROM rows')).rows, []);
        const closing = resources.close(); assert.equal(resources.close(), closing); await closing;
        assert.equal(resources.business.closed, true);
        assert.throws(() => resources.raw('second'), { code: 'INVALID_OPERATION' });
    } finally {
        await resources.close();
        assert.equal(path.dirname(scratch), root);
        rmSync(scratch, { recursive: true, force: true });
    }
});

test('SQLite borrowed injection preserves the native host and private-memory raw refuses synchronously', options, async () => {
    const host = await companion().open({ memory: true, busyTimeoutMS: 5000 });
    await host.execute('PRAGMA foreign_keys=ON');
    const config = normalizeSQLiteConfig({ source: { connection: host } }, 'app');
    const resources = await openSQLiteResources(config.source, config);
    try {
        await assert.rejects(host.execute('SELECT 1'), { code: 'CONNECTION_IN_USE' });
        await resources.reserveRaw('default', config);
        assert.throws(() => resources.raw('default'), error => {
            const actual = error as { code: string; details: { reason: string } };
            assert.equal(actual.code, 'INVALID_OPERATION'); assert.equal(actual.details.reason, 'RAW_SCOPE_UNAVAILABLE'); return true;
        });
        await resources.business.execute('CREATE TABLE kept(n INTEGER)');
        await resources.business.execute('INSERT INTO kept VALUES (17)');
        await resources.close();
        assert.equal(host.closed, false);
        assert.deepEqual((await host.execute('SELECT n FROM kept')).rows, [[17n]]);
        assert.deepEqual((await host.execute('PRAGMA foreign_keys')).rows, [[1n]]);
    } finally { await resources.close(); await host.close(); }
});

test('SQLite rejects incompatible injection before either ownership transfer', options, async () => {
    for (const ownership of ['owned', 'borrowed'] as const) {
        const host = await companion().open({ memory: true, busyTimeoutMS: 5000 });
        try {
            const config = normalizeSQLiteConfig({ source: { connection: host, ownership } }, 'app');
            await assert.rejects(openSQLiteResources(config.source, config), { code: 'CONNECTION_FAILED' });
            assert.equal(host.closed, false);
            assert.deepEqual((await host.execute('PRAGMA foreign_keys')).rows, [[0n]]);
            assert.deepEqual((await host.execute('SELECT 19')).rows, [[19n]]);
        } finally { await host.close(); }
    }
});

test('SQLite injection rejects active host transactions without settling them', options, async () => {
    const host = await companion().open({ memory: true, busyTimeoutMS: 5000 });
    try {
        await host.execute('PRAGMA foreign_keys=ON');
        await host.execute('CREATE TABLE kept(n INTEGER)');
        await host.execute('BEGIN'); await host.execute('INSERT INTO kept VALUES (23)');
        const config = normalizeSQLiteConfig({ source: { connection: host, ownership: 'owned' } }, 'app');
        await assert.rejects(openSQLiteResources(config.source, config), { code: 'CONNECTION_IN_USE' });
        assert.equal(host.closed, false);
        await host.execute('COMMIT');
        assert.deepEqual((await host.execute('SELECT n FROM kept')).rows, [[23n]]);
    } finally { await host.close(); }
});

test('SQLite validates unknown catalog versions before journal-mode mutation', options, async () => {
    const root = realpathSync(os.tmpdir()); const scratch = mkdtempSync(path.join(root, 'monsqlize-unknown-format-'));
    const filename = path.join(scratch, 'future.sqlite');
    const initial = await companion().open({ filename });
    await initial.execute('CREATE TABLE __msq_meta(formatVersion INTEGER)');
    await initial.execute('INSERT INTO __msq_meta VALUES (2)'); await initial.close();
    try {
        const config = normalizeSQLiteConfig({ source: { filename } }, 'app');
        await assert.rejects(openSQLiteResources(config.source, config), { code: 'CODEC_VERSION_UNSUPPORTED' });
        const independent = await companion().open({ filename, readonly: true });
        try {
            assert.deepEqual((await independent.execute('PRAGMA journal_mode')).rows, [['delete']]);
            assert.deepEqual((await independent.execute('SELECT formatVersion FROM __msq_meta')).rows, [[2n]]);
        } finally { await independent.close(); }
    } finally { assert.equal(path.dirname(scratch), root); rmSync(scratch, { recursive: true, force: true }); }
});

test('SQLite copied catalog physical binding fails before business or configuration writes', options, async () => {
    const root = realpathSync(os.tmpdir()); const scratch = mkdtempSync(path.join(root, 'monsqlize-clone-binding-'));
    const filename = path.join(scratch, 'original.sqlite'); const clone = path.join(scratch, 'clone.sqlite');
    const config = normalizeSQLiteConfig({ source: { filename }, journalMode: 'delete' }, 'app');
    const original = await openSQLiteResources(config.source, config);
    try {
        await original.business.execute('CREATE TABLE __msq_meta(formatVersion INTEGER, uuid TEXT, generation INTEGER, physicalBinding TEXT, engineBuildHash TEXT, codecVersion INTEGER)');
        await original.business.execute('INSERT INTO __msq_meta VALUES (1, ?, 1, ?, ?, 1)', ['test-root', original.info.identity, original.info.engineBuildHash]);
    } finally { await original.close(); }
    try {
        copyFileSync(filename, clone);
        const cloned = normalizeSQLiteConfig({ source: { filename: clone } }, 'app');
        await assert.rejects(openSQLiteResources(cloned.source, cloned), { code: 'FILE_IDENTITY_COLLISION' });
        const independent = await companion().open({ filename: clone, readonly: true });
        try {
            assert.deepEqual((await independent.execute('PRAGMA journal_mode')).rows, [['delete']]);
            assert.deepEqual((await independent.execute('SELECT uuid FROM __msq_meta')).rows, [['test-root']]);
        } finally { await independent.close(); }
        const reopened = await openSQLiteResources(config.source, config); await reopened.close();
    } finally { assert.equal(path.dirname(scratch), root); rmSync(scratch, { recursive: true, force: true }); }
});

test('SQLite root format checks use actual identifier semantics and reject reserved orphan objects before journal changes', options, async () => {
    const root = realpathSync(os.tmpdir()); const scratch = mkdtempSync(path.join(root, 'monsqlize-root-catalog-case-'));
    const definitions = [
        { table: '__MSQ_META', setup: 'CREATE TABLE __MSQ_META(formatVersion INTEGER)', values: 'INSERT INTO __MSQ_META VALUES(99)', code: 'CODEC_VERSION_UNSUPPORTED' },
        { table: '__MsQ_orphan', setup: 'CREATE TABLE __MsQ_orphan(n INTEGER)', values: 'INSERT INTO __MsQ_orphan VALUES(17)', code: 'MAPPING_STALE' },
        { table: '__msq_meta', setup: 'CREATE TABLE __msq_meta(formatVersion INTEGER)', values: 'INSERT INTO __msq_meta VALUES(1),(1)', code: 'MAPPING_STALE' },
    ];
    try {
        for (const [index, definition] of definitions.entries()) {
            const filename = path.join(scratch, `${index}.sqlite`);
            const host = await companion().open({ filename });
            await host.execute(definition.setup); await host.execute(definition.values); await host.close();
            const config = normalizeSQLiteConfig({ source: { filename } }, 'app');
            await assert.rejects(openSQLiteResources(config.source, config), { code: definition.code });
            const reader = await companion().open({ filename, readonly: true });
            try {
                assert.deepEqual((await reader.execute('PRAGMA journal_mode')).rows, [['delete']]);
                assert.equal((await reader.execute(`SELECT count(*) FROM "${definition.table}"`)).rows[0][0], index === 2 ? 2n : 1n);
            } finally { await reader.close(); }
        }
    } finally { assert.equal(path.dirname(scratch), root); rmSync(scratch, { recursive: true, force: true }); }
});

test('SQLite validates directory shape, records and ambiguity before changing a valid root file journal', options, async () => {
    const root = realpathSync(os.tmpdir()); const scratch = mkdtempSync(path.join(root, 'monsqlize-directory-before-config-'));
    try {
        for (const fault of ['shape', 'aliases', 'duplicate', 'late-page', 'mode-storage']) {
            const filename = path.join(scratch, `${fault}.sqlite`);
            const setup = normalizeSQLiteConfig({ source: { filename }, journalMode: 'delete' }, 'app');
            const resources = await openSQLiteResources(setup.source, setup);
            try {
                await initializeSQLiteCatalog(resources);
                await resources.business.execute('CREATE TABLE sentinel(n INTEGER)');
                await resources.business.execute('INSERT INTO sentinel VALUES(73)');
                if (fault === 'shape') await resources.business.execute('CREATE TABLE __MSQ_CATALOG(n INTEGER)');
                else {
                    await resources.business.execute(sqliteDirectoryDefinition);
                    const count = fault === 'late-page' ? 66 : 1;
                    for (let index = 0; index < count; index++) {
                        await resources.business.execute('INSERT INTO __msq_catalog VALUES(?,?,?,?,?,?,NULL)', [
                            `object-${index}`, (fault === 'aliases' || (fault === 'late-page' && index === 65)) ? 'invalid JSON' : '[]',
                            `rows-${index}`, fault === 'mode-storage' ? Buffer.from('table') : 'table', 'a'.repeat(64), 'b'.repeat(64),
                        ]);
                    }
                    if (fault === 'duplicate') await resources.business.execute("INSERT INTO __msq_catalog VALUES('second','[]','ROWS-0','table',?,?,NULL)", ['a'.repeat(64), 'b'.repeat(64)]);
                }
            } finally { await resources.close(); }
            const config = normalizeSQLiteConfig({ source: { filename } }, 'app');
            await assert.rejects(openSQLiteResources(config.source, config), { code: 'MAPPING_STALE' });
            const reader = await companion().open({ filename, readonly: true });
            try {
                assert.deepEqual((await reader.execute('PRAGMA journal_mode')).rows, [['delete']]);
                assert.deepEqual((await reader.execute('SELECT n FROM sentinel')).rows, [[73n]]);
            } finally { await reader.close(); }
        }
    } finally { assert.equal(path.dirname(scratch), root); rmSync(scratch, { recursive: true, force: true }); }
});

test('SQLite named-memory injection proves and reserves an independent sibling', options, async () => {
    const host = await companion().open({ memory: { name: `native-resource-${randomUUID()}` }, busyTimeoutMS: 5000 });
    await host.execute('PRAGMA foreign_keys=ON');
    const config = normalizeSQLiteConfig({ source: { connection: host } }, 'app');
    const resources = await openSQLiteResources(config.source, config);
    try {
        await resources.business.execute('CREATE TABLE shared(n INTEGER)');
        await resources.business.execute('INSERT INTO shared VALUES (29)');
        await resources.reserveRaw('default', config);
        const raw = resources.raw('default');
        assert.deepEqual((await raw.execute('SELECT n FROM shared')).rows, [[29n]]);
        await raw.close();
        assert.deepEqual((await resources.business.execute('SELECT n FROM shared')).rows, [[29n]]);
        await resources.close();
        assert.equal(host.closed, false);
        assert.deepEqual((await host.execute('SELECT n FROM shared')).rows, [[29n]]);
    } finally { await resources.close(); await host.close(); }
});

test('SQLite close rejects an admitted raw reservation and waits for its cleanup', options, async () => {
    const config = normalizeSQLiteConfig({ source: { memory: { name: `close-${randomUUID()}` } } }, 'app');
    const resources = await openSQLiteResources(config.source, config);
    const reservation = resources.reserveRaw('default', config);
    const rejected = assert.rejects(reservation, { code: 'CONNECTION_CLOSED' });
    const closing = resources.close(); await rejected; await closing;
    assert.equal(resources.business.closed, true);
    assert.throws(() => resources.raw('default'), { code: 'INVALID_OPERATION' });
});

test('SQLite malformed borrowed catalog rejects with MAPPING_STALE and returns the host unchanged', options, async () => {
    const host = await companion().open({ memory: true, busyTimeoutMS: 5000 });
    await host.execute('PRAGMA foreign_keys=ON');
    await host.execute('CREATE TABLE __msq_meta(formatVersion INTEGER)');
    await host.execute('INSERT INTO __msq_meta VALUES (1)');
    try {
        const config = normalizeSQLiteConfig({ source: { connection: host } }, 'app');
        await assert.rejects(openSQLiteResources(config.source, config), { code: 'MAPPING_STALE' });
        assert.equal(host.closed, false);
        assert.deepEqual((await host.execute('SELECT formatVersion FROM __msq_meta')).rows, [[1n]]);
        assert.deepEqual((await host.execute('PRAGMA foreign_keys')).rows, [[1n]]);
        await host.execute('BEGIN'); await host.execute('ROLLBACK');
    } finally { await host.close(); }
});

test('SQLite failed borrowed cleanup remains stopped and can complete after explicit host recovery', options, async () => {
    const host = await companion().open({ memory: true, busyTimeoutMS: 5000 });
    await host.execute('PRAGMA foreign_keys=ON');
    const config = normalizeSQLiteConfig({ source: { connection: host } }, 'app');
    const resources = await openSQLiteResources(config.source, config);
    await resources.business.execute('BEGIN');
    await assert.rejects(resources.close(), error => (error as { code: number }).code === 21);
    assert.equal(host.closed, false);
    await assert.rejects(resources.reserveRaw('late', config), { code: 'CONNECTION_CLOSED' });
    await host.close();
    await resources.close();
    assert.equal(host.closed, true);
});

test('SQLite opening cleanup owner stops creation before native dispatch', options, async () => {
    const root = realpathSync(os.tmpdir()); const scratch = mkdtempSync(path.join(root, 'monsqlize-open-stop-'));
    const filename = path.join(scratch, 'not-created.sqlite');
    const config = normalizeSQLiteConfig({ source: { filename } }, 'app');
    let closing: Promise<void> | undefined;
    try {
        await assert.rejects(openSQLiteResources(config.source, config, owner => { closing = owner.close(); }), { code: 'CONNECTION_CLOSED' });
        await closing; assert.equal(existsSync(filename), false);
    } finally { assert.equal(path.dirname(scratch), root); rmSync(scratch, { recursive: true, force: true }); }
});

test('SQLite closing during native open waits for the admission barrier and releases the late connection', { ...options, timeout: 5000 }, async () => {
    const config = normalizeSQLiteConfig({ source: { memory: { name: randomUUID() } } }, 'app');
    let owner!: SQLiteCleanupOwner;
    const opening = openSQLiteResources(config.source, config, value => { owner = value; });
    const closing = owner.close(); assert.equal(owner.close(), closing);
    await assert.rejects(opening, { code: 'CONNECTION_CLOSED' }); await closing;
    const next = await openSQLiteResources(config.source, config); await next.close();
});

test('SQLite successful opening transfers cleanup responsibility for business and reserved raw resources', options, async () => {
    const config = normalizeSQLiteConfig({ source: { memory: { name: randomUUID() } } }, 'app');
    let owner!: SQLiteCleanupOwner;
    const resources = await openSQLiteResources(config.source, config, value => { owner = value; });
    await resources.reserveRaw('app', config); const raw = resources.raw('app');
    await owner.close();
    assert.equal(resources.business.closed, true); assert.equal(raw.closed, true);
    await resources.close();
});

test('SQLite opening retains its native lease and both errors after an injected cleanup failure', options, async () => {
    const host = await companion().open({ memory: true, busyTimeoutMS: 5000 });
    await host.execute('PRAGMA foreign_keys=ON');
    await host.execute('CREATE TABLE __msq_meta(formatVersion INTEGER)'); await host.execute('INSERT INTO __msq_meta VALUES(2)');
    const config = normalizeSQLiteConfig({ source: { connection: host } }, 'app');
    const cleanup = new Error('injected cleanup failure');
    let registered!: SQLiteCleanupOwner; let retry!: SQLiteCleanupOwner;
    try {
        await assert.rejects(openSQLiteResources(config.source, config, owner => {
            registered = owner; const close = owner.close.bind(owner); let fail = true;
            owner.close = disposition => { if (fail) { fail = false; return Promise.reject(cleanup); } return close(disposition); };
        }), (error: unknown) => {
            assert.ok(error instanceof AggregateError);
            assert.equal((error as AggregateError & { code: string }).code, 'CODEC_VERSION_UNSUPPORTED');
            assert.equal(error.errors[1], cleanup);
            const descriptor = Object.getOwnPropertyDescriptor(error, sqliteCleanupOwner)!;
            assert.equal(descriptor.enumerable, false); retry = descriptor.value as SQLiteCleanupOwner;
            assert.equal(retry, registered); return true;
        });
        await assert.rejects(host.execute('SELECT 1'), { code: 'CONNECTION_IN_USE' });
        await retry.close(); assert.equal(host.closed, false);
        assert.deepEqual((await host.execute('SELECT formatVersion FROM __msq_meta')).rows, [[2n]]);
    } finally { if (registered) await registered.close(); await host.close(); }
});

test('SQLite owned injection closes the admitted native host', options, async () => {
    const host = await companion().open({ memory: true, busyTimeoutMS: 5000 }); await host.execute('PRAGMA foreign_keys=ON');
    const config = normalizeSQLiteConfig({ source: { connection: host, ownership: 'owned' } }, 'app');
    const resources = await openSQLiteResources(config.source, config);
    await resources.close(); assert.equal(host.closed, true);
});

test('SQLite read-only file resources perform native reads and reject actual writes', options, async () => {
    const root = realpathSync(os.tmpdir()); const scratch = mkdtempSync(path.join(root, 'monsqlize-readonly-resource-'));
    const filename = path.join(scratch, 'readonly.sqlite'); const host = await companion().open({ filename });
    await host.execute('CREATE TABLE existing(n INTEGER)'); await host.execute('INSERT INTO existing VALUES(7)'); await host.close();
    const config = normalizeSQLiteConfig({ source: { filename }, readonly: true, journalMode: 'delete' }, 'app');
    const resources = await openSQLiteResources(config.source, config);
    try {
        assert.equal(resources.info.readonly, true);
        assert.deepEqual((await resources.business.execute('SELECT n FROM existing')).rows, [[7n]]);
        await assert.rejects(resources.business.execute('INSERT INTO existing VALUES(8)'), (error: unknown) => (error as { code: number }).code === 8);
    } finally { await resources.close(); assert.equal(path.dirname(scratch), root); rmSync(scratch, { recursive: true, force: true }); }
});

test('SQLite file aliases receive their WAL default when the selected default source is memory', options, async () => {
    const root = realpathSync(os.tmpdir()); const scratch = mkdtempSync(path.join(root, 'monsqlize-memory-file-alias-'));
    const config = normalizeSQLiteConfig({ source: { memory: true }, databases: { disk: { filename: path.join(scratch, 'disk.sqlite') } } }, 'app');
    const resources = await openSQLiteResources(config.databases!.disk, config);
    try { assert.equal(resources.info.sourceKind, 'file'); assert.equal(resources.info.journalMode, 'wal'); }
    finally { await resources.close(); assert.equal(path.dirname(scratch), root); rmSync(scratch, { recursive: true, force: true }); }
});

test('SQLite unpublished raw connections retain cleanup responsibility after injected port failures', options, async () => {
    const config = normalizeSQLiteConfig({ source: { memory: { name: randomUUID() } } }, 'app');
    const resources = await openSQLiteResources(config.source, config);
    const module = require('@monsqlize/sqlite-native') as { runtime: {
        openReservedConnection(options: Record<string, unknown>, verify: (snapshot: NativeSnapshot) => void): Promise<{ connection: NativeConnection; info: NativeSnapshot }>;
    } };
    const original = module.runtime;
    const primary = Object.assign(new Error('injected raw configuration failure'), { code: 'EXTENSION_MISMATCH' });
    const cleanup = new Error('injected raw close failure');
    let underlying: NativeConnection | undefined; let closeCalls = 0;
    module.runtime = { ...original, async openReservedConnection(input, verify) {
        const reserved = await original.openReservedConnection(input, verify); underlying = reserved.connection;
        // The injected port wraps the real owned handle without changing its frozen descriptors.
        const connection = Object.create(reserved.connection) as NativeConnection;
        Object.defineProperties(connection, {
            execute: { value: async () => { throw primary; } },
            close: { value: async () => { if (++closeCalls === 1) throw cleanup; await reserved.connection.close(); } },
        });
        return { ...reserved, connection };
    } };
    try {
        await assert.rejects(resources.reserveRaw('failed', config), (error: unknown) => {
            assert.ok(error instanceof AggregateError);
            assert.equal(Reflect.get(error, 'code'), 'EXTENSION_MISMATCH'); assert.equal(Reflect.get(error, 'cause'), primary);
            assert.deepEqual(error.errors, [primary, cleanup]); return true;
        });
        assert.throws(() => resources.raw('failed'), { code: 'INVALID_OPERATION' });
        assert.equal(underlying!.closed, false);
        module.runtime = original;
        await resources.close(); assert.equal(closeCalls, 2); assert.equal(underlying!.closed, true);
    } finally { module.runtime = original; await resources.close(); if (underlying && !underlying.closed) await underlying.close(); }
});
