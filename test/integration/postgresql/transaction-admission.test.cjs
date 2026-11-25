'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { before, after, test } = require('node:test');
const pg = require('pg');
// Internal fault injection consumes freshly compiled production modules in one
// shared graph. Public default-entry coverage is in public-root.test.cjs.
const { PostgreSQLPublicRootHost } = require('../../../.generated/test-dist/src/entry/runtime-postgresql-public.js');
const { reserveClient } = require('../../../.generated/test-dist/src/adapters/postgresql/driver-gate.js');
assert.ok(process.env.MONSQLIZE_TEST_PG_URL, 'A dedicated PostgreSQL fixture is required');
const url = new URL(process.env.MONSQLIZE_TEST_PG_URL);
const oracle = new pg.Client({ connectionString: url.href, ssl: false });
oracle.on('error', () => {});
before(async () => {
    await oracle.connect();
    assert.equal((await oracle.query("SELECT current_setting('monsqlize.b02_nonce') AS n")).rows[0].n, process.env.MONSQLIZE_TEST_PG_NONCE);
    await require('./fixture-guard.cjs').prepareGuardRole(oracle,url.username);
});
after(() => oracle.end());

function contains(error, target, seen = new Set()) {
    if (error === target) return true;
    if (!error || typeof error !== 'object' || seen.has(error)) return false;
    seen.add(error);
    return contains(error.cause, target, seen) || (error.errors ?? []).some(item => contains(item, target, seen));
}

async function fixture(t, kind, borrowed = false) {
    const schema = 'admission_' + randomUUID().replaceAll('-', '');
    await oracle.query('CREATE SCHEMA ' + schema);
    const native = borrowed ? new pg.Client({ connectionString: url.href, ssl: false }) : undefined;
    if (native) { native.on('error', () => {}); await native.connect(); }
    let ended = 0, pid, notice, armed = true, settingsFailures = 0, rollbackFailures = 0;
    const rollbackControls = [];
    native?.on('end', () => ended++);
    const primary = Object.assign(new Error('settings deadline before dispatch'), { code: 'QUERY_TIMEOUT', nativeCode: '57014', beforeDispatch: true });
    const cleanup = new Error('ROLLBACK acknowledgement unavailable');
    const host = new PostgreSQLPublicRootHost({ type: 'postgresql', database: 'shop', config: { schema, source: native ? { connection: native } : {
        endpoint: { host: url.hostname, port: Number(url.port), database: url.pathname.slice(1), user: url.username, tls: { mode: 'disable' } },
    } } }, randomUUID(), 1, undefined, { notifyIsolation(value) { notice = value; }, owner: { gateFactory(driver, client) {
        const gate = reserveClient(driver, client); pid = client.processID;
        return { ...gate, async query(text, bindings, control) {
            if (text === 'ROLLBACK') rollbackControls.push({ control, at: Date.now() });
            if (text.includes("current_setting('transaction_isolation')") && armed) {
                armed = false;
                if (kind === 'mismatch') await gate.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ', [], control);
                else { settingsFailures++; throw primary; }
            }
            if (text === 'ROLLBACK' && kind === 'double-failure') { rollbackFailures++; throw cleanup; }
            return gate.query(text, bindings, control);
        } };
    } } });
    t.after(async () => {
        let closeFailure;
        try { await host.close(); } catch (error) { closeFailure = error; }
        if (notice) { await notice.ownerClose(); await host.close(); closeFailure = undefined; }
        try { await native?.end(); } catch (error) { if (closeFailure) throw new AggregateError([closeFailure, error], 'Host and native cleanup failed'); throw error; }
        if (closeFailure) throw closeFailure;
        assert.ok(rollbackControls.length, 'The fixture must observe a real rollback attempt');
        for (const { control, at } of rollbackControls) {
            assert.equal(control.signal, undefined, 'Cleanup must not inherit the failed caller signal');
            assert.ok(Number.isFinite(control.deadlineMs) && control.deadlineMs > at && control.deadlineMs <= at + 1520,
                'Every physical rollback must receive a fresh bounded cleanup deadline');
        }
    });
    await host.connect();
    return { host, native, primary, cleanup, schema, get notice() { return notice; }, get ended() { return ended; }, get pid() { return pid; },
        get settingsFailures() { return settingsFailures; }, get rollbackFailures() { return rollbackFailures; } };
}

test('settings timeout after real BEGIN rolls back and returns the borrowed Client without end', async t => {
    const f = await fixture(t, 'timeout', true), tx = await f.host.startSession();
    await assert.rejects(tx.start(), error => {
        assert.equal(error.code, 'QUERY_TIMEOUT'); assert.equal(error.context.outcome, 'rolled-back');
        assert.equal(error.context.nativeCode, '57014'); assert(contains(error, f.primary)); return true;
    });
    assert.equal(tx.outcome, 'aborted'); await tx.end();
    const retry = await f.host.startSession(); await retry.start(); await retry.abort(); await retry.end();
    await f.host.close(); assert.equal(f.ended, 0); assert.equal(f.settingsFailures, 1);
    assert.equal((await f.native.query('SELECT 61::int AS n')).rows[0].n, 61);
});

test('settings timeout plus failed ROLLBACK stays unknown and forbids source reuse', async t => {
    const f = await fixture(t, 'double-failure'), tx = await f.host.startSession();
    const error = await tx.start().then(() => assert.fail('start must reject'), error => error);
    assert.equal(error.code, 'QUERY_TIMEOUT'); assert.equal(error.context.outcome, 'unknown');
    assert.equal(error.context.nativeCode, '57014'); assert.equal(tx.outcome, 'unknown');
    assert(error instanceof AggregateError); assert(contains(error, f.primary)); assert(contains(error, f.cleanup));
    assert.equal(f.settingsFailures, 1); assert.equal(f.rollbackFailures, 1);
    const before = (await oracle.query('SELECT state FROM pg_stat_activity WHERE pid=$1', [f.pid])).rows;
    assert.deepEqual(before, [{ state: 'idle in transaction' }], 'Real BEGIN is still active, so not-started would be false');
    await assert.rejects(f.host.db().collection('items').findOne({}), { code: 'CONNECTION_CLOSED' });
    await tx.end(); await f.host.close();
    assert.equal((await oracle.query('SELECT count(*)::int AS n FROM pg_stat_activity WHERE pid=$1', [f.pid])).rows[0].n, 0);
    assert.equal((await oracle.query('SELECT to_regclass($1) AS t', [f.schema + '.__msq_catalog'])).rows[0].t, null);
});

test('a real SET TRANSACTION mismatch is rejected before callback work and rolled back', async t => {
    const f = await fixture(t, 'mismatch'), tx = await f.host.startSession();
    await assert.rejects(tx.start(), error => {
        assert.equal(error.context.outcome, 'rolled-back');
        let cause = error; while (cause && cause.details?.evidence !== 'TRANSACTION_SETTINGS_NOT_PROVEN') cause = cause.cause;
        assert.ok(cause, 'Native settings mismatch must remain in the cause chain'); return true;
    });
    await tx.end();
    const retry = await f.host.startSession(); await retry.start(); await retry.commit(); await retry.end();
    await f.host.close();
});

test('unknown borrowed transaction remains isolated until its owner consumes the notice', async t => {
    const f = await fixture(t, 'double-failure', true), tx = await f.host.startSession();
    await assert.rejects(tx.start(), error => error.context.outcome === 'unknown' && contains(error, f.primary) && contains(error, f.cleanup));
    await tx.end(); await assert.rejects(f.host.close());
    assert.equal(f.ended, 0); assert.equal(f.notice.reason, 'NATIVE_SESSION_UNCLEAN');
    assert.throws(() => f.native.query('SELECT 1'), { code: 'INVALID_OPERATION' });
    assert.deepEqual((await oracle.query('SELECT state FROM pg_stat_activity WHERE pid=$1', [f.pid])).rows, [{ state: 'idle in transaction' }]);
    await f.notice.ownerClose(); await f.host.close(); assert.equal(f.ended, 1);
    assert.equal((await oracle.query('SELECT count(*)::int AS n FROM pg_stat_activity WHERE pid=$1', [f.pid])).rows[0].n, 0);
});
