import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { NativeConnection } from '../../../src/adapters/sqlite/native';
import { decodeSQLitePhysicalRow, sqlitePhysicalRowExpression, sqliteTextEncoding } from '../../../src/adapters/sqlite/physical-row';

const installed = (() => { try { require.resolve('@monsqlize/sqlite-native'); return true; } catch { return false; } })();
const options = { skip: !installed };
function companion(): { open(options: Record<string, unknown>): Promise<NativeConnection> } { return require('@monsqlize/sqlite-native'); }

test('SQLite physical image SQL retains exact classes, int64, real bits, text bytes and blobs', options, async () => {
    const host = await companion().open({ memory: true });
    try {
        await host.execute('CREATE TABLE values_table(n,i,r,t,b)');
        for (const real of [1.0000000000000002, Number.MIN_VALUE, Number.MAX_VALUE, -0.1]) {
            await host.execute('DELETE FROM values_table');
            await host.execute('INSERT INTO values_table VALUES(NULL,?,?,?,?)', [-9223372036854775808n, real, '\uFEFFa\0𐀀', Buffer.from([0, 255, 10])]);
            const packet = (await host.execute(`SELECT ${sqlitePhysicalRowExpression('r', ['n', 'i', 'r', 't', 'b'], 'UTF-8')} FROM values_table r`)).rows[0][0];
            const decoded = decodeSQLitePhysicalRow(packet, 5);
            assert.deepEqual(decoded, [null, -9223372036854775808n, real, '\uFEFFa\0𐀀', Buffer.from([0, 255, 10])]);
        }
        for (const [literal, expected] of [['1e999', Infinity], ['-1e999', -Infinity]] as const) {
            await host.execute(`UPDATE values_table SET r=${literal}`);
            const packet = (await host.execute(`SELECT ${sqlitePhysicalRowExpression('r', ['r'], 'UTF-8')} FROM values_table r`)).rows[0][0];
            assert.deepEqual(decodeSQLitePhysicalRow(packet, 1), [expected]);
        }
        await host.execute("UPDATE values_table SET t=CAST(x'EDA080' AS TEXT)");
        const packet = (await host.execute(`SELECT ${sqlitePhysicalRowExpression('r', ['t'], 'UTF-8')} FROM values_table r`)).rows[0][0];
        assert.equal(packet, '[1,"UTF-8",[[["t","EDA080"]]]]');
        assert.throws(() => decodeSQLitePhysicalRow(packet, 1), { code: 'VALUE_DECODE_FAILED' });
    } finally { await host.close(); }
});

test('SQLite physical image SQL handles all 2000 columns without scalar function or expression-depth overflow', options, async () => {
    const host = await companion().open({ memory: true });
    try {
        const columns = Array.from({ length: 2000 }, (_, index) => `c${index}`);
        await host.execute(`CREATE TABLE wide(${columns.map(column => `${column} INTEGER`).join(',')})`);
        await host.execute('INSERT INTO wide(c0,c32,c64,c1999) VALUES(1,33,65,2000)');
        const packet = (await host.execute(`SELECT ${sqlitePhysicalRowExpression('r', columns, 'UTF-8')} FROM wide r`)).rows[0][0];
        const decoded = decodeSQLitePhysicalRow(packet, 2000);
        assert.equal(decoded[0], 1n); assert.equal(decoded[32], 33n); assert.equal(decoded[64], 65n); assert.equal(decoded[1999], 2000n);
        assert.equal(decoded.filter(value => value === null).length, 1996);
    } finally { await host.close(); }
});

test('SQLite physical images preserve UTF16 byte order and reject invalid scalar text without replacement', options, async () => {
    const root = realpathSync(os.tmpdir()); const scratch = mkdtempSync(path.join(root, 'msq-physical-encoding-'));
    try {
        for (const encoding of ['UTF-16le', 'UTF-16be'] as const) {
            const host = await companion().open({ filename: path.join(scratch, `${encoding}.sqlite`) });
            try {
                await host.execute(`PRAGMA encoding='${encoding}'`); await host.execute('CREATE TABLE items(value TEXT)');
                assert.equal(await sqliteTextEncoding((text, bindings) => host.execute(text, bindings)), encoding);
                await host.execute('INSERT INTO items VALUES(?)', ['\uFEFF𐀀\0tail']);
                const expression = sqlitePhysicalRowExpression('r', ['value'], encoding);
                assert.deepEqual(decodeSQLitePhysicalRow((await host.execute(`SELECT ${expression} FROM items r`)).rows[0][0], 1), ['\uFEFF𐀀\0tail']);
                await host.execute(`UPDATE items SET value=CAST(x'${encoding === 'UTF-16le' ? '00D80000' : 'D8000000'}' AS TEXT)`);
                const packet = (await host.execute(`SELECT ${expression} FROM items r`)).rows[0][0];
                assert.throws(() => decodeSQLitePhysicalRow(packet, 1), { code: 'VALUE_DECODE_FAILED' });
            } finally { await host.close(); }
        }
    } finally { assert.equal(path.dirname(scratch), root); rmSync(scratch, { recursive: true, force: true }); }
});

test('SQLite physical image decoder rejects malformed tags, widths and future versions', () => {
    for (const payload of ['{}', '[1,"UTF-8",[[["i","9223372036854775808"]]]]', '[1,"UTF-8",[[["r","NaN"]]]]',
        '[1,"UTF-8",[[["t","A"]]]]', '[1,"UTF-8",[[["b","aa"]]]]', '[1,"UTF-8",[[["n",0]]]]', '[1,"UTF-8",[[]]]']) {
        assert.throws(() => decodeSQLitePhysicalRow(payload, 1), { code: 'VALUE_DECODE_FAILED' });
    }
    assert.throws(() => decodeSQLitePhysicalRow('[2]', 1), { code: 'CODEC_VERSION_UNSUPPORTED' });
    assert.throws(() => decodeSQLitePhysicalRow('[1,"UTF-8",[[["n",null]]]]', 0), { code: 'VALUE_DECODE_FAILED' });
});
