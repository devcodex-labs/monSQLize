'use strict';

const assert = require('node:assert/strict');
const { readFileSync, realpathSync, statSync } = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');
const Ajv = require('ajv');
const markdown = require('markdown-it')('commonmark');
const semver = require('semver');
const { digest } = require('./generate-four-backend-index.cjs');
const { allEntries, executablePublicCase, frozenSha256, loadIndex } = require('./run-four-backend-contracts.cjs');
const { currentPublicInputs, runPublicCase, verifyPublicExecution } = require('./four-backend-roundtrip.cjs');

const root = path.resolve(__dirname, '../..');
const registryPath = path.join(root, 'config/capabilities/b02.json');
const ajv = new Ajv({ allErrors: true, ownProperties: true });
const validateCapability = ajv.compile(require('../../config/capabilities/capability.schema.json'));
const validateEvidence = ajv.compile(require('../../config/capabilities/verification-evidence.schema.json'));
const digestPattern = /^[a-f0-9]{64}$/u;
const mongoScalarLimit = {
    marker: '<!-- limitation mongodb-rejects-before-dispatch -->',
    en: 'The scalar `sql(text, bindings)` overload rejects with `UNSUPPORTED_OPERATION` before dispatching any MongoDB command.',
    zh: '标量重载 `sql(text, bindings)` 在派发任何 MongoDB 命令前以 `UNSUPPORTED_OPERATION` 拒绝。',
};

function readJson(file) {
    return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/u, ''));
}

function fileUnder(directory, relative) {
    assert(typeof relative === 'string' && relative && !path.isAbsolute(relative)
        && !relative.includes('\\') && !relative.includes(':'), 'Expected a relative file path');
    assert(relative.split('/').every(part => part && part !== '.' && part !== '..'), 'Invalid relative file path: ' + relative);
    const parent = realpathSync(directory);
    const target = realpathSync(path.resolve(parent, relative));
    const resolved = path.relative(parent, target);
    assert(resolved && !path.isAbsolute(resolved) && !resolved.startsWith('..' + path.sep)
        && resolved !== '..' && statSync(target).isFile(), 'File escapes its directory: ' + relative);
    return target;
}

function schemaCheck(validate, row, label) {
    assert(validate(row), label + ' ' + ajv.errorsText(validate.errors));
}

function documentText(file) {
    return readFileSync(file, 'utf8').replaceAll('\r\n', '\n');
}

function standaloneHtmlComment(value) {
    const text = value.trim();
    if (!text.startsWith('<!--') || !text.endsWith('-->')) return false;
    const body = text.slice(4, -3);
    return !body.startsWith('>') && !body.startsWith('->') && !body.endsWith('<!-')
        && !['<!--', '-->', '--!>'].some(delimiter => body.includes(delimiter));
}

function documentStructure(text, target) {
    const lines = text.split('\n');
    const markers = new Map(), paragraphs = new Set(), fences = new Map(), errorReferences = new Set();
    const assertComment = content => assert(standaloneHtmlComment(content), 'Raw HTML in capability evidence page ' + target);
    for (const token of markdown.parse(text, {})) {
        if (!token.map) continue;
        const [start, end] = token.map;
        if (token.type === 'html_block') {
            assertComment(token.content);
            if (token.level === 0 && end === start + 1 && lines[start].startsWith('<!--')) {
                const marker = lines[start];
                markers.set(marker, markers.has(marker) ? -1 : start);
            }
        } else if (token.type === 'inline') {
            for (const child of token.children ?? []) {
                if (child.type === 'html_inline') assertComment(child.content);
                if (child.type === 'code_inline') errorReferences.add(child.content);
            }
        } else if (token.level === 0 && token.type === 'paragraph_open') paragraphs.add(start);
        else if (token.level === 0 && token.type === 'fence') fences.set(start, end);
    }
    return { lines, paragraphs, fences, errorReferences, markerLine: marker => markers.get(marker) ?? -1 };
}

function validateDocuments(capability, snippets) {
    const { id, release, references } = capability;
    const marker = '<!-- capability ' + id + ' ' + release + ' -->';
    const documents = new Map();
    for (const documentId of references.doc) {
        const translations = ['en', 'zh'].map(language => {
            const target = fileUnder(path.join(root, 'docs', language), documentId + '.md');
            const doc = documentStructure(documentText(target), target);
            const start = doc.markerLine(marker);
            assert(start >= 0, 'Missing capability and version reference in ' + target);
            if (references.contract.includes('R13-B-SQL01-mongodb') && documentId === 'sql-backend-capabilities') {
                const limit = doc.markerLine(mongoScalarLimit.marker);
                const next = limit + 1;
                assert(limit > start && doc.paragraphs.has(next)
                    && doc.lines[next]?.startsWith(mongoScalarLimit[language]),
                'Missing or changed MongoDB dispatch limitation in ' + target);
            }
            for (const error of references.error ?? []) {
                assert(doc.errorReferences.has(error), 'Missing error reference in ' + target + ' ' + error);
            }
            return doc;
        });
        documents.set(documentId, translations);
    }
    for (const name of references.snippet ?? []) {
        const snippet = Object.hasOwn(snippets, name) ? snippets[name] : undefined;
        assert(snippet?.release === release && documents.has(snippet.doc)
            && typeof snippet.language === 'string' && /^[a-z0-9+-]+$/u.test(snippet.language)
            && digestPattern.test(snippet.sha256), 'Invalid snippet context or version for ' + name);
        const file = fileUnder(root, snippet.path);
        const source = documentText(file);
        assert.equal(digest(source), snippet.sha256, 'Changed snippet bytes for ' + name);
        const fence = ['```' + snippet.language, ...source.trimEnd().split('\n'), '```'];
        const snippetMarker = '<!-- snippet ' + name + ' ' + id + ' ' + release + ' -->';
        for (const doc of documents.get(snippet.doc)) {
            const marker = doc.markerLine(snippetMarker), start = marker + 1;
            assert(marker >= 0 && doc.fences.get(start) === start + fence.length
                && fence.every((line, index) => line === doc.lines[start + index]),
                'Missing snippet content or context in ' + name);
        }
    }
}

function matchesBackend(entry, backend) {
    return entry && (entry.backend === undefined || entry.backend === backend);
}

function validateCondition(condition) {
    if (typeof condition === 'boolean') return;
    if (condition.op === 'version') {
        assert(typeof condition.value === 'string' && semver.validRange(condition.value) !== null,
            'Invalid version condition for ' + condition.fact);
    }
    if (condition.op === 'not') validateCondition(condition.arg);
    for (const arg of condition.args ?? []) validateCondition(arg);
}

function validateRegistry(file, final) {
    const index = loadIndex();
    const entries = allEntries(index);
    const contracts = new Map(entries.filter(entry => entry.kind !== 'probe').map(entry => [entry.id, entry]));
    const registry = readJson(file);
    assert(Array.isArray(registry?.capabilities) && registry.capabilities.length && registry.snippets
        && typeof registry.snippets === 'object' && !Array.isArray(registry.snippets), 'Expected capabilities and snippets');
    const keys = new Set();
    const referenced = new Set();
    const open = [];
    for (const capability of registry.capabilities) {
        schemaCheck(validateCapability, capability, 'Capability ' + capability?.id);
        const { id, backend, condition, implementation, environment, verification, support, references } = capability;
        validateCondition(condition);
        const key = id + '/' + backend;
        assert(!keys.has(key), 'Duplicate capability ' + key);
        keys.add(key);
        const tests = references.test.map(test => {
            const entry = entries.find(row => row.id === test && matchesBackend(row, backend));
            assert(entry, 'Unknown or wrong-backend test: ' + test);
            return entry;
        });
        for (const id of references.contract) {
            const contract = contracts.get(id);
            assert(matchesBackend(contract, backend), 'Unknown or wrong-backend contract: ' + id);
            assert(tests.some(test => test.id === id || test.parent === id), 'No linked test for contract: ' + id);
            if (executablePublicCase(contract) === 'mongodb-native-sql-boundary') {
                assert(support === 'native-boundary' && references.error?.includes('UNSUPPORTED_OPERATION'),
                    'Wrong support or error claim for MongoDB native SQL boundary: ' + id);
            }
            if (id === 'R13-B-SQL01-mongodb') {
                assert(references.doc.includes('sql-backend-capabilities')
                    && references.snippet?.includes('mongodb-scalar-sql-boundary')
                    && registry.snippets['mongodb-scalar-sql-boundary']?.path
                        === 'config/capabilities/snippets/mongodb-scalar-sql-boundary.mjs',
                'Missing executable documentation example for ' + id);
            }
            referenced.add(id);
        }
        if (verification === 'passed') {
            assert(implementation === 'implemented' && environment === 'available', 'Invalid pass state for ' + key);
            assert.deepEqual([...references.evidence].sort(), [...references.test].sort(), 'Missing test evidence for ' + key);
        } else {
            open.push(key);
        }
        validateDocuments(capability, registry.snippets);
    }
    if (final) {
        assert(!open.length, 'Unverified capability: ' + open[0]);
        const requiredSections = ['details', 'methods', 'signatures', 'dsl', 'native', 'search',
            'parameters', 'newOverloads', 'newPublicFields'];
        for (const section of requiredSections) {
            const missing = index.sections[section].find(entry => !referenced.has(entry.id));
            assert(!missing, 'Frozen capability contract has no registration: ' + missing?.id);
        }
    }
    return { capabilities: registry.capabilities, entries, open };
}

function canonicalJson(value) {
    if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
    if (value && typeof value === 'object') {
        return '{' + Object.keys(value).sort()
            .map(key => JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}';
    }
    return JSON.stringify(value);
}

function evidenceFingerprint(records) {
    return digest('[' + records.map(canonicalJson).sort().join(',') + ']');
}

function currentFingerprints(current) {
    const { inputFingerprints } = current;
    return {
        source: inputFingerprints.source,
        lock: inputFingerprints.lock,
        fixture: digest(canonicalJson(inputFingerprints)),
        runner: digest(readFileSync(require.resolve('./run-four-backend-contracts.cjs'))),
    };
}

function verifyRunnerReport(record, row, report) {
    const { caseId, backend, environment } = record;
    const command = 'node scripts/validation/run-four-backend-contracts.cjs --batch=B02 --case=' + caseId + ' --backends=' + backend;
    assert(report?.mode === 'execution' && report.index?.sha256 === frozenSha256
        && report.platform === process.platform && report.node === process.version
        && report.platform === environment.platform && report.node === environment.node
        && report.arch === process.arch && report.arch === environment.arch
        && report.command === command && record.command === command
        && !report.unmatchedCases?.length && Array.isArray(report.unmatchedCases)
        && !report.unresolvedCases?.length && Array.isArray(report.unresolvedCases)
        && Array.isArray(report.results), 'Invalid runner execution report');
    assert.equal(report.results.length, 1, 'Runner report must contain exactly one execution');
    assert.deepEqual(report.summary, {
        selected: 1, resolved: 1, passed: 1, failed: 0, blocked: 0,
    }, 'Runner execution is incomplete');
    const [result] = report.results;
    assert(result?.id === caseId && result.backend === backend && result.kind === row.kind
        && result.profile === row.profile && result.deployment === row.deployment,
    'Runner case, backend, profile or deployment is wrong');
    assert.deepEqual(result.currentSlice, row.currentSlice, 'Runner current slice does not match the frozen case');
    assert(result.status === 'passed' && result.exitCode === 0 && result.signal === null
        && Array.isArray(result.events) && result.events.length === 2 && Array.isArray(result.otherFailures)
        && result.otherFailures.length === 0,
    'Runner case did not complete successfully');
    const publicCase = executablePublicCase(row);
    assert(publicCase, 'No executable evidence bound to ' + caseId);
    const current = currentPublicInputs(backend, publicCase);
    assert(!current.status, 'Current fixture unavailable for ' + caseId + ' ' + (current.reason ?? ''));
    assert(!current.mongoNativeSql || current.inputFingerprints.mongoServer, 'MongoDB evidence needs a pinned server binary');
    assert.deepEqual(currentFingerprints(current), record.inputFingerprints, 'Stale verification input fingerprint');
    assert.deepEqual(result.inputFingerprints, current.inputFingerprints, 'Runner inputs differ from the current build');
    assert.equal(result.fixture?.file, current.fixture.file, 'Mismatching runner fixture');
    assert(result.events.every(event => event?.type === 'test:pass' && event.skip === false && event.todo === false),
        'Required runner test skipped or did not pass');
    assert(result.native === undefined || Array.isArray(result.native)
        && result.native.every(event => event?.type === current.nativeEvent), 'Unknown native runtime receipt');
    const replayed = verifyPublicExecution(publicCase, current, result, [...result.events, ...(result.native ?? [])]);
    assert.equal(replayed.status, 'passed', replayed.reason);
    assert.deepEqual(result.tests, replayed.tests, 'Runner test names do not match');
    assert.deepEqual(result.native, replayed.native, 'Invalid native runtime receipts');
    assert.equal(result.expectedMongoVersion, replayed.expectedMongoVersion, 'Invalid MongoDB version receipt');
    const facts = {profile: row.profile, deployment: row.deployment, node: report.node,
        arch: report.arch, platform: report.platform};
    return (replayed.native ?? [{}]).map(native => ({
        ...facts, engine: native.server ?? native.version, driver: native.driver, abi: native.abi,
    }));
}

function conditionMatchesEvidence(condition, reports) {
    const signature = atoms => canonicalJson(atoms.map(canonicalJson).sort());
    const observed = new Set(reports.flatMap(report => report.facts.map(facts => signature(
        Object.entries(facts).filter(([, value]) => value !== undefined).map(([fact, value]) => ({op: 'equal', fact, value})),
    ))));
    // Native runs certify points in the condition domain. A range or a broader
    // deployment condition stays open until it has an appropriate verifier.
    const points = condition?.op === 'any' ? condition.args : [condition];
    return points.length === observed.size && points.every(point => point?.op === 'all'
        && point.args.every(arg => arg?.op === 'equal') && observed.delete(signature(point.args)));
}

function checkEvidence(registry, file, replay, final) {
    const records = new Map();
    const required = new Map();
    if (file) {
        const directory = path.dirname(path.resolve(file));
        const evidence = readJson(file);
        assert(Array.isArray(evidence), 'Expected an array of verification evidence records');
        for (const record of evidence) {
            schemaCheck(validateEvidence, record, 'Evidence ' + record?.caseId);
            const key = record.caseId + '/' + record.backend;
            assert(!records.has(key), 'Duplicate evidence ' + key);
            const row = registry.entries.find(entry => entry.id === record.caseId && entry.backend === record.backend);
            assert(row, 'Evidence has an unknown case or wrong backend: ' + key);
            const seen = new Set();
            for (const artifact of record.artifacts) {
                const report = fileUnder(directory, artifact.path);
                assert(!seen.has(report), 'Duplicate evidence artifact ' + artifact.path);
                seen.add(report);
                assert.equal(digest(readFileSync(report)), artifact.sha256, 'Changed evidence artifact ' + artifact.path);
            }
            let facts = [];
            if (record.status === 'passed') {
                assert(!final || !row.currentSlice?.pendingWorkItems.length,
                    'Current-slice evidence leaves frozen obligations open for ' + record.caseId);
                const report = fileUnder(directory, record.artifacts[0].path);
                facts = verifyRunnerReport(record, row, readJson(report));
                const publicCase = executablePublicCase(row);
                required.set(record.backend + '/' + publicCase, { backend: record.backend, publicCase });
            }
            records.set(key, { record, facts });
        }
    }
    for (const { id, backend, condition, verification, references } of registry.capabilities) {
        if (verification !== 'passed') continue;
        const reports = references.evidence.map(caseId => records.get(caseId + '/' + backend));
        assert(reports.every(report => report?.record.status === 'passed'), 'Missing passing evidence for ' + id);
        assert(conditionMatchesEvidence(condition, reports), 'Capability condition is not supported by the exact evidence for ' + id);
        assert.equal(evidenceFingerprint(reports.map(report => report.record)), references.fingerprint,
            'Stale capability evidence reference for ' + id);
    }
    if (required.size > 0) assert(replay, 'Passing evidence requires --replay with the current native fixtures');
    for (const { backend, publicCase } of required.values()) {
        const result = runPublicCase(backend, publicCase);
        assert.equal(result.status, 'passed', 'Live fixture replay failed for ' + backend + '/' + publicCase
            + ' ' + (result.reason ?? ''));
    }
    return records.size;
}

function main(checkReports) {
    const command = checkReports ? 'check-capability-evidence' : 'check-capabilities';
    const options = { registry: { type: 'string', default: registryPath },
        stage: { type: 'string', default: 'development' }, help: { type: 'boolean' } };
    if (checkReports) {
        options.evidence = { type: 'string' };
        options.replay = { type: 'boolean', default: false };
    }
    try {
        const { values } = parseArgs({ options });
        if (values.help) {
            console.log('Usage: node scripts/validation/' + command + '.cjs [--registry=FILE] [--stage=development|final]'
                + (checkReports ? ' [--evidence=FILE --replay]' : ''));
            return;
        }
        assert(['development', 'final'].includes(values.stage), 'Invalid capability verification stage');
        const registry = validateRegistry(values.registry, values.stage === 'final');
        const evidence = checkReports ? checkEvidence(registry, values.evidence, values.replay, values.stage === 'final') : undefined;
        console.log(JSON.stringify({
            stage: values.stage, registered: registry.capabilities.length, open: registry.open, evidence,
        }));
    } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
    }
}

module.exports = { currentFingerprints, evidenceFingerprint, main };
