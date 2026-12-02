'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { readFileSync, writeFileSync } = require('node:fs');
const { parseArgs } = require('node:util');

const approvedSources = Object.freeze({
    work: '3d0f4c0f346dbb8e0b7a88bb68e89bbbe97dd466917dd8b845c0c14450b5a49f',
    trace: 'fe23ef24ca2c67a80e8c240ca789db904dff6d9d02f50a0da5b3ade0d823006f',
});
const expectedCounts = Object.freeze({
    parents: 256, details: 457, legacyScenarios: 234, methods: 437, signatures: 532,
    dsl: 113, native: 317, search: 96, parameters: 1198, newOverloads: 3,
    newPublicFields: 89, inheritedSurfaceFixtures: 104, typeDeclarations: 313,
    directions: 37, decisions: 10,
});

function digest(bytes) {
    return createHash('sha256').update(bytes).digest('hex');
}

function readApproved(file, kind) {
    const bytes = readFileSync(file);
    assert.equal(digest(bytes), approvedSources[kind], 'A04 ' + kind + ' source digest changed');
    return JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
}

function ids(values, label) {
    assert(Array.isArray(values) && values.every(value => typeof value === 'string' && value.length > 0), label);
    return values;
}

function project(row, workItems, extras = {}) {
    assert.equal(typeof row.id, 'string');
    assert(row.id.length > 0);
    return { id: row.id, workItems: ids(workItems, 'Invalid work item links for ' + row.id), ...extras };
}

function sectionWork(trace, key) {
    return trace.elements[key].map(row => project(row, row.workItems));
}

function buildIndex(workFile, traceFile) {
    const work = readApproved(workFile, 'work');
    const trace = readApproved(traceFile, 'trace');
    assert.equal(trace.source, work.source, 'A04 source revisions differ');
    const workItems = Object.fromEntries(work.workItems.map(row => [row.id, row.batch]));
    assert.equal(Object.keys(workItems).length, 52, 'A04 work item count or identity changed');
    const projected = {
        parents: trace.current.map(row => project(row, row.implementation)),
        details: trace.caseRows.map(row => project(row, row.implement, {
            parent: row.parent,
            ...(row.backend ? { backend: row.backend } : {}),
            ...(row.source ? { source: row.source.toLowerCase() } : {}),
            ...(row.target ? { target: row.target.toLowerCase() } : {}),
        })),
        legacyScenarios: trace.legacyScenarios.map(row => project(row, row.implementation)),
        methods: trace.methodRows.map(row => project(row, row.workItems, { entries: ids(row.entries, 'Invalid verification entries') })),
        signatures: trace.methodRows.flatMap(row => ids(row.signatureIds, 'Invalid method signatures')
            .map(id => project({ id }, row.workItems, { parent: row.id, entries: row.entries }))),
        ...Object.fromEntries(Object.keys(trace.elements).map(key => [key, sectionWork(trace, key)])),
        directions: trace.directions.map(row => project(row, row.workItems, {
            source: row.source, ...(row.target ? { target: row.target } : {}),
            fixtureCards: ids(row.fixtureCards, 'Invalid direction fixtures'),
            snapshotCards: ids(row.snapshotCards, 'Invalid direction snapshots'),
        })),
        decisions: trace.decided.map(row => project(row, row.workItems, {
            fixtures: ids(row.fixtures, 'Invalid decision fixtures'),
        })),
    };
    assert.deepEqual(Object.keys(projected), Object.keys(expectedCounts), 'A04 index sections changed');
    for (const [section, rows] of Object.entries(projected)) {
        assert.equal(rows.length, expectedCounts[section], 'A04 count changed for ' + section);
        assert.equal(new Set(rows.map(row => row.id)).size, rows.length, 'Duplicate A04 id in ' + section);
        for (const row of rows) {
            for (const id of row.workItems) assert(Object.hasOwn(workItems, id), 'Unknown A04 work item ' + id);
        }
    }
    return { version: 'A04-v1.0', sourceRevision: trace.source, sourceDigests: approvedSources, workItems, sections: projected };
}

function formatIndex(index) {
    const { sections, ...metadata } = index;
    const serialized = JSON.stringify(metadata, null, 2);
    const blocks = Object.entries(sections).map(([section, rows]) => [
        '    ' + JSON.stringify(section) + ': [',
        rows.map(row => '      ' + JSON.stringify(row)).join(',\n'),
        '    ]',
    ].join('\n'));
    return [serialized.slice(0, -2) + ',', '  "sections": {', blocks.join(',\n'), '  }', '}', ''].join('\n');
}

function main() {
    const { values } = parseArgs({ options: {
        work: { type: 'string' }, trace: { type: 'string' }, output: { type: 'string' },
    } });
    assert(values.work && values.trace && values.output, 'Pass --work, --trace and --output');
    const index = buildIndex(values.work, values.trace);
    writeFileSync(values.output, formatIndex(index), { flag: 'wx' });
    console.log(JSON.stringify({ sha256: digest(JSON.stringify(index)), counts: expectedCounts }));
}

if (require.main === module) main();
module.exports = { buildIndex, digest, expectedCounts };
