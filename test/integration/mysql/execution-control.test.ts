import assert from 'node:assert/strict';
import { before, test, type TestContext } from 'node:test';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import mysql from 'mysql2/promise';
import type { SqlExecutionContext } from '../../../src/core/runtime/sql-port';

type API = typeof import('../../../src/adapters/mysql/owner') & typeof import('../../../src/adapters/mysql/physical') & typeof import('../../../src/adapters/mysql/gate-lazy');
type NativeWrapper = mysql.Connection & { readonly connection: { readonly stream: any } };
const config = process.env.MONSQLIZE_TEST_MYSQL_CONFIG;
const mechanism = process.env.MONSQLIZE_TEST_MYSQL_MECHANISM;
assert.ok(config, 'An explicit dedicated MySQL fixture is required');
assert.ok(mechanism, 'Build the current MySQL mechanism first');
const input = JSON.parse(config);
let api: API;
before(async () => {
    if (process.env.MONSQLIZE_TEST_MYSQL_MIXED_FORMAT === '1') {
        const opposite = join(dirname(mechanism), mechanism.endsWith('.mjs') ? 'mechanism.cjs' : 'mechanism.mjs');
        const other: API = await new Function('url', 'return import(url)')(pathToFileURL(opposite).href);
        const prior = other.MySQLResourceOwner.owned(input.endpoint);
        try { await prior.ready(); } finally { await prior.close(); }
    }
    api = mechanism.endsWith('.mjs') ? await new Function('url', 'return import(url)')(pathToFileURL(mechanism).href) : require(mechanism);
    const warm = api.MySQLResourceOwner.owned(input.endpoint);
    try { await warm.ready(); assert.equal((await warm.resource()).identity.serverUUID, input.serverUUID); }
    finally { await warm.close(); }
});
async function until(check: () => Promise<boolean>, description: string): Promise<void> {
    const end = Date.now() + 5000;
    do { if (await check()) return; await delay(10); } while (Date.now() < end);
    assert.fail(description);
}
async function fixture(t: TestContext, borrowed = true, capturedOwned = false, beforeAdmission?: (raw: NativeWrapper) => void) {
    const oracle = await mysql.createConnection(input.endpoint);
    const target = '`b02_fixture`.`ctl_' + randomUUID().replaceAll('-', '') + '`';
    let blocker: mysql.Connection | undefined;
    let raw: NativeWrapper | undefined;
    let owner: ReturnType<API['MySQLResourceOwner']['owned']> | undefined;
    let scope: ReturnType<API['attachMySQLSource']> | undefined;
    let accepted = false;
    t.after(async () => {
        const errors: unknown[] = [];
        const attempt = async (action: () => Promise<unknown>) => { try { await action(); } catch (error) { errors.push(error); } };
        if (blocker) { await attempt(() => blocker!.query('UNLOCK TABLES')); await attempt(() => blocker!.end()); }
        if (owner) { await attempt(() => owner!.close('quarantine')); if (owner.state === 'Quarantined') await attempt(() => owner!.closeIsolatedNative()); }
        if (scope) await attempt(() => scope!.close());
        if (raw && !accepted && !raw.connection.stream.destroyed) raw.connection.stream.destroy();
        if (raw && !raw.connection.stream.destroyed) await attempt(() => raw!.end());
        await attempt(() => oracle.query('DROP TABLE IF EXISTS ' + target)); await attempt(() => oracle.end());
        if (errors.length) throw new AggregateError(errors, 'MySQL execution-control fixture cleanup failed');
    });
    assert.equal((await oracle.query<any[]>('SELECT nonce FROM fixture_identity'))[0][0].nonce, input.nonce);
    await oracle.query('CREATE TABLE ' + target + '(value INT) ENGINE=InnoDB');
    if (borrowed) { raw = await mysql.createConnection(input.endpoint) as NativeWrapper; raw.on('error', () => {}); await raw.reset(); beforeAdmission?.(raw); owner = api.MySQLResourceOwner.native(raw, capturedOwned ? 'owned' : 'borrowed'); }
    else owner = api.MySQLResourceOwner.owned(input.endpoint);
    await owner.ready();
    accepted = true;
    const lease = await owner.resource();
    const runtimeId = randomUUID();
    scope = api.attachMySQLSource(owner, { physicalSourceId: lease.identity.authority + ':' + lease.identity.connectionId,
        namespace: 'b02_fixture', proof: 'connection-local', generation: lease.identity.generation, codecVersion: '1' }, runtimeId);
    const context = (extra: Partial<SqlExecutionContext> = {}): SqlExecutionContext => ({ source: scope!.source, runtimeId, leaseId: scope!.leaseId,
        scopeGeneration: 1, policyFingerprint: 'control-test', projectionFingerprint: 'control-test', operationId: randomUUID(), ...extra });
    const writes: number[] = [];
    let writeCalls = 0;
    if (raw) {
        const stream = raw.connection.stream as any, original = stream.write;
        stream.write = function (chunk: Buffer, ...args: any[]) { writeCalls++; if (Buffer.isBuffer(chunk) && chunk.length >= 5) writes.push(chunk[4]); return original.call(this, chunk, ...args); };
        t.after(() => { stream.write = original; });
    }
    return { oracle, owner, scope, lease, raw, target, context, writes, get writeCalls() { return writeCalls; },
        async lock() { blocker = await mysql.createConnection(input.endpoint); await blocker.query('LOCK TABLES ' + target + ' WRITE'); },
        async unlock() { assert.ok(blocker); await blocker.query('UNLOCK TABLES'); await blocker.end(); blocker = undefined; },
        async waiting() { await until(async () => {
            const [rows] = await oracle.query<any[]>('SELECT l.LOCK_STATUS FROM performance_schema.metadata_locks l JOIN performance_schema.threads t ON t.THREAD_ID=l.OWNER_THREAD_ID WHERE t.PROCESSLIST_ID=? AND l.LOCK_STATUS=\'PENDING\'', [lease.identity.connectionId]);
            return rows.length > 0;
        }, 'The exact SDK connection must actually be waiting for MDL before cancellation'); },
        async count() { return (await oracle.query<any[]>('SELECT COUNT(*) n FROM ' + target))[0][0].n as number; } };
}

test('real core units accept controlled literal and metadata programs', async t => {
    for (const borrowed of [false, true]) {
        const f = await fixture(t, borrowed), context = f.context({ deadlineMs: Date.now() + 3000, transactionId: randomUUID() });
        const unit = await f.scope.acquire(context); await unit.begin(context);
        const value = await unit.execute(context, api.literalExecution(f.owner, context, 42));
        assert.equal(value.rows[0][0], 42);
        await unit.execute(context, api.metadataExecution(f.owner, context, async lease => { await lease.query('INSERT INTO ' + f.target + ' VALUES(1)'); }));
        await unit.commit(context); await unit.release(); assert.equal(await f.count(), 1);
    }
});

test('receive indirection preserves observers order and once semantics without synthetic on-off notifications', async t => {
    let driver: Function, onceCalls = 0, foreignCalls = 0, mutations = 0;
    const foreign = () => { foreignCalls++; }, sentinel = new Error('A logical receiver must not be removed and re-added');
    const removed = (name: string, listener: Function) => { if (name === 'data' && listener === driver) { mutations++; throw sentinel; } };
    const added = (name: string) => { if (name === 'data') { mutations++; throw sentinel; } };
    const f = await fixture(t, true, false, raw => {
        const stream = raw.connection.stream; driver = stream.rawListeners('data')[0];
        stream.on('data', foreign); stream.once('data', () => { onceCalls++; });
        stream.on('removeListener', removed); stream.on('newListener', added);
    });
    const stream = f.raw!.connection.stream;
    try {
        await f.lease.query('SELECT 78 value'); assert.equal(onceCalls, 1); assert.ok(foreignCalls > 0);
        await f.owner.close(); assert.equal(f.owner.state, 'Returned');
        assert.deepEqual(stream.rawListeners('data'), [driver!, foreign]);
        assert.equal((await f.raw!.query<any[]>('SELECT 79 value'))[0][0].value, 79); assert.equal(onceCalls, 1); assert.equal(mutations, 0);
    } finally { stream.removeListener('removeListener', removed); stream.removeListener('newListener', added); }
});

test('an immutable receive slot rejects before mutation and leaves the failed-admission caller handle usable', async t => {
    let raw!: NativeWrapper, events: any, descriptor!: PropertyDescriptor;
    try {
        await assert.rejects(fixture(t, true, true, value => {
            raw = value; events = value.connection.stream._events; descriptor = Object.getOwnPropertyDescriptor(events, 'data')!;
            Object.defineProperty(events, 'data', { ...descriptor, writable: false });
        }), (error: any) => error.code === 'CONNECTION_FAILED' && error.details.reason === 'NATIVE_SESSION_UNCLEAN');
        assert.equal(raw.connection.stream.destroyed, false);
        assert.equal((await raw.query<any[]>('SELECT 80 value'))[0][0].value, 80);
        assert.equal(Object.getOwnPropertyDescriptor(events, 'data')!.value, descriptor.value);
    } finally { if (events && descriptor) Object.defineProperty(events, 'data', descriptor); }
});

test('initial cancellation and expiry dispatch no bytes and leave the lease reusable', async t => {
    const f = await fixture(t), abort = new AbortController(); abort.abort();
    for (const extra of [{ signal: abort.signal }, { deadlineMs: Date.now() - 1 }]) {
        const start = f.writeCalls;
        await assert.rejects(f.lease.controlled(f.context(extra), () => f.lease.query('INSERT INTO ' + f.target + ' VALUES(1)')),
            (error: any) => ['QUERY_TIMEOUT', 'OPERATION_CANCELLED'].includes(error.code) && error.context.outcome === 'not-started');
        assert.equal(f.writeCalls, start);
    }
    assert.equal((await f.lease.query('SELECT 71 value'))[0][0].value, 71);
});

test('queued cancellation cannot be hidden by stopImmediatePropagation or poison earlier work', async t => {
    const f = await fixture(t), abort = new AbortController();
    abort.signal.addEventListener('abort', event => event.stopImmediatePropagation());
    const first = f.lease.query('SELECT SLEEP(0.15) value');
    const queued = f.lease.controlled(f.context({ signal: abort.signal }), () => f.lease.query('INSERT INTO ' + f.target + ' VALUES(1)'));
    const rejected = assert.rejects(queued, (error: any) => error.code === 'OPERATION_CANCELLED' && error.context.outcome === 'not-started');
    abort.abort(); await rejected; await first;
    assert.equal(await f.count(), 0); assert.deepEqual(f.writes, [3]);
    assert.equal((await f.lease.query('SELECT 72 value'))[0][0].value, 72);
});

test('a queued deadline expires with zero second-command dispatch and leaves the lease healthy', async t => {
    const f = await fixture(t), first = f.lease.query('SELECT SLEEP(0.25) value');
    await assert.rejects(f.lease.controlled(f.context({ deadlineMs: Date.now() + 70 }), () => f.lease.query('INSERT INTO ' + f.target + ' VALUES(1)')),
        (error: any) => error.code === 'QUERY_TIMEOUT' && error.context.outcome === 'not-started');
    await first; assert.deepEqual(f.writes, [3]); assert.equal(await f.count(), 0);
    assert.equal((await f.lease.query('SELECT 77 value'))[0][0].value, 77);
});

for (const mode of ['cancel', 'deadline'] as const) test('active ' + mode + ' promptly isolates borrowed work and preserves a genuine late commit', async t => {
    const f = await fixture(t), abort = new AbortController(); await f.lock();
    let continuation = false, settled = 0;
    const context = f.context(mode === 'cancel' ? { signal: abort.signal } : { deadlineMs: Date.now() + 1000 });
    const pending = f.lease.controlled(context, async () => { await f.lease.query('INSERT INTO ' + f.target + ' VALUES(1)'); continuation = true; await f.lease.query('INSERT INTO ' + f.target + ' VALUES(2)'); });
    const rejected = assert.rejects(pending, (error: any) => { settled++; return error.code === (mode === 'cancel' ? 'OPERATION_CANCELLED' : 'QUERY_TIMEOUT') && error.context.outcome === 'unknown'; });
    await f.waiting(); if (mode === 'cancel') abort.abort(); await rejected;
    const start = Date.now(); await f.owner.close('quarantine'); assert.ok(Date.now() - start < 750);
    assert.equal(f.owner.state, 'Quarantined'); assert.equal(f.raw!.connection.stream.destroyed, false);
    await assert.rejects(f.raw!.query('SELECT 1'), { code: 'CONNECTION_IN_USE' });
    await assert.rejects(f.raw!.reset(), { code: 'CONNECTION_IN_USE' });
    await assert.rejects(f.raw!.end(), { code: 'CONNECTION_IN_USE' });
    const another = api.MySQLResourceOwner.native(f.raw, 'borrowed'); await assert.rejects(another.ready(), { code: 'CONNECTION_IN_USE' }); await another.close();
    await f.unlock(); await until(async () => await f.count() === 1 && continuation, 'The original native INSERT must genuinely complete late');
    assert.equal(settled, 1); assert.equal(f.owner.state, 'Quarantined'); assert.deepEqual(f.writes, [3]);
    const firstClose = f.owner.closeIsolatedNative(), secondClose = f.owner.closeIsolatedNative(); assert.strictEqual(firstClose, secondClose);
    await firstClose; assert.equal(f.owner.state, 'Closed'); assert.equal(f.raw!.connection.stream.destroyed, true);
});

test('an injected delayed PREPARE response cannot dispatch mysql2 queued EXECUTE after cancellation', async t => {
    const f = await fixture(t), abort = new AbortController(), stream = f.raw!.connection.stream;
    let nativeSettled = false; stream.pause();
    const pending = f.lease.controlled(f.context({ signal: abort.signal }), async () => {
        try { await f.lease.execute('INSERT INTO ' + f.target + ' VALUES(1)'); } finally { nativeSettled = true; }
    });
    const rejected = assert.rejects(pending, (error: any) => error.code === 'OPERATION_CANCELLED' && error.context.outcome === 'unknown');
    try {
    await until(async () => f.writes.includes(0x16), 'The actual PREPARE packet must be sent before cancellation');
    await until(async () => (await f.oracle.query<any[]>('SELECT 1 FROM performance_schema.prepared_statements_instances p JOIN performance_schema.threads t ON t.THREAD_ID=p.OWNER_THREAD_ID WHERE t.PROCESSLIST_ID=? AND p.SQL_TEXT=?',
        [f.lease.identity.connectionId, 'INSERT INTO ' + f.target + ' VALUES(1)']))[0].length === 1,
        'An independent native observer must see the actual prepared statement before its response is released');
    assert.equal(nativeSettled, false);
    assert.equal(f.writes.includes(0x17), false); abort.abort(); await rejected; await f.owner.close('quarantine');
    } finally { stream.resume(); }
    await until(async () => nativeSettled, 'The real late PREPARE callback must drain and reject queued EXECUTE');
    assert.equal(await f.count(), 0); assert.equal(f.writes.filter(code => code === 0x16).length, 1);
    assert.equal(f.writes.filter(code => code === 0x17).length, 0);
    await f.owner.closeIsolatedNative();
});

test('owned active work closes without waiting for the blocking native tail', async t => {
    const f = await fixture(t, false), abort = new AbortController(); await f.lock();
    const pending = f.lease.controlled(f.context({ signal: abort.signal }), () => f.lease.query('INSERT INTO ' + f.target + ' VALUES(1)'));
    const rejected = assert.rejects(pending, { code: 'OPERATION_CANCELLED' }); await f.waiting(); abort.abort(); await rejected;
    const start = Date.now(); await f.owner.close('quarantine'); assert.ok(Date.now() - start < 1500); assert.equal(f.owner.state, 'Closed');
    await f.unlock();
});

test('nested calls cannot clear cancellation or misreport earlier writes as not-started', async t => {
    const f = await fixture(t), abort = new AbortController();
    const context = f.context({ signal: abort.signal });
    await assert.rejects(f.lease.controlled(context, async () => {
        await f.lease.query('INSERT INTO ' + f.target + ' VALUES(1)'); abort.abort();
        await f.lease.controlled(f.context(), () => f.lease.query('INSERT INTO ' + f.target + ' VALUES(2)'));
    }), (error: any) => error.code === 'OPERATION_CANCELLED' && error.context.outcome === 'unknown');
    assert.equal(await f.count(), 1); assert.deepEqual(f.writes, [3]); await f.owner.close('quarantine');
});

test('one absolute deadline includes a paused continuation and forbids its later command', async t => {
    const f = await fixture(t); let paused = true;
    const pending = f.lease.controlled(f.context({ deadlineMs: Date.now() + 50 }), async () => {
        await f.lease.query('INSERT INTO ' + f.target + ' VALUES(1)'); await delay(250); paused = false;
        await f.lease.query('INSERT INTO ' + f.target + ' VALUES(2)');
    });
    await assert.rejects(pending, (error: any) => error.code === 'QUERY_TIMEOUT' && error.context.outcome === 'unknown');
    assert.equal(paused, true); await delay(260); assert.equal(paused, false);
    assert.equal(await f.count(), 1); assert.deepEqual(f.writes, [3]); await f.owner.close('quarantine');
});

for (const mode of ['cancel', 'deadline'] as const) test('nested ' + mode + ' preserves earlier parent writes and the parent operation identity', async t => {
    const f = await fixture(t), healthy = await fixture(t), abort = new AbortController(); abort.abort();
    const context = f.context(), child = f.context(mode === 'cancel' ? { signal: abort.signal } : { deadlineMs: Date.now() - 1 });
    await assert.rejects(f.lease.controlled(context, async () => {
        await f.lease.query('INSERT INTO ' + f.target + ' VALUES(1)');
        return f.lease.controlled(child, () => f.lease.query('INSERT INTO ' + f.target + ' VALUES(2)'));
    }), (error: any) => error.code === (mode === 'cancel' ? 'OPERATION_CANCELLED' : 'QUERY_TIMEOUT')
        && error.context.outcome === 'unknown' && error.context.operationId === context.operationId
        && error.cause.context.outcome === 'not-started' && error.cause.context.operationId === child.operationId);
    assert.equal(await f.count(), 1); assert.deepEqual(f.writes, [3]); await f.owner.close('quarantine');
    assert.equal((await healthy.lease.controlled(healthy.context(), () => healthy.lease.query('SELECT 76 value')))[0][0].value, 76);
});

for (const terminal of ['COMMIT', 'ROLLBACK'] as const) test('parsed ' + terminal + ' OK wins a synchronous later socket abort listener', async t => {
    const f = await fixture(t), abort = new AbortController();
    await f.lease.query('START TRANSACTION'); await f.lease.query('INSERT INTO ' + f.target + ' VALUES(1)');
    const stream = f.raw!.connection.stream;
    stream.once('data', () => abort.abort());
    await assert.rejects(f.lease.controlled(f.context({ signal: abort.signal }), () => f.lease.query(terminal)),
        (error: any) => error.code === 'OPERATION_CANCELLED' && error.context.phase === 'post' && error.context.outcome === (terminal === 'COMMIT' ? 'committed' : 'rolled-back'));
    assert.equal(await f.count(), terminal === 'COMMIT' ? 1 : 0); await f.owner.close('quarantine');
});

test('host transport callbacks cannot access commands or confirm an unsent COMMIT', async t => {
    const f = await fixture(t), abort = new AbortController(), native = f.raw!.connection as any;
    assert.throws(() => native._command, { code: 'CONNECTION_IN_USE' }); assert.throws(() => native._commands, { code: 'CONNECTION_IN_USE' });
    const context = f.context({ signal: abort.signal, transactionId: randomUUID() }), unit = await f.scope.acquire(context);
    await unit.begin(context); await unit.execute(context, api.metadataExecution(f.owner, context, async lease => { await lease.query('INSERT INTO ' + f.target + ' VALUES(1)'); }));
    const stream = native.stream, write = stream.write; let held = false; const denied: string[] = [];
    stream.write = function (chunk: Buffer, ...args: any[]) {
        const sql = chunk.subarray(chunk[5] === 0 && chunk[6] === 1 ? 7 : 5).toString();
        if (chunk[4] === 3 && sql === 'COMMIT') {
            held = true;
            for (const attempt of [() => native._command, () => native.query('INSERT INTO ' + f.target + ' VALUES(2)'), () => native.reset(() => {}), () => native.end(() => {})]) {
                try { attempt(); denied.push('UNEXPECTED_SUCCESS'); } catch (error: any) { denied.push(error.code); }
            }
            return true;
        }
        return write.call(this, chunk, ...args);
    };
    try {
        const pending = unit.commit(context), rejected = assert.rejects(pending,
            (error: any) => error.code === 'OPERATION_CANCELLED' && error.context.phase === 'commit' && error.context.outcome === 'unknown');
        await until(async () => held, 'The injected transport must hold the actual COMMIT before sending bytes');
        assert.deepEqual(denied, Array(4).fill('CONNECTION_IN_USE'));
        const Packet = require(join(dirname(require.resolve('mysql2')), 'lib/packets/packet.js'));
        const synthetic = new Packet(1, Buffer.from([7, 0, 0, 1, 0, 0, 0, 2, 0, 0, 0]), 0, 11);
        assert.throws(() => native.handlePacket(synthetic), { code: 'CONNECTION_IN_USE' });
        abort.abort(); await rejected;
        assert.equal(await f.count(), 0); await unit.release(); await f.owner.closeIsolatedNative(); assert.equal(await f.count(), 0);
    } finally { stream.write = write; }
});

test('real command fields result and end observers cannot reenter native APIs or packet handling', async t => {
    const f = await fixture(t), native = f.raw!.connection as any;
    const context = f.context({ transactionId: randomUUID() }), unit = await f.scope.acquire(context);
    await unit.begin(context); await unit.execute(context, api.metadataExecution(f.owner, context, async lease => { await lease.query('INSERT INTO ' + f.target + ' VALUES(1)'); }));
    const Query = require(join(dirname(require.resolve('mysql2')), 'lib/commands/query.js'));
    const Packet = require(join(dirname(require.resolve('mysql2')), 'lib/packets/packet.js'));
    const synthetic = new Packet(1, Buffer.from([7, 0, 0, 1, 0, 0, 0, 2, 0, 0, 0]), 0, 11);
    const emit = Query.prototype.emit, outcomes: string[] = [];
    const listener = () => {
        for (const attempt of [() => native.query('INSERT INTO ' + f.target + ' VALUES(2)'), () => native.reset(() => {}), () => native.end(() => {}), () => native._command, () => native.handlePacket(synthetic)]) {
            try { attempt(); outcomes.push('UNEXPECTED_SUCCESS'); } catch (error: any) { outcomes.push(error.code); }
        }
    };
    Query.prototype.emit = function (this: any, event: string, ...args: any[]) {
        // Explicit observer injection at the pinned driver event boundary;
        // it does not alter packets, query plans, callbacks, or result values.
        if (this.sql === 'COMMIT' && (event === 'fields' || event === 'result' || event === 'end')) listener();
        return emit.call(this, event, ...args);
    };
    try {
        await unit.commit(context); await unit.release();
        assert.deepEqual(outcomes, Array(15).fill('CONNECTION_IN_USE')); assert.equal(await f.count(), 1);
    } finally { Query.prototype.emit = emit; }
});

test('successful completion removes observers and a later abort does not poison another call', async t => {
    const f = await fixture(t), abort = new AbortController();
    await f.lease.controlled(f.context({ signal: abort.signal, deadlineMs: Date.now() + 50 }), () => f.lease.query('SELECT 74 value'));
    abort.abort(); await delay(60);
    assert.equal((await f.lease.controlled(f.context(), () => f.lease.query('SELECT 75 value')))[0][0].value, 75);
});

for (const terminal of ['COMMIT', 'ROLLBACK'] as const) test('real ' + terminal + ' acknowledgement survives an injected missing post-status response', async t => {
    const f = await fixture(t), context = f.context({ transactionId: randomUUID(), deadlineMs: Date.now() + 400 });
    const unit = await f.scope.acquire(context); await unit.begin(context);
    await unit.execute(context, api.metadataExecution(f.owner, context, async lease => { await lease.query('INSERT INTO ' + f.target + ' VALUES(1)'); }));
    const stream = f.raw!.connection.stream as any, write = stream.write; let sawTerminal = false, heldProbe = false;
    stream.write = function (chunk: Buffer, ...args: any[]) {
        if (Buffer.isBuffer(chunk) && chunk[4] === 3) {
            const sql = chunk.subarray(chunk[5] === 0 && chunk[6] === 1 ? 7 : 5).toString();
            if (sql === terminal) sawTerminal = true;
            else if (sql === 'DO 0' && sawTerminal) { heldProbe = true; return true; }
        }
        return write.call(this, chunk, ...args);
    };
    try {
        await assert.rejects(terminal === 'COMMIT' ? unit.commit(context) : unit.rollback(context),
            (error: any) => error.code === 'QUERY_TIMEOUT' && error.context.phase === 'post' && error.context.outcome === (terminal === 'COMMIT' ? 'committed' : 'rolled-back'));
        assert.equal(heldProbe, true); assert.equal(unit.transactionState, 'idle');
        assert.equal(await f.count(), terminal === 'COMMIT' ? 1 : 0); await unit.release();
        assert.equal(f.owner.state, 'Quarantined');
    } finally { stream.write = write; }
});

test('cancelled business context still permits an independently bounded real rollback', async t => {
    const f = await fixture(t), abort = new AbortController(), context = f.context({ signal: abort.signal, transactionId: randomUUID() });
    const unit = await f.scope.acquire(context); await unit.begin(context);
    await unit.execute(context, api.metadataExecution(f.owner, context, async lease => { await lease.query('INSERT INTO ' + f.target + ' VALUES(1)'); }));
    abort.abort(); await unit.rollback(context); assert.equal(unit.transactionState, 'idle'); await unit.release();
    assert.equal(await f.count(), 0);
});

test('an injected missing ROLLBACK acknowledgement exhausts only the independent cleanup budget', async t => {
    const f = await fixture(t), abort = new AbortController(), context = f.context({ signal: abort.signal, transactionId: randomUUID() });
    const unit = await f.scope.acquire(context); await unit.begin(context);
    await unit.execute(context, api.metadataExecution(f.owner, context, async lease => { await lease.query('INSERT INTO ' + f.target + ' VALUES(1)'); }));
    abort.abort(); const stream = f.raw!.connection.stream, write = stream.write; let held = false;
    stream.write = function (chunk: Buffer, ...args: any[]) {
        const sql = chunk.subarray(chunk[5] === 0 && chunk[6] === 1 ? 7 : 5).toString();
        if (chunk[4] === 3 && sql === 'ROLLBACK') { held = true; return true; }
        return write.call(this, chunk, ...args);
    };
    try {
        await assert.rejects(unit.rollback({ ...context, deadlineMs: Date.now() - 1 }),
            (error: any) => error.code === 'QUERY_TIMEOUT' && error.context.outcome === 'unknown');
        assert.equal(held, true); assert.equal(unit.transactionState, 'unknown'); assert.equal(f.owner.state, 'Quarantined');
        await unit.release(); await f.owner.closeIsolatedNative(); assert.equal(await f.count(), 0);
    } finally { stream.write = write; }
});

test('native row-lock timeout retains the actual active transaction and its native code', async t => {
    const blocker = await mysql.createConnection(input.endpoint);
    t.after(async () => { const failures: unknown[] = []; try { await blocker.rollback(); } catch (error) { failures.push(error); } try { await blocker.end(); } catch (error) { failures.push(error); } if (failures.length) throw new AggregateError(failures, 'Row-lock fixture cleanup failed'); });
    const f = await fixture(t);
    await f.oracle.query('ALTER TABLE ' + f.target + ' ADD PRIMARY KEY(value)'); await f.oracle.query('INSERT INTO ' + f.target + ' VALUES(1)');
    await f.lease.setSession('innodb_lock_wait_timeout', 1); await blocker.beginTransaction(); await blocker.query('UPDATE ' + f.target + ' SET value=value WHERE value=1');
    const context = f.context({ deadlineMs: Date.now() + 5000, transactionId: randomUUID() }), unit = await f.scope.acquire(context);
    await unit.begin(context);
    try {
        await assert.rejects(unit.execute(context, api.metadataExecution(f.owner, context, async lease => {
            await lease.query('UPDATE ' + f.target + ' SET value=value WHERE value=1');
        })), (error: any) => error.code === 'WRITE_CONFLICT' && error.context.nativeCode === 1205);
        assert.equal(unit.transactionState, 'active');
    } finally { const failures: unknown[] = []; for (const action of [() => blocker.rollback(), () => unit.rollback(context), () => unit.release()]) try { await action(); } catch (error) { failures.push(error); } if (failures.length) throw new AggregateError(failures, 'Row-lock operation cleanup failed'); }
});

test('owned isolation failure preserves the original timeout and remains close-retryable', async t => {
    const f = await fixture(t, true, true); await f.lock();
    const context = f.context({ deadlineMs: Date.now() + 200, transactionId: randomUUID() });
    const unit = await f.scope.acquire(context); await unit.begin(context);
    const stream = f.raw!.connection.stream, destroy = stream.destroy;
    const sentinel = new Error('Injected captured stream close failure'); let calls = 0;
    stream.destroy = function (...args: any[]) { if (++calls === 1) throw sentinel; return destroy.apply(this, args); };
    try {
        const pending = unit.execute(context, api.metadataExecution(f.owner, context, async lease => { await lease.query('INSERT INTO ' + f.target + ' VALUES(1)'); }));
        const rejected = assert.rejects(pending, (error: any) => error instanceof AggregateError && (error as any).code === 'QUERY_TIMEOUT'
            && (error as any).context.outcome === 'unknown' && error.errors.includes(sentinel) && (error as any).cause.code === 'QUERY_TIMEOUT');
        await f.waiting(); await rejected; assert.equal(f.owner.state, 'Quarantined'); assert.equal(unit.transactionState, 'unknown');
        await unit.release(); await f.owner.close('quarantine'); assert.equal(f.owner.state, 'Closed'); assert.ok(calls >= 2);
    } finally { stream.destroy = destroy; await f.unlock(); }
});

test('a genuine two-connection InnoDB deadlock confirms one rolled-back transaction', async t => {
    const a = await fixture(t), b = await fixture(t);
    await a.oracle.query('ALTER TABLE ' + a.target + ' ADD PRIMARY KEY(value), ADD payload INT NOT NULL DEFAULT 0');
    await a.oracle.query('INSERT INTO ' + a.target + '(value) VALUES(1),(2)');
    const ca = a.context({ deadlineMs: Date.now() + 10000, transactionId: randomUUID() }), cb = b.context({ deadlineMs: Date.now() + 10000, transactionId: randomUUID() });
    const ua = await a.scope.acquire(ca), ub = await b.scope.acquire(cb);
    const write = (f: typeof a, context: SqlExecutionContext, unit: typeof ua, value: number) => unit.execute(context,
        api.metadataExecution(f.owner, context, async lease => { await lease.query('UPDATE ' + a.target + ' SET payload=payload+1 WHERE value=' + value); }));
    await ua.begin(ca); await ub.begin(cb);
    try {
        await write(a, ca, ua, 1); await write(b, cb, ub, 2);
        const first = write(a, ca, ua, 2); const observed = first.then(value => ({ status: 'fulfilled' as const, value }), reason => ({ status: 'rejected' as const, reason }));
        await until(async () => (await a.oracle.query<any[]>('SELECT 1 FROM performance_schema.data_lock_waits w JOIN performance_schema.threads t ON t.THREAD_ID=w.REQUESTING_THREAD_ID WHERE t.PROCESSLIST_ID=?', [a.lease.identity.connectionId]))[0].length > 0,
            'The first actual InnoDB row wait must be observed before creating the cycle');
        const second = await Promise.allSettled([write(b, cb, ub, 1)]), firstResult = await observed;
        const results = [firstResult, second[0]!], rejected = results.filter(result => result.status === 'rejected');
        assert.equal(rejected.length, 1); const error = (rejected[0] as PromiseRejectedResult).reason;
        assert.equal(error.code, 'WRITE_CONFLICT'); assert.equal(error.context.nativeCode, 1213); assert.equal(error.context.outcome, 'rolled-back');
        assert.deepEqual([ua.transactionState, ub.transactionState].sort(), ['active', 'idle']);
    } finally {
        const failures: unknown[] = [];
        for (const [unit, context] of [[ua, ca], [ub, cb]] as const) if (unit.transactionState !== 'idle') try { await unit.rollback(context); } catch (error) { failures.push(error); }
        for (const unit of [ua, ub]) try { await unit.release(); } catch (error) { failures.push(error); }
        if (failures.length) throw new AggregateError(failures, 'Deadlock operation cleanup failed');
    }
    assert.deepEqual((await a.oracle.query<any[]>('SELECT payload FROM ' + a.target + ' ORDER BY value'))[0].map(row => row.payload), [0, 0]);
});
