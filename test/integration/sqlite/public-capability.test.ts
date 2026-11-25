import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import type { BackendTransaction, ManagedStatement } from '../../../types/sql';
import type MonSQLize from '../../../types/monsqlize';
import type { NativeConnection } from '../../../src/adapters/sqlite/native';

const installed = (() => { try { require.resolve('@monsqlize/sqlite-native'); return true; } catch { return false; } })();

for (const format of ['cjs', 'esm']) {
    test('published ' + format + ' SQL handles keep authority private and identity fixed', { skip: !installed }, async () => {
        const native = require('@monsqlize/sqlite-native');
        const Constructor = format === 'cjs' ? require(resolve('dist/cjs/index.cjs'))
            : (await import(pathToFileURL(resolve('dist/esm/index.mjs')).href)).default;
        const name = randomUUID();
        let oracle: NativeConnection | undefined;
        let root: MonSQLize<'sqlite'> | undefined;
        let transaction: (BackendTransaction<'sqlite'> & Record<string, unknown> & { pendingInvalidations: Set<string> }) | undefined;
        let statement: (ManagedStatement & Record<string, unknown>) | undefined;
        let failure: unknown;
        try {
            const observer: NativeConnection = await native.open({ memory: { name } });
            oracle = observer;
            const runtime: MonSQLize<'sqlite'> = new Constructor({ type: 'sqlite', databaseName: 'app', config: { source: { memory: { name } }, capture: { mode: 'off' } } });
            root = runtime;
            await runtime.connect();
            const activeTransaction = await runtime.startSession({ timeout: 5000 }) as BackendTransaction<'sqlite'> & Record<string, unknown> & { pendingInvalidations: Set<string> };
            transaction = activeTransaction;
            assert.equal(transaction.state, 'pending');
            for (const field of ['owner', 'source', 'context', 'unit', 'timeout', 'settled', 'finish', 'stopTimer']) {
                assert.equal(transaction[field], undefined, 'Public transaction exposes ' + field);
            }
            for (const field of ['id', 'session', 'backend', 'pendingInvalidations']) {
                const original: unknown = transaction[field];
                const descriptor = Object.getOwnPropertyDescriptor(transaction, field);
                assert.equal(descriptor?.writable, false, field + ' must not be rebound');
                assert.equal(descriptor?.configurable, false, field + ' must not be redefined');
                assert.equal(descriptor?.enumerable, true, field + ' must retain enumeration compatibility');
                assert.equal(Reflect.set(transaction, field, null), false);
                assert.equal(Reflect.defineProperty(transaction, field, { value: null }), false);
                assert.equal(Reflect.deleteProperty(transaction, field), false);
                assert.strictEqual(transaction[field], original);
            }
            transaction.pendingInvalidations.add('identity-check');
            assert.equal(transaction.pendingInvalidations.delete('identity-check'), true);
            const rejectShadow = () => { throw new Error('Public shadow property reached private transaction authority'); };
            transaction.owner = { start: rejectShadow, commit: rejectShadow, abort: rejectShadow, end: rejectShadow };
            transaction.timeout = 1;
            transaction.settled = transaction.finish = transaction.stopTimer = rejectShadow;
            await transaction.start();
            const collection = runtime.collection('items');
            await collection.insertOne({ _id: 'private-owner', value: 7 }, { session: transaction.session });
            await assert.rejects(() => collection.insertOne({ _id: 'forged-session' }, { session: { ...activeTransaction.session } }), {
                code: 'TRANSACTION_SCOPE_MISMATCH',
            });
            assert.deepEqual(await collection.findOne({ _id: 'private-owner' }, { session: transaction.session }), { _id: 'private-owner', value: 7 });
            await transaction.commit();
            assert.equal(transaction.state, 'committed');
            assert.equal((await observer.execute('SELECT COUNT(*) AS n FROM items')).rows[0][0], 1n);

            const activeStatement = await runtime.db().prepare('SELECT 1 AS value') as ManagedStatement & Record<string, unknown>;
            statement = activeStatement;
            for (const field of ['runtime', 'source', 'base', 'policy', 'sessions', 'text', 'defaults', 'plan', 'begin', 'settled']) {
                assert.equal(statement[field], undefined, 'Public statement exposes ' + field);
            }
            // Ordinary shadow properties must not replace the private execution owner or plan.
            statement.runtime = null;
            statement.text = 'DROP TABLE items';
            statement.defaults = { session: {} };
            statement.plan = null;
            assert.deepEqual((await statement.execute()).rows, [{ value: 1 }]);
            const rows = [];
            for await (const row of statement.iterate()) rows.push(row);
            assert.deepEqual(rows, [{ value: 1 }]);
            await statement.finalize();
            await statement.finalize();
            assert.equal(statement.closed, true);
            await assert.rejects(() => activeStatement.execute(), { code: 'STATEMENT_CLOSED' });
            assert.equal((await observer.execute('SELECT COUNT(*) AS n FROM items')).rows[0][0], 1n);
        } catch (error) {
            failure = error;
            throw error;
        } finally {
            const cleanupFailures: unknown[] = [];
            for (const cleanup of [() => statement?.finalize(), () => transaction?.end(), () => root?.close(), () => oracle?.close()]) {
                try { await cleanup(); } catch (error) { cleanupFailures.push(error); }
            }
            if (cleanupFailures.length) {
                throw new AggregateError(failure === undefined ? cleanupFailures : [failure, ...cleanupFailures], 'SQL handle test cleanup failed');
            }
        }
    });
}
