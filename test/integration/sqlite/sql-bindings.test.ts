import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { NativeConnection } from '../../../src/adapters/sqlite/native';
import { snapshotSqlBindings, type SqlBindingLayout } from '../../../src/core/query/sql-bindings';

const installed = (() => { try { require.resolve('@monsqlize/sqlite-native'); return true; } catch { return false; } })();
const options = { skip: !installed };
function companion(): { open(options: Record<string, unknown>): Promise<NativeConnection> } { return require('@monsqlize/sqlite-native'); }

test('SQLite physical binding snapshots agree with actual named and numbered engine slots', options, async () => {
    const host = await companion().open({ memory: true });
    try {
        const named: SqlBindingLayout = { backend: 'sqlite', style: 'named', slots: [
            { name: ':name', used: true }, { name: '@name', used: true }, { name: '$scope::x(y)', used: true },
        ] };
        const values = snapshotSqlBindings({ '$scope::x(y)': 9223372036854775807n, '@name': 'second', ':name': 'a\0𐀀' }, named);
        assert.deepEqual((await host.execute('SELECT :name,@name,$scope::x(y),:name', values)).rows,
            [['a\0𐀀', 'second', 9223372036854775807n, 'a\0𐀀']]);
        const numbered: SqlBindingLayout = { backend: 'sqlite', style: 'positional', slots: [
            { name: null, used: false }, { name: '?2', used: true }, { name: null, used: true },
        ] };
        assert.deepEqual((await host.execute('SELECT ?2,?,?2,typeof(?2)', snapshotSqlBindings([null, 7, 8], numbered))).rows, [[7, 8, 7, 'real']]);
        assert.deepEqual((await host.execute('SELECT ?2,?,?2,typeof(?2)', snapshotSqlBindings([null, 7n, 8n], numbered))).rows, [[7n, 8n, 7n, 'integer']]);
        assert.deepEqual((await host.execute('SELECT 1', snapshotSqlBindings(undefined, { backend: 'sqlite', style: 'positional', slots: [] }))).rows, [[1n]]);
    } finally { await host.close(); }
});

test('SQLite physical binding snapshots reach the engine unchanged after caller byte mutation', options, async () => {
    const host = await companion().open({ memory: true });
    try {
        const bytes = new Uint8Array([0, 255, 12]);
        const layout: SqlBindingLayout = { backend: 'sqlite', style: 'positional', slots: [
            { name: null, used: true }, { name: null, used: true },
        ] };
        const snapshot = snapshotSqlBindings([bytes, -9223372036854775808n], layout); bytes.fill(99);
        assert.deepEqual((await host.execute('SELECT hex(?),?', snapshot)).rows, [['00FF0C', -9223372036854775808n]]);
        await host.execute('CREATE TABLE sentinel(value)');
        let dispatched = 0;
        const execute = async (input: unknown) => {
            const bindings = snapshotSqlBindings(input, { backend: 'sqlite', style: 'positional', slots: [{ name: null, used: true }] });
            dispatched++;
            return host.execute('INSERT INTO sentinel VALUES(?)', bindings);
        };
        for (const input of [[undefined], [true], [new Date()], [9007199254740992], [9223372036854775808n], [Infinity]]) {
            await assert.rejects(execute(input), { code: 'SQL_BINDING_INVALID' });
        }
        assert.equal(dispatched, 0);
        assert.deepEqual((await host.execute('SELECT count(*) FROM sentinel')).rows, [[0n]]);
    } finally { await host.close(); }
});
