'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const esbuild = require('esbuild');

function hash(file) { return createHash('sha256').update(fs.readFileSync(file)).digest('hex'); }

async function buildCodec({ quickjs, manifest, scratch, common, zig, run }) {
    const quickjsRoot = path.resolve(quickjs);
    for (const [name, digest] of Object.entries(manifest.quickjs.sha256)) {
        assert.equal(hash(path.join(quickjsRoot, name)), digest, `unexpected QuickJS asset ${name}`);
    }
    const root = path.resolve(__dirname, '../..');
    const platform = path.join(__dirname, 'src/codec-platform.ts');
    const bundle = await esbuild.build({
        absWorkingDir: root, entryPoints: [path.join(__dirname, 'src/codec-entry.ts')],
        bundle: true, write: false, metafile: true, platform: 'neutral', conditions: ['browser'],
        mainFields: ['browser', 'module', 'main'], format: 'iife', target: 'es2023', charset: 'ascii',
        plugins: [{ name: 'codec-platform', setup(build) {
            build.onResolve({ filter: /^\.\/codec-platform$/ }, args => ({
                path: args.importer.startsWith(path.join(root, 'src/core/runtime')) ? platform : path.resolve(args.resolveDir, 'codec-platform.ts'),
            }));
        } }],
    });
    assert.equal(bundle.outputFiles.length, 1);
    const content = bundle.outputFiles[0].contents;
    const header = path.join(scratch, 'codec-bundle.h');
    fs.writeFileSync(header, 'static const unsigned char monsqlize_codec_bundle[] = {\n' +
        Array.from(content, byte => String(byte)).join(',') + ',0\n};\n');
    const inputs = {};
    for (const name of Object.keys(bundle.metafile.inputs).sort()) {
        inputs[name.replaceAll('\\', '/')] = hash(path.resolve(root, name));
    }
    const sources = ['quickjs.c', 'dtoa.c', 'libregexp.c', 'libunicode.c', 'cutils.c'];
    const flags = [...common, '-I', quickjsRoot, '-I', scratch, '-I', path.join(__dirname, 'src'),
        '-fwrapv', '-D_GNU_SOURCE', '-D__USE_MINGW_ANSI_STDIO', `-DCONFIG_VERSION="${manifest.quickjs.version}"`];
    const objects = [];
    for (const name of [...sources, path.join(__dirname, 'src/codec.c')]) {
        const input = path.isAbsolute(name) ? name : path.join(quickjsRoot, name);
        const object = path.join(scratch, `${path.basename(name)}.o`);
        run(zig, ['cc', ...flags, '-c', input, '-o', object]);
        objects.push(object);
    }
    return {
        objects,
        identity: { version: 1, quickjs: manifest.quickjs, esbuild: esbuild.version, inputs,
            compiler: manifest.zig,
            compileFlags: ['-O2', '-fwrapv', '-D_GNU_SOURCE', '-D__USE_MINGW_ANSI_STDIO', `-DCONFIG_VERSION="${manifest.quickjs.version}"`],
            builderSha256: hash(__filename), parentBuilderSha256: hash(path.join(__dirname, 'build.cjs')),
            bundleSha256: createHash('sha256').update(content).digest('hex'),
            nativeSha256: hash(path.join(__dirname, 'src/codec.c')), headerSha256: hash(path.join(__dirname, 'src/codec.h')) },
    };
}

module.exports = buildCodec;
