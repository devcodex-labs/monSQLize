import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { normalizeSQLiteConfig } from '../../../src/adapters/sqlite/config';
import { attachSQLiteSource } from '../../../src/adapters/sqlite/connection';
import { openSQLiteResources, type NativeConnection } from '../../../src/adapters/sqlite/native';
import type { SourceBinding } from '../../../src/core/runtime/ports';
import type { SqlExecutionContext } from '../../../src/core/runtime/sql-port';

const installed = (() => { try { require.resolve('@monsqlize/sqlite-native'); return true; } catch { return false; } })();
const options = { skip: !installed };

async function fixture(t: TestContext, journalMode: 'wal' | 'delete' = 'wal') {
    const root = realpathSync(os.tmpdir()); const scratch = mkdtempSync(path.join(root, 'monsqlize-physical-source-'));
    const config = normalizeSQLiteConfig({ source: { filename: path.join(scratch, 'data.sqlite') }, journalMode }, 'app');
    const resources = await openSQLiteResources(config.source, config);
    await resources.reserveRaw('app', config);
    const binding: SourceBinding = { physicalSourceId: resources.info.identity, namespace: 'main', proof: 'verified', generation: 1, codecVersion: '1' };
    const source = attachSQLiteSource(resources, binding, 'actual-runtime', 'app');
    const context: SqlExecutionContext = { source: binding, runtimeId: 'actual-runtime', scopeGeneration: 1, leaseId: source.leaseId,
        policyFingerprint: 'internal-probe', projectionFingerprint: 'internal-probe', operationId: 'actual-operation' };
    const raw = source.raw('app') as NativeConnection;
    t.after(async () => {
        await source.close();
        assert.equal(path.dirname(scratch), root); rmSync(scratch, { recursive: true, force: true });
    });
    await resources.business.execute('CREATE TABLE effects(n INTEGER PRIMARY KEY)');
    return { source, resources, raw, context };
}

test('SQLite physical unit uses one transaction and independent WAL raw observes only committed work', options, async t => {
    const { source, raw, context } = await fixture(t);
    const transaction = { ...context, transactionId: 'transaction-A' };
    const unit = await source.acquire(transaction); await unit.begin(transaction);
    const inserted = await unit.execute(transaction, { text: 'INSERT INTO effects VALUES (?)', bindings: [7n] });
    assert.equal(inserted.changes, 1n); assert.equal(inserted.lastInsertId, 7n);
    assert.deepEqual((await raw.execute('SELECT n FROM effects')).rows, []);
    assert.deepEqual((await unit.execute(transaction, { text: 'SELECT n FROM effects', bindings: [] })).rows, [[7n]]);
    await unit.commit(transaction); await unit.release();
    assert.deepEqual((await raw.execute('SELECT n FROM effects')).rows, [[7n]]);
});

test('SQLite physical cleanup rolls back after the original signal and deadline have expired', options, async t => {
    const { source, raw, context } = await fixture(t);
    const controller = new globalThis.AbortController();
    const transaction = { ...context, transactionId: 'transaction-A', signal: controller.signal, deadlineMs: Date.now() + 200 };
    const unit = await source.acquire(transaction); await unit.begin(transaction);
    await unit.execute(transaction, { text: 'INSERT INTO effects VALUES (11)', bindings: [] });
    controller.abort(); await wait(Math.max(0, transaction.deadlineMs - Date.now()) + 10);
    await unit.release();
    assert.deepEqual((await raw.execute('SELECT n FROM effects')).rows, []);
    const successor = await source.acquire(context);
    await successor.execute(context, { text: 'INSERT INTO effects VALUES (12)', bindings: [] });
    await successor.release();
    assert.deepEqual((await raw.execute('SELECT n FROM effects')).rows, [[12n]]);
});

test('SQLite physical lock waiting obeys the operation deadline and restores busy timeout', options, async t => {
    const { source, raw, context, resources } = await fixture(t);
    await raw.execute('BEGIN IMMEDIATE');
    const transaction = { ...context, transactionId: 'blocked', deadlineMs: Date.now() + 80 };
    const unit = await source.acquire(transaction); const started = Date.now();
    try {
        await assert.rejects(unit.begin(transaction), (error: unknown) => {
            const actual = error as { code: string; context: { backend: string; outcome: string }; cause: Error };
            assert.equal(actual.code, 'QUERY_TIMEOUT'); assert.equal(actual.context.backend, 'sqlite');
            assert.equal(actual.context.outcome, 'not-started'); assert.ok(actual.cause instanceof Error); return true;
        });
        assert.ok(Date.now() - started < 2000);
    } finally { await raw.execute('ROLLBACK'); await unit.release(); }
    assert.deepEqual((await resources.business.execute('PRAGMA busy_timeout')).rows, [[5000n]]);
    assert.deepEqual((await raw.execute('SELECT n FROM effects')).rows, []);
});

test('SQLite physical lock waiting observes AbortSignal before the configured busy timeout', options, async t => {
    const { source, raw, context, resources } = await fixture(t);
    await raw.execute('BEGIN IMMEDIATE');
    const controller = new globalThis.AbortController();
    const transaction = { ...context, transactionId: 'cancelled', signal: controller.signal, deadlineMs: Date.now() + 3000 };
    const unit = await source.acquire(transaction);
    const started = Date.now();
    const stopped = assert.rejects(unit.begin(transaction), { code: 'OPERATION_CANCELLED' });
    await wait(30); controller.abort();
    try { await stopped; assert.ok(Date.now() - started < 2000); }
    finally { await raw.execute('ROLLBACK'); await unit.release(); }
    assert.deepEqual((await resources.business.execute('PRAGMA busy_timeout')).rows, [[5000n]]);
    assert.deepEqual((await raw.execute('SELECT n FROM effects')).rows, []);
});

test('SQLite physical engine rollback closes the transaction before a later operation can autocommit', options, async t => {
    const { source, raw, context, resources } = await fixture(t);
    await resources.business.execute("CREATE TRIGGER stop_write BEFORE INSERT ON effects WHEN NEW.n=99 BEGIN SELECT RAISE(ROLLBACK,'stop'); END");
    const transaction = { ...context, transactionId: 'rolled-back' };
    const unit = await source.acquire(transaction); await unit.begin(transaction);
    await unit.execute(transaction, { text: 'INSERT INTO effects VALUES (17)', bindings: [] });
    await assert.rejects(unit.execute(transaction, { text: 'INSERT INTO effects VALUES (99)', bindings: [] }), (error: unknown) => {
        const actual = error as { code: string; context: { outcome: string; transactionId: string } };
        assert.equal(actual.code, 'VALIDATION_ERROR'); assert.equal(actual.context.outcome, 'rolled-back');
        assert.equal(actual.context.transactionId, 'rolled-back'); return true;
    });
    await assert.rejects(unit.execute(transaction, { text: 'INSERT INTO effects VALUES (18)', bindings: [] }), { code: 'INVALID_OPERATION' });
    assert.deepEqual((await raw.execute('SELECT n FROM effects')).rows, []);
    await unit.release();
    const next = await source.acquire(context); await next.execute(context, { text: 'INSERT INTO effects VALUES (19)', bindings: [] }); await next.release();
    assert.deepEqual((await raw.execute('SELECT n FROM effects')).rows, [[19n]]);
});

test('SQLite physical uniqueness error preserves the native cause and actual rollback is visible', options, async t => {
    const { source, raw, context } = await fixture(t);
    const transaction = { ...context, transactionId: 'duplicate' };
    const unit = await source.acquire(transaction); await unit.begin(transaction);
    await unit.execute(transaction, { text: 'INSERT INTO effects VALUES (23)', bindings: [] });
    await assert.rejects(unit.execute(transaction, { text: 'INSERT INTO effects VALUES (23)', bindings: [] }), (error: unknown) => {
        const actual = error as { code: string; context: { nativeCode: number }; cause: { extendedCode: number } };
        assert.equal(actual.code, 'DUPLICATE_KEY'); assert.equal(actual.cause.extendedCode, 1555);
        assert.equal(actual.context.nativeCode, 1555); return true;
    });
    await unit.rollback(transaction); await unit.release();
    assert.deepEqual((await raw.execute('SELECT n FROM effects')).rows, []);
});

test('SQLite physical COMMIT lock wait honors its deadline and restores the connection busy timeout', options, async t => {
    const { source, raw, context, resources } = await fixture(t, 'delete');
    await raw.execute('BEGIN'); await raw.execute('SELECT n FROM effects');
    const transaction = { ...context, transactionId: 'commit-deadline', deadlineMs: Date.now() + 250 };
    const unit = await source.acquire(transaction); await unit.begin(transaction);
    await unit.execute(transaction, { text: 'INSERT INTO effects VALUES (29)', bindings: [] });
    const started = performance.now();
    try {
        await assert.rejects(unit.commit(transaction), (error: unknown) => {
            const actual = error as { code: string; context: { phase: string }; cause: { nativeState: { autocommit: boolean; deadlineExpired: boolean } } };
            assert.equal(actual.code, 'QUERY_TIMEOUT'); assert.equal(actual.context.phase, 'commit');
            assert.equal(actual.cause.nativeState.autocommit, false); assert.equal(actual.cause.nativeState.deadlineExpired, true); return true;
        });
        assert.ok(performance.now() - started < 2000, 'COMMIT must stop at its operation deadline before the default 5000ms busy timeout');
    } finally { await unit.release(); await raw.execute('ROLLBACK'); }
    assert.deepEqual((await resources.business.execute('PRAGMA busy_timeout')).rows, [[5000n]]);
    assert.deepEqual((await raw.execute('SELECT n FROM effects')).rows, []);
    const next = await source.acquire(context); await next.execute(context, { text: 'INSERT INTO effects VALUES (30)', bindings: [] }); await next.release();
    assert.deepEqual((await raw.execute('SELECT n FROM effects')).rows, [[30n]]);
});
