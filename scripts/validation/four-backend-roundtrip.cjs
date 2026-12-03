'use strict';

const { spawnSync } = require('node:child_process');
const { existsSync, readFileSync } = require('node:fs');
const { dirname, resolve } = require('node:path');
const { performance } = require('node:perf_hooks');
const { pathToFileURL } = require('node:url');
const { isDeepStrictEqual } = require('node:util');
const { digest } = require('./generate-four-backend-index.cjs');
const { currentBuildSource, currentTestBuild, packageFingerprint } = require('../runtime-build-evidence.cjs');

const root = resolve(__dirname, '../..');
const publicCases = ['public.document-roundtrip', 'public.transaction-abort', 'public.transaction-commit', 'public.with-transaction'];
const fixtures = {
    mongodb: { label: 'MongoDB', deployment: 'managed-local', file: '.generated/test-dist/test/integration/mongodb/public-root.test.js' },
    sqlite: { label: 'SQLite', deployment: 'named-memory', file: '.generated/test-dist/test/integration/sqlite/public-root.test.js' },
    postgresql: { label: 'PostgreSQL', deployment: 'dedicated-server', file: 'test/integration/postgresql/public-root.test.cjs',
        support: 'test/integration/postgresql/fixture-guard.cjs',
        environment: ['MONSQLIZE_TEST_PG_URL', 'MONSQLIZE_TEST_PG_NONCE'] },
    mysql: { label: 'MySQL', deployment: 'dedicated-server', file: 'test/integration/mysql/public-root.test.cjs',
        support: 'test/integration/mysql/registered-directory.sql',
        environment: ['MONSQLIZE_TEST_MYSQL_CONFIG'] },
};

const cases = Object.entries(fixtures).flatMap(([backend, fixture]) => publicCases.map(id => ({
    id, backend, batches: ['B02'], layers: ['integration'], profile: 'document', deployment: fixture.deployment,
})));
cases.push({
    id: 'public.sqlite-mapping-sql-session', backend: 'sqlite', batches: ['B02'], layers: ['integration'],
    profile: 'table', deployment: fixtures.sqlite.deployment,
});

function checkGenerated(backend, inputFingerprints) {
    const contractPath = resolve(root, '.generated/test-dist/test/contracts');
    const copy = resolve(contractPath, 'public-business.cjs');
    const manifest = resolve(contractPath, 'public-business-build.json');
    if (!existsSync(copy) || !existsSync(manifest) || digest(readFileSync(copy)) !== inputFingerprints.helper) return false;
    const build = JSON.parse(readFileSync(manifest, 'utf8'))[backend];
    return build?.source === inputFingerprints.testSource && build.compiled === inputFingerprints.test;
}

function currentPublicInputs(backend, id) {
    const fixture = fixtures[backend];
    const file = resolve(root, fixture.file);
    const helper = resolve(root, 'test/contracts/public-business.cjs');
    const generated = fixture.file.startsWith('.generated/');
    const distRoot = generated ? '.generated/test-dist/dist' : 'dist';
    const inputs = {
        test: file,
        helper,
        cjs: resolve(root, distRoot, 'cjs/index.cjs'),
        esm: resolve(root, distRoot, 'esm/index.mjs'),
        lock: resolve(root, 'package-lock.json'),
        runner: __filename,
        reporter: resolve(__dirname, 'four-backend-test-reporter.cjs'),
    };
    const mongoNativeSql = backend === 'mongodb' && id === 'mongodb-native-sql-boundary';
    const sqliteNativeSql = backend === 'sqlite' && ['sqlite-native-sql-scalar', 'sqlite-native-sql-result',
        'sqlite-native-sql-prepared-script', 'sqlite-native-sql-governance'].includes(id);
    const nativeEvent = mongoNativeSql ? 'native:mongo' : sqliteNativeSql ? 'native:sqlite' : undefined;
    if (mongoNativeSql) {
        const example = 'config/capabilities/snippets/mongodb-scalar-sql-boundary.mjs';
        inputs.mongoExample = resolve(root, example);
        inputs.mongoCompiledExample = resolve(root, '.generated/test-dist', example);
        inputs.mongoDocEn = resolve(root, 'docs/en/sql-backend-capabilities.md');
        inputs.mongoDocZh = resolve(root, 'docs/zh/sql-backend-capabilities.md');
        inputs.mongoDriver = require.resolve('mongodb/package.json');
        inputs.mongoDriverWire = require.resolve('mongodb/lib/cmap/connection.js');
        inputs.mongoFixtureResolver = resolve(root, '.generated/test-dist/test/bootstrap/memory-server-policy.js');
        inputs.mongoFixturePolicy = resolve(root, '.generated/test-dist/config/mongodb-memory-server.json');
        inputs.mongoFixturePolicySource = resolve(root, 'config/mongodb-memory-server.json');
        if (process.env.MONGOMS_SYSTEM_BINARY) inputs.mongoServer = resolve(process.env.MONGOMS_SYSTEM_BINARY);
    }
    if (sqliteNativeSql) {
        try { inputs.sqliteDriver = require.resolve('@monsqlize/sqlite-native'); }
        catch { return { status: 'blocked', reason: 'SQLite fixture companion is unavailable' }; }
        const foundation = dirname(inputs.sqliteDriver);
        const nativeFolder = resolve(foundation, 'prebuild', process.platform + '-' + process.arch);
        inputs.sqliteSource = resolve(foundation, 'source-manifest.json');
        inputs.sqliteBuildIdentity = resolve(foundation, 'engine-build.cjs');
        inputs.sqliteBuild = resolve(nativeFolder, 'build.json');
        inputs.sqliteEngine = resolve(nativeFolder, 'binding.node');
    }
    if (fixture.support) inputs.fixture = resolve(root, fixture.support);
    if (generated) inputs.testSource = resolve(root, 'test/integration', backend, 'public-root.test.ts');
    if (backend !== 'mongodb') {
        for (const [format, extension] of [['cjs', 'cjs'], ['esm', 'mjs']]) {
            for (const asset of ['sql-runtime', 'sql-core', backend + '-runtime']) {
                inputs[format + '/' + asset] = resolve(root, distRoot, format, 'adapters', asset + '.' + extension);
            }
        }
    }
    if (backend === 'mysql') inputs.mysqlGate = resolve(root, distRoot, 'shared/mysql-native-gate.cjs');
    const absent = Object.values(inputs).filter(path => !existsSync(path));
    if (absent.length) return { status: 'blocked', reason: 'Build or test input missing', missing: absent };
    const requestedMongo = mongoNativeSql ? require(inputs.mongoFixtureResolver).resolveMemoryServerBinaryVersion() : undefined;
    if (mongoNativeSql && !/^\d+\.\d+\.\d+$/.test(requestedMongo)) {
        return { status: 'blocked', reason: 'Invalid pinned MongoDB fixture version' };
    }
    const inputFingerprints = Object.fromEntries(Object.entries(inputs).map(([name, path]) => [name, digest(readFileSync(path))]));
    if (mongoNativeSql && inputFingerprints.mongoExample !== inputFingerprints.mongoCompiledExample) {
        return { status: 'blocked', reason: 'Generated documentation example differs from the current snippet' };
    }
    if (mongoNativeSql && !isDeepStrictEqual(JSON.parse(readFileSync(inputs.mongoFixturePolicy, 'utf8')),
        JSON.parse(readFileSync(inputs.mongoFixturePolicySource, 'utf8')))) {
        return { status: 'blocked', reason: 'Generated MongoDB fixture policy differs from its source' };
    }
    try {
        inputFingerprints.package = packageFingerprint(resolve(root, distRoot));
        if (generated && inputFingerprints.package !== packageFingerprint(resolve(root, 'dist'))) {
            return { status: 'blocked', reason: 'Generated package copy differs from current build' };
        }
    } catch {
        return { status: 'blocked', reason: 'Current package artifacts cannot be verified' };
    }
    try {
        inputFingerprints.source = currentBuildSource(root, inputFingerprints.package);
    } catch {
        return { status: 'blocked', reason: 'Current package needs a source-bound runtime build' };
    }
    if (generated) {
        try {
            if (!checkGenerated(backend, inputFingerprints)) {
                return { status: 'blocked', reason: 'Generated public business inputs need rebuilding' };
            }
            Object.assign(inputFingerprints, currentTestBuild(root, resolve(root, '.generated/test-dist')));
        } catch {
            return { status: 'blocked', reason: 'Generated public tests need a matching source-bound compilation' };
        }
    }
    return { fixture, file, inputs, inputFingerprints, requestedMongo, mongoNativeSql, sqliteNativeSql, nativeEvent };
}

function runPublicCase(backend, id) {
    const missing = (fixtures[backend].environment ?? []).filter(name => !process.env[name]);
    if (missing.length) return { status: 'blocked', reason: 'Fixture environment missing', missing };
    const current = currentPublicInputs(backend, id);
    if (current.status) return current;
    const { fixture, file, inputs, inputFingerprints, nativeEvent } = current;

    const startedAt = new Date();
    const startedTime = performance.now();
    const env = { ...process.env };
    // The launched runner is a new root, even when invoked by a test worker.
    delete env.NODE_TEST_CONTEXT;
    // Include the file result so a failure before tests register is observable.
    const casePattern = '(entry: ' + id.replaceAll('.', '[.]') + '|public-root[.]test[.](cjs|js))$';
    const result = spawnSync(process.execPath, [
        '--test', '--test-name-pattern=' + casePattern, '--test-reporter', pathToFileURL(inputs.reporter).href, file,
    ], { cwd: root, env, encoding: 'utf8', windowsHide: true, timeout: 120_000, maxBuffer: 1024 * 1024 });
    const endedAt = new Date();
    const stderr = result.stderr ?? '';
    const started = {
        exitCode: result.status, signal: result.signal, inputFingerprints,
        timing: { startedAt: startedAt.toISOString(), endedAt: endedAt.toISOString(), elapsedMs: Math.round(performance.now() - startedTime) },
        diagnosticOutput: { bytes: Buffer.byteLength(stderr), sha256: digest(stderr) },
        fixture: { file: fixture.file, environmentNames: fixture.environment ?? [] },
    };
    if (result.error) return { ...started, status: 'failed', reason: 'Test process did not complete', errorCode: result.error.code };

    let reported;
    try {
        reported = result.stdout.split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
        if (!reported.every(event => typeof event?.name === 'string'
            && (['test:pass', 'test:fail'].includes(event.type) || nativeEvent && event.type === nativeEvent))) {
            throw new Error('Invalid test event');
        }
    } catch {
        return { ...started, status: 'failed', reason: 'Invalid test reporter output' };
    }
    return verifyPublicExecution(id, current, started, reported);
}

function verifyPublicExecution(id, current, started, reported) {
    const { fixture, inputs, inputFingerprints, nativeEvent, mongoNativeSql, sqliteNativeSql, requestedMongo } = current;
    const expected = ['cjs', 'esm'].map(format => format + ' default ' + fixture.label + ' entry: ' + id);
    const execution = {
        ...started,
        events: reported.filter(event => event.type !== nativeEvent && expected.includes(event.name)),
        otherFailures: reported.filter(event => event.type === 'test:fail' && !expected.includes(event.name))
            .map(event => event.failure ?? {}),
    };
    if (started.exitCode !== 0 || started.signal !== null || execution.otherFailures.length) {
        return { ...execution, status: 'failed', reason: 'Test process exited unsuccessfully' };
    }
    for (const name of expected) {
        const matches = reported.filter(event => event.name === name && event.type !== nativeEvent);
        if (matches.length !== 1 || matches[0].type !== 'test:pass' || matches[0].skip || matches[0].todo) {
            return { ...execution, status: 'failed', reason: 'Required test did not pass', caseName: name };
        }
    }
    if (mongoNativeSql) {
        const version = require(inputs.mongoDriver).version;
        const observed = reported.filter(event => event.type === 'native:mongo');
        const verified = observed.length === expected.length && expected.every(name => {
            const matches = observed.filter(event => event.name === name);
            const [actual] = matches;
            return matches.length === 1 && actual.server === requestedMongo
                && actual.driver === version && Number.isSafeInteger(actual.pid) && actual.pid > 0
                && Number.isInteger(actual.port) && actual.port > 0 && actual.port <= 65535;
        });
        const facts = { native: observed, expectedMongoVersion: requestedMongo };
        if (!verified) return { ...execution, ...facts, status: 'failed', reason: 'MongoDB fixture runtime evidence did not match' };
        return { ...execution, ...facts, status: 'passed', tests: expected };
    }
    if (sqliteNativeSql) {
        const build = JSON.parse(readFileSync(inputs.sqliteBuild, 'utf8'));
        const source = JSON.parse(readFileSync(inputs.sqliteSource, 'utf8'));
        const native = reported.filter(event => event.type === nativeEvent);
        const verified = native.length === expected.length && expected.every(name => {
            const matches = native.filter(event => event.name === name);
            if (matches.length !== 1) return false;
            const actual = matches[0];
            return actual.abi === build.bridgeAbi && actual.version === source.sqliteVersion
                && actual.wrapperHash === inputFingerprints.sqliteDriver && actual.bindingHash === inputFingerprints.sqliteEngine
                && actual.engineHash === build.engineBuildHash;
        });
        if (!verified || build.artifacts?.binding !== inputFingerprints.sqliteEngine
            || build.sourceInputs?.wrapper !== inputFingerprints.sqliteDriver) {
            return { ...execution, status: 'failed', reason: 'SQLite fixture runtime evidence did not match', native };
        }
        return { ...execution, status: 'passed', tests: expected, native };
    }
    return { ...execution, status: 'passed', tests: expected };
}

module.exports = { cases, currentPublicInputs, runPublicCase, verifyPublicExecution };
