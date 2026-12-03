'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { realpath, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { resolve } = require('node:path');
const { pathToFileURL } = require('node:url');
const { test } = require('node:test');

const requiresNative = { skip: false };
try { require.resolve('@monsqlize/sqlite-native'); }
catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
    requiresNative.skip = 'SQLite native companion is unavailable';
}

function facade(format) {
    if (format === 'cjs') return require('../../../dist/cjs/index.cjs');
    return import(pathToFileURL(resolve(__dirname, '../../../dist/esm/index.mjs')).href).then(entry => entry.default);
}

function runtime(Constructor, config) {
    return new Constructor({
        type: 'sqlite', databaseName: 'app', config: {
            capture: { mode: 'off' },
            mappings: {
                '["app","stock"]': {
                    mode: 'table', table: 'stock', key: { kind: 'scalar', columns: ['id'], codecs: ['number'] },
                    fields: { qty: { column: 'qty', type: 'number' } },
                },
            },
            ...config,
        },
    });
}

function assertCleanup(results, message) {
    const failures = results.filter(result => result.status === 'rejected');
    if (failures.length) throw new AggregateError(failures.map(result => result.reason), message);
}

for (const [firstFormat, secondFormat] of [['cjs', 'esm'], ['esm', 'cjs']]) {
    test(`${firstFormat}/${secondFormat} SQLite borrowed source lease can be reacquired after its runtime closes`, requiresNative, async () => {
        const native = require('@monsqlize/sqlite-native');
        const memory = { name: randomUUID() };
        const host = await native.open({ memory, busyTimeoutMS: 5000 });
        let oracle, first, second;
        try {
            oracle = await native.open({ memory });
            await host.execute('PRAGMA foreign_keys=ON');
            await oracle.execute('CREATE TABLE stock(id INTEGER PRIMARY KEY,qty INTEGER NOT NULL)');
            const source = { connection: host, ownership: 'borrowed' };
            first = runtime(await facade(firstFormat), { source });
            second = runtime(await facade(secondFormat), { source });
            const old = (await first.connect()).collection('stock');
            await assert.rejects(second.connect(), { code: 'CONNECTION_IN_USE' });
            assert.equal(host.closed, false);
            await old.insertOne({ _id: 1, qty: 11 });
            assert.deepEqual((await oracle.execute('SELECT id,qty FROM stock')).rows, [[1n, 11n]]);

            await first.close();
            assert.equal(host.closed, false);
            const current = (await second.connect()).collection('stock');
            assert.deepEqual(await current.findOne({ _id: 1 }), { _id: 1, qty: 11 });
            assert.throws(() => old.insertOne({ _id: 2, qty: 99 }), { code: 'CONNECTION_CLOSED' });
            await current.insertOne({ _id: 3, qty: 13 });
            await second.close();

            assert.equal(host.closed, false);
            assert.deepEqual((await host.execute('SELECT id,qty FROM stock ORDER BY id')).rows, [[1n, 11n], [3n, 13n]]);
        } finally {
            const owners = await Promise.allSettled([first?.close(), second?.close()]);
            const connections = await Promise.allSettled([oracle?.close(), host.close()]);
            assertCleanup([...owners, ...connections], 'SQLite test cleanup failed');
        }
    });
}

async function withTemporaryDatabase(run) {
    const filename = resolve(await realpath(tmpdir()), `monsqlize-readonly-${randomUUID()}.sqlite`);
    try { await run(filename); }
    finally {
        const files = [filename, filename + '-journal', filename + '-wal', filename + '-shm'];
        assertCleanup(await Promise.allSettled(files.map(file => rm(file, { force: true }))), 'SQLite test file cleanup failed');
    }
}

function verifyStartupRetry(format, step) {
    test(`${format} SQLite ${step} failure leaves no startup registration and can retry`, requiresNative, async () => {
        await withTemporaryDatabase(primaryFile => withTemporaryDatabase(async archiveFile => {
            const native = require('@monsqlize/sqlite-native');
            const host = await native.open({ filename: primaryFile, create: true, busyTimeoutMS: 5000 });
            let root;
            try {
                await host.execute('PRAGMA foreign_keys=ON');
                await host.execute('CREATE TABLE stock(id INTEGER PRIMARY KEY,qty INTEGER NOT NULL)');
                root = runtime(await facade(format), {
                    source: { connection: host, ownership: 'borrowed' },
                    databases: { archive: { filename: archiveFile } },
                    journalMode: 'delete',
                });
                const original = native.runtime;
                const failure = new Error(`Second SQLite ${step} failed`);
                const reserved = [];
                let rawAttempts = 0;
                let catalogAttempts = 0;
                native.runtime = {
                    ...original,
                    async openReservedConnection(options, verify) {
                        if (++rawAttempts === 2 && step === 'raw reservation') throw failure;
                        const result = await original.openReservedConnection(options, verify);
                        reserved.push(result.connection);
                        return result;
                    },
                    async claimConnection(connection, options) {
                        const lease = await original.claimConnection(connection, options);
                        return {
                            ...lease,
                            get closed() { return lease.closed; },
                            execute(text, ...args) {
                                if (text.startsWith('CREATE TABLE main.__msq_meta(')
                                    && ++catalogAttempts === 2 && step === 'catalog creation') return Promise.reject(failure);
                                return lease.execute(text, ...args);
                            },
                        };
                    },
                };
                try {
                    const connecting = root.connect();
                    assert.equal(root.connect(), connecting);
                    assert.equal(root.connect(), connecting);
                    await assert.rejects(connecting, error => error === failure);
                } finally { native.runtime = original; }

                assert.equal(rawAttempts, 2);
                assert.equal(catalogAttempts, step === 'catalog creation' ? 2 : 0);
                assert.equal(reserved.length, step === 'catalog creation' ? 2 : 1);
                assert.ok(reserved.every(connection => connection.closed));
                assert.equal(host.closed, false);
                assert.throws(() => root.db(), { code: 'NOT_CONNECTED' });
                for (const filename of [primaryFile, archiveFile]) {
                    const observer = await native.open({ filename, create: false, readonly: true });
                    try {
                        assert.deepEqual((await observer.execute(
                            "SELECT name FROM sqlite_schema WHERE name GLOB '__msq_*'",
                        )).rows, []);
                    } finally { await observer.close(); }
                }

                const { collection } = await root.connect();
                const stock = collection('stock');
                const raw = root.db().raw();
                await stock.insertOne({ _id: 1, qty: 42 });
                const closing = root.close();
                assert.equal(root.close(), closing);
                await closing;
                assert.equal(raw.closed, true);
                assert.equal(host.closed, false);
                assert.deepEqual((await host.execute('SELECT id,qty FROM stock')).rows, [[1n, 42n]]);
                assert.throws(() => stock.findOne({ _id: 1 }), { code: 'CONNECTION_CLOSED' });
            } finally {
                try { await root?.close(); }
                finally { await host.close(); }
            }
        }));
    });
}

for (const format of ['cjs', 'esm']) {
    verifyStartupRetry(format, 'raw reservation');
    verifyStartupRetry(format, 'catalog creation');

    test(`${format} SQLite readonly file session rejects a write and returns the existing row`, requiresNative, () => withTemporaryDatabase(async filename => {
        const native = require('@monsqlize/sqlite-native');
        const Constructor = await facade(format);
        const seed = await native.open({ filename, create: true });
        try { await seed.execute('CREATE TABLE stock(id INTEGER PRIMARY KEY,qty INTEGER NOT NULL)'); }
        finally { await seed.close(); }
        const writer = runtime(Constructor, { source: { filename } });
        try { await (await writer.connect()).collection('stock').insertOne({ _id: 1, qty: 17 }); }
        finally { await writer.close(); }

        const reader = runtime(Constructor, { source: { filename }, readonly: true, create: false });
        try {
            const stock = (await reader.connect()).collection('stock');
            const tx = await reader.startSession();
            try {
                await tx.start();
                await assert.rejects(reader.db().sql('INSERT INTO stock(id,qty) VALUES(?,?)', [2, 20], { session: tx.session }),
                    error => error.code === 'INVALID_OPERATION' && error.details?.reason === 'READ_ONLY_SOURCE');
                assert.deepEqual(await stock.findOne({ _id: 1 }, { session: tx.session }), { _id: 1, qty: 17 });
                await tx.commit();
            } finally { await tx.end(); }
        } finally { await reader.close(); }

        const oracle = await native.open({ filename, readonly: true });
        try { assert.deepEqual((await oracle.execute('SELECT id,qty FROM stock')).rows, [[1n, 17n]]); }
        finally { await oracle.close(); }
    }));
}
