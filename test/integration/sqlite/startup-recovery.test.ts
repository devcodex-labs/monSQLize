import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { initializeSQLiteCatalog } from '../../../src/adapters/sqlite/catalog';
import { normalizeSQLiteConfig } from '../../../src/adapters/sqlite/config';
import { attachSQLiteSource } from '../../../src/adapters/sqlite/connection';
import { openSQLiteResources, type NativeConnection, type NativeLease, type SQLiteResources } from '../../../src/adapters/sqlite/native';
import { withSQLiteUnit } from '../../../src/adapters/sqlite/operation';
import type { SqlExecutionContext, SqlSourcePort } from '../../../src/core/runtime/sql-port';

const installed = (() => { try { require.resolve('@monsqlize/sqlite-native'); return true; } catch { return false; } })();
const options = { skip: !installed };

async function fixture(t: TestContext) {
    const native: { open(options: Record<string, unknown>): Promise<NativeConnection> } = require('@monsqlize/sqlite-native');
    const host = await native.open({ memory: true, busyTimeoutMS: 5000 });
    await host.execute('PRAGMA foreign_keys=ON');
    const config = normalizeSQLiteConfig({ source: { connection: host } }, 'app');
    const resources = await openSQLiteResources(config.source, config);
    t.after(async () => { await resources.close(); await host.close(); });
    return { host, resources };
}

function wrap(resources: SQLiteResources, execute: NativeLease['execute'], close = resources.close.bind(resources)): SQLiteResources {
    const business: NativeLease = Object.create(resources.business);
    Object.defineProperty(business, 'execute', { value: execute });
    const wrapped: SQLiteResources = Object.create(resources);
    Object.defineProperties(wrapped, { business: { value: business }, close: { value: close } });
    return wrapped;
}

test('SQLite catalog rolls back an actual BEGIN whose acknowledgement fails', options, async t => {
    const { resources } = await fixture(t);
    const primary = Object.assign(new Error('injected acknowledgement failure'), { code: 'TEST_BEGIN_ACK' });
    const wrapped = wrap(resources, async (text, bindings, execution) => {
        const result = await resources.business.execute(text, bindings, execution);
        if (text === 'BEGIN IMMEDIATE') throw primary;
        return result;
    });
    await assert.rejects(initializeSQLiteCatalog(wrapped), error => error === primary);
    const state = (await resources.business.execute('SELECT 1')).nativeState;
    assert.equal(state.autocommit, true); assert.equal(state.transactionState, 0);
    assert.deepEqual((await resources.business.execute("SELECT name FROM sqlite_schema WHERE name GLOB '__msq_*'")).rows, []);
});

test('SQLite catalog preserves original, rollback and quarantine failures with retryable real cleanup responsibility', options, async t => {
    const { host, resources } = await fixture(t);
    const rollback = new Error('injected rollback failure'); const quarantine = new Error('injected quarantine failure');
    const wrapped = wrap(resources, async (text, bindings, execution) => {
        if (text === 'ROLLBACK') throw rollback;
        const result = await resources.business.execute(text, bindings, execution);
        if (text === 'BEGIN IMMEDIATE') await resources.business.execute('CREATE TABLE __msq_orphan(n INTEGER)');
        return result;
    }, async () => { throw quarantine; });
    await assert.rejects(initializeSQLiteCatalog(wrapped), error => {
        const combined = error as AggregateError & { code: string; cause: AggregateError };
        assert.equal(combined.code, 'MAPPING_STALE');
        assert.equal(combined.errors[1], quarantine);
        assert.equal(combined.cause.errors[1], rollback);
        assert.equal(Reflect.get(combined.cause.errors[0], 'code'), 'MAPPING_STALE');
        return true;
    });
    assert.equal((await resources.business.execute('SELECT 1')).nativeState.autocommit, false);
    await resources.business.execute('ROLLBACK'); await resources.close();
    assert.equal(host.closed, false); assert.deepEqual((await host.execute('SELECT 7')).rows, [[7n]]);
});

test('SQLite operations preserve frozen action and admission errors while attaching actual outcomes', options, async t => {
    const { resources } = await fixture(t);
    const binding = await initializeSQLiteCatalog(resources);
    const source = attachSQLiteSource(resources, binding, 'recovery-runtime', 'app');
    t.after(() => source.close());
    const context: SqlExecutionContext = { source: binding, leaseId: source.leaseId, runtimeId: 'recovery-runtime', scopeGeneration: 1,
        operationId: 'recovery-op', policyFingerprint: 'test', projectionFingerprint: 'test' };
    await resources.business.execute('CREATE TABLE effects(n INTEGER)');
    const action = Object.freeze(Object.assign(new Error('frozen action'), { code: 'TEST_FROZEN_ACTION' }));
    await assert.rejects(withSQLiteUnit(source, context, async unit => {
        await unit.execute(context, { text: 'INSERT INTO effects VALUES(19)', bindings: [] }); throw action;
    }), error => {
        assert.equal(Reflect.get(error as Error, 'cause'), action);
        assert.equal(Reflect.get(error as Error, 'code'), 'TEST_FROZEN_ACTION');
        assert.equal(Reflect.get(error as Error, 'context').outcome, 'rolled-back'); return true;
    });
    assert.deepEqual((await resources.business.execute('SELECT n FROM effects')).rows, []);
    const staleContext = Object.assign(new Error('action with an unrelated previous outcome'), { context: { phase: 'post', outcome: 'committed' } });
    await assert.rejects(withSQLiteUnit(source, context, async unit => {
        await unit.execute(context, { text: 'INSERT INTO effects VALUES(29)', bindings: [] }); throw staleContext;
    }), error => {
        assert.equal(error, staleContext); assert.equal(Reflect.get(error as Error, 'context').outcome, 'rolled-back');
        assert.equal(Reflect.get(error as Error, 'context').phase, 'execute'); return true;
    });
    assert.deepEqual((await resources.business.execute('SELECT n FROM effects')).rows, []);
    const admission = Object.freeze(Object.assign(new Error('frozen admission'), { code: 'TEST_FROZEN_ADMISSION' }));
    const unavailable: SqlSourcePort = Object.create(source);
    Object.defineProperty(unavailable, 'acquire', { value: () => Promise.reject(admission) });
    await assert.rejects(withSQLiteUnit(unavailable, context, async () => { assert.fail('admission dispatched'); }), error => {
        assert.equal(Reflect.get(error as Error, 'cause'), admission);
        assert.equal(Reflect.get(error as Error, 'context').outcome, 'not-started'); return true;
    });
    assert.equal(await withSQLiteUnit(source, context, async () => 23), 23);
});
