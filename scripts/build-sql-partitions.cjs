'use strict';
const { dirname, relative, resolve } = require('node:path');
const groups = Object.freeze({
    'sql-core': ['src/core/runtime/sql-source', 'src/core/runtime/sql-session', 'src/core/runtime/sql-port',
        'src/core/runtime/sql-public-transactions', 'src/core/runtime/sql-server-transaction-options', 'src/core/runtime/cancellation'],
    'sqlite-runtime': ['src/entry/runtime-sqlite-public', 'src/entry/runtime-sqlite-slice'],
    'postgresql-runtime': ['src/entry/runtime-postgresql-public', 'src/adapters/postgresql/config', 'src/adapters/postgresql/installation-registry', 'src/entry/runtime-administration', 'src/adapters/postgresql/installation-manager'],
    'mysql-runtime': ['src/entry/runtime-mysql-public', 'src/adapters/mysql/config'],
    'runtime-configuration': ['src/core/runtime/logical-alias', 'src/core/runtime/sql-public-input'],
});

/** Only explicit authority boundaries are externalized. Backend-private
 * receipts remain in their own graph; core authority has one graph per format.
 * All emitted entry points use this boundary, including future CLI consumers. */
function sqlPartitionBoundary(root, format, outfile, ownAsset) {
    const extension = format === 'cjs' ? 'cjs' : 'mjs', targets = new Map();
    for (const [asset, sources] of Object.entries(groups)) {
        if (asset === ownAsset) continue;
        const target = asset === 'runtime-configuration' ? asset : 'adapters/' + asset;
        const destination = resolve(root, `dist/${format}/${target}.${extension}`);
        for (const source of sources) targets.set(resolve(root, source), destination);
    }
    return { name: 'sql-partition-boundary', setup(builder) {
        builder.initialOptions.metafile = true;
        builder.onEnd(result => {
            if (!result.errors.length) assertSqlPartition(root, ownAsset ?? outfile, result.metafile);
        });
        builder.onResolve({ filter: /^\.\.?\// }, args => {
            const source = resolve(args.resolveDir, args.path.replace(/\.(?:[cm]?js|[cm]?ts)$/, ''));
            const destination = targets.get(source);
            if (!destination) return;
            let specifier = relative(dirname(resolve(root, outfile)), destination).replace(/\\/g, '/');
            if (!specifier.startsWith('.')) specifier = './' + specifier;
            return { path: specifier, external: true };
        });
    } };
}

/** Fail the actual build if another asset duplicates shared authority. Pure
 * codecs/configuration may repeat; their byte cost is reported separately. */
function assertSqlPartition(root, asset, metafile) {
    const inputs = new Set(Object.keys(metafile.inputs).map(file => resolve(root, file)));
    for (const file of inputs) {
        const name = relative(root, file).replace(/\\/g, '/');
        const backend = /^src\/adapters\/(sqlite|postgresql|mysql)\//.exec(name)?.[1];
        if (backend && asset !== backend + '-runtime') {
            throw new Error(`${asset} duplicates ${backend}-runtime authority: ${name}`);
        }
        const entryOwner = /^src\/entry\/runtime-sqlite-/.test(name) ? 'sqlite-runtime'
            : /^src\/entry\/runtime-postgresql-/.test(name) || name === 'src/entry/runtime-administration.ts' ? 'postgresql-runtime'
            : /^src\/entry\/runtime-mysql-/.test(name) ? 'mysql-runtime' : undefined;
        if (entryOwner && asset !== entryOwner) throw new Error(`${asset} duplicates ${entryOwner} authority: ${name}`);
    }
    for (const [owner, sources] of Object.entries(groups)) {
        for (const source of sources) {
            if (owner !== asset && inputs.has(resolve(root, source + '.ts'))) throw new Error(`${asset} duplicates ${owner} authority: ${source}`);
        }
    }
    for (const source of ['src/core/runtime/administrative-settlement.cts', 'src/adapters/mysql/native-gate-installation.cts']) {
        if (inputs.has(resolve(root, source))) throw new Error(`${asset} duplicates cross-format coordination: ${source}`);
    }
    if (asset === 'sql-core') for (const source of groups['sql-core']) {
        if (!inputs.has(resolve(root, source + '.ts'))) throw new Error('Shared SQL authority is missing: ' + source);
    }
}
module.exports = { sqlPartitionBoundary, assertSqlPartition };
