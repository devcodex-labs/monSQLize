import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import type MonSQLize from '../../../types/monsqlize';
import type { MonSQLizeError } from '../../../types/base';
import type { NativeConnection, NativeLease, NativeResult, NativeSnapshot } from '../../../src/adapters/sqlite/native';
import type { SQLBindings } from '../../../src/adapters/sqlite/sql-api';

const installed = (() => { try { require.resolve('@monsqlize/sqlite-native'); return true; } catch { return false; } })();
const options = { skip: !installed };
const cjs: typeof MonSQLize = require('../../../dist/cjs/index.cjs');
const { runPublicBusiness } = require('../../contracts/public-business.cjs');

for (const format of ['cjs', 'esm'] as const) {
    for (const caseId of ['public.document-roundtrip', 'public.transaction-abort', 'public.transaction-commit', 'public.with-transaction']) {
        test(format + ' default SQLite entry: ' + caseId, options, async t => {
            const native: { open(options: object): Promise<NativeConnection> } = require('@monsqlize/sqlite-native');
            const memory = { name: randomUUID() };
            const oracle = await native.open({ memory });
            t.after(() => oracle.close());
            const Constructor: typeof MonSQLize = format === 'cjs' ? cjs
                : (await import(pathToFileURL(resolve(__dirname, '../../../dist/esm/index.mjs')).href)).default;
            const result = await runPublicBusiness({ Constructor, caseId,
                config: { type: 'sqlite', databaseName: 'app', config: { source: { memory }, capture: { mode: 'off' } } } });
            assert.equal(result.namespace.db, 'app');
            if (caseId === 'public.transaction-abort') {
                const tables = await oracle.execute("SELECT name FROM sqlite_schema WHERE name = 'w10_public_items' AND type = 'table'");
                if (tables.rows.length) assert.deepEqual((await oracle.execute('SELECT doc FROM main.w10_public_items')).rows, []);
                return;
            }
            const { rows } = await oracle.execute('SELECT doc FROM main.w10_public_items');
            assert.equal(rows.length, 1);
            const encoded = rows[0]![0];
            assert.ok(typeof encoded === 'string');
            assert.deepEqual(JSON.parse(encoded), result.document);
        });
    }

    test(format + ' default SQLite entry: sqlite-native-sql-scalar', options, async t => {
        const native: {
            open(options: object): Promise<NativeConnection>;
            runtime: {
                bridgeAbi: number;
                claimConnection(connection: NativeConnection, options: object): Promise<NativeLease>;
                openReservedConnection(options: object, verify: (snapshot: NativeSnapshot) => void):
                    Promise<{ connection: NativeConnection; info: NativeSnapshot }>;
            };
        } = require('@monsqlize/sqlite-native');
        const scratch = await mkdtemp(resolve(await realpath(tmpdir()), 'monsqlize-sql-scalar-'));
        const close: Array<() => Promise<void>> = [];
        t.after(async () => {
            try {
                const results = await Promise.allSettled(close.map(action => action()));
                const errors = results.filter(result => result.status === 'rejected').map(result => result.reason);
                if (errors.length) throw new AggregateError(errors, 'SQLite file fixture cleanup failed');
            } finally { await rm(scratch, { recursive: true, force: true }); }
        });
        const filename = resolve(scratch, 'data.sqlite');
        const archiveName = resolve(scratch, 'archive.sqlite');
        const oracle = await native.open({ filename, create: true });
        close.push(() => oracle.close());
        const archive = await native.open({ filename: archiveName, create: true });
        close.push(() => archive.close());
        const Constructor: typeof MonSQLize = format === 'cjs' ? cjs
            : (await import(pathToFileURL(resolve(__dirname, '../../../dist/esm/index.mjs')).href)).default;
        const root = new Constructor({ type: 'sqlite', databaseName: 'app', config: {
            source: { filename }, databases: { archive: { filename: archiveName } }, journalMode: 'delete', capture: { mode: 'off' },
            mappings: Object.fromEntries(['app', 'archive'].map(name => [JSON.stringify([name, 'items']), {
                mode: 'table', table: 'items', key: { kind: 'scalar', columns: ['id'], codecs: ['number'] },
                fields: { value: { column: 'v', type: 'string' }, bytes: { column: 'b', type: 'binary' } },
            } as const])),
        } });
        close.unshift(() => root.close());
        await oracle.execute('CREATE TABLE items(id INTEGER PRIMARY KEY, v TEXT NOT NULL, b BLOB)');
        await archive.execute('CREATE TABLE items(id INTEGER PRIMARY KEY, v TEXT NOT NULL, b BLOB)');
        const minimum = -(2n ** 63n), maximum = 2n ** 63n - 1n;
        await oracle.execute('INSERT INTO items VALUES (?,?,?)', [minimum, 'native', null]);
        await archive.execute('INSERT INTO items VALUES (?,?,?)', [minimum, 'archive', null]);
        const actual: Array<{ file: string; channel: 'business' | 'raw'; text: string; bindings: unknown }> = [];
        const prepared: Array<{ file: string; channel: 'business' | 'raw'; text: string; names?: readonly (string | null)[] }> = [];
        const leases: Array<{ file: string; lease: NativeLease }> = [];
        const reserved: Array<{ file: string; connection: NativeConnection }> = [];
        let observing = false;
        const monitor = <T extends NativeConnection | NativeLease>(handle: T, file: string, channel: 'business' | 'raw'): T => ({
            ...handle,
            get closed() { return handle.closed; },
            async inspectSql(text: string, options?: Parameters<NativeConnection['inspectSql']>[1]) {
                const attempt: (typeof prepared)[number] = { file, channel, text };
                if (observing) prepared.push(attempt);
                const observation = await handle.inspectSql(text, options);
                attempt.names = observation.parameterNames;
                return observation;
            },
            async execute(text: string, bindings?: readonly unknown[], options?: Parameters<NativeConnection['execute']>[2]) {
                if (observing) actual.push({ file, channel, text, bindings });
                return handle.execute(text, bindings, options);
            },
        });
        const original = native.runtime;
        native.runtime = { ...original, async openReservedConnection(settings, verify) {
            const result = await original.openReservedConnection(settings, verify);
            const file = await realpath(result.info.filename);
            reserved.push({ file, connection: result.connection });
            return { ...result, connection: monitor(result.connection, file, 'raw') };
        }, async claimConnection(connection, settings) {
            const lease = await original.claimConnection(connection, settings);
            const file = await realpath(lease.info.filename);
            leases.push({ file, lease });
            return monitor(lease, file, 'business');
        } };
        try { await root.connect(); } finally { native.runtime = original; }
        const db = root.db();
        const bind = (text: string, bindings?: unknown) => db.sql(text, bindings as SQLBindings, { integers: 'bigint', rowMode: 'array' });
        const physical = await realpath(filename), archivePhysical = await realpath(archiveName);
        const catalogIds = new Set<string>();
        for (const [file, connection] of [[physical, oracle], [archivePhysical, archive]] as const) {
            const { rows } = await connection.execute('PRAGMA main.database_list');
            assert.equal(await realpath(String(rows.find(row => row[1] === 'main')?.[2])), file);
            assert.deepEqual((await connection.execute('PRAGMA main.table_xinfo(items)')).rows, [
                [0n, 'id', 'INTEGER', 0n, null, 1n, 0n], [1n, 'v', 'TEXT', 1n, null, 0n, 0n], [2n, 'b', 'BLOB', 0n, null, 0n, 0n],
            ]);
            assert.deepEqual((await connection.execute('SELECT name,type FROM main.sqlite_schema ORDER BY name')).rows,
                [['__msq_meta', 'table'], ['items', 'table']]);
            const metadata = (await connection.execute('SELECT uuid,generation,physicalBinding,engineBuildHash FROM main.__msq_meta')).rows;
            assert.equal(metadata.length, 1);
            const [uuid, generation, binding, engine] = metadata[0]!;
            const info = leases.find(item => item.file === file)?.lease.info;
            assert(typeof uuid === 'string' && uuid.length > 0);
            catalogIds.add(uuid);
            assert.equal(generation, 1n);
            assert.equal(binding, info?.identity);
            assert.equal(engine, info?.engineBuildHash);
        }
        assert.equal(catalogIds.size, 2);
        assert.deepEqual(leases.map(item => item.file).sort(), [physical, archivePhysical].sort());
        assert.deepEqual(reserved.map(item => item.file).sort(), [physical, archivePhysical].sort());
        assert.equal(new Set(reserved.map(item => item.connection)).size, 2);
        observing = true;
        const insert = 'INSERT INTO items VALUES (?1,?2,?3) RETURNING id,v,b;';
        const blob = new Uint8Array([0, 127, 255]);
        const text = "from SDK '中文𠮷";
        const inserted = await bind(insert, [maximum, text, blob]);
        assert.deepEqual(inserted, { columns: ['id', 'v', 'b'], rows: [[maximum, text, blob]], changes: 1n, lastInsertRowid: maximum });
        const update = 'UPDATE items SET v=:v,b=$value WHERE id=@id RETURNING id,v';
        assert.deepEqual((await bind(update, { '@id': maximum, '$value': blob, ':v': 'updated' })).rows, [[maximum, 'updated']]);
        const lookup = "SELECT id,v,'? @ignored' AS literal FROM items WHERE id=?; -- :comment";
        assert.deepEqual(await bind(lookup, [minimum]), { columns: ['id', 'v', 'literal'], rows: [[minimum, 'native', '? @ignored']],
            changes: 0n, lastInsertRowid: null });
        const empty = await bind(lookup, [0n]);
        assert.deepEqual(empty.columns, ['id', 'v', 'literal']);
        assert.deepEqual(empty.rows, []);
        const numbered = 'SELECT ?2 AS second,? AS third,?2 AS again';
        assert.deepEqual((await bind(numbered, [null, 7n, 8n])).rows, [[7n, 8n, 7n]]);
        const repeated = 'SELECT :a AS first,:a AS again,@b AS second';
        assert.deepEqual((await bind(repeated, { '@b': 1.25, ':a': text })).rows, [[text, text, 1.25]]);
        const nullable = 'SELECT ? AS value';
        assert.deepEqual((await bind(nullable, [null])).rows, [[null]]);
        const noParameters = 'SELECT 1 AS value';
        assert.deepEqual((await bind(noParameters)).rows, [[1n]]);
        assert.deepEqual((await bind(noParameters, [])).rows, [[1n]]);
        assert.deepEqual(prepared, [
            { file: physical, text: insert, names: ['?1', '?2', '?3'] },
            { file: physical, text: update, names: [':v', '$value', '@id'] },
            { file: physical, text: lookup, names: [null] },
            { file: physical, text: lookup, names: [null] },
            { file: physical, text: numbered, names: [null, '?2', null] },
            { file: physical, text: repeated, names: [':a', '@b'] },
            { file: physical, text: nullable, names: [null] },
            { file: physical, text: noParameters, names: [] },
            { file: physical, text: noParameters, names: [] },
        ].map(call => ({ ...call, channel: 'business' })));
        assert.deepEqual(actual.find(item => item.text === insert)?.bindings, [maximum, text, blob]);
        assert.deepEqual(actual.find(item => item.text === update)?.bindings, ['updated', blob, maximum]);
        const before = await oracle.execute('SELECT id,v,b FROM items ORDER BY id');
        assert.deepEqual(before.rows, [[minimum, 'native', null], [maximum, 'updated', Buffer.from(blob)]]);

        const positional = 'UPDATE items SET v=? WHERE id=?';
        const named = 'UPDATE items SET v=:value WHERE id=@id';
        const sparse = new Array(2);
        sparse[1] = maximum;
        const control = new Set([
            'BEGIN IMMEDIATE', 'BEGIN', 'ROLLBACK', 'SELECT 1',
            'SELECT name,type,rootpage,sql,tbl_name FROM main.sqlite_schema ORDER BY name', 'PRAGMA main.table_list',
            "SELECT type,sql FROM main.sqlite_schema WHERE name='__msq_catalog' COLLATE NOCASE LIMIT 2",
        ]);
        for (const [sql, bindings, canPrepare] of [
            [positional, null, false],
            [positional, undefined, true], [positional, ['bad'], true], [positional, ['bad', maximum, 0n], true],
            [positional, [true, maximum], false], [positional, [new Date(0), maximum], false],
            [positional, [{ value: 'bad' }, maximum], false], [positional, [undefined, maximum], false],
            [positional, [Number.MAX_SAFE_INTEGER + 1, maximum], false], [positional, [NaN, maximum], false],
            [positional, [Infinity, maximum], false], [positional, [-Infinity, maximum], false],
            [positional, sparse, false], [positional, ['bad', maximum + 1n], false], [positional, ['bad', minimum - 1n], false],
            [named, { ':value': 'bad' }, true], [named, { ':value': 'bad', '@id': maximum, '$extra': 0n }, true],
            [named, { value: 'bad', id: maximum }, false], ['UPDATE items SET v=:value WHERE id=?', ['bad', maximum], false],
            ['UPDATE items SET v=?2 WHERE id=?3', ['unused', 'bad', maximum], true],
        ] as const) {
            const beforeExec = actual.length;
            const beforePrepare: number = prepared.length;
            await assert.rejects(bind(sql, bindings), (error: MonSQLizeError) =>
                error.code === 'SQL_BINDING_INVALID' && error.context?.phase === 'validate' && error.context?.outcome === 'not-started');
            const names = sql === positional ? [null, null] : sql === named ? [':value', '@id'] : [null, '?2', '?3'];
            assert.deepEqual(prepared.slice(beforePrepare), canPrepare ? [
                { file: physical, channel: 'business', text: sql, names },
            ] : [], sql);
            const dispatched = actual.slice(beforeExec);
            for (const call of dispatched) {
                assert.equal(call.file, physical);
                assert.equal(call.channel, 'business');
                assert(control.has(call.text), call.text);
                assert.deepEqual(call.bindings ?? [], [], call.text);
            }
        }
        for (const sql of ['-- comment without statement', 'UPDATE items SET v=? WHERE id=?\0',
            'UPDATE items SET v=? WHERE id=?; SELECT id FROM items']) {
            const beforeExec = actual.length;
            const beforePrepare: number = prepared.length;
            await assert.rejects(bind(sql, ['bad', maximum]), (error: MonSQLizeError) =>
                error.code === 'INVALID_ARGUMENT' && error.context?.outcome === 'not-started');
            assert.equal(actual.length, beforeExec);
            assert.equal(prepared.length, beforePrepare);
        }
        assert.deepEqual((await oracle.execute('SELECT id,v,b FROM items ORDER BY id')).rows, before.rows);
        assert.deepEqual((await bind(lookup, [maximum])).rows, [[maximum, 'updated', '? @ignored']]);

        const scoped = await root.db('archive').sql(lookup, [minimum], { integers: 'bigint', rowMode: 'array' });
        assert.deepEqual(scoped.rows, [[minimum, 'archive', '? @ignored']]);
        assert.equal(prepared[prepared.length - 1]?.file, archivePhysical);
        const lookups = actual.filter(call => call.text === lookup);
        assert.equal(lookups[lookups.length - 1]?.file, archivePhysical);
        const rawSql = 'SELECT id,v FROM items ORDER BY id';
        const rawBefore = actual.length;
        const rootRaw = root.db('archive').raw() as NativeConnection;
        assert.deepEqual((await rootRaw.execute(rawSql)).rows, [[minimum, 'archive']]);
        assert.deepEqual(actual.slice(rawBefore), [{ file: archivePhysical, channel: 'raw', text: rawSql, bindings: undefined }]);
        const tx = await root.startSession();
        try {
            await tx.start();
            const beforeExec = actual.length, beforePrepare = prepared.length;
            await assert.rejects(root.db('archive').sql(lookup, [minimum], { session: tx.session }), {
                code: 'TRANSACTION_SCOPE_MISMATCH',
            });
            assert.equal(actual.length, beforeExec);
            assert.equal(prepared.length, beforePrepare);
            await tx.abort();
        } finally { await tx.end(); }
        assert.deepEqual((await archive.execute('SELECT id,v FROM items')).rows, [[minimum, 'archive']]);
        for (const connection of [oracle, archive]) {
            await connection.execute('BEGIN IMMEDIATE');
            await connection.execute('ROLLBACK');
        }
        await root.close();
        for (const { lease } of leases) assert.equal(lease.closed, true);
        for (const { connection } of reserved) assert.equal(connection.closed, true);
        for (const connection of [oracle, archive]) {
            await connection.execute('BEGIN IMMEDIATE');
            await connection.execute('ROLLBACK');
        }
        const version = (await oracle.execute('SELECT sqlite_version()')).rows[0]?.[0];
        assert(typeof version === 'string' && /^\d+\.\d+\.\d+$/.test(version));
        const entry = require.resolve('@monsqlize/sqlite-native');
        const binding = require.resolve(resolve(dirname(entry), 'prebuild', process.platform + '-' + process.arch, 'binding.node'));
        assert(require.cache[entry]?.loaded && require.cache[binding]?.loaded);
        const hash = async (file: string) => createHash('sha256').update(await readFile(file)).digest('hex');
        t.diagnostic('monsqlize-native-sqlite ' + [format, version, native.runtime.bridgeAbi,
            await hash(entry), await hash(binding), leases.find(item => item.file === physical)?.lease.info.engineBuildHash].join(' '));
    });

    test(format + ' default SQLite entry: sqlite-native-sql-result', options, async t => {
        const native: {
            open(options: object): Promise<NativeConnection>;
            runtime: {
                bridgeAbi: number;
                claimConnection(connection: NativeConnection, options: object): Promise<NativeLease>;
                openReservedConnection(options: object, verify: (snapshot: NativeSnapshot) => void):
                    Promise<{ connection: NativeConnection; info: NativeSnapshot }>;
            };
        } = require('@monsqlize/sqlite-native');
        const scratch = await mkdtemp(resolve(await realpath(tmpdir()), 'msq-sql-result-'));
        const filename = resolve(scratch, 'results.sqlite');
        const Constructor: typeof MonSQLize = format === 'cjs' ? cjs
            : (await import(pathToFileURL(resolve(__dirname, '../../../dist/esm/index.mjs')).href)).default;
        const root = new Constructor({ type: 'sqlite', databaseName: 'app', config: {
            source: { filename }, journalMode: 'wal', capture: { mode: 'off' },
            mappings: { '["app","items"]': { mode: 'table', table: 'result_items',
                key: { kind: 'scalar', columns: ['id'], codecs: ['number'] },
                fields: { exact: { column: 'exact', type: 'string' }, amount: { column: 'amount', type: 'number' },
                    bytes: { column: 'bytes', type: 'binary' } } } },
        } });
        let oracle: NativeConnection | undefined;
        t.after(async () => {
            try {
                const closed = await Promise.allSettled([root.close(), oracle?.close()]);
                const failures = closed.filter(result => result.status === 'rejected').map(result => result.reason);
                if (failures.length) throw new AggregateError(failures, 'SQLite result fixture cleanup failed');
            } finally { await rm(scratch, { recursive: true, force: true }); }
        });
        const independent = oracle = await native.open({ filename, create: true });
        await independent.execute('CREATE TABLE result_items(id INTEGER PRIMARY KEY,exact TEXT,amount REAL,bytes BLOB)');
        await independent.execute('CREATE TABLE result_effects(value INTEGER)');
        await independent.execute('CREATE TABLE result_keys(id TEXT PRIMARY KEY, value TEXT) WITHOUT ROWID');
        const large = 9007199254740993n, bytes = new Uint8Array([0, 127, 255]);
        await independent.execute('INSERT INTO result_items VALUES (?,?,?,?),(?,?,?,?)',
            [1n, '0.1000', 0.25, bytes, large, '12.3400', 1.25, bytes]);
        await independent.execute('CREATE TRIGGER result_effect AFTER UPDATE ON result_items BEGIN INSERT INTO result_effects VALUES (NEW.id); END');

        const tracked = new Set<string>();
        const attempts: string[] = [], prepared: string[] = [];
        const acknowledged: { text: string; result: NativeResult }[] = [];
        const allExecutions: { channel: 'business' | 'raw'; text: string; bindings?: readonly unknown[] }[] = [];
        let observeAll = false;
        const monitor = <T extends NativeConnection | NativeLease>(captured: T, channel: 'business' | 'raw'): T => ({
            ...captured,
            get closed() { return captured.closed; },
            async inspectSql(text: string, settings?: Parameters<NativeConnection['inspectSql']>[1]) {
                if (tracked.has(text)) prepared.push(text);
                return captured.inspectSql(text, settings);
            },
            async execute(text: string, bindings?: readonly unknown[], options?: Parameters<NativeConnection['execute']>[2]) {
                if (observeAll) allExecutions.push({ channel, text, bindings });
                if (tracked.has(text)) attempts.push(text);
                const result = await captured.execute(text, bindings, options);
                if (tracked.has(text)) acknowledged.push({ text, result });
                return result;
            },
        });
        let lease: NativeLease | undefined;
        let rawHandle: NativeConnection | undefined;
        const original = native.runtime;
        native.runtime = { ...original,
            async claimConnection(connection, settings) {
                lease = await original.claimConnection(connection, settings);
                return monitor(lease, 'business');
            },
            async openReservedConnection(settings, verify) {
                const reserved = await original.openReservedConnection(settings, verify);
                rawHandle = reserved.connection;
                return { ...reserved, connection: monitor(rawHandle, 'raw') };
            },
        };
        try { await root.connect(); } finally { native.runtime = original; }
        const db = root.db();
        const nativeRows = () => independent.execute('SELECT id,exact,amount,bytes FROM result_items ORDER BY id');
        const physical = await realpath(filename);
        const { rows: databases } = await independent.execute('PRAGMA main.database_list');
        assert.equal(await realpath(String(databases.find(row => row[1] === 'main')?.[2])), physical);
        assert.equal(await realpath(lease!.info.filename), physical);
        assert.deepEqual((await independent.execute('PRAGMA main.table_xinfo(result_items)')).rows,
            [[0n, 'id', 'INTEGER', 0n, null, 1n, 0n], [1n, 'exact', 'TEXT', 0n, null, 0n, 0n],
                [2n, 'amount', 'REAL', 0n, null, 0n, 0n], [3n, 'bytes', 'BLOB', 0n, null, 0n, 0n]]);
        const catalog = (await independent.execute('SELECT name,type FROM main.sqlite_schema ORDER BY name')).rows;
        assert.deepEqual(catalog, [['__msq_meta', 'table'], ['result_effect', 'trigger'], ['result_effects', 'table'],
            ['result_items', 'table'], ['result_keys', 'table']]);
        const pairs = 'SELECT id AS x,exact AS x,amount AS r,bytes AS b FROM result_items WHERE id>=?2 ORDER BY id';
        const array = await db.sql(pairs, [null, large], { rowMode: 'array', integers: 'bigint' });
        assert.deepEqual(array, { columns: ['x', 'x', 'r', 'b'], rows: [[large, '12.3400', 1.25, bytes]], changes: 0n, lastInsertRowid: null });
        const independentPair = await independent.execute(pairs, [null, large]);
        assert.deepEqual(independentPair.columns, array.columns);
        assert.deepEqual(independentPair.rows, [[large, '12.3400', 1.25, Buffer.from(bytes)]]);
        const noRows = await db.sql(pairs, [null, large + 1n], { rowMode: 'array', integers: 'bigint' });
        assert.deepEqual(noRows, { columns: array.columns, rows: [], changes: 0n, lastInsertRowid: null });
        const named = 'SELECT id,exact FROM result_items WHERE exact=:text AND id>=@low AND id<=$high';
        assert.deepEqual((await db.sql(named, { '$high': large, '@low': 0, ':text': '0.1000' })).rows, [{ id: 1, exact: '0.1000' }]);
        for (const invalid of [false, new Date(0), {}, 2n ** 63n]) {
            await assert.rejects(db.sql(pairs, [null, invalid] as never, { rowMode: 'array' }), { code: 'SQL_BINDING_INVALID' });
        }

        const duplicate = "UPDATE result_items SET exact='would-write' WHERE id=1 RETURNING id AS same,exact AS same";
        const badDecode = "UPDATE result_items SET exact='would-rollback' RETURNING id,exact";
        const wideRead = 'SELECT id FROM result_items ORDER BY id';
        await assert.rejects(db.sql(pairs, [null, large]), { code: 'SQL_RESULT_AMBIGUOUS' });
        for (const sql of [duplicate, badDecode, wideRead]) tracked.add(sql);
        const checkFailure = (code: string, phase: string, outcome: string) => (error: MonSQLizeError) => {
            assert.equal(error.code, code);
            assert.equal(error.context?.phase, phase);
            assert.equal(error.context?.outcome, outcome);
            assert.equal(error.context?.partialResult, undefined);
            return true;
        };
        const before = await nativeRows();
        await assert.rejects(db.sql(duplicate), checkFailure('SQL_RESULT_AMBIGUOUS', 'validate', 'not-started'));
        assert.deepEqual(prepared, [duplicate]);
        assert.deepEqual(attempts, []);
        for (const rowMode of [null, 'invalid']) {
            await assert.rejects(db.sql(duplicate, [], { rowMode } as never), checkFailure('INVALID_ARGUMENT', 'validate', 'not-started'));
        }
        assert.deepEqual(prepared, [duplicate]);
        assert.deepEqual(attempts, []);
        await assert.rejects(db.sql(wideRead), checkFailure('VALUE_DECODE_FAILED', 'execute', 'rolled-back'));
        assert.deepEqual(acknowledged[acknowledged.length - 1]?.result.rows, [[1n], [large]]);
        await assert.rejects(db.sql(badDecode), checkFailure('VALUE_DECODE_FAILED', 'execute', 'rolled-back'));
        assert.deepEqual(attempts, [wideRead, badDecode]);
        const mutation = acknowledged[acknowledged.length - 1];
        assert.equal(mutation?.text, badDecode);
        assert.equal(mutation?.result.changes, 2n);
        assert.deepEqual(mutation?.result.rows, [[1n, 'would-rollback'], [large, 'would-rollback']]);
        assert.deepEqual((await nativeRows()).rows, before.rows);
        assert.deepEqual((await independent.execute('SELECT value FROM result_effects')).rows, []);

        const inserted = await db.sql('INSERT INTO result_items(exact,amount,bytes) VALUES (?,?,?) RETURNING id', ['fresh', 2.5, bytes], { integers: 'bigint' });
        assert.equal(inserted.changes, 1n);
        const id = inserted.lastInsertRowid;
        assert.equal(id, large + 1n);
        assert.deepEqual(inserted.rows, [{ id }]);
        assert.deepEqual((await independent.execute('SELECT id,exact,bytes FROM result_items WHERE id=?', [id])).rows, [[id, 'fresh', Buffer.from(bytes)]]);
        const unchanged = await db.sql('UPDATE result_items SET exact=exact WHERE id=?', [id]);
        assert.deepEqual(unchanged, { columns: [], rows: [], changes: 1n, lastInsertRowid: null });
        assert.deepEqual((await independent.execute('SELECT value FROM result_effects')).rows, [[id]]);
        const other = await db.sql("INSERT INTO result_keys VALUES ('key','no rowid')");
        assert.deepEqual(other, { columns: [], rows: [], changes: 1n, lastInsertRowid: null });
        assert.deepEqual((await independent.execute('SELECT id,value FROM result_keys')).rows, [['key', 'no rowid']]);
        const readAgain = await db.sql('SELECT id FROM result_items WHERE id=?', [id], { integers: 'bigint' });
        assert.deepEqual(readAgain, { columns: ['id'], rows: [{ id }], changes: 0n, lastInsertRowid: null });
        const removed = await db.sql('DELETE FROM result_items WHERE id=?', [id]);
        assert.deepEqual(removed, { columns: [], rows: [], changes: 1n, lastInsertRowid: null });
        assert.deepEqual((await nativeRows()).rows, before.rows);
        await independent.execute('CREATE TABLE unprotected_effect(id INTEGER PRIMARY KEY, note TEXT)');
        await independent.execute('CREATE VIEW unprotected_result AS SELECT id,note FROM unprotected_effect');
        await independent.execute('CREATE TRIGGER unprotected_insert INSTEAD OF INSERT ON unprotected_result '
            + 'BEGIN INSERT INTO unprotected_effect VALUES(NEW.id,NEW.note); END');
        const unproved = 'INSERT INTO unprotected_result VALUES (?,?) RETURNING id,note';
        const payload = [1n, 'native first'] as const;
        await independent.execute('BEGIN IMMEDIATE');
        try {
            assert.deepEqual((await independent.execute(unproved, payload)).rows, [[1n, 'native first']]);
            assert.deepEqual((await independent.execute('SELECT id,note FROM unprotected_effect')).rows, [[1n, 'native first']]);
        } finally { await independent.execute('ROLLBACK'); }
        const nativeObject = (await independent.execute('SELECT id,note FROM unprotected_effect')).rows;
        const nativeView = (await independent.execute('SELECT id,note FROM unprotected_result')).rows;
        assert.deepEqual(nativeObject, []);
        assert.deepEqual(nativeView, []);
        const allowed = new Set([
            'BEGIN IMMEDIATE', 'BEGIN', 'ROLLBACK',
            'SELECT name,type,rootpage,sql,tbl_name FROM main.sqlite_schema ORDER BY name', 'PRAGMA main.table_list',
        ]);
        tracked.add(unproved);
        observeAll = true;
        try {
            await assert.rejects(db.sql(unproved, payload), checkFailure('SQL_POLICY_UNRESOLVED', 'validate', 'not-started'));
        } finally { observeAll = false; }
        assert.equal(attempts.length, 2);
        for (const call of allExecutions) {
            assert.equal(call.channel, 'business');
            assert(allowed.has(call.text), call.text);
            assert.deepEqual(call.bindings ?? [], [], call.text);
        }
        assert.deepEqual((await independent.execute('SELECT id,note FROM unprotected_effect')).rows, nativeObject);
        assert.deepEqual((await independent.execute('SELECT id,note FROM unprotected_result')).rows, nativeView);
        assert.deepEqual((await nativeRows()).rows, before.rows);
        await independent.execute('BEGIN IMMEDIATE');
        await independent.execute('ROLLBACK');
        await root.close();
        assert.equal(lease?.closed, true);
        assert.equal(rawHandle?.closed, true);
        await independent.execute('BEGIN IMMEDIATE');
        await independent.execute('ROLLBACK');
        const version = (await independent.execute('SELECT sqlite_version()')).rows[0]?.[0];
        const entry = require.resolve('@monsqlize/sqlite-native');
        const binding = require.resolve(resolve(dirname(entry), 'prebuild', process.platform + '-' + process.arch, 'binding.node'));
        assert(require.cache[entry]?.loaded && require.cache[binding]?.loaded);
        const hash = async (file: string) => createHash('sha256').update(await readFile(file)).digest('hex');
        t.diagnostic('monsqlize-native-sqlite result ' + [format, version, native.runtime.bridgeAbi,
            await hash(entry), await hash(binding), lease?.info.engineBuildHash].join(' '));
    });

    test(format + ' default SQLite entry: sqlite-native-sql-prepared-script', options, async t => {
        const native: {
            open(options: object): Promise<NativeConnection>;
            runtime: { bridgeAbi: number; claimConnection(connection: NativeConnection, options: object): Promise<NativeLease> };
        } = require('@monsqlize/sqlite-native');
        const scratch = await mkdtemp(resolve(await realpath(tmpdir()), 'monsqlize-script-contract-'));
        const close: Array<() => Promise<void>> = [];
        t.after(async () => {
            try {
                const results = await Promise.allSettled(close.map(action => action()));
                const errors = results.filter(result => result.status === 'rejected').map(result => result.reason);
                if (errors.length) throw new AggregateError(errors, 'SQLite prepared fixture cleanup failed');
            } finally { await rm(scratch, { recursive: true, force: true }); }
        });
        const filename = resolve(scratch, 'script.sqlite');
        const oracle = await native.open({ filename, create: true });
        close.push(() => oracle.close());
        const Constructor: typeof MonSQLize = format === 'cjs' ? cjs
            : (await import(pathToFileURL(resolve(__dirname, '../../../dist/esm/index.mjs')).href)).default;
        const root = new Constructor({ type: 'sqlite', databaseName: 'app', config: {
            source: { filename }, journalMode: 'wal', capture: { mode: 'off' },
            mappings: { '["app","items"]': { mode: 'table', table: 'script_items',
                key: { kind: 'scalar', columns: ['id'], codecs: ['number'] },
                fields: { value: { column: 'v', type: 'string' } } } },
        } });
        close.unshift(() => root.close());
        await oracle.execute('CREATE TABLE script_items(id INTEGER PRIMARY KEY, v TEXT NOT NULL)');
        await oracle.execute("INSERT INTO script_items VALUES (1,'native'),(2,'second')");
        const business: string[] = [];
        let nativePrepares = 0;
        let tracing = false;
        const metadata = new Set([
            'BEGIN IMMEDIATE', 'BEGIN', 'COMMIT', 'ROLLBACK', 'SELECT 1',
            'SELECT name,type,rootpage,sql,tbl_name FROM main.sqlite_schema ORDER BY name', 'PRAGMA main.table_list',
            "SELECT type,sql FROM main.sqlite_schema WHERE name='__msq_catalog' COLLATE NOCASE LIMIT 2",
        ]);
        let businessLease: NativeLease | undefined;
        const original = native.runtime;
        native.runtime = { ...original, async claimConnection(connection, settings) {
            const lease = await original.claimConnection(connection, settings);
            businessLease = lease;
            return {
                ...lease,
                get closed() { return lease.closed; },
                async inspectSql(...args) {
                    nativePrepares++;
                    return lease.inspectSql(...args);
                },
                async execute(...args) {
                    const [text, bindings] = args;
                    if (tracing) {
                        if (metadata.has(text) || /^(?:SAVEPOINT|ROLLBACK TO|RELEASE) "__msq_sql_[0-9a-f]{32}"$/.test(text)) {
                            assert.deepEqual(bindings ?? [], [], text);
                        } else business.push(text);
                    }
                    return lease.execute(...args);
                },
            };
        } };
        try { await root.connect(); } finally { native.runtime = original; }
        const db = root.db();
        const nativeRows = async () => (await oracle.execute('SELECT id,v FROM script_items ORDER BY id')).rows;
        const lookup = await db.prepare('SELECT id,v FROM script_items WHERE id>=? ORDER BY id');
        assert.deepEqual((await lookup.execute([2])).rows, [{ id: 2, v: 'second' }]);
        const all = [];
        for await (const row of lookup.iterate([1])) all.push(row);
        assert.deepEqual(all, [{ id: 1, v: 'native' }, { id: 2, v: 'second' }]);
        const read = lookup.iterate([1])[Symbol.asyncIterator]();
        try {
            assert.deepEqual(await read.next(), { done: false, value: { id: 1, v: 'native' } });
            await assert.rejects(lookup.execute([2]), { code: 'STATEMENT_BUSY' });
        } finally { await read.return!(); }
        assert.deepEqual((await lookup.execute([1])).rows, [{ id: 1, v: 'native' }, { id: 2, v: 'second' }]);
        const open = lookup.iterate([1])[Symbol.asyncIterator]();
        assert.equal((await open.next()).done, false);
        const finalized = lookup.finalize();
        assert.equal(lookup.finalize(), finalized);
        await finalized;
        assert.equal(lookup.closed, true);
        await assert.rejects(lookup.execute([1]), { code: 'STATEMENT_CLOSED' });

        const update = await db.prepare('UPDATE script_items SET v=? RETURNING id');
        const write = update.iterate(['discard'])[Symbol.asyncIterator]();
        try { assert.equal((await write.next()).done, false); }
        finally { await write.return!(); }
        assert.deepEqual(await nativeRows(), [[1n, 'native'], [2n, 'second']]);
        await update.finalize();

        const named = await db.prepare('SELECT id,v FROM script_items WHERE id=:id AND v=$value AND id>=@min');
        assert.deepEqual((await named.execute({ '$value': 'second', '@min': 1, ':id': 2 })).rows, [{ id: 2, v: 'second' }]);
        await assert.rejects(named.execute({ id: 2, '$value': 'second', '@min': 1 } as never), { code: 'SQL_BINDING_INVALID' });
        await named.finalize();
        const numbered = await db.prepare('SELECT id FROM script_items WHERE id=?2');
        assert.deepEqual((await numbered.execute([null, 2n])).rows, [{ id: 2 }]);
        for (const value of [true, new Date(0), {}, 2n ** 63n]) {
            await assert.rejects(numbered.execute([null, value] as never), { code: 'SQL_BINDING_INVALID' });
        }
        await numbered.finalize();
        const { rows: databases } = await oracle.execute('PRAGMA main.database_list');
        assert.equal(await realpath(String(databases.find(row => row[1] === 'main')?.[2])), await realpath(filename));
        assert.deepEqual((await oracle.execute('PRAGMA main.table_xinfo(script_items)')).rows, [
            [0n, 'id', 'INTEGER', 0n, null, 1n, 0n], [1n, 'v', 'TEXT', 1n, null, 0n, 0n],
        ]);
        assert.deepEqual((await oracle.execute('SELECT name,type FROM main.sqlite_schema ORDER BY name')).rows,
            [['__msq_meta', 'table'], ['script_items', 'table']]);

        tracing = true;
        for (const atomic of [true, false]) {
            const id = atomic ? 10 : 20;
            const prefix = { text: `INSERT INTO script_items VALUES (${id},'prefix')` };
            const conflict = { text: `INSERT INTO script_items VALUES (${id},'conflict')` };
            const sentinel = { text: `INSERT INTO script_items VALUES (${id + 1},'sentinel')` };
            const before = business.length;
            await assert.rejects(db.sql([prefix, conflict, sentinel], { atomic }), (error: MonSQLizeError) => {
                assert.equal(error.code, 'DUPLICATE_KEY');
                assert.equal(error.context?.statementIndex, 1);
                assert.equal(error.context?.outcome, atomic ? 'rolled-back' : 'partial');
                assert.deepEqual(error.context?.partialResult, atomic ? [] : [
                    { columns: [], rows: [], changes: 1n, lastInsertRowid: BigInt(id) },
                ]);
                return true;
            });
            assert.deepEqual(business.slice(before), [prefix.text, conflict.text]);
            assert.deepEqual(await nativeRows(), atomic ? [[1n, 'native'], [2n, 'second']] : [[1n, 'native'], [2n, 'second'], [20n, 'prefix']]);
        }
        const unsupported = { text: "INSERT INTO script_items VALUES (30,'unsupported')" };
        const before = business.length;
        await assert.rejects(db.sql([unsupported, { text: 'PRAGMA user_version' }], { atomic: true }),
            { code: 'SQL_POLICY_UNRESOLVED' });
        assert.equal(business.length, before);
        tracing = false;

        for (const atomic of [true, false]) {
            const tx = await root.startSession();
            try {
                await tx.start();
                const session = tx.session;
                const id = atomic ? 50 : 60;
                const outer = id - 1;
                await db.sql("INSERT INTO script_items VALUES (?,'outer')", [outer], { session });
                const prefix = { text: `INSERT INTO script_items VALUES (${id},'prefix')` };
                const conflict = { text: `INSERT INTO script_items VALUES (${id},'conflict')` };
                const sentinel = { text: `INSERT INTO script_items VALUES (${id + 1},'sentinel')` };
                const persisted = await nativeRows();
                const from = business.length;
                tracing = true;
                try {
                    await assert.rejects(db.sql([prefix, conflict, sentinel], { atomic, session }), (error: MonSQLizeError) => {
                        assert.equal(error.code, 'DUPLICATE_KEY');
                        assert.equal(error.context?.statementIndex, 1);
                        assert.equal(error.context?.outcome, atomic ? 'rolled-back' : 'partial');
                        assert.equal(error.context?.transactionId, session.id);
                        assert.deepEqual(error.context?.partialResult, atomic ? [] : [
                            { columns: [], rows: [], changes: 1n, lastInsertRowid: BigInt(id) },
                        ]);
                        return true;
                    });
                } finally { tracing = false; }
                assert.deepEqual(business.slice(from), [prefix.text, conflict.text]);
                const local = () => db.sql('SELECT id,v FROM script_items WHERE id>=? ORDER BY id', [outer], { session });
                assert.deepEqual((await local()).rows, atomic ? [{ id: outer, v: 'outer' }]
                    : [{ id: outer, v: 'outer' }, { id, v: 'prefix' }]);
                assert.deepEqual(await nativeRows(), persisted);
                const later = await db.sql([{ text: "INSERT INTO script_items VALUES (?,'later')", bindings: [id + 2] }], { session });
                assert.equal(later.outcome, 'pending');
                assert.deepEqual(later.results, [{ columns: [], rows: [], changes: 1n, lastInsertRowid: BigInt(id + 2) }]);
                assert.deepEqual(await nativeRows(), persisted);
                if (atomic) {
                    await tx.commit();
                    assert.deepEqual(await nativeRows(), [...persisted, [BigInt(outer), 'outer'], [BigInt(id + 2), 'later']]);
                } else {
                    await tx.abort();
                    assert.deepEqual(await nativeRows(), persisted);
                }
            } finally { await tx.end(); }
        }

        const interrupted = await root.startSession();
        try {
            await interrupted.start();
            const session = interrupted.session;
            await db.sql("INSERT INTO script_items VALUES (69,'outer')", [], { session });
            const prefix = { text: "INSERT INTO script_items VALUES (70,'prefix')" };
            const conflict = { text: "INSERT OR ROLLBACK INTO script_items VALUES (70,'conflict')" };
            const sentinel = { text: "INSERT INTO script_items VALUES (71,'sentinel')" };
            const persisted = await nativeRows();
            const from = business.length;
            tracing = true;
            try {
                await assert.rejects(db.sql([prefix, conflict, sentinel], { session }), (error: MonSQLizeError) => {
                    assert.equal(error.code, 'DUPLICATE_KEY');
                    assert.equal(error.context?.statementIndex, 1);
                    assert.equal(error.context?.outcome, 'rolled-back');
                    assert.equal(error.context?.transactionId, session.id);
                    assert.deepEqual(error.context?.partialResult, []);
                    return true;
                });
            } finally { tracing = false; }
            assert.deepEqual(business.slice(from), [prefix.text, conflict.text]);
            assert.deepEqual(await nativeRows(), persisted);
            await interrupted.abort();
        } finally { await interrupted.end(); }

        const tx = await root.startSession();
        try {
            await tx.start();
            const result = await db.sql([{ text: "INSERT INTO script_items VALUES (40,'pending')" }], { atomic: true, session: tx.session });
            assert.equal(result.outcome, 'pending');
            assert.deepEqual(result.results, [{ columns: [], rows: [], changes: 1n, lastInsertRowid: 40n }]);
            assert.deepEqual((await db.sql('SELECT id FROM script_items WHERE id=40', [], { session: tx.session })).rows, [{ id: 40 }]);
            assert.deepEqual((await oracle.execute('SELECT id FROM script_items WHERE id=40')).rows, []);
            await tx.abort();
        } finally { await tx.end(); }
        assert.deepEqual((await oracle.execute('SELECT id FROM script_items WHERE id=40')).rows, []);

        const stable = await db.prepare('SELECT id FROM script_items WHERE v=?');
        for (const ddl of [
            'CREATE INDEX native_script_value ON script_items(v)',
            'CREATE TABLE native_independent (key TEXT UNIQUE)',
            'CREATE TABLE independent_fk (id INTEGER PRIMARY KEY, parent TEXT REFERENCES native_independent(key))',
            'CREATE UNIQUE INDEX native_unrelated_index ON native_independent(key)',
            'CREATE TRIGGER native_independent_trigger AFTER INSERT ON native_independent BEGIN SELECT 1; END',
            'DROP TRIGGER native_independent_trigger',
            'DROP INDEX native_script_value',
            'DROP TABLE independent_fk',
            'DROP TABLE native_independent',
            'CREATE TABLE native_new_allocator (id INTEGER PRIMARY KEY AUTOINCREMENT)',
        ]) {
            await oracle.execute(ddl);
            assert.deepEqual((await stable.execute(['native'])).rows, [{ id: 1 }], ddl);
        }
        const literal = await db.prepare("SELECT id FROM script_items WHERE v='marker'");
        const projectionLiteral = await db.prepare("SELECT 'marker' AS label FROM script_items WHERE id=1");
        const columnCollision = await db.prepare('SELECT v FROM script_items WHERE id=1');
        const listLiteral = await db.prepare("SELECT id FROM script_items WHERE v IN ('marker')");
        const writeColumn = await db.prepare('UPDATE script_items SET v=v WHERE id=?');
        await oracle.execute('CREATE VIEW marker AS SELECT 1');
        await oracle.execute('CREATE VIEW v AS SELECT 2');
        assert.deepEqual((await literal.execute()).rows, []);
        assert.deepEqual((await projectionLiteral.execute()).rows, [{ label: 'marker' }]);
        assert.deepEqual((await columnCollision.execute()).rows, [{ v: 'native' }]);
        assert.deepEqual((await listLiteral.execute()).rows, []);
        assert.equal((await writeColumn.execute([1])).changes, 1n);
        const viewAttempt = nativePrepares;
        await assert.rejects(db.prepare("SELECT * FROM 'marker'"), { code: 'SQL_POLICY_UNRESOLVED' });
        await assert.rejects(db.prepare("SELECT id FROM script_items WHERE id IN 'marker'"), { code: 'SQL_POLICY_UNRESOLVED' });
        await assert.rejects(db.prepare("SELECT id FROM script_items WHERE id IN main.marker"), { code: 'SQL_POLICY_UNRESOLVED' });
        // The genuine SQLite authorizer classifies ordinary view references.
        assert.equal(nativePrepares, viewAttempt + 3);
        await oracle.execute('DROP VIEW marker');
        await oracle.execute('DROP VIEW v');
        await literal.finalize();
        await projectionLiteral.finalize();
        await columnCollision.finalize();
        await listLiteral.finalize();
        await writeColumn.finalize();
        const stale = await db.prepare('SELECT * FROM script_items ORDER BY id');
        await oracle.execute('ALTER TABLE script_items ADD COLUMN added TEXT');
        await assert.rejects(stale.execute(), { code: 'STATEMENT_STALE' });
        await stale.finalize();
        await stable.finalize();
        const disappearing = await db.prepare('SELECT added FROM script_items WHERE id=?');
        assert.deepEqual((await disappearing.execute([1])).rows, [{ added: null }]);
        await oracle.execute('CREATE TABLE other_change (id INTEGER PRIMARY KEY, v TEXT)');
        await oracle.execute('CREATE INDEX other_change_v ON other_change(v)');
        await oracle.execute('ALTER TABLE script_items DROP COLUMN added');
        await assert.rejects(disappearing.execute([1]), { code: 'STATEMENT_STALE' });
        await disappearing.finalize();

        const affected = await db.prepare('UPDATE script_items SET v=? WHERE id=?');
        await oracle.execute('CREATE UNIQUE INDEX native_script_unique ON script_items(v)');
        await assert.rejects(affected.execute(['no-dispatch', 1]), { code: 'MAPPING_STALE' });
        assert.equal((await nativeRows())[0]?.[1], 'native');
        await affected.finalize();

        const witnessDdl = 'CREATE TABLE witness_swap(id INTEGER PRIMARY KEY, v TEXT)';
        await oracle.execute(witnessDdl);
        await oracle.execute("INSERT INTO witness_swap VALUES(1,'original')");
        const identity = await db.prepare('UPDATE witness_swap SET v=? WHERE id=?');
        const physicalDefinition = 'SELECT rootpage,sql FROM main.sqlite_schema WHERE name=\'witness_swap\'';
        const previousDefinition = (await oracle.execute(physicalDefinition)).rows;
        await oracle.execute('DROP TABLE witness_swap');
        await oracle.execute(witnessDdl);
        await oracle.execute("INSERT INTO witness_swap VALUES(1,'replacement')");
        assert.deepEqual((await oracle.execute(physicalDefinition)).rows, previousDefinition);
        await assert.rejects(identity.execute(['no-dispatch', 1]), { code: 'MAPPING_STALE' });
        assert.deepEqual((await oracle.execute('SELECT id,v FROM witness_swap')).rows, [[1n, 'replacement']]);
        await identity.finalize();
        await oracle.execute('CREATE TABLE witness_secondary(id INTEGER PRIMARY KEY)');
        const replacement = await db.prepare('SELECT a.* FROM witness_swap a JOIN witness_secondary b ON a.id=b.id');
        const sibling = await db.prepare('SELECT id FROM witness_swap');
        await oracle.execute('DROP TABLE witness_swap');
        await oracle.execute('CREATE TABLE witness_swap(id INTEGER PRIMARY KEY, v TEXT, new_value TEXT)');
        await oracle.execute("INSERT INTO witness_swap VALUES(1,'second replacement','row')");
        const freshGeneration = await db.prepare('SELECT new_value FROM witness_swap WHERE id=?');
        await oracle.execute('CREATE TABLE post_prepare_independent (id INTEGER PRIMARY KEY, other_id INTEGER REFERENCES witness_secondary(id))');
        await assert.rejects(replacement.execute(), { code: 'MAPPING_STALE' });
        assert.equal(sibling.closed, true);
        assert.equal(freshGeneration.closed, false);
        assert.deepEqual((await freshGeneration.execute([1])).rows, [{ new_value: 'row' }]);
        await freshGeneration.finalize();
        const preparesBefore = nativePrepares;
        await assert.rejects(sibling.execute(), { code: 'MAPPING_STALE' });
        assert.equal(nativePrepares, preparesBefore);
        await replacement.finalize();
        await sibling.finalize();
        const removed = await db.prepare('SELECT id FROM witness_swap');
        await oracle.execute('DROP TABLE witness_swap');
        await assert.rejects(removed.execute(), { code: 'MAPPING_STALE' });
        await removed.finalize();
        await oracle.execute('CREATE TABLE to_view (id INTEGER PRIMARY KEY)');
        const nowView = await db.prepare('SELECT id FROM to_view');
        await oracle.execute('DROP TABLE to_view');
        await oracle.execute('CREATE VIEW to_view AS SELECT 1 AS id');
        await assert.rejects(nowView.execute(), { code: 'MAPPING_STALE' });
        await nowView.finalize();

        await oracle.execute('CREATE TABLE projection_a(id INTEGER PRIMARY KEY, note TEXT)');
        await oracle.execute('CREATE TABLE projection_b(id INTEGER PRIMARY KEY, memo TEXT)');
        const oldJoin = await db.prepare('SELECT a.note,b.memo FROM projection_a a JOIN projection_b b ON a.id=b.id');
        const otherProjection = await db.prepare('SELECT id FROM projection_b');
        await oracle.execute('ALTER TABLE projection_a DROP COLUMN note');
        await oracle.execute('ALTER TABLE projection_b DROP COLUMN memo');
        await assert.rejects(oldJoin.execute(), { code: 'STATEMENT_STALE' });
        assert.equal(otherProjection.closed, false);
        await oldJoin.finalize();
        await otherProjection.finalize();

        assert.deepEqual((await db.sql('SELECT id FROM script_items ORDER BY id')).rows, [{ id: 1 }, { id: 2 }, { id: 20 }, { id: 49 }, { id: 52 }]);
        await db.collection('items').insertOne({ _id: 80, value: 'registered' });
        const registration = (await oracle.execute("SELECT objectUUID,mappingFingerprint,captureFingerprint FROM main.__msq_catalog WHERE physicalName='script_items'")).rows;
        assert.equal(registration.length, 1);
        const [objectUUID, codec, capture] = registration[0]!;
        assert(typeof objectUUID === 'string' && objectUUID.length > 0);
        assert(typeof codec === 'string' && /^[a-f0-9]{64}$/.test(codec));
        assert.equal(capture, null);
        const registered = await db.prepare('SELECT id FROM script_items WHERE id=?');
        await oracle.execute("INSERT INTO other_change VALUES (80,'other')");
        const join = await db.prepare('SELECT script_items.id FROM script_items JOIN other_change ON other_change.id=script_items.id');
        const independentHandle = await db.prepare('SELECT v FROM other_change WHERE id=?');
        await oracle.execute('CREATE INDEX registered_value_index ON script_items(v)');
        assert.deepEqual((await registered.execute([80])).rows, [{ id: 80 }]);
        await oracle.execute('UPDATE main.__msq_catalog SET mappingFingerprint=? WHERE objectUUID=?', ['f'.repeat(64), objectUUID]);
        await assert.rejects(join.execute(), { code: 'MAPPING_STALE' });
        assert.equal(registered.closed, true);
        assert.equal(independentHandle.closed, false);
        assert.deepEqual((await independentHandle.execute([80])).rows, [{ v: 'other' }]);
        await join.finalize();
        await independentHandle.finalize();
        await oracle.execute('UPDATE main.__msq_catalog SET mappingFingerprint=? WHERE objectUUID=?', [codec, objectUUID]);
        await registered.finalize();
        const joinedProjection = await db.prepare('SELECT * FROM script_items JOIN other_change ON other_change.id=script_items.id', { rowMode: 'array' });
        const otherSide = await db.prepare('SELECT v FROM other_change WHERE id=?');
        await oracle.execute('ALTER TABLE other_change ADD COLUMN debug_note TEXT');
        await oracle.execute('UPDATE main.__msq_catalog SET mappingFingerprint=? WHERE objectUUID=?', ['a'.repeat(64), objectUUID]);
        await assert.rejects(joinedProjection.execute(), { code: 'MAPPING_STALE' });
        assert.equal(otherSide.closed, false);
        await oracle.execute('UPDATE main.__msq_catalog SET mappingFingerprint=? WHERE objectUUID=?', [codec, objectUUID]);
        await joinedProjection.finalize();
        await otherSide.finalize();
        const unchangedCookie = await db.prepare('SELECT id FROM script_items WHERE id=?');
        const schemaCookie = (await oracle.execute('PRAGMA main.schema_version')).rows[0]?.[0];
        assert(typeof schemaCookie === 'bigint');
        await oracle.execute('CREATE TRIGGER related_script_trigger AFTER UPDATE ON script_items BEGIN SELECT 1; END');
        await oracle.execute('PRAGMA main.schema_version=' + schemaCookie);
        assert.deepEqual((await oracle.execute('PRAGMA main.schema_version')).rows, [[schemaCookie]]);
        await assert.rejects(unchangedCookie.execute([80]), { code: 'MAPPING_STALE' });
        await unchangedCookie.finalize();
        await oracle.execute('DROP TRIGGER related_script_trigger');
        const registeredProjection = await db.prepare('SELECT * FROM script_items WHERE id=?');
        await oracle.execute('ALTER TABLE script_items ADD COLUMN note TEXT');
        await assert.rejects(registeredProjection.execute([80]), { code: 'STATEMENT_STALE' });
        await registeredProjection.finalize();
        const boundRegisteredColumn = await db.prepare('SELECT note FROM script_items WHERE id=?');
        assert.deepEqual((await boundRegisteredColumn.execute([80])).rows, [{ note: null }]);
        await oracle.execute('ALTER TABLE script_items DROP COLUMN note');
        await assert.rejects(boundRegisteredColumn.execute([80]), { code: 'STATEMENT_STALE' });
        await boundRegisteredColumn.finalize();
        assert.deepEqual((await oracle.execute("SELECT objectUUID,mappingFingerprint,captureFingerprint FROM main.__msq_catalog WHERE physicalName='script_items'")).rows, registration);
        assert(businessLease);
        assert.equal(await realpath(businessLease.info.filename), await realpath(filename));
        const outstanding = await db.prepare('SELECT id FROM script_items WHERE id=?');
        assert.deepEqual((await outstanding.execute([1])).rows, [{ id: 1 }]);
        await root.close();
        assert.equal(outstanding.closed, true);
        await assert.rejects(outstanding.execute([1]), { code: 'STATEMENT_CLOSED' });
        assert.equal(businessLease.closed, true);
        await oracle.execute('BEGIN IMMEDIATE');
        await oracle.execute('ROLLBACK');
        const version = (await oracle.execute('SELECT sqlite_version()')).rows[0]?.[0];
        assert(typeof version === 'string' && /^\d+\.\d+\.\d+$/.test(version));
        const entry = require.resolve('@monsqlize/sqlite-native');
        const binding = require.resolve(resolve(dirname(entry), 'prebuild', process.platform + '-' + process.arch, 'binding.node'));
        assert(require.cache[entry]?.loaded && require.cache[binding]?.loaded);
        const hash = async (file: string) => createHash('sha256').update(await readFile(file)).digest('hex');
        t.diagnostic('monsqlize-native-sqlite prepared-script ' + [format, version, native.runtime.bridgeAbi,
            await hash(entry), await hash(binding), businessLease.info.engineBuildHash].join(' '));
    });

    test(format + ' default SQLite entry: sqlite-native-sql-governance', options, async t => {
        const native: {
            open(options: object): Promise<NativeConnection>;
            runtime: {
                bridgeAbi: number;
                claimConnection(connection: NativeConnection, options: object): Promise<NativeLease>;
                openReservedConnection(options: object, verify: (snapshot: NativeSnapshot) => void):
                    Promise<{ connection: NativeConnection; info: NativeSnapshot }>;
            };
        } = require('@monsqlize/sqlite-native');
        const scratch = await mkdtemp(resolve(await realpath(tmpdir()), 'monsqlize-sql-governance-'));
        const filename = resolve(scratch, 'governance.sqlite');
        const oracle = await native.open({ filename, create: true });
        const Constructor: typeof MonSQLize = format === 'cjs' ? cjs
            : (await import(pathToFileURL(resolve(__dirname, '../../../dist/esm/index.mjs')).href)).default;
        const root = new Constructor({
            type: 'sqlite', databaseName: 'app',
            writePathPolicy: { namespaces: { 'app.restricted': 'model-only' } },
            config: {
                source: { filename }, journalMode: 'wal', foreignKeys: true, capture: { mode: 'off' },
                mappings: {
                    '["app","items"]': { mode: 'table', table: 'governed_items',
                        key: { kind: 'scalar', columns: ['id'], codecs: ['number'] }, fields: { value: { column: 'v', type: 'string' } } },
                    '["app","restricted"]': { mode: 'table', table: 'effect_sink',
                        key: { kind: 'scalar', columns: ['id'], codecs: ['number'] }, fields: { value: { column: 'v', type: 'string' } } },
                },
            },
        });
        const readonly = new Constructor({
            type: 'sqlite', databaseName: 'app',
            config: { source: { filename }, readonly: true, create: false, capture: { mode: 'off' } },
        });
        t.after(async () => {
            try {
                const results = await Promise.allSettled([readonly.close(), root.close()]);
                const errors = results.filter(result => result.status === 'rejected').map(result => result.reason);
                if (errors.length) throw new AggregateError(errors, 'SQLite root cleanup failed');
            } finally {
                try { await oracle.close(); } finally { await rm(scratch, { recursive: true, force: true }); }
            }
        });
        await oracle.execute('PRAGMA journal_mode=WAL');
        for (const ddl of [
            'CREATE TABLE governed_items (id INTEGER PRIMARY KEY, v TEXT NOT NULL)',
            'CREATE TABLE effect_source (id INTEGER PRIMARY KEY, v TEXT NOT NULL)',
            'CREATE TABLE effect_sink (id INTEGER PRIMARY KEY, v TEXT NOT NULL)',
            'CREATE TABLE generated_rows (id INTEGER PRIMARY KEY AUTOINCREMENT, v TEXT NOT NULL)',
            'CREATE TRIGGER actual_insert_effect AFTER INSERT ON effect_source BEGIN INSERT INTO effect_sink VALUES (new.id,new.v); END',
            'CREATE TABLE unresolved_source (id INTEGER PRIMARY KEY, v TEXT NOT NULL)',
            'CREATE TABLE unresolved_sink (id INTEGER PRIMARY KEY, v TEXT NOT NULL)',
            'CREATE VIEW unresolved_view AS SELECT id,v FROM unresolved_sink',
            'CREATE TRIGGER unresolved_redirect INSTEAD OF INSERT ON unresolved_view BEGIN INSERT INTO unresolved_sink VALUES (new.id,new.v); END',
            'CREATE TRIGGER unresolved_trigger AFTER INSERT ON unresolved_source BEGIN INSERT INTO unresolved_view VALUES (new.id,new.v); END',
        ]) {
            await oracle.execute(ddl);
        }
        const business: Array<{ lease: NativeLease; text: string }> = [];
        const raw: string[] = [];
        const leases: NativeLease[] = [];
        const original = native.runtime;
        const observedRuntime: typeof original = { ...original, async claimConnection(connection, config) {
            const lease = await original.claimConnection(connection, config);
            leases.push(lease);
            return {
                ...lease, get closed() { return lease.closed; },
                async execute(text, bindings, settings) {
                    business.push({ lease, text });
                    return lease.execute(text, bindings, settings);
                },
            };
        }, async openReservedConnection(config, verify) {
            const result = await original.openReservedConnection(config, verify);
            const connection = result.connection;
            return { ...result, connection: {
                ...connection, get closed() { return connection.closed; },
                async execute(text, bindings, settings) {
                    raw.push(text);
                    return connection.execute(text, bindings, settings);
                },
            } };
        } };
        native.runtime = observedRuntime;
        try { await root.connect(); } finally { native.runtime = original; }
        const db = root.db(), items = db.collection('items');
        const app = leases[0]!;
        const realFilename = await realpath(filename);
        assert.equal(await realpath(app.info.filename), realFilename);
        assert.equal(await realpath(String((await oracle.execute('PRAGMA main.database_list')).rows.find(row => row[1] === 'main')?.[2])), realFilename);
        const rows = () => oracle.execute('SELECT id,v FROM governed_items ORDER BY id').then(result => result.rows);
        const effects = async () => (await oracle.execute('SELECT id,v FROM effect_sink ORDER BY id')).rows;
        const unresolvedRows = async () => {
            const source = await oracle.execute('SELECT id,v FROM unresolved_source ORDER BY id');
            const sink = await oracle.execute('SELECT id,v FROM unresolved_sink ORDER BY id');
            return [source.rows, sink.rows];
        };
        const catalog = async () => (await oracle.execute('SELECT name,type,sql FROM main.sqlite_schema ORDER BY name')).rows;
        const expectRejected = async (operation: Promise<unknown>, code: string, transactionId?: string) => {
            await assert.rejects(operation, (error: MonSQLizeError) => {
                assert.equal(error.code, code);
                assert.equal(error.context?.phase, 'validate');
                assert.equal(error.context?.outcome, 'not-started');
                if (transactionId !== undefined) assert.equal(error.context?.transactionId, transactionId);
                return true;
            });
        };

        const insertEffect = 'INSERT INTO effect_source VALUES (?,?)';
        const unresolvedEffect = 'INSERT INTO unresolved_source VALUES (?,?)';
        await oracle.execute('SAVEPOINT positive_trigger_control');
        await oracle.execute(insertEffect, [1n, 'indirect']);
        assert.deepEqual(await effects(), [[1n, 'indirect']]);
        await oracle.execute(unresolvedEffect, [1n, 'through the view']);
        assert.deepEqual(await unresolvedRows(), [[[1n, 'through the view']], [[1n, 'through the view']]]);
        await oracle.execute('ROLLBACK TO positive_trigger_control');
        await oracle.execute('RELEASE positive_trigger_control');
        assert.deepEqual(await effects(), []);
        assert.deepEqual(await unresolvedRows(), [[], []]);
        const before = await catalog();
        const foreignKeys = await app.execute('PRAGMA foreign_keys');
        assert.deepEqual(foreignKeys.rows, [[1n]]);
        await expectRejected(db.sql('PRAGMA foreign_keys=OFF'), 'SQL_OPERATION_FORBIDDEN');
        assert.deepEqual((await app.execute('PRAGMA foreign_keys')).rows, foreignKeys.rows);

        const mix = 'WITH selected AS (SELECT id,v FROM governed_items WHERE id=?) SELECT id,v FROM selected';
        const write = 'INSERT INTO governed_items VALUES (?,?)';
        const allowedPragma = 'PRAGMA main.table_info(governed_items)';
        const forbidden = ['BEGIN', 'COMMIT', 'ROLLBACK', 'SAVEPOINT caller_control', 'RELEASE caller_control',
            'PRAGMA writable_schema=ON', 'PRAGMA foreign_keys=OFF'];
        const first = await root.startSession();
        try {
            await first.start();
            const session = first.session;
            const start = business.length;
            await items.insertOne({ _id: 1, value: 'collection write' }, { session });
            const read = await db.prepare(mix, { session });
            try {
                assert.deepEqual((await read.execute([1])).rows, [{ id: 1, v: 'collection write' }]);
            } finally { await read.finalize(); }
            await db.sql(write, [2, 'SQL write'], { session, cache: 0, invalidate: false });
            assert.deepEqual(await items.findOne({ _id: 2 }, { session }), { _id: 2, value: 'SQL write' });
            assert.deepEqual(await rows(), []);
            assert.ok(business.slice(start).some(call => call.text === write && call.lease === app));
            assert.ok(business.slice(start).some(call => call.text === mix && call.lease === app));
            assert.deepEqual(new Set(business.slice(start).map(call => call.lease)), new Set([app]));
            assert.equal((await db.sql(allowedPragma, [], { session })).rows.length, 2);
            const boundary = business.length;
            for (const text of forbidden) {
                await expectRejected(db.sql(text, [], { session }), 'SQL_OPERATION_FORBIDDEN', session.id);
                await expectRejected(db.prepare(text, { session }), 'SQL_OPERATION_FORBIDDEN', session.id);
            }
            await expectRejected(db.sql(write, [3, 'no-cache-write'], { session, cache: 1 }), 'INVALID_ARGUMENT', session.id);
            await expectRejected(db.sql(insertEffect, [1, 'blocked'], { session }), 'INVALID_OPERATION', session.id);
            await expectRejected(db.sql([{ text: write, bindings: [3, 'atomic prefix'] },
                { text: insertEffect, bindings: [1, 'indirect blocked'] }], { atomic: true, session }),
            'INVALID_OPERATION', session.id);
            await expectRejected(db.sql(unresolvedEffect, [1, 'unproved'], { session }), 'SQL_POLICY_UNRESOLVED', session.id);
            await expectRejected(db.sql([{ text: write, bindings: [3, 'atomic prefix'] },
                { text: unresolvedEffect, bindings: [1, 'indirect unproved'] }], { atomic: true, session }),
            'SQL_POLICY_UNRESOLVED', session.id);
            const invalidDdl = 'DROP TABLE governed_items';
            await expectRejected(db.sql(invalidDdl, [], { session }), 'INVALID_OPERATION', session.id);
            const denied = [...forbidden, write, insertEffect, unresolvedEffect, invalidDdl];
            assert(business.slice(boundary).every(call => !denied.includes(call.text)));
            assert(raw.every(text => !denied.includes(text)));
            assert.deepEqual(await effects(), []);
            assert.deepEqual(await unresolvedRows(), [[], []]);
            assert.deepEqual(await catalog(), before);
            await first.commit();
        } finally { await first.end(); }
        const committed = [[1n, 'collection write'], [2n, 'SQL write']];
        assert.deepEqual(await rows(), committed);
        const committedCatalog = await catalog();
        assert.ok(committedCatalog.some(row => row[0] === '__msq_catalog'),
            'Mapped collection registration must commit along with its row');
        assert.deepEqual((await oracle.execute("SELECT physicalName,mode FROM __msq_catalog ORDER BY physicalName")).rows,
            [['governed_items', 'table']]);

        const create = 'CREATE TABLE allowed_transient (id INTEGER PRIMARY KEY)';
        const counter = async () => (await oracle.execute("SELECT seq FROM sqlite_sequence WHERE name='generated_rows'")).rows;
        const generated = async () => (await oracle.execute('SELECT id,v FROM generated_rows')).rows;
        assert.deepEqual(await counter(), []);
        assert.deepEqual(await generated(), []);
        const rollback = await root.startSession();
        try {
            await rollback.start();
            const session = rollback.session;
            const outcomes = await db.sql([{ text: create },
                { text: 'INSERT INTO allowed_transient VALUES (?)', bindings: [3] },
                { text: 'INSERT INTO generated_rows(v) VALUES (?)', bindings: ['rolled back'] }], { atomic: true, session });
            assert.equal(outcomes.outcome, 'pending');
            assert.equal(outcomes.results[2]?.changes, 1n);
            assert.equal(outcomes.results[2]?.lastInsertRowid, 1n);
            assert.deepEqual((await db.sql('SELECT id FROM allowed_transient', [], { session })).rows, [{ id: 3 }]);
            assert.deepEqual((await db.sql('SELECT id,v FROM generated_rows', [], { session })).rows, [{ id: 1, v: 'rolled back' }]);
            assert.deepEqual(await catalog(), committedCatalog);
            assert.deepEqual(await counter(), []);
            assert.deepEqual(await generated(), []);
            await rollback.abort();
        } finally { await rollback.end(); }
        assert.deepEqual(await catalog(), committedCatalog);
        assert.deepEqual(await counter(), []);
        assert.deepEqual(await generated(), []);
        assert.deepEqual(await rows(), committed);
        await db.sql(create);
        assert.equal((await oracle.execute("SELECT type FROM sqlite_schema WHERE name='allowed_transient'")).rows[0]?.[0], 'table');
        await db.sql('DROP TABLE allowed_transient');
        assert.deepEqual(await catalog(), committedCatalog);

        const cancel = new AbortController();
        const insertCanceled = await db.prepare('INSERT INTO governed_items VALUES (?,?) RETURNING id');
        const iterator = insertCanceled.iterate([3, 'canceled'], { signal: cancel.signal })[Symbol.asyncIterator]();
        try {
            assert.deepEqual(await iterator.next(), { done: false, value: { id: 3 } });
            assert.deepEqual(await rows(), committed);
            cancel.abort();
            await assert.rejects(iterator.next(), (error: MonSQLizeError) => {
                assert.equal(error.code, 'OPERATION_CANCELLED');
                assert.equal(error.context?.phase, 'execute');
                assert.equal(error.context?.outcome, 'rolled-back');
                return true;
            });
        } finally {
            await insertCanceled.finalize();
        }
        assert.deepEqual(await rows(), committed);
        await db.sql(write, [4, 'next lease']);
        assert.deepEqual(await rows(), [...committed, [4n, 'next lease']]);
        assert.deepEqual(await effects(), []);
        assert.deepEqual(await unresolvedRows(), [[], []]);
        await root.close();
        native.runtime = observedRuntime;
        try { await readonly.connect(); } finally { native.runtime = original; }
        assert.equal(leases.length, 2);
        assert.equal(leases[1]?.info.readonly, true);
        assert.equal(await realpath(leases[1]!.info.filename), realFilename);
        const protectedDb = readonly.db();
        assert.deepEqual((await protectedDb.sql('SELECT id FROM governed_items ORDER BY id')).rows, [{ id: 1 }, { id: 2 }, { id: 4 }]);
        const readonlyDispatch = business.length;
        await expectRejected(protectedDb.sql(write, [5, 'readonly']), 'INVALID_OPERATION');
        await expectRejected(protectedDb.prepare(write), 'INVALID_OPERATION');
        assert(business.slice(readonlyDispatch).every(call => call.text !== write));
        assert(raw.every(text => text !== write));
        assert.deepEqual(await rows(), [...committed, [4n, 'next lease']]);
        assert.deepEqual(await catalog(), committedCatalog);

        const version = (await oracle.execute('SELECT sqlite_version()')).rows[0]?.[0];
        const entry = require.resolve('@monsqlize/sqlite-native');
        const binding = require.resolve(resolve(dirname(entry), 'prebuild', process.platform + '-' + process.arch, 'binding.node'));
        assert(require.cache[entry]?.loaded && require.cache[binding]?.loaded);
        const hash = async (file: string) => createHash('sha256').update(await readFile(file)).digest('hex');
        t.diagnostic('monsqlize-native-sqlite governance ' + [format, version, native.runtime.bridgeAbi,
            await hash(entry), await hash(binding), app.info.engineBuildHash].join(' '));
    });

    test(format + ' default SQLite entry: public.sqlite-mapping-sql-session', options, async t => {
        const native: { open(options: object): Promise<NativeConnection> } = require('@monsqlize/sqlite-native');
        const memory = { name: randomUUID() }, archive = { name: randomUUID() };
        const oracle = await native.open({ memory });
        t.after(() => oracle.close());
        const archiveOracle = await native.open({ memory: archive });
        t.after(() => archiveOracle.close());
        await archiveOracle.execute('CREATE TABLE audit(id INTEGER PRIMARY KEY)');
        await oracle.execute('CREATE TABLE orders_table(id INTEGER PRIMARY KEY,n INTEGER NOT NULL,enabled INTEGER,at_ms INTEGER,oid TEXT,big TEXT,x TEXT)');
        const oid = '000000000000000000000001', big = '9007199254740993';
        await oracle.execute('INSERT INTO orders_table VALUES(?,?,?,?,?,?,?)', [10, 2, 1, 0, oid, big, null]);
        const Constructor: typeof MonSQLize = format === 'cjs' ? cjs
            : (await import(pathToFileURL(resolve(__dirname, '../../../dist/esm/index.mjs')).href)).default;
        const root = new Constructor({ type: 'sqlite', databaseName: 'app', config: {
            source: { memory }, capture: { mode: 'off' }, databases: { archive: { memory: archive } },
            mappings: { '["app","orders"]': { mode: 'table', table: 'orders_table', key: { kind: 'scalar', columns: ['id'], codecs: ['number'] },
                fields: { n: { column: 'n', type: 'number' }, enabled: { column: 'enabled', type: 'boolean' }, at: { column: 'at_ms', type: 'date' },
                    oid: { column: 'oid', type: 'objectId' }, big: { column: 'big', type: 'bigint' }, x: { column: 'x', type: 'string' } } } },
        } });
        t.after(() => root.close());
        await root.connect();
        const db = root.db(), orders = db.collection('orders'), documents = db.collection('orders_documents');
        const seed = await orders.findOne({ _id: 10 });
        assert.ok(seed);
        assert.equal(seed._id, 10);
        assert.equal(seed.n, 2);
        assert.equal(seed.enabled, true);
        assert.deepEqual(seed.at, new Date(0));
        assert.equal(seed.oid.toHexString(), oid);
        assert.equal(seed.big, 9007199254740993n);
        assert.equal(seed.x, null);

        for (const commit of [false, true]) {
            const id = commit ? 20 : 30;
            const tx = await root.startSession();
            try {
                await tx.start();
                const settings = { session: tx.session };
                await assert.rejects(root.db('archive').sql('INSERT INTO audit(id) VALUES(?)', [id], settings), { code: 'TRANSACTION_SCOPE_MISMATCH' });
                assert.deepEqual((await archiveOracle.execute('SELECT id FROM audit')).rows, []);
                assert.deepEqual(await orders.insertOne({ _id: id, n: 3, big: 9007199254740993n }, settings), { acknowledged: true, insertedId: id });
                assert.deepEqual(await orders.findOne({ _id: id }, settings), { _id: id, n: 3, big: 9007199254740993n });
                assert.deepEqual((await db.sql('SELECT id,n,big,x FROM orders_table WHERE id=?', [id], settings)).rows,
                    [{ id, n: 3, big, x: null }]);
                await assert.rejects(db.sql('INSERT INTO orders_table(id,n,x) VALUES(?,?,?)', [id + 2, 5], settings), (error: unknown) => {
                    const { code, context } = error as MonSQLizeError;
                    return code === 'SQL_BINDING_INVALID' && context?.phase === 'validate'
                        && context.outcome === 'not-started' && context.transactionId === tx.session.id;
                });
                const inserted = await db.sql('INSERT INTO orders_table(id,n,x) VALUES(?,?,?)', [id + 1, 4, null], settings);
                assert.equal(inserted.changes, 1n);
                const sqlRow = await orders.findOne({ _id: id + 1 }, settings);
                assert.deepEqual(sqlRow, { _id: id + 1, n: 4, enabled: null, at: null, oid: null, big: null, x: null });
                await documents.insertOne({ _id: id, a: 1 }, settings);
                await documents.insertOne({ _id: id + 1, b: null }, settings);
                assert.deepEqual(await documents.findOne({ _id: id }, settings), { _id: id, a: 1 });
                assert.deepEqual(await documents.findOne({ _id: id + 1 }, settings), { _id: id + 1, b: null });
                const rawJson = (await db.sql('SELECT doc FROM orders_documents ORDER BY doc', [], { ...settings, rowMode: 'array' })).rows.map(row => {
                    assert.ok(Array.isArray(row) && typeof row[0] === 'string');
                    return JSON.parse(row[0]);
                });
                assert.deepEqual(rawJson, [{ _id: id, a: 1 }, { _id: id + 1, b: null }]);
                if (commit) await tx.commit(); else await tx.abort();
            } finally { await tx.end(); }
            assert.deepEqual((await oracle.execute('SELECT id,n,big,x FROM orders_table WHERE id BETWEEN ? AND ? ORDER BY id', [id, id + 2])).rows,
                commit ? [[20n, 3n, big, null], [21n, 4n, null, null]] : []);
            if (!commit) assert.deepEqual((await oracle.execute("SELECT name FROM sqlite_schema WHERE name='orders_documents'")).rows, []);
        }
        const committedDocs = (await oracle.execute('SELECT doc FROM orders_documents ORDER BY doc')).rows;
        assert.deepEqual(committedDocs.map(([doc]) => JSON.parse(doc as string)), [{ _id: 20, a: 1 }, { _id: 21, b: null }]);
    });

    for (const sample of [
        { fault: 'commit-lost', atomic: false, session: false, committed: false, writes: 2, known: [1n], outcome: 'unknown', index: 1 },
        { fault: 'commit-confirmed', atomic: false, session: false, committed: true, writes: 2, known: [1n, 2n], outcome: 'partial', index: 1 },
        { fault: 'last-commit-confirmed', atomic: false, session: false, committed: true, writes: 2, known: [1n, 2n], outcome: 'committed', index: 1 },
        { fault: 'session-inspect', atomic: false, session: true, committed: false, writes: 1, known: [1n], outcome: 'unknown', index: 1 },
        { fault: 'atomic-commit-lost', atomic: true, session: false, committed: false, writes: 3, known: [], outcome: 'unknown', index: undefined },
        { fault: 'atomic-commit-confirmed', atomic: true, session: false, committed: true, writes: 3, known: [1n, 2n, 3n], outcome: 'committed', index: undefined },
        { fault: 'atomic-session-inspect', atomic: true, session: true, committed: false, writes: 0, known: [], outcome: 'unknown', index: 1 },
    ]) {
        test(format + ' SQLite script reports the native settlement boundary: ' + sample.fault, options, async t => {
            const native: {
                open(options: object): Promise<NativeConnection>;
                runtime: { claimConnection(connection: NativeConnection, options: object): Promise<NativeLease> };
            } = require('@monsqlize/sqlite-native');
            const memory = { name: randomUUID() };
            const oracle = await native.open({ memory });
            t.after(() => oracle.close());
            await oracle.execute('CREATE TABLE script_items(id INTEGER PRIMARY KEY)');
            const Constructor: typeof MonSQLize = format === 'cjs' ? cjs
                : (await import(pathToFileURL(resolve(__dirname, '../../../dist/esm/index.mjs')).href)).default;
            const root = new Constructor({ type: 'sqlite', databaseName: 'app', config: {
                source: { memory }, capture: { mode: 'off' },
                mappings: { '["app","items"]': { mode: 'table', table: 'script_items',
                    key: { kind: 'scalar', columns: ['id'], codecs: ['number'] } } },
            } });
            t.after(() => root.close());
            const ids = sample.fault === 'last-commit-confirmed' ? [1, 2] : [1, 2, 3];
            const sql = ids.map(id => ({ text: 'INSERT INTO script_items VALUES (' + id + ')' }));
            const expectedCommits = sample.session ? 0 : sample.atomic ? 1 : 2;
            let writes = 0, commits = 0, armed = false;
            const ioError = Object.assign(new Error('Injected failure at the SQLite native return boundary'), {
                code: 10,
            });
            const knownCommitError = Object.assign(new Error('Injected post-commit delivery failure'), {
                code: 'DATABASE_ERROR', nativeState: { autocommit: true, transactionState: 0, succeeded: true },
            });
            const original = native.runtime;
            native.runtime = { ...original, async claimConnection(connection, settings) {
                const lease = await original.claimConnection(connection, settings);
                return {
                    ...lease,
                    async execute(...args) {
                        const result = await lease.execute(...args);
                        if (armed && sql.some(item => item.text === args[0])) writes++;
                        return result;
                    },
                    async inspectSql(...args) {
                        const result = await lease.inspectSql(...args);
                        if (armed && sample.session && args[0] === sql[1].text) throw ioError;
                        return result;
                    },
                    async commitBefore(...args) {
                        await lease.commitBefore(...args);
                        if (armed && ++commits === expectedCommits) throw sample.committed ? knownCommitError : ioError;
                    },
                };
            } };
            try { await root.connect(); } finally { native.runtime = original; }
            const db = root.db();
            const tx = sample.session ? await root.startSession() : undefined;
            if (tx) {
                await tx.start();
                await db.sql('INSERT INTO script_items VALUES (99)', [], { session: tx.session });
            }
            armed = true;
            try {
                const error = await db.sql(sql, { atomic: sample.atomic, session: tx?.session }).then(
                    () => assert.fail('Faulted SQLite script returned success'),
                    (failure: MonSQLizeError) => failure,
                );
                assert.equal(writes, sample.writes);
                assert.equal(commits, expectedCommits);
                assert.equal(error.code, !tx && !sample.committed ? 'COMMIT_OUTCOME_UNKNOWN' : 'DATABASE_ERROR');
                assert.equal(error.context?.backend, 'sqlite');
                assert.equal(error.context?.phase, tx ? 'validate' : sample.committed ? 'post' : 'commit');
                assert.equal(error.context?.outcome, sample.outcome);
                assert.equal(error.context?.statementIndex, sample.index);
                assert.equal(error.context?.transactionId, tx?.id);
                assert.equal(error.context?.nativeCode, sample.committed ? 'DATABASE_ERROR' : 10);
                const results = error.context?.partialResult as Array<{ lastInsertRowid: bigint; changes: bigint }>;
                assert.deepEqual(results.map(result => [result.lastInsertRowid, result.changes]),
                    sample.known.map(id => [id, 1n]));
                if (sample.outcome === 'partial') {
                    const statement = error.cause as MonSQLizeError;
                    assert.equal(statement.context?.outcome, 'committed');
                    assert.equal(statement.context?.phase, 'post');
                    assert.strictEqual(statement.cause, knownCommitError);
                }
                if (!sample.session && sample.outcome !== 'partial') {
                    assert.strictEqual(error.cause, sample.committed ? knownCommitError : ioError);
                }
                if (tx) await assert.rejects(db.sql('SELECT id FROM script_items', [], { session: tx.session }), {
                    code: 'INVALID_OPERATION', message: /transaction has stopped accepting operations/,
                });
            } finally {
                armed = false;
                await tx?.end();
            }
            assert.deepEqual((await oracle.execute('SELECT id FROM script_items ORDER BY id')).rows,
                tx ? [] : ids.slice(0, sample.writes).map(id => [BigInt(id)]));
        });
    }

    test('published ' + format + ' SQLite prepared cancellation releases the active session', options, async t => {
        const native: { open(options: object): Promise<NativeConnection> } = require('@monsqlize/sqlite-native');
        const memory = { name: randomUUID() };
        const oracle = await native.open({ memory });
        t.after(() => oracle.close());
        await oracle.execute('CREATE TABLE items(id INTEGER PRIMARY KEY,v TEXT NOT NULL)');
        await oracle.execute("INSERT INTO items VALUES(1,'a'),(2,'b')");
        const Constructor: typeof MonSQLize = format === 'cjs' ? cjs
            : (await import(pathToFileURL(resolve(__dirname, '../../../dist/esm/index.mjs')).href)).default;
        const root = new Constructor({ type: 'sqlite', databaseName: 'app', config: {
            source: { memory }, capture: { mode: 'off' },
            mappings: { '["app","items"]': { mode: 'table', table: 'items', key: { kind: 'scalar', columns: ['id'], codecs: ['number'] },
                fields: { v: { column: 'v', type: 'string' } } } },
        } });
        t.after(() => root.close());
        await root.connect();
        const tx = await root.startSession(), db = root.db();
        try {
            await tx.start();
            const session = tx.session;
            await db.sql('UPDATE items SET v=? WHERE id=1', ['prior'], { session });
            const statement = await db.prepare('UPDATE items SET v=? RETURNING id', { session });
            try {
                const controller = new AbortController();
                const iterator = statement.iterate(['discard'], { signal: controller.signal })[Symbol.asyncIterator]();
                assert.equal((await iterator.next()).done, false);
                controller.abort();
                const read = await db.sql('SELECT v FROM items ORDER BY id', [], { session, maxTimeMS: 1000 });
                assert.deepEqual(read.rows, [{ v: 'prior' }, { v: 'b' }]);
                await assert.rejects(iterator.next(), (error: unknown) => {
                    const { code, context } = error as MonSQLizeError;
                    return code === 'OPERATION_CANCELLED' && context?.phase === 'execute'
                        && context.outcome === 'rolled-back' && context.transactionId === session.id;
                });
                await tx.commit();
            } finally { await statement.finalize(); }
        } finally { await tx.end(); }
        assert.deepEqual((await oracle.execute('SELECT v FROM items ORDER BY id')).rows, [['prior'], ['b']]);
    });

    test('published ' + format + ' SQLite root uses the unified methods and isolates aliases', options, async t => {
        const Constructor: typeof MonSQLize = format === 'cjs' ? cjs
            : (await import(pathToFileURL(resolve(__dirname, '../../../dist/esm/index.mjs')).href)).default;
        const root = new Constructor({ type: 'sqlite', databaseName: 'app', config: {
            source: { memory: { name: randomUUID() } },
            databases: { archive: { memory: { name: randomUUID() } } }, capture: { mode: 'off' },
        } });
        t.after(() => root.close());
        assert.throws(() => root.collection('items'), { code: 'NOT_CONNECTED' });
        const first = root.connect();
        assert.equal(first, root.connect());
        const { collection, instance } = await first;
        assert.equal(instance, root);
        const old = collection('items');
        await old.insertOne({ _id: 7, label: '\u8ba2\u5355\0😀', missing: undefined, binary: Buffer.from([0, 255]) });
        const value = await root.db().collection('items').findOne({ _id: 7, label: '\u8ba2\u5355\0😀' });
        assert.equal(value?.label, '\u8ba2\u5355\0😀');
        assert.ok(Object.prototype.hasOwnProperty.call(value, 'missing'));
        assert.deepEqual(value?.binary, Buffer.from([0, 255]));
        await old.insertOne({ _id: 8, x: { $gt: 1 } });
        await assert.rejects(old.findOne({ x: { $gt: 1 } }), { code: 'INVALID_OPERATION' });
        let getterReads = 0;
        const changingQuery = Object.defineProperty({}, 'x', {
            enumerable: true, get: () => ++getterReads === 1 ? 0 : { $gt: 1 },
        });
        assert.equal(await old.findOne(changingQuery), null);
        assert.equal(getterReads, 1, 'query admission and equality must use the same snapshot');
        await root.use('archive').collection('items').insertOne({ _id: 7, label: 'archive' });
        assert.equal((await root.scopedCollection('items', { database: 'archive' }).findOne({ _id: 7 }))?.label, 'archive');
        assert.throws(() => root.db('unregistered'), { code: 'INVALID_DATABASE_NAME' });
        const raw = old.raw(); await raw.close();
        assert.equal((await old.findOne({ _id: 7 }))?.label, '\u8ba2\u5355\0😀');
        await root.close();
        assert.throws(() => old.findOne({ _id: 7 }), { code: 'CONNECTION_CLOSED' });
        await root.connect();
        assert.equal(await root.collection('items').findOne({ _id: 7 }), null);
    });

    test('published ' + format + ' close waits for an accepted transaction callback and refuses late pending start', options, async t => {
        const native: { open(options: object): Promise<NativeConnection> } = require('@monsqlize/sqlite-native');
        const name = randomUUID(), oracle = await native.open({ memory: { name } });
        await oracle.execute('CREATE TABLE events(id INTEGER PRIMARY KEY,v TEXT)');
        const Constructor: typeof MonSQLize = format === 'cjs' ? cjs
            : (await import(pathToFileURL(resolve(__dirname, '../../../dist/esm/index.mjs')).href)).default;
        const root = new Constructor({ type: 'sqlite', databaseName: 'app', config: {
            source: { memory: { name } }, capture: { mode: 'off' },
            mappings: { '["app","events"]': { mode: 'table', table: 'events', key: { kind: 'scalar', columns: ['id'] } } },
        } });
        let entered!: () => void, release!: () => void;
        const accepted = new Promise<void>(resolve => { entered = resolve; });
        const barrier = new Promise<void>(resolve => { release = resolve; });
        t.after(async () => { release(); await root.close(); await oracle.close(); });
        await root.connect();
        await root.collection('events').findOne({ _id: -1 });
        const pending = await root.startSession({ timeout: 0 });
        let callbacks = 0;
        const operation = root.withTransaction(async transaction => {
            callbacks++;
            await root.collection('events').insertOne({ _id: 11, v: 'accepted-callback' }, { session: transaction.session });
            entered();
            await barrier;
            return 'committed-result';
        }, { timeout: 0, enableRetry: false });
        let admissionTimer: ReturnType<typeof setTimeout> | undefined;
        try {
            await Promise.race([accepted, new Promise<never>((_, reject) => {
                admissionTimer = setTimeout(() => reject(new Error('transaction did not reach the callback barrier')), 5000);
            })]);
            let closed = false;
            const closing = root.close().then(() => { closed = true; });
            await new Promise<void>(resolve => setImmediate(resolve));
            assert.equal(closed, false, 'close must retain the whole accepted callback');
            await assert.rejects(pending.start(), { code: 'CONNECTION_CLOSED' });
            release();
            assert.equal(await operation, 'committed-result');
            await closing;
            assert.equal(callbacks, 1);
            assert.deepEqual((await oracle.execute('SELECT id,v FROM events')).rows, [[11n, 'accepted-callback']]);
        } finally { clearTimeout(admissionTimer); release(); await operation.catch(() => {}); }
    });
}

test('published SQLite table methods retain logical presence, native defaults and exact equality', options, async t => {
    const native: { open(options: object): Promise<NativeConnection> } = require('@monsqlize/sqlite-native');
    const name = randomUUID(), oracle = await native.open({ memory: { name } });
    t.after(() => oracle.close());
    await oracle.execute("CREATE TABLE orders(id INTEGER PRIMARY KEY,x TEXT,y TEXT DEFAULT 'default',g INTEGER GENERATED ALWAYS AS(length(y)) STORED)");
    const root = new cjs({ type: 'sqlite', databaseName: 'app', config: { source: { memory: { name } }, capture: { mode: 'off' },
        mappings: { '["app","orders"]': { mode: 'table', table: 'orders', key: { kind: 'scalar', columns: ['id'] } } },
    } });
    t.after(() => root.close()); await root.connect();
    const orders = root.collection('orders');
    await orders.insertOne({ _id: 10 });
    await orders.insertOne({ _id: 11, x: undefined });
    await orders.insertOne({ _id: 12, x: null });
    assert.deepEqual(await orders.findOne({ _id: 10 }), { _id: 10, y: 'default', g: 7 });
    assert.deepEqual(await orders.findOne({ _id: 11 }), { _id: 11, x: undefined, y: 'default', g: 7 });
    assert.deepEqual(await orders.findOne({ _id: 12 }), { _id: 12, x: null, y: 'default', g: 7 });
    assert.equal(await orders.findOne({ _id: 12, x: 'no' }), null);
    let getterReads = 0;
    const changingQuery = Object.defineProperty({}, 'x', {
        enumerable: true, get: () => ++getterReads === 1 ? 0 : { $gt: 1 },
    });
    assert.equal(await orders.findOne(changingQuery), null);
    assert.equal(getterReads, 1, 'table query admission must use the captured input');
    await assert.rejects(orders.findOne({ x: { $gt: 1 } }), { code: 'INVALID_OPERATION' });
    assert.deepEqual((await oracle.execute('SELECT id,x,typeof(x),y,g FROM orders ORDER BY id')).rows,
        [[10n, null, 'null', 'default', 7n], [11n, null, 'null', 'default', 7n], [12n, null, 'null', 'default', 7n]]);
});
