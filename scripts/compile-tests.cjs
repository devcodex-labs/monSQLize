#!/usr/bin/env node
'use strict';

const { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } = require('node:fs');
const { createHash } = require('node:crypto');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { recordTestBuild, testSourceFingerprint } = require('./runtime-build-evidence.cjs');

const root = path.resolve(__dirname, '..');
const source = testSourceFingerprint(root);
const outDir = path.join(root, '.generated', 'test-dist');
const removeOptions = { recursive: true, force: true, maxRetries: 10, retryDelay: 100 };

function listSourceMaps(directory) {
    if (!existsSync(directory)) return [];
    return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
        const target = path.join(directory, entry.name);
        if (entry.isDirectory()) return listSourceMaps(target);
        return entry.isFile() && entry.name.endsWith('.map') ? [target] : [];
    });
}

function remapGeneratedSources() {
    for (const mapFile of listSourceMaps(outDir)) {
        const sourceMap = JSON.parse(readFileSync(mapFile, 'utf8'));
        if (!Array.isArray(sourceMap.sources)) continue;
        let changed = false;
        sourceMap.sources = sourceMap.sources.map((source) => {
            const normalized = String(source).replace(/\\/g, '/');
            const match = normalized.match(/(?:^|\/)src\/(.+)$/);
            if (!match) return source;
            changed = true;
            return path.relative(path.dirname(mapFile), path.join(root, 'src', match[1])).replace(/\\/g, '/');
        });
        if (changed) writeFileSync(mapFile, `${JSON.stringify(sourceMap)}\n`);
    }
}

rmSync(outDir, removeOptions);
mkdirSync(outDir, { recursive: true });

const tsc = path.join(root, 'node_modules', 'typescript', 'bin', 'tsc');

const result = spawnSync(process.execPath, [tsc, '-p', 'tsconfig.test.json'], {
    cwd: root,
    stdio: 'inherit',
    shell: false,
});

if (result.error) {
    console.error(result.error);
    process.exit(1);
}

if (result.status !== 0) {
    process.exit(result.status || 1);
}

if (existsSync(path.join(root, 'dist'))) {
    const generatedDistDir = path.join(outDir, 'dist');
    cpSync(path.join(root, 'dist'), generatedDistDir, { recursive: true });
}

remapGeneratedSources();

cpSync(path.join(root, 'package.json'), path.join(outDir, 'package.json'));
const contractDir = path.join(outDir, 'test', 'contracts');
mkdirSync(contractDir, { recursive: true });
cpSync(path.join(root, 'test', 'contracts', 'public-business.cjs'), path.join(contractDir, 'public-business.cjs'));
const mongoSnippet = 'config/capabilities/snippets/mongodb-scalar-sql-boundary.mjs';
mkdirSync(path.dirname(path.join(outDir, mongoSnippet)), { recursive: true });
cpSync(path.join(root, mongoSnippet), path.join(outDir, mongoSnippet));
const hash = file => createHash('sha256').update(readFileSync(file)).digest('hex');
const roundtripBuild = {};
for (const backend of ['mongodb', 'sqlite']) {
    const base = path.join('test', 'integration', backend, 'public-root.test');
    roundtripBuild[backend] = {
        source: hash(path.join(root, base + '.ts')),
        compiled: hash(path.join(outDir, base + '.js')),
    };
}
writeFileSync(path.join(contractDir, 'public-business-build.json'), JSON.stringify(roundtripBuild) + '\n');

const compatibilityDir = path.join(root, 'test', 'compatibility');
if (existsSync(compatibilityDir)) {
    cpSync(compatibilityDir, path.join(outDir, 'test', 'compatibility'), {
        recursive: true,
        filter: (source) => source.endsWith('.json') || !path.extname(source),
    });
}

const performanceBaselinesDir = path.join(root, 'test', 'performance', 'baselines');
if (existsSync(performanceBaselinesDir)) {
    cpSync(performanceBaselinesDir, path.join(outDir, 'test', 'performance', 'baselines'), {
        recursive: true,
        filter: (source) => source.endsWith('.json') || !path.extname(source),
    });
}

recordTestBuild(root, outDir, source);
