'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { resolve } = require('node:path');
const { build } = require('esbuild');
const { runtimeEntryBoundaries } = require('../../scripts/build-runtime-assets.cjs');

// Exercise the production build pipeline against direct private imports. A
// thin root/CLI must never silently acquire a second backend authority graph.
for (const format of ['cjs', 'esm']) for (const [backend, source] of [
    ['postgresql', 'src/adapters/postgresql/document-mapping.ts'],
    ['sqlite', 'src/adapters/sqlite/sql-plan.ts'],
    ['mysql', 'src/adapters/mysql/document-mapping.ts'],
]) test(format + ' build rejects a direct private ' + backend + ' authority outside its adapter asset', async () => {
    const root = resolve(__dirname, '../..'), outfile = 'dist/' + format + '/forbidden-authority.' + (format === 'cjs' ? 'cjs' : 'mjs');
    await assert.rejects(build({ absWorkingDir: root, stdin: {
        contents: `export * from './${source}';`, resolveDir: root, loader: 'ts',
    }, outfile, bundle: true, packages: 'external', platform: 'node', target: 'node18', format,
    write: false, logLevel: 'silent', plugins: runtimeEntryBoundaries(root, format, outfile),
    define: { MONSQLIZE_IMPORT_META_URL: 'undefined' },
    }), new RegExp('duplicates ' + backend + '-runtime authority'));
});
