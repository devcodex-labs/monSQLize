import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Binary, BSONRegExp, Decimal128, Double, Int32, Long, MaxKey, MinKey, ObjectId, Timestamp } from 'bson';
import { encodeLogicalValue, logicalIdentity } from '../../../src/core/runtime/value-codec';
import type { NativeConnection } from '../../../src/adapters/sqlite/native';

const installed = (() => { try { require.resolve('@monsqlize/sqlite-native'); return true; } catch { return false; } })();
const options = { skip: !installed };
function companion(): { open(options: Record<string, unknown>): Promise<NativeConnection> } { return require('@monsqlize/sqlite-native'); }

interface CodecManifest {
    textValidation: { version: number; sourceSha256: string };
    codec: { quickjs: { sha256: Record<string, string> }; inputs: Record<string, string>; bundleSha256: string;
        nativeSha256: string; builderSha256: string; compileFlags: string[] };
}

test('SQLite native codec uses the shared version1 identity across all supported typed payloads', options, async () => {
    const connection = await companion().open({ memory: true });
    try {
        const values = [1, '\u4e2d\u6587😀\0\ud800', undefined, null, 1n, -0, NaN, Infinity, -Infinity,
            new Int32(1), new Double(-0), Long.MAX_VALUE, Decimal128.fromString('1.20'), new Binary(Buffer.from([1, 2]), 128),
            new Date(0), new ObjectId('000000000000000000000001'), new Timestamp({ t: 42, i: 2 }),
            new BSONRegExp('a', 'i'), /a/gimy, new RegExp('\0', 'i'), new RegExp('a', 'd'),
            new MinKey(), new MaxKey(), new Uint8Array([0, 255]), { z: 1, a: 2 }, { $msq: [1, 'undefined'] }];
        for (const value of values) {
            const document = encodeLogicalValue({ _id: value, present: undefined, body: values });
            const actual = await connection.execute('SELECT monsqlize_document_identity(?), monsqlize_document_valid(?,?)',
                [document, logicalIdentity(value), document]);
            assert.deepEqual(actual.rows, [[logicalIdentity(value), 1n]]);
        }
        // An independent exact fixture also detects a shared TS/native encoding mistake.
        assert.deepEqual((await connection.execute('SELECT monsqlize_document_identity(?)', ['{"_id":"1"}'])).rows, [['msq1:IjEi']]);
    } finally { await connection.close(); }
});

test('SQLite native codec refuses malformed tags, duplicate keys and invalid physical storage classes', options, async () => {
    const connection = await companion().open({ memory: true });
    try {
        for (const text of ['{"_id":1,"_id":2}', '{"_id":1,"\\u005fid":2}', '{"_id":1,"n":{"x":1,"x":2}}',
            '{"_id":1,"n":[{"x":1,"x":2}]}', '{"_id":1,"n":{"$msq":[1,"binary","AB=="]}}',
            '{"_id":1,"n":{"$msq":[1,"unknown",0]}}', '{"_id":1,"n":{"$msq":[1,"int32",{"$numberInt":"01"}]}}',
            '{"_id":1e400}', '{"_id":-0}', '[]', '{}', 'null']) {
            await assert.rejects(connection.execute('SELECT monsqlize_document_identity(?)', [text]), { codecCode: 'VALUE_DECODE_FAILED' });
        }
        await assert.rejects(connection.execute('SELECT monsqlize_document_identity(?)', ['{"_id":1,"n":{"$msq":[2,"undefined"]}}']),
            { codecCode: 'CODEC_VERSION_UNSUPPORTED' });
        await assert.rejects(connection.execute('SELECT monsqlize_document_identity(?)', [Buffer.from('{"_id":1}')]), { codecCode: 'VALUE_DECODE_FAILED' });
        for (const bytes of ['c080', 'eda080', 'f4908080', 'ff', 'e282']) {
            const text = Buffer.concat([Buffer.from('{"_id":1,"s":"'), Buffer.from(bytes, 'hex'), Buffer.from('"}')]);
            await assert.rejects(connection.execute('SELECT monsqlize_document_identity(CAST(? AS TEXT))', [text]), { codecCode: 'VALUE_DECODE_FAILED' });
        }
        assert.deepEqual((await connection.execute('SELECT monsqlize_document_identity(?)', ['{"_id":2}'])).rows, [['msq1:Mg']]);
    } finally { await connection.close(); }
});

test('SQLite native codec separates resource exhaustion and native deadlines from invalid values', options, async () => {
    const connection = await companion().open({ memory: true });
    try {
        const deep = '{"_id":1,"nested":' + '['.repeat(12000) + '0' + ']'.repeat(12000) + '}';
        await assert.rejects(connection.execute('SELECT monsqlize_document_identity(?)', [deep]), { codecCode: 'RESOURCE_LIMIT' });
        const document = JSON.stringify({ _id: 'x'.repeat(2 * 1024 * 1024) });
        const pending = connection.execute('SELECT monsqlize_document_identity(?)', [document], { deadlineEpochMilliseconds: BigInt(Date.now() + 30) });
        const blockedUntil = performance.now() + 80;
        while (performance.now() < blockedUntil) { /* Native deadline remains effective while JS timers cannot run. */ }
        await assert.rejects(pending, (error: unknown) => {
            const actual = error as { nativeState: { deadlineExpired: boolean } };
            assert.equal(actual.nativeState.deadlineExpired, true); return true;
        });
        assert.deepEqual((await connection.execute('SELECT monsqlize_document_identity(?)', ['{"_id":1}'])).rows, [['msq1:MQ']]);
    } finally { await connection.close(); }
});

test('SQLite persistent document guards enforce identity and ordinary JSON1 updates in both SDK and paired shell', options, async () => {
    const root = realpathSync(os.tmpdir()); const scratch = mkdtempSync(path.join(root, 'monsqlize-native-codec-'));
    const filename = path.join(scratch, '\u6587\u6863.sqlite');
    const connection = await companion().open({ filename });
    try {
        await connection.execute('CREATE TABLE docs(_id TEXT PRIMARY KEY NOT NULL, doc TEXT NOT NULL CHECK(json_valid(doc)), CHECK(monsqlize_document_valid(_id,doc)))');
        await connection.execute('PRAGMA trusted_schema=OFF');
        await connection.execute("CREATE TRIGGER immutable_id BEFORE UPDATE ON docs WHEN NEW._id IS NOT OLD._id BEGIN SELECT RAISE(ABORT,'immutable identity'); END");
        await connection.execute('INSERT INTO docs VALUES(?,?)', ['msq1:MQ', '{"_id":1,"text":"\u4e2d\u6587😀","u":{"$msq":[1,"undefined"]}}']);
        await connection.execute("UPDATE docs SET doc=json_set(doc,'$.counter',2)");
        for (const statement of ["UPDATE docs SET _id='msq1:Mg',doc=json_set(doc,'$._id',2)",
            "UPDATE docs SET doc=json_set(doc,'$._id',2)", "INSERT INTO docs VALUES('wrong','{\"_id\":2}')"]) {
            await assert.rejects(connection.execute(statement));
        }
        const entry = require.resolve('@monsqlize/sqlite-native');
        const shell = path.join(path.dirname(entry), 'prebuild', `${process.platform}-${process.arch}`, process.platform === 'win32' ? 'sqlite3.exe' : 'sqlite3');
        const run = (text: string) => spawnSync(shell, [filename, text], { encoding: 'utf8', timeout: 8000 });
        const success = run("UPDATE docs SET doc=json_set(doc,'$.counter',3);SELECT json_extract(doc,'$.counter') FROM docs;");
        assert.equal(success.status, 0, success.stderr); assert.equal(success.stdout.trim(), '3');
        const rejected = run("UPDATE docs SET doc=json_set(doc,'$._id',2);");
        assert.notEqual(rejected.status, 0); assert.match(rejected.stderr, /VALUE_DECODE_FAILED/);
        assert.deepEqual((await connection.execute("SELECT _id,json_extract(doc,'$.counter') FROM docs")).rows, [['msq1:MQ', 3n]]);
    } finally {
        await connection.close(); assert.equal(path.dirname(scratch), root); rmSync(scratch, { recursive: true, force: true });
    }
});

test('SQLite codec identity binds each shared component before a user database can be opened', options, () => {
    const root = realpathSync(os.tmpdir()); const scratch = mkdtempSync(path.join(root, 'monsqlize-codec-identity-'));
    const installedRoot = path.dirname(require.resolve('@monsqlize/sqlite-native'));
    const target = `${process.platform}-${process.arch}`;
    const changes: Array<(manifest: CodecManifest) => void> = [
        manifest => { manifest.codec.quickjs.sha256['quickjs.c'] = '0'.repeat(64); },
        manifest => { manifest.codec.inputs['node_modules/bson/lib/bson.mjs'] = '0'.repeat(64); },
        manifest => { manifest.codec.inputs['packages/sqlite-native/src/codec-platform.ts'] = '0'.repeat(64); },
        manifest => { manifest.codec.inputs['src/core/runtime/value-codec.ts'] = '0'.repeat(64); },
        manifest => { manifest.codec.bundleSha256 = '0'.repeat(64); },
        manifest => { manifest.codec.nativeSha256 = '0'.repeat(64); },
        manifest => { manifest.codec.builderSha256 = '0'.repeat(64); },
        manifest => { manifest.codec.compileFlags.push('-ffast-math'); },
        manifest => { manifest.textValidation.sourceSha256 = '0'.repeat(64); },
    ];
    try {
        changes.forEach((change, index) => {
            const copy = path.join(scratch, String(index)); const prebuild = path.join(copy, 'prebuild', target);
            mkdirSync(prebuild, { recursive: true });
            for (const name of ['index.cjs', 'engine-build.cjs']) copyFileSync(path.join(installedRoot, name), path.join(copy, name));
            copyFileSync(path.join(installedRoot, 'prebuild', target, 'build.json'), path.join(prebuild, 'build.json'));
            const manifest = JSON.parse(readFileSync(path.join(installedRoot, 'source-manifest.json'), 'utf8')) as CodecManifest;
            change(manifest); writeFileSync(path.join(copy, 'source-manifest.json'), JSON.stringify(manifest));
            const filename = path.join(copy, 'must-not-exist.sqlite');
            const checked = spawnSync(process.execPath, ['-e',
                'Promise.resolve().then(()=>require(process.argv[1]).open({filename:process.argv[2]})).then(()=>process.exitCode=2,error=>{if(!/source manifest/.test(error.message)){console.error(error);process.exitCode=3;}})',
                path.join(copy, 'index.cjs'), filename], { encoding: 'utf8', timeout: 8000 });
            assert.equal(checked.status, 0, checked.stderr); assert.equal(existsSync(filename), false);
        });
    } finally { assert.equal(path.dirname(scratch), root); rmSync(scratch, { recursive: true, force: true }); }
});
