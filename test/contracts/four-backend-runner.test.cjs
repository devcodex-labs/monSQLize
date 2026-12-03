'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { resolve } = require('node:path');
const { test } = require('node:test');

const runner = resolve(__dirname, '../../scripts/validation/run-four-backend-contracts.cjs');

function run(args, exitCode, overrides) {
    const env = { ...process.env };
    for (const name of ['MONSQLIZE_TEST_PG_URL', 'MONSQLIZE_TEST_PG_NONCE', 'MONSQLIZE_TEST_MYSQL_CONFIG']) delete env[name];
    Object.assign(env, overrides);
    const child = spawnSync(process.execPath, [runner, ...args], { env, encoding: 'utf8', windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
    assert.ifError(child.error);
    assert.equal(child.status, exitCode, child.stderr);
    return JSON.parse(child.stdout);
}

test('all batches select every frozen A04 ID once per section', () => {
    const result = run(['--batch=all', '--selection'], 0);
    assert.equal(result.mode, 'selection');
    const bySection = new Map();
    for (const row of result.results) {
        assert.equal(row.status, 'selected');
        let ids = bySection.get(row.kind);
        if (!ids) bySection.set(row.kind, ids = new Set());
        const id = row.kind === 'probe' ? row.backend + ':' + row.id : row.id;
        assert(!ids.has(id));
        ids.add(id);
    }
    for (const [section, count] of Object.entries(result.index.counts)) assert.equal(bySection.get(section).size, count);
    assert.equal(bySection.get('probe').size, 17);
    assert.equal(result.summary.selected, 4213);
    assert.equal(result.summary.resolved, 4213);
    assert.equal(result.summary.passed, 0);
});

test('frozen SQL detail evidence applies only to an explicit B02 current slice', () => {
    for (const caseId of ['R13-B-SQL01-mongodb', 'R13-B-SQL01-sqlite']) {
        for (const batch of ['B03', 'all']) {
            const output = run(['--batch=' + batch, '--case=' + caseId], 1);
            assert.deepEqual(output.summary, { selected: 1, resolved: 1, passed: 0, failed: 0, blocked: 1 });
            assert.deepEqual(output.results[0].currentSlice, {
                batch: 'B02', mode: 'current-slice', workItems: ['W09'], pendingWorkItems: ['X09'],
            });
            assert.match(output.results[0].reason, /explicit B02 current slice/);
            assert.equal(output.results[0].exitCode, undefined);
        }
    }
});

test('B02 and case filters retain the original scope and require evidence to pass', () => {
    const selected = run(['--batch=B02', '--case=C01'], 1);
    assert.equal(selected.summary.selected, 1);
    assert.equal(selected.results[0].kind, 'parents');
    assert.deepEqual(selected.results[0].workItems, ['W07', 'X07']);
    assert.equal(selected.results[0].status, 'blocked');
    const missing = run(['--batch=B08', '--case=C01', '--selection'], 2);
    assert.deepEqual(missing.results, []);
    assert.deepEqual(missing.unmatchedCases, ['C01']);
});

test('unresolved axes cannot imply either a verified match or a passing result', () => {
    const result = run(['--batch=B02', '--case=C01', '--layer=fault', '--backends=mysql', '--selection'], 2);
    assert.equal(result.summary.blocked, 1);
    assert.equal(result.summary.resolved, 0);
    assert.deepEqual(result.unresolvedCases, ['C01']);
    assert.deepEqual(result.results[0].unresolvedFilters, ['backend', 'layer']);
    assert.equal(result.results[0].status, 'blocked');
});

test('source and target filters apply to known frozen directions', () => {
    const scope = run(['--source=sqlite', '--target=mongodb', '--selection'], 0);
    const directions = scope.results.filter(row => row.kind === 'directions' && row.status === 'selected');
    assert(directions.length > 0);
    assert(directions.every(row => row.source === 'sqlite' && row.target === 'mongodb'));
    const card = directions[0].fixtureCards[0];
    const fixture = run(['--source=sqlite', '--target=mongodb', '--case=' + card, '--selection'], 0);
    assert(fixture.results.some(row => row.id === directions[0].id && row.status === 'selected'));
    const watch = run(['--source=mongodb', '--target=sqlite', '--case=R13-A-WATCH-M', '--selection'], 2);
    assert(watch.results.every(row => row.kind !== 'directions' && row.status === 'blocked'));
    assert.deepEqual(watch.unresolvedCases, ['R13-A-WATCH-M']);
});

test('profile and deployment select the actual document fixture', () => {
    const result = run(['--batch=B02', '--case=public.document-roundtrip', '--profile=document',
        '--deployment=named-memory', '--layer=integration', '--selection'], 0);
    assert.equal(result.summary.selected, 1);
    assert.equal(result.results[0].backend, 'sqlite');
    assert.equal(result.results[0].status, 'selected');
});

test('the SQLite mapping and SQL session probe resolves only for the table fixture', () => {
    const args = ['--batch=B02', '--case=public.sqlite-mapping-sql-session', '--profile=table', '--layer=integration', '--selection'];
    const result = run(args, 0);
    assert.equal(result.summary.selected, 1);
    assert.equal(result.results[0].backend, 'sqlite');
    assert.equal(result.results[0].deployment, 'named-memory');
    const other = run([...args, '--backends=mysql'], 2);
    assert.deepEqual(other.unmatchedCases, ['public.sqlite-mapping-sql-session']);
    const document = run(args.map(arg => arg === '--profile=table' ? '--profile=document' : arg), 2);
    assert.deepEqual(document.unmatchedCases, ['public.sqlite-mapping-sql-session']);
});

test('missing dedicated server fixtures do not produce successful acceptance', () => {
    const result = run(['--backends=mysql,postgresql', '--case=public.document-roundtrip'], 1);
    assert.deepEqual(result.summary, { selected: 2, resolved: 2, passed: 0, failed: 0, blocked: 2 });
    assert(result.results.every(row => row.reason === 'Fixture environment missing'));
});

test('transaction cases are selected independently with the same four document backends', () => {
    const ids = ['public.transaction-abort', 'public.transaction-commit', 'public.with-transaction'];
    const result = run(['--batch=B02', ...ids.map(id => '--case=' + id), '--selection'], 0);
    assert.deepEqual(result.summary, { selected: 12, resolved: 12, passed: 0, failed: 0, blocked: 0 });
    for (const id of ids) {
        assert.deepEqual(result.results.filter(row => row.id === id).map(row => row.backend).sort(), ['mongodb', 'mysql', 'postgresql', 'sqlite']);
    }
    const missing = run(['--backends=mysql', '--case=public.transaction-commit'], 1);
    assert.equal(missing.results.length, 1);
    assert.equal(missing.results[0].id, 'public.transaction-commit');
    assert.equal(missing.results[0].reason, 'Fixture environment missing');
});

test('invalid fixture input retains bounded failure evidence without environment values', () => {
    const result = run(['--backends=postgresql', '--case=public.document-roundtrip'], 1, {
        MONSQLIZE_TEST_PG_URL: 'not-a-url', MONSQLIZE_TEST_PG_NONCE: 'private-fixture-value',
    });
    const [report] = result.results;
    assert.equal(report.status, 'failed');
    assert.equal(report.exitCode, 1);
    assert(report.otherFailures.length > 0);
    assert(report.timing.elapsedMs >= 0);
    assert.match(report.diagnosticOutput.sha256, /^[a-f0-9]{64}$/);
    assert(!JSON.stringify(report).includes('private-fixture-value'));
});

test('an unknown explicit case blocks the entire requested execution', () => {
    const result = run(['--backends=mongodb', '--case=public.document-roundtrip', '--case=missing-case'], 2);
    assert.deepEqual(result.unmatchedCases, ['missing-case']);
    assert.deepEqual(result.summary, { selected: 1, resolved: 1, passed: 0, failed: 0, blocked: 1 });
    assert.equal(result.results[0].reason, 'Requested case ID did not resolve in the selection');
});
