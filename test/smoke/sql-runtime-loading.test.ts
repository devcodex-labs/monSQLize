import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { test } from 'node:test';

for (const format of ['cjs', 'esm'] as const) {
    test(format + ' root loads outside the working directory without loading optional SQL drivers', () => {
        const entry = resolve(__dirname, '../../dist/' + format + '/index.' + (format === 'cjs' ? 'cjs' : 'mjs'));
        const script = `
            const assert = require('node:assert/strict');
            const Module = require('node:module');
            const { pathToFileURL } = require('node:url');
            const attempted = [];
            const original = Module._load;
            Module._load = function(request, parent, isMain) {
                if (/^(?:@monsqlize\\/sqlite-native|pg|mysql2)(?:$|\\/)/.test(request)) {
                    attempted.push(request);
                    throw Object.assign(new Error('optional SQL driver deliberately absent'), { code: 'MODULE_NOT_FOUND' });
                }
                return original.apply(this, arguments);
            };
            (async () => {
                const entry = process.argv[1];
                const Constructor = entry.endsWith('.mjs') ? (await import(pathToFileURL(entry).href)).default : require(entry);
                const mongo = new Constructor({ type: 'mongodb' });
                const sqlite = new Constructor({ type: 'sqlite', config: { source: { memory: true }, capture: { mode: 'off' } } });
                const pg = new Constructor({ type: 'postgresql', config: { source: { endpoint: { host: '127.0.0.1', database: 'app', user: 'app', password: 'PRIVATE_PG_PASSWORD' } } } });
                const mysql = new Constructor({ type: 'mysql', config: { source: { endpoint: { host: '127.0.0.1', database: 'app', user: 'app', password: 'PRIVATE_MYSQL_PASSWORD' } } } });
                assert.equal(pg.options.config.source.endpoint.password, 'PRIVATE_PG_PASSWORD');
                assert.equal(mysql.options.config.source.endpoint.password, 'PRIVATE_MYSQL_PASSWORD');
                assert.deepEqual(attempted, []);
                for (const sql of [sqlite, pg, mysql]) {
                    let databaseReads = 0;
                    const changing = { ...sql.options };
                    Object.defineProperty(changing, 'database', {
                        enumerable: true,
                        get() { return ++databaseReads === 1 ? 'app' : { password: 'PRIVATE_LATE_DATABASE' }; },
                    });
                    const captured = new Constructor(changing);
                    assert.equal(databaseReads, 1);
                    assert.equal(captured.options.database, 'app');
                    assert.equal(captured.getDefaults().databaseName, 'app');
                    assert.doesNotMatch(JSON.stringify(captured), /PRIVATE_LATE_DATABASE/);
                    await captured.close();
                    assert.throws(() => new Constructor({ ...sql.options, maxTimeMS: { password: 'PRIVATE_INVALID_LIMIT' } }), { code: 'INVALID_CONFIG' });
                }
                let diagnosticGetterReads = 0;
                const tag = { event: 'custom_slow', code: 'CUSTOM_SLOW', opaque: { token: 'PRIVATE_TAG_PAYLOAD' } };
                Object.defineProperty(tag, 'unrecognized', { enumerable: true, get() { diagnosticGetterReads++; throw new Error('must not inspect'); } });
                const privateMongo = new Constructor({
                    type: 'mongodb', databaseName: 'app',
                    config: { uri: 'mongodb://user:PRIVATE_MONGO_PASSWORD@localhost:27999/app' },
                    cursorSecret: 'PRIVATE_CURSOR_SECRET',
                    log: { slowQueryTag: tag, formatSlowQuery() { throw new Error('must not invoke'); } },
                    slowQueryLog: { enabled: false, storage: { type: 'mongodb', uri: 'mongodb://PRIVATE_LOG_PASSWORD@localhost/logs', options: { auth: { password: 'PRIVATE_STORAGE_OPTION' } }, database: 'logs' } },
                    sync: { enabled: false, collections: ['events'], targets: [{ name: 'target', uri: 'mongodb://PRIVATE_SYNC_PASSWORD@localhost/target', options: { auth: { password: 'PRIVATE_TARGET_OPTION' } } }], resumeToken: { storage: 'file', path: 'PRIVATE_TOKEN_PATH', strictSave: true }, idempotency: { enabled: false, keyPrefix: 'PRIVATE_STORE_PREFIX', store: { private: 'PRIVATE_STORE_HANDLE' } } },
                    cursorTypes: JSON.parse('{"__proto__":"string","constructor":"string"}'),
                });
                assert.match(privateMongo.options.config.uri, /PRIVATE_MONGO_PASSWORD/);
                assert.equal(privateMongo._runtimeDefaults.cursorSecret, 'PRIVATE_CURSOR_SECRET');
                assert.equal(privateMongo.defaults.cursorSecret, '***');
                Object.defineProperty(privateMongo.options, 'cursorSecret', {
                    configurable: true,
                    get() { diagnosticGetterReads++; throw new Error('diagnostics must use the frozen public value'); },
                });
                const view = privateMongo.getDefaults();
                assert.equal(view.cursorSecret, '***');
                assert.deepEqual(view.log.slowQueryTag, { event: 'custom_slow', code: 'CUSTOM_SLOW' });
                assert.deepEqual(view.sync.targets, [{ name: 'target' }]);
                assert.deepEqual(view.sync.resumeToken, { storage: 'file', strictSave: true });
                assert.deepEqual(view.slowQueryLog.storage, { type: 'mongodb', database: 'logs' });
                assert.equal(Object.getOwnPropertyDescriptor(view.cursorTypes, '__proto__').value, 'string');
                assert.equal(Object.getPrototypeOf(view.cursorTypes), Object.prototype);
                assert.equal(Object.isFrozen(view.sync.targets[0]), true);
                assert.equal(diagnosticGetterReads, 0);
                for (const runtime of [mongo, privateMongo, sqlite, pg, mysql]) {
                    assert.equal(Object.prototype.propertyIsEnumerable.call(runtime, 'options'), false);
                    assert.deepEqual(Object.keys(runtime).filter(key => key.startsWith('_')), []);
                    for (const serialized of [JSON.stringify(runtime), JSON.stringify({ ...runtime }), require('node:util').inspect(runtime, { depth: 10 }), JSON.stringify(runtime.getDefaults())]) {
                        assert.doesNotMatch(serialized, /PRIVATE_|_client|_sqlRoot|_runtimeDefaults/);
                    }
                }
                assert.equal(diagnosticGetterReads, 0);
                for (const sql of [sqlite, pg, mysql]) {
                    const defaults = sql.getDefaults();
                    assert.equal(Object.isFrozen(defaults), true);
                    assert.equal(Reflect.set(defaults, 'maxTimeMS', 1), false);
                    assert.equal(sql.getDefaults().maxTimeMS, 2000);
                }
                await assert.rejects(sqlite.connect(), { code: 'SQLITE_DRIVER_UNAVAILABLE' });
                assert.deepEqual(attempted, ['@monsqlize/sqlite-native']);
                await Promise.all([mongo.close(), privateMongo.close(), sqlite.close(), pg.close(), mysql.close()]);
                assert.deepEqual(Object.keys(privateMongo).filter(key => key.startsWith('_')), []);
                console.log(JSON.stringify({ format: entry.endsWith('.mjs') ? 'esm' : 'cjs', attempted }));
            })().catch(error => { console.error(error); process.exitCode = 1; });
        `;
        const result = JSON.parse(execFileSync(process.execPath, ['-e', script, entry], { cwd: tmpdir(), encoding: 'utf8' }));
        assert.equal(result.format, format);
        assert.deepEqual(result.attempted, ['@monsqlize/sqlite-native']);
    });
}
