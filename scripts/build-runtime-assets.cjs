'use strict';

const { dirname, relative, resolve } = require('node:path');
const { readFileSync, mkdirSync, writeFileSync } = require('node:fs');
const { build } = require('esbuild');
const { sqlPartitionBoundary, assertSqlPartition } = require('./build-sql-partitions.cjs');

/**
 * Keep shared SQL source/lease authority in a single per-format core asset.
 * Adapter graphs import that same asset rather than duplicating private maps.
 * Configuration only exposes validation/snapshots and carries no runtime owner.
 */
function runtimeAssetBoundary(root, format) {
    const extension = format === 'cjs' ? 'cjs' : 'mjs';
    const targets = new Map([
        [resolve(root, 'src/entry/runtime-sql-host-factory.ts'), './adapters/sql-runtime.' + extension],
        [resolve(root, 'src/entry/runtime-defaults.ts'), './runtime-configuration.' + extension],
        [resolve(root, 'src/entry/runtime-options-validation.ts'), './runtime-configuration.' + extension],
    ]);
    return {
        name: 'runtime-asset-boundary',
        setup(builder) {
            builder.onResolve({ filter: /^\.\/runtime-(sql-host-factory|defaults|options-validation)(?:\.js)?$/ }, args => {
                const source = resolve(args.resolveDir, args.path.replace(/\.js$/, '') + '.ts');
                const target = targets.get(source);
                return target ? { path: target, external: true } : undefined;
            });
        },
    };
}

/** Use the same public registry/factories across root, configuration and SQL. */
function errorAssetBoundary(root, format, outfile) {
    const extension = format === 'cjs' ? 'cjs' : 'mjs';
    const source = resolve(root, 'src/core/errors/index.ts');
    const cleanup = resolve(root, 'src/core/errors/cleanup.ts');
    const destination = resolve(root, 'dist/' + format + '/core/errors.' + extension);
    const exports = [...new Set([source, cleanup].flatMap(file =>
        [...readFileSync(file, 'utf8').matchAll(/^export (?:const|function|class) (\w+)/gm)].map(match => match[1])))];
    let specifier = relative(dirname(resolve(root, outfile)), destination).replace(/\\/g, '/');
    if (!specifier.startsWith('.')) specifier = './' + specifier;
    return {
        name: 'shared-error-asset-boundary',
        setup(builder) {
            // A single facade coalesces external imports. Rewriting each
            // consumer straight to external would repeat require/import glue.
            builder.onLoad({ filter: /.*/, namespace: 'shared-error-asset' }, () => ({
                contents: 'import * as errorModule from ' + JSON.stringify(specifier) + ';\n'
                    + exports.map(name => 'export const ' + name + ' = errorModule.' + name + ';').join('\n'),
                loader: 'js',
            }));
            builder.onResolve({ filter: /.*/, namespace: 'shared-error-asset' }, args =>
                ({ path: args.path, external: true }));
            builder.onResolve({ filter: /^\..*\/errors(?:\/(?:index|cleanup))?(?:\.js)?$/ }, args => {
                const base = resolve(args.resolveDir, args.path.replace(/\.js$/, ''));
                return base + '.ts' === source || base + '.ts' === cleanup || resolve(base, 'index.ts') === source
                    ? { path: 'registry', namespace: 'shared-error-asset' } : undefined;
            });
        },
    };
}

/** Management settlement crosses formats, while SQL/source authority does not.
 * Keep the default CJS import external at one exact emitted physical path. */
function administrativeSettlementBoundary(root, outfile) {
    const source = resolve(root, 'src/core/runtime/administrative-settlement.cts');
    const destination = resolve(root, 'dist/shared/administrative-settlement.cjs');
    let specifier = relative(dirname(resolve(root, outfile)), destination).replace(/\\/g, '/');
    if (!specifier.startsWith('.')) specifier = './' + specifier;
    return { name: 'administrative-settlement-boundary', setup(builder) {
        builder.onResolve({ filter: /administrative-settlement\.cjs$/ }, args => {
            const actual = resolve(args.resolveDir, args.path.replace(/\.cjs$/, '.cts'));
            return actual === source ? { path: specifier, external: true } : undefined;
        });
    } };
}

/** A real mysql2 prototype has one gate even when both entry formats are used.
 * Keep the native coordination asset external to both private SQL graphs. */
function mysqlNativeGateBoundary(root, outfile, destination = resolve(root, 'dist/shared/mysql-native-gate.cjs')) {
    const source = resolve(root, 'src/adapters/mysql/native-gate-installation.cts');
    let specifier = relative(dirname(resolve(root, outfile)), destination).replace(/\\/g, '/');
    if (!specifier.startsWith('.')) specifier = './' + specifier;
    return { name: 'mysql-native-gate-boundary', setup(builder) {
        builder.onResolve({ filter: /native-gate-installation\.cjs$/ }, args => {
            const actual = resolve(args.resolveDir, args.path.replace(/\.cjs$/, '.cts'));
            return actual === source ? { path: specifier, external: true } : undefined;
        });
    } };
}

function runtimeEntryBoundaries(root, format, outfile) {
    return [sqlPartitionBoundary(root, format, outfile), errorAssetBoundary(root, format, outfile),
        administrativeSettlementBoundary(root, outfile), mysqlNativeGateBoundary(root, outfile)];
}

async function buildMySQLNativeGate(root, outfile = 'dist/shared/mysql-native-gate.cjs', sourcemap = false) {
    return build({
        absWorkingDir: root, entryPoints: ['src/adapters/mysql/native-gate-installation.cts'],
        outfile, bundle: true, packages: 'external', platform: 'node', format: 'cjs',
        target: 'node18', sourcemap, metafile: true, logLevel: 'info',
    });
}

async function buildRuntimeAssets(root, format, sourcemap) {
    if (format === 'cjs') await buildMySQLNativeGate(root, undefined, sourcemap);
    if (format === 'cjs') await build({
        absWorkingDir: root, entryPoints: ['src/core/runtime/administrative-settlement.cts'],
        outfile: 'dist/shared/administrative-settlement.cjs', bundle: true, packages: 'external',
        platform: 'node', format: 'cjs', target: 'node18', sourcemap, logLevel: 'info',
    });
    const extension = format === 'cjs' ? 'cjs' : 'mjs';
    const graphs = [];
    for (const [entry, destination] of [
        ['src/core/errors/index.ts', 'core/errors'],
        ['src/entry/runtime-sql-core.ts', 'adapters/sql-core'],
        ['src/entry/runtime-sqlite-asset.ts', 'adapters/sqlite-runtime'],
        ['src/entry/runtime-postgresql-asset.ts', 'adapters/postgresql-runtime'],
        ['src/entry/runtime-mysql-asset.ts', 'adapters/mysql-runtime'],
        ['src/entry/runtime-sql-host-factory.ts', 'adapters/sql-runtime'],
        ['src/entry/runtime-configuration.ts', 'runtime-configuration'],
    ]) {
        const outfile = 'dist/' + format + '/' + destination + '.' + extension;
        const asset = destination.replace(/^adapters\//, '');
        const result = await build({
            absWorkingDir: root, entryPoints: [entry],
            outfile,
            bundle: true, packages: 'external', platform: 'node', format,
            target: 'node18', sourcemap, metafile: true,
            minifySyntax: ['sql-core', 'sqlite-runtime', 'postgresql-runtime', 'mysql-runtime'].includes(asset),
            minifyWhitespace: asset === 'mysql-runtime',
            plugins: destination === 'core/errors' ? [] : [sqlPartitionBoundary(root, format, outfile, asset), errorAssetBoundary(root, format, outfile), administrativeSettlementBoundary(root, outfile), mysqlNativeGateBoundary(root, outfile)],
            define: { MONSQLIZE_IMPORT_META_URL: format === 'cjs' ? 'undefined' : 'import.meta.url' },
            logLevel: 'info',
        });
        assertSqlPartition(root, asset, result.metafile);
        graphs.push({ asset, outfile, metafile: result.metafile });
    }
    const graphDirectory = resolve(root, '.generated/build');
    mkdirSync(graphDirectory, { recursive: true });
    writeFileSync(resolve(graphDirectory, `sql-assets-${format}.json`), JSON.stringify({ format, graphs }, null, 2) + '\n');
}

module.exports = { runtimeAssetBoundary, errorAssetBoundary, buildRuntimeAssets, mysqlNativeGateBoundary, buildMySQLNativeGate, runtimeEntryBoundaries };
