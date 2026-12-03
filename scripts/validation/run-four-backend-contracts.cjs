#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { parseArgs } = require('node:util');
const { digest, expectedCounts } = require('./generate-four-backend-index.cjs');
const { cases, runPublicCase } = require('./four-backend-roundtrip.cjs');

const backends = ['mongodb', 'sqlite', 'postgresql', 'mysql'];
const layers = ['contract', 'integration', 'fault'];
const batchNames = ['all', 'B01', 'B02', 'B03', 'B04', 'B05', 'B06', 'B07', 'B08'];
const layerFromEntry = { E02: 'contract', E03: 'integration', E04: 'fault' };
const mongoSqlDetails = new Set([
    'R13-B-SQL01-mongodb', 'R13-B-SQL02-mongodb', 'R13-B-SQL03-mongodb', 'R13-B-SQL04-mongodb',
]);
const sqliteFileSqlCases = new Map([
    ['R13-B-SQL01-sqlite', 'sqlite-native-sql-scalar'],
    ['R13-B-SQL02-sqlite', 'sqlite-native-sql-result'],
    ['R13-B-SQL03-sqlite', 'sqlite-native-sql-prepared-script'],
    ['R13-B-SQL04-sqlite', 'sqlite-native-sql-governance'],
]);
const frozenSha256 = '3f57923f55ecc9c935ae4f7f31893400cb55cea2a02a0c32ce389163047f04ed';
const usage = 'Usage: node scripts/validation/run-four-backend-contracts.cjs [--batch=B02|all] [--backends=mongodb,sqlite,postgresql,mysql] [--layer=contract,integration,fault] [--case=ID] [--source=BACKEND] [--target=BACKEND] [--profile=NAME] [--deployment=NAME] [--selection]';

function loadIndex() {
    const path = resolve(__dirname, '../../config/four-backend-index.json');
    const index = JSON.parse(readFileSync(path, 'utf8'));
    assert.equal(digest(JSON.stringify(index)), frozenSha256, 'Frozen A04 index digest changed');
    assert.deepEqual(Object.keys(index.sections), Object.keys(expectedCounts));
    for (const [kind, count] of Object.entries(expectedCounts)) assert.equal(index.sections[kind].length, count);
    return index;
}

function list(value, allowed, label) {
    if (value === undefined) return allowed;
    const parts = value.split(',');
    assert(parts.every(part => allowed.includes(part)), 'Invalid --' + label + ' value');
    return [...new Set(parts)];
}

function options() {
    assert.equal(typeof parseArgs, 'function', 'This development command needs Node.js with util.parseArgs');
    const { values } = parseArgs({ options: {
        backends: { type: 'string' }, layer: { type: 'string' }, batch: { type: 'string', default: 'all' },
        source: { type: 'string' }, target: { type: 'string' }, profile: { type: 'string' }, deployment: { type: 'string' },
        case: { type: 'string', multiple: true }, selection: { type: 'boolean', default: false },
        help: { type: 'boolean', default: false },
    } });
    assert(batchNames.includes(values.batch), 'Invalid --batch value');
    assert(values.source === undefined || backends.includes(values.source), 'Invalid --source value');
    assert(values.target === undefined || backends.includes(values.target), 'Invalid --target value');
    for (const value of [...(values.case ?? []), values.profile, values.deployment]) {
        assert(value === undefined || value.trim().length > 0, 'Empty selector value');
    }
    return { ...values, backends: list(values.backends, backends, 'backends'), layer: list(values.layer, layers, 'layer') };
}

function frozenEntries(index) {
    return Object.entries(index.sections).flatMap(([kind, rows]) => rows.map(row => {
        const nativeMongoBoundary = kind === 'details' && mongoSqlDetails.has(row.id);
        const nativeSQLiteFile = kind === 'details' && sqliteFileSqlCases.has(row.id);
        const currentSlice = nativeMongoBoundary || nativeSQLiteFile ? {
            batch: 'B02', mode: 'current-slice',
            workItems: row.workItems.filter(id => index.workItems[id] === 'B02'),
            pendingWorkItems: row.workItems.filter(id => index.workItems[id] !== 'B02'),
        } : undefined;
        return {
            ...row, kind, backend: row.backend?.toLowerCase(),
            ...(currentSlice ? { currentSlice } : {}),
            batches: [...new Set(row.workItems.map(id => index.workItems[id]))].sort(),
            layers: nativeMongoBoundary || nativeSQLiteFile ? ['integration'] : row.entries?.map(id => layerFromEntry[id]).filter(Boolean),
            ...(nativeMongoBoundary ? { profile: 'document', deployment: 'managed-local' } : {}),
            ...(nativeSQLiteFile ? { profile: 'table', deployment: 'file' } : {}),
        };
    }));
}

function candidateIds(entry) {
    return [entry.id, ...(entry.fixtureCards ?? []), ...(entry.snapshotCards ?? []), ...(entry.fixtures ?? [])];
}

function select(entry, filters) {
    if (filters.batch !== 'all' && !entry.batches.includes(filters.batch)) return;
    if (filters.case && !candidateIds(entry).some(id => filters.case.includes(id))) return;
    if (filters.target && entry.kind === 'directions' && !entry.target) return;
    const axes = [
        ['backend', filters.backends.length === backends.length ? undefined : filters.backends,
            backends.includes(entry.backend) ? [entry.backend] : []],
        ['layer', filters.layer.length === layers.length ? undefined : filters.layer, entry.layers ?? []],
        ...['source', 'target', 'profile', 'deployment'].map(axis => [
            axis, filters[axis] === undefined ? undefined : [filters[axis]], entry[axis] === undefined ? [] : [entry[axis]],
        ]),
    ];
    const unresolvedFilters = [];
    for (const [axis, requested, actual] of axes) {
        if (!requested) continue;
        if (!actual.length) unresolvedFilters.push(axis);
        else if (!requested.some(value => actual.includes(value))) return;
    }
    return unresolvedFilters.length ? { ...entry, unresolvedFilters } : entry;
}

function executablePublicCase(entry) {
    if (entry.kind === 'probe') return entry.id;
    if (entry.kind !== 'details') return undefined;
    if (mongoSqlDetails.has(entry.id)) return 'mongodb-native-sql-boundary';
    return sqliteFileSqlCases.get(entry.id);
}

function allEntries(index) {
    return frozenEntries(index).concat(cases.map(entry => ({ ...entry, kind: 'probe' })));
}

function evaluate(entry, filters) {
    if (entry.unresolvedFilters) return { ...entry, status: 'blocked', reason: 'Filter metadata is unavailable' };
    if (filters.selection) return { ...entry, status: 'selected' };
    if (entry.currentSlice && filters.batch !== entry.currentSlice.batch) {
        return { ...entry, status: 'blocked', reason: 'Executable evidence is limited to the explicit B02 current slice' };
    }
    const publicCase = executablePublicCase(entry);
    if (publicCase) return { ...entry, ...runPublicCase(entry.backend, publicCase) };
    return { ...entry, status: 'blocked', reason: 'No executable evidence bound to this A04 item' };
}

function main() {
    const filters = process.argv.length === 3 && process.argv[2] === '--help' ? { help: true } : options();
    if (filters.help) {
        console.log(usage + '\nUse a development Node.js with util.parseArgs and --test-reporter (tested from 18.17).');
        return;
    }
    const index = loadIndex();
    const entries = allEntries(index);
    const matched = entries.map(entry => select(entry, filters)).filter(Boolean);
    const resolved = matched.filter(entry => !entry.unresolvedFilters);
    const unmatchedCases = (filters.case ?? []).filter(id => !matched.some(row => candidateIds(row).includes(id)));
    const unresolvedCases = (filters.case ?? []).filter(id => !unmatchedCases.includes(id)
        && !resolved.some(row => candidateIds(row).includes(id)));
    const invalidSelection = !resolved.length || unmatchedCases.length > 0 || unresolvedCases.length > 0;
    const results = matched.map(entry => invalidSelection && !filters.selection && !entry.unresolvedFilters
        ? { ...entry, status: 'blocked', reason: 'Requested case ID did not resolve in the selection' }
        : evaluate(entry, filters));
    const summary = { selected: results.length, resolved: resolved.length, passed: 0, failed: 0, blocked: 0 };
    for (const entry of results) {
        if (entry.status !== 'selected') summary[entry.status]++;
    }
    console.log(JSON.stringify({
        mode: filters.selection ? 'selection' : 'execution',
        command: ['node', 'scripts/validation/run-four-backend-contracts.cjs', ...process.argv.slice(2)].join(' '),
        index: { version: index.version, sha256: frozenSha256, counts: expectedCounts },
        platform: process.platform, arch: process.arch, node: process.version, summary, unmatchedCases, unresolvedCases, results,
    }, null, 2));
    if (invalidSelection) process.exitCode = 2;
    else if (!filters.selection && summary.passed !== results.length) process.exitCode = 1;
}

if (require.main === module) {
    try { main(); }
    catch (error) {
        console.error(error.message);
        process.exitCode = 2;
    }
}

module.exports = { allEntries, executablePublicCase, frozenSha256, loadIndex };
