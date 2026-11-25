import assert from 'node:assert/strict';
import {before, test, type TestContext} from 'node:test';
import {pathToFileURL} from 'node:url';
import {randomUUID} from 'node:crypto';
import mysql from 'mysql2/promise';
import type {SqlExecutionContext, SqlUnitOfWork} from '../../../src/core/runtime/sql-port';

type API = typeof import('../../../src/adapters/mysql/owner') & typeof import('../../../src/adapters/mysql/physical')
    & typeof import('../../../src/adapters/mysql/operation') & typeof import('../../../src/core/runtime/sql-session')
    & typeof import('../../../src/core/errors') & typeof import('../../../src/adapters/mysql/object-witness')
    & typeof import('../../../src/adapters/mysql/operation-evidence') & typeof import('../../../src/adapters/mysql/cleanup-settlement');
type Owner = ReturnType<API['MySQLResourceOwner']['owned']>;
const config = process.env.MONSQLIZE_TEST_MYSQL_CONFIG, mechanism = process.env.MONSQLIZE_TEST_MYSQL_MECHANISM;
assert.ok(config, 'A dedicated real MySQL fixture is required'); assert.ok(mechanism, 'A fresh MySQL mechanism is required');
const input = JSON.parse(config); let api: API;
before(async () => {
    api = await new Function('url', 'return import(url)')(pathToFileURL(mechanism).href);
    const owner = api.MySQLResourceOwner.owned(input.endpoint); try { await owner.ready(); } finally { await owner.close(); }
});
async function fixture(t: TestContext, owned = false) {
    const oracle = await mysql.createConnection(input.endpoint), target = '`b02_fixture`.`op_' + randomUUID().replaceAll('-', '') + '`';
    let raw: mysql.Connection & {connection: {stream: any}} | undefined, owner: Owner | undefined;
    let scope: ReturnType<API['attachMySQLSource']> | undefined;
    const sessions = new api.SqlSessionOwner();
    t.after(async () => {
        const failures: unknown[] = [], attempt = async (action: () => Promise<unknown>) => { try { await action(); } catch (error) { failures.push(error); } };
        await attempt(() => sessions.closeBeforeSources(async () => { await scope?.close(); }));
        if (owner) { await attempt(() => owner!.close('quarantine')); if (owner.state === 'Quarantined') await attempt(() => owner!.closeIsolatedNative()); }
        if (raw && !raw.connection.stream.destroyed) await attempt(() => raw!.end());
        await attempt(() => oracle.query('DROP TABLE IF EXISTS ' + target)); await attempt(() => oracle.end());
        if (failures.length) throw new AggregateError(failures, 'MySQL operation fixture cleanup failed');
    });
    const [[identity]] = await oracle.query<any[]>('SELECT @@server_uuid AS serverUUID,nonce FROM fixture_identity');
    assert.equal(identity.serverUUID, input.serverUUID); assert.equal(identity.nonce, input.nonce);
    await oracle.query('CREATE TABLE ' + target + '(value INT PRIMARY KEY) ENGINE=InnoDB');
    raw = await mysql.createConnection(input.endpoint) as typeof raw & {}; raw!.on('error', () => {}); await raw!.reset();
    owner = api.MySQLResourceOwner.native(raw, owned ? 'owned' : 'borrowed'); await owner.ready(); const lease = await owner.resource();
    const runtimeId = randomUUID(); scope = api.attachMySQLSource(owner, {physicalSourceId: lease.identity.authority + ':' + lease.identity.connectionId,
        namespace: 'b02_fixture', proof: 'connection-local', generation: lease.identity.generation, codecVersion: '1'}, runtimeId);
    const context = (extra: Partial<SqlExecutionContext> = {}): SqlExecutionContext => ({source: scope!.source, runtimeId, leaseId: scope!.leaseId,
        scopeGeneration: 1, policyFingerprint: 'operation', projectionFingerprint: 'operation', operationId: randomUUID(), ...extra});
    let writes = 0; const stream = raw!.connection.stream, write = stream.write;
    stream.write = function (...args: any[]) { writes++; return write.apply(this, args); };
    const run = async (unit: SqlUnitOfWork, control: SqlExecutionContext, sql: string) => unit.execute(control,
        api.businessExecution(owner!, control, sql, async held => { await held.query(sql); }));
    return {owner, scope, sessions, context, lease, raw: raw!, stream, target, run, oracle, get writes() { return writes; },
        async seed(value: number) { await oracle.query('INSERT INTO ' + target + ' VALUES(?)', [value]); },
        async replace(value: number) { await oracle.query('UPDATE ' + target + ' SET value=?', [value]); },
        async values() { return (await oracle.query<any[]>('SELECT value FROM ' + target + ' ORDER BY value'))[0].map(row => row.value); }};
}

test('authenticated session operations reuse one unit and preserve read-your-writes until outer abort', async t => {
    const f = await fixture(t), context = f.context(), session = f.sessions.create(f.scope, context); await f.sessions.start(session);
    await f.sessions.run(session, context, async (unit, transaction) => {
        await api.withMySQLUnit(f.owner, f.scope, transaction, async same => { assert.equal(same, unit); await f.run(same, transaction, 'INSERT INTO ' + f.target + ' VALUES(1)'); });
        const reading = api.deriveSqlReadContext(transaction);
        await api.withMySQLUnit(f.owner, f.scope, reading, async same => {
            assert.equal(same, unit); let rows: any;
            await same.execute(reading, api.metadataExecution(f.owner, reading, async held => { rows = (await held.query('SELECT value FROM ' + f.target))[0]; }));
            assert.deepEqual(rows.map((row: any) => row.value), [1]);
        });
        assert.deepEqual(await f.values(), []);
    });
    await f.sessions.abort(session); assert.deepEqual(await f.values(), []);
});

test('standalone restoration completes before an already queued successor receives the connection', async t => {
    const f = await fixture(t), context = f.context(); let local = 'original', successor!: Promise<void>;
    const primary = api.createError('MAPPING_INVALID', 'Restore before returning the unit');
    await assert.rejects(api.withMySQLUnit(f.owner, f.scope, context, async unit => {
        local = 'changed'; api.onMySQLOperationRollback(unit, () => { local = 'original'; });
        await f.run(unit, context, 'INSERT INTO ' + f.target + ' VALUES(20)');
        successor = f.scope.acquire(f.context()).then(async next => { assert.equal(local, 'original'); await next.release(); });
        throw primary;
    }), (error: any) => error.code === 'MAPPING_INVALID' && error.context.outcome === 'rolled-back');
    await successor; assert.deepEqual(await f.values(), []);
});

test('a zero-dispatch cancelled COMMIT still physically rolls back and restores before a queued successor', async t => {
    const f = await fixture(t), controller = new AbortController(), context = f.context({signal: controller.signal});
    let restored = false, successor!: Promise<void>;
    await assert.rejects(api.withMySQLUnit(f.owner, f.scope, context, async unit => {
        api.onMySQLOperationRollback(unit, () => { restored = true; });
        await f.run(unit, context, 'INSERT INTO ' + f.target + ' VALUES(25)');
        successor = f.scope.acquire(f.context()).then(async next => { assert.equal(restored, true); await next.release(); });
        controller.abort();
    }), (error: any) => error.code === 'OPERATION_CANCELLED' && error.context.phase === 'commit' && error.context.outcome === 'rolled-back');
    await successor; assert.equal(restored, true); assert.deepEqual(await f.values(), []);
});

test('successful savepoint rollback followed by a native RELEASE error performs one full rollback', async t => {
    const f = await fixture(t), context = f.context(), resource = f.owner.resource, calls: number[] = [];
    let releases = 0, rollbacks = 0;
    f.owner.resource = async function (cleanup = false) {
        const lease = await resource.call(this, cleanup);
        return {...lease, query: async (text: string, ...args: any[]) => {
            if (text === 'ROLLBACK') rollbacks++;
            if (text.startsWith('RELEASE SAVEPOINT ') && ++releases === 1) return lease.query('RELEASE SAVEPOINT msq_missing_savepoint', ...args);
            return lease.query(text, ...args);
        }};
    };
    try {
        await assert.rejects(api.withMySQLUnit(f.owner, f.scope, context, async unit => {
            api.onMySQLOperationRollback(unit, () => { calls.push(1); });
            await api.withMySQLUnit(f.owner, f.scope, context, async nested => {
                api.onMySQLOperationRollback(nested, () => { calls.push(2); });
                await f.run(nested, context, 'INSERT INTO ' + f.target + ' VALUES(26)'); throw api.createError('MAPPING_INVALID', 'Primary savepoint action failed');
            });
        }), (error: any) => {
            const native = (value: any): boolean => value?.context?.nativeCode === 1305 || value?.errno === 1305 || value instanceof AggregateError && value.errors.some(native) || value?.cause instanceof Error && native(value.cause);
            return error.code === 'MAPPING_INVALID' && error.context.outcome === 'rolled-back' && native(error);
        });
        assert.deepEqual(calls, [2, 1]); assert.equal(rollbacks, 1); assert.deepEqual(await f.values(), []);
    } finally { f.owner.resource = resource; }
});

test('nested whole rollback cannot be swallowed and restores every enclosing journal exactly once', async t => {
    const f = await fixture(t), context = f.context(); const calls: number[] = []; let child: any, childContext: any, childSnapshot: unknown;
    await assert.rejects(api.withMySQLUnit(f.owner, f.scope, context, async unit => {
        api.onMySQLOperationRollback(unit, () => { calls.push(1); });
        await f.run(unit, context, 'INSERT INTO ' + f.target + ' VALUES(21)');
        try { await api.withMySQLUnit(f.owner, f.scope, context, async nested => {
            api.onMySQLOperationRollback(nested, () => { calls.push(2); throw new Error('Restoration failed'); });
            await f.run(nested, context, 'INSERT INTO ' + f.target + ' VALUES(22)'); throw api.createError('MAPPING_INVALID', 'Nested failure');
        }); } catch (error) { child = error; childContext = child.context; childSnapshot = {...child.context}; }
        assert.equal(unit.transactionState, 'idle'); return 'must not succeed';
    }), (error: any) => error.code === 'MAPPING_INVALID' && error.context.outcome === 'rolled-back' && error !== child);
    assert.equal(child.context, childContext); assert.deepEqual(child.context, childSnapshot); assert.deepEqual(calls, [2, 1]); assert.deepEqual(await f.values(), []);
    await assert.rejects(f.scope.acquire(f.context()), {code: 'CONNECTION_CLOSED'});
});

test('parallel siblings and real recursive operations serialize savepoints without self-wait', async t => {
    const f = await fixture(t), context = f.context(), events: number[] = [];
    await api.withMySQLUnit(f.owner, f.scope, context, async () => {
        await Promise.all([1, 2].map(value => api.withMySQLUnit(f.owner, f.scope, context, async unit => {
            events.push(value); await f.run(unit, context, 'INSERT INTO ' + f.target + ' VALUES(' + (30 + value) + ')');
            await api.withMySQLUnit(f.owner, f.scope, context, async nested => {
                assert.equal(nested, unit); events.push(value + 10);
                await api.withMySQLUnit(f.owner, f.scope, context, async deepest => { assert.equal(deepest, unit); });
            }); events.push(value + 20);
        })));
    });
    assert.deepEqual(events, [1, 11, 21, 2, 12, 22]); assert.deepEqual(await f.values(), [31, 32]);
});

test('a delayed descendant of a closed operation cannot become a new standalone operation', async t => {
    const f = await fixture(t), context = f.context(); let resume!: () => void, delayed!: Promise<void>;
    const signal = new Promise<void>(resolve => { resume = resolve; });
    await api.withMySQLUnit(f.owner, f.scope, context, async () => {
        delayed = signal.then(async () => {
            const before = f.writes;
            await assert.rejects(api.withMySQLUnit(f.owner, f.scope, context, async () => { throw Error('Unreachable'); }), {code: 'INVALID_OPERATION'});
            assert.equal(f.writes, before);
        });
    });
    resume(); await delayed;
    await api.withMySQLUnit(f.owner, f.scope, f.context(), async () => {});
});

test('native control cancellation before SAVEPOINT retains previous writes and dispatches zero recovery SQL', async t => {
    const f = await fixture(t), context = f.context(), session = f.sessions.create(f.scope, context); await f.sessions.start(session);
    await f.sessions.run(session, context, (unit, transaction) => f.run(unit, transaction, 'INSERT INTO ' + f.target + ' VALUES(40)'));
    const controller = new AbortController(), resource = f.owner.resource; let armed = true, called = false;
    f.owner.resource = async function (cleanup = false) { const lease = await resource.call(this, cleanup); if (armed && !cleanup) { armed = false; controller.abort(); } return lease; };
    try {
        await f.sessions.run(session, f.context({signal: controller.signal}), async (unit, transaction) => {
            const before = f.writes;
            await assert.rejects(api.withMySQLUnit(f.owner, f.scope, transaction, async () => { called = true; }),
                (error: any) => error.code === 'OPERATION_CANCELLED' && error.context.phase === 'validate' && error.context.outcome === 'not-started');
            assert.equal(called, false); assert.equal(f.writes, before); assert.equal(unit.transactionState, 'active');
        });
    } finally { f.owner.resource = resource; }
    await f.sessions.run(session, f.context(), (unit, transaction) => api.withMySQLUnit(f.owner, f.scope, transaction,
        same => f.run(same, transaction, 'INSERT INTO ' + f.target + ' VALUES(41)')));
    await f.sessions.commit(session); assert.deepEqual(await f.values(), [40, 41]);
});

test('bare core cancellation before SAVEPOINT reports validation without rolling back the session', async t => {
    const f = await fixture(t), controller = new AbortController(), context = f.context({signal: controller.signal}), session = f.sessions.create(f.scope, context); await f.sessions.start(session);
    await f.sessions.run(session, context, async (unit, transaction) => {
        controller.abort(); const before = f.writes;
        await assert.rejects(api.withMySQLUnit(f.owner, f.scope, transaction, async () => {}),
            (error: any) => error.context.phase === 'validate' && error.context.outcome === 'not-started');
        assert.equal(f.writes, before); assert.equal(unit.transactionState, 'active');
    });
    await f.sessions.abort(session);
});

test('external return while the body awaits restores its journal and refuses later child work', async t => {
    const f = await fixture(t), context = f.context(); let release!: () => void, reached!: () => void;
    const waiting = new Promise<void>(resolve => { release = resolve; }), started = new Promise<void>(resolve => { reached = resolve; });
    let held!: SqlUnitOfWork, restored = false;
    const running = assert.rejects(api.withMySQLUnit(f.owner, f.scope, context, async unit => {
        held = unit; api.onMySQLOperationRollback(unit, () => { restored = true; });
        await f.run(unit, context, 'INSERT INTO ' + f.target + ' VALUES(45)'); reached(); await waiting;
        assert.throws(() => api.onMySQLOperationRollback(unit, () => {}), {code: 'INVALID_OPERATION'});
        return 'unreachable success';
    }), (error: any) => error.context.outcome === 'rolled-back');
    await started;
    try { await held.release(); assert.equal(restored, true); assert.deepEqual(await f.values(), []); }
    finally { release(); }
    await running;
});

test('an asynchronous journal is observed and quarantines instead of releasing reusable local state', async t => {
    const f = await fixture(t), context = f.context(); let resume!: () => void, finished = false;
    const waiting = new Promise<void>(resolve => { resume = resolve; });
    try {
        await assert.rejects(api.withMySQLUnit(f.owner, f.scope, context, async unit => {
            api.onMySQLOperationRollback(unit, async () => { await waiting; finished = true; throw new Error('Late restoration rejection'); });
            await f.run(unit, context, 'INSERT INTO ' + f.target + ' VALUES(46)'); throw api.createError('MAPPING_INVALID', 'Primary failure');
        }), (error: any) => error.context.outcome === 'rolled-back');
        assert.equal(finished, false); await assert.rejects(f.scope.acquire(f.context()), {code: 'CONNECTION_CLOSED'});
    } finally { resume(); await new Promise<void>(resolve => setImmediate(resolve)); }
    assert.equal(finished, true); assert.deepEqual(await f.values(), []);
});

test('nested recovery shares its first cleanup deadline and a later independent operation receives a new allowance', async t => {
    const f = await fixture(t), context = f.context(); let first!: SqlExecutionContext, nested!: SqlExecutionContext;
    await api.runMySQLOperation(f.owner, f.scope, await f.scope.acquire(context), context, async frame => {
        first = api.cleanupMySQLOperation(frame);
        try { await api.runMySQLOperation(f.owner, f.scope, frame.unit, context, async child => { nested = api.cleanupMySQLOperation(child); }); }
        finally { await frame.unit.release(); }
    });
    assert.equal(nested, first); assert.equal(first.signal, undefined);
    const next = f.context(); await api.runMySQLOperation(f.owner, f.scope, await f.scope.acquire(next), next, async frame => {
        try { const fresh = api.cleanupMySQLOperation(frame); assert.notEqual(fresh, first); assert.ok(fresh.deadlineMs! >= first.deadlineMs!); }
        finally { await frame.unit.release(); }
    });
});

test('real same-shape ABA is not-started only before business dispatch in the current logical operation', async t => {
    const f = await fixture(t), manager = new api.MySQLObjectWitnesses(f.owner, f.scope, {maxObjects: 8, maxDDLBytes: 65536});
    const table = f.target.split('`.`')[1].slice(0, -1); let witness!: Awaited<ReturnType<typeof manager.bind>>;
    const binding = f.context(); await api.withMySQLUnit(f.owner, f.scope, binding, async unit => {
        witness = await manager.bind(binding, unit, 'b02_fixture', table, () => {});
    });
    await f.oracle.query('DROP TABLE ' + f.target); await f.oracle.query('CREATE TABLE ' + f.target + '(value INT PRIMARY KEY) ENGINE=InnoDB');
    const standalone = f.context(); let oldError: any;
    await assert.rejects(api.withMySQLUnit(f.owner, f.scope, standalone, unit => manager.verify(witness, standalone, unit)), (error: any) => {
        oldError = error; return error.code === 'MAPPING_STALE' && error.context.phase === 'validate' && error.context.outcome === 'not-started';
    });
    const oldContext = oldError.context, oldSnapshot = {...oldError.context};
    const context = f.context(), session = f.sessions.create(f.scope, context); await f.sessions.start(session);
    await f.sessions.run(session, context, (unit, transaction) => f.run(unit, transaction, 'INSERT INTO ' + f.target + ' VALUES(60)'));
    await f.sessions.run(session, f.context(), async (unit, transaction) => {
        await assert.rejects(api.withMySQLUnit(f.owner, f.scope, transaction, same => manager.verify(witness, transaction, same)),
            (error: any) => error.code === 'MAPPING_STALE' && error.context.phase === 'validate' && error.context.outcome === 'not-started');
        assert.equal(unit.transactionState, 'active');
        await assert.rejects(api.withMySQLUnit(f.owner, f.scope, transaction, async same => {
            await f.run(same, transaction, 'INSERT INTO ' + f.target + ' VALUES(61)'); await manager.verify(witness, transaction, same);
        }), (error: any) => error.context.outcome === 'rolled-back');
    });
    await f.sessions.commit(session); assert.deepEqual(await f.values(), [60]);
    const next = f.context(); await assert.rejects(api.withMySQLUnit(f.owner, f.scope, next, async () => { throw oldError; }),
        (error: any) => error !== oldError && error.context.outcome === 'rolled-back' && error.context.phase === 'execute');
    assert.equal(oldError.context, oldContext); assert.deepEqual(oldError.context, oldSnapshot);
});

test('cleanup allowance exhaustion sends no recovery command and exposes isolation settlement without renewing the deadline', async t => {
    const f = await fixture(t), context = f.context(); let before = 0, expiredAt = 0; let returned: any;
    await assert.rejects(api.withMySQLUnit(f.owner, f.scope, context, async unit => {
        await f.run(unit, context, 'INSERT INTO ' + f.target + ' VALUES(62)');
        const tokenFrame = await api.runMySQLOperation(f.owner, f.scope, unit, context, async child => api.cleanupMySQLOperation(child));
        await new Promise(resolve => setTimeout(resolve, Math.max(1, tokenFrame.deadlineMs! - Date.now() + 15)));
        expiredAt = Date.now(); before = f.writes; throw api.createError('MAPPING_INVALID', 'Failure after cleanup budget expires');
    }), (error: any) => { returned = error; return error.context.outcome === 'unknown'; });
    assert.ok(Date.now() - expiredAt < 1000, 'No additional five-second owner wait'); assert.equal(f.writes, before);
    const find = (error: any): any => Object.getOwnPropertyDescriptor(error, 'status')?.get ? error : error instanceof AggregateError ? error.errors.map(find).find(Boolean) : undefined;
    const receipt = find(returned); assert.ok(receipt); assert.ok(Object.isFrozen(receipt));
    await f.owner.close('quarantine'); assert.equal(receipt.status, 'settled'); assert.equal(f.raw.connection.stream.destroyed, false);
    const deliveredContext = returned.context, deliveredSnapshot = {...returned.context};
    await f.owner.closeIsolatedNative(); assert.equal(returned.context, deliveredContext); assert.deepEqual(returned.context, deliveredSnapshot); assert.deepEqual(await f.values(), []);
});

test('expired cleanup retains a real owned-stream destroy failure in an observable receipt', async t => {
    const f = await fixture(t, true), context = f.context(), destroy = f.stream.destroy;
    const sentinel = new Error('Captured owned stream destroy failed'); let attempts = 0, reported: any;
    f.stream.destroy = function (...args: any[]) { if (++attempts === 1) throw sentinel; return destroy.apply(this, args); };
    try {
        await assert.rejects(api.withMySQLUnit(f.owner, f.scope, context, async unit => {
            await f.run(unit, context, 'INSERT INTO ' + f.target + ' VALUES(63)');
            const cleanup = api.currentMySQLCleanup(f.owner, context);
            await new Promise(resolve => setTimeout(resolve, Math.max(1, cleanup.deadlineMs! - Date.now() + 15)));
            throw api.createError('MAPPING_INVALID', 'Cleanup budget expired');
        }), (error: any) => { reported = error; return error.context.outcome === 'unknown'; });
        const receipts = (error: any): any[] => Object.getOwnPropertyDescriptor(error, 'status')?.get ? [error] : error instanceof AggregateError ? error.errors.flatMap(receipts) : [];
        const all = receipts(reported); assert.ok(all.length > 0); await new Promise<void>(resolve => setImmediate(resolve));
        assert.ok(all.some(receipt => receipt.status === 'failed' && receipt.cause === sentinel));
        const delivered = reported.context, deliveredSnapshot = {...reported.context};
        await f.owner.close('quarantine'); assert.equal(f.owner.state, 'Closed'); assert.equal(reported.context, delivered); assert.deepEqual(reported.context, deliveredSnapshot);
        assert.deepEqual(await f.values(), []);
    } finally { f.stream.destroy = destroy; }
});

test('external release without operation ALS cannot renew an already exhausted cleanup allowance', async t => {
    const f = await fixture(t), context = f.context(); let resume!: () => void, reached!: () => void;
    const waiting = new Promise<void>(resolve => { resume = resolve; }), ready = new Promise<void>(resolve => { reached = resolve; });
    let held!: SqlUnitOfWork, deadline = 0, restored = false;
    const running = assert.rejects(api.withMySQLUnit(f.owner, f.scope, context, async unit => {
        held = unit; api.onMySQLOperationRollback(unit, () => { restored = true; });
        await f.run(unit, context, 'INSERT INTO ' + f.target + ' VALUES(64)');
        await assert.rejects(api.withMySQLUnit(f.owner, f.scope, context, async () => { throw api.createError('MAPPING_INVALID', 'Start nested recovery'); }));
        deadline = api.currentMySQLCleanup(f.owner, context).deadlineMs!; reached(); await waiting;
    }), (error: any) => error.context.outcome === 'unknown');
    await ready;
    try {
        await new Promise(resolve => setTimeout(resolve, Math.max(1, deadline - Date.now() + 15)));
        const before = f.writes;
        await assert.rejects(held.release(), (error: any) => error.code === 'QUERY_TIMEOUT' && error.context.outcome === 'unknown');
        assert.equal(f.writes, before); assert.equal(restored, false); assert.equal(held.transactionState, 'unknown');
    } finally { resume(); }
    await running; await assert.rejects(f.scope.acquire(f.context()), {code: 'CONNECTION_CLOSED'});
    await f.owner.closeIsolatedNative(); assert.deepEqual(await f.values(), []);
});

test('native statement lock timeout rolls back only the operation and retains earlier transaction work', async t => {
    const f = await fixture(t); await f.seed(70); await f.oracle.beginTransaction(); await f.oracle.query('SELECT value FROM ' + f.target + ' WHERE value=70 FOR UPDATE');
    const context = f.context(), session = f.sessions.create(f.scope, context); await f.sessions.start(session);
    try {
        await f.sessions.run(session, context, async (unit, transaction) => {
            await unit.execute(transaction, api.metadataExecution(f.owner, transaction, async lease => { await lease.setSession('innodb_lock_wait_timeout', 1); }));
            await f.run(unit, transaction, 'INSERT INTO ' + f.target + ' VALUES(71)');
            await assert.rejects(api.withMySQLUnit(f.owner, f.scope, transaction, same => f.run(same, transaction, 'UPDATE ' + f.target + ' SET value=72 WHERE value=70')),
                (error: any) => error.code === 'WRITE_CONFLICT' && error.context.nativeCode === 1205 && error.context.outcome === 'rolled-back');
            assert.equal(unit.transactionState, 'active'); await f.run(unit, transaction, 'INSERT INTO ' + f.target + ' VALUES(73)');
        });
    } finally { await f.oracle.rollback(); }
    await f.sessions.commit(session); assert.deepEqual(await f.values(), [70, 71, 73]);
});

test('a genuine native deadlock cannot be swallowed by an enclosing operation and restores its journal', async t => {
    const f = await fixture(t), observer = await mysql.createConnection(input.endpoint); t.after(() => observer.end());
    await f.oracle.query('ALTER TABLE ' + f.target + ' ADD payload INT NOT NULL DEFAULT 0');
    await f.oracle.query('INSERT INTO ' + f.target + '(value) VALUES(1),(2),' + Array.from({length: 24}, (_, i) => '(' + (100 + i) + ')').join(','));
    await f.oracle.beginTransaction(); await f.oracle.query('UPDATE ' + f.target + ' SET payload=1 WHERE value>=100');
    await f.oracle.query('UPDATE ' + f.target + ' SET payload=1 WHERE value=2');
    const context = f.context({deadlineMs: Date.now() + 8000}); let restored = false, child: any;
    try {
        await assert.rejects(api.withMySQLUnit(f.owner, f.scope, context, async unit => {
            api.onMySQLOperationRollback(unit, () => { restored = true; });
            await f.run(unit, context, 'UPDATE ' + f.target + ' SET payload=2 WHERE value=1');
            const blocked = api.withMySQLUnit(f.owner, f.scope, context, same => f.run(same, context, 'UPDATE ' + f.target + ' SET payload=2 WHERE value=2'));
            const observed = blocked.catch(error => { child = error; });
            let waiting = false;
            for (let i = 0; i < 100; i++) {
                const [[row]] = await observer.query<any[]>('SELECT COUNT(*) AS n FROM performance_schema.data_lock_waits w JOIN performance_schema.threads t ON t.THREAD_ID=w.REQUESTING_THREAD_ID WHERE t.PROCESSLIST_ID=?', [f.lease.identity.connectionId]);
                if (Number(row.n) > 0) { waiting = true; break; } await new Promise(resolve => setTimeout(resolve, 10));
            }
            assert.equal(waiting, true, 'Observe actual requesting transaction before forming the cycle');
            await f.oracle.query('UPDATE ' + f.target + ' SET payload=1 WHERE value=1'); await observed;
            assert.equal(child.code, 'WRITE_CONFLICT'); assert.equal(child.context.nativeCode, 1213); assert.equal(child.context.outcome, 'rolled-back');
            assert.equal(unit.transactionState, 'idle'); return 'must not succeed';
        }), (error: any) => error.code === 'WRITE_CONFLICT' && error.context.nativeCode === 1213 && error.context.outcome === 'rolled-back');
        assert.equal(restored, true);
    } finally { await f.oracle.rollback(); }
    const [[row]] = await observer.query<any[]>('SELECT SUM(payload) AS n FROM ' + f.target); assert.equal(Number(row.n), 0);
});

test('a failed savepoint operation restores local facts and preserves earlier and later transaction writes', async t => {
    const f = await fixture(t), context = f.context(), session = f.sessions.create(f.scope, context); await f.sessions.start(session);
    await f.sessions.run(session, context, async (unit, transaction) => {
        await f.run(unit, transaction, 'INSERT INTO ' + f.target + ' VALUES(1)'); let restored = false;
        await assert.rejects(api.withMySQLUnit(f.owner, f.scope, transaction, async same => {
            api.onMySQLOperationRollback(same, () => { restored = true; });
            await f.run(same, transaction, 'INSERT INTO ' + f.target + ' VALUES(2)'); throw api.createError('MAPPING_INVALID', 'Injected operation validation failure');
        }), (error: any) => error.code === 'MAPPING_INVALID' && error.context.outcome === 'rolled-back');
        assert.equal(restored, true); assert.equal(unit.transactionState, 'active');
        await api.withMySQLUnit(f.owner, f.scope, transaction, same => f.run(same, transaction, 'INSERT INTO ' + f.target + ' VALUES(3)'));
    });
    await f.sessions.commit(session); assert.deepEqual(await f.values(), [1, 3]);
});

test('copied transaction text has no borrowed-unit authority and dispatches no SQL', async t => {
    const f = await fixture(t), context = f.context(), session = f.sessions.create(f.scope, context); await f.sessions.start(session);
    await f.sessions.run(session, context, async (_unit, transaction) => {
        const before = f.writes; let called = false;
        await assert.rejects(api.withMySQLUnit(f.owner, f.scope, {...transaction}, async () => { called = true; }), {code: 'TRANSACTION_SCOPE_MISMATCH'});
        assert.equal(called, false); assert.equal(f.writes, before);
    });
    await f.sessions.abort(session);
});

test('aborted business context still permits the independent bounded savepoint recovery', async t => {
    const f = await fixture(t), controller = new AbortController(), context = f.context({signal: controller.signal});
    const session = f.sessions.create(f.scope, context); await f.sessions.start(session);
    await f.sessions.run(session, context, async (unit, transaction) => {
        await assert.rejects(api.withMySQLUnit(f.owner, f.scope, transaction, async same => {
            await f.run(same, transaction, 'INSERT INTO ' + f.target + ' VALUES(4)'); controller.abort(); throw api.createError('OPERATION_CANCELLED', 'Business cancellation after write');
        }), (error: any) => error.code === 'OPERATION_CANCELLED' && error.context.outcome === 'rolled-back');
        assert.equal(unit.transactionState, 'active');
    });
    await f.sessions.abort(session); assert.deepEqual(await f.values(), []);
});

test('a confirmed commit stays committed when the later status acknowledgement is missing', async t => {
    const f = await fixture(t), context = f.context({deadlineMs: Date.now() + 500}), stream = f.stream, write = stream.write;
    let committed = false, held = false;
    stream.write = function (chunk: Buffer, ...args: any[]) {
        if (Buffer.isBuffer(chunk) && chunk[4] === 3) {
            const sql = chunk.subarray(chunk[5] === 0 && chunk[6] === 1 ? 7 : 5).toString();
            if (sql === 'COMMIT') committed = true; else if (sql === 'DO 0' && committed) { held = true; return true; }
        }
        return write.call(this, chunk, ...args);
    };
    try {
        await assert.rejects(api.withMySQLUnit(f.owner, f.scope, context, unit => f.run(unit, context, 'INSERT INTO ' + f.target + ' VALUES(5)')),
            (error: any) => error.code === 'QUERY_TIMEOUT' && error.context.phase === 'post' && error.context.outcome === 'committed');
        assert.equal(held, true); assert.deepEqual(await f.values(), [5]); await f.owner.closeIsolatedNative();
    } finally { stream.write = write; }
});

for (const acknowledgement of ['missing-rollback', 'confirmed-rollback'] as const) test('operation journal follows actual ' + acknowledgement + ' evidence and quarantines', async t => {
    const f = await fixture(t), context = f.context(), write = f.stream.write; let rolling = false, held = false, restored = false;
    f.stream.write = function (chunk: Buffer, ...args: any[]) {
        if (Buffer.isBuffer(chunk) && chunk[4] === 3) {
            const sql = chunk.subarray(chunk[5] === 0 && chunk[6] === 1 ? 7 : 5).toString();
            if (sql === 'ROLLBACK') {
                rolling = true; if (acknowledgement === 'missing-rollback') { held = true; return true; }
            } else if (sql === 'DO 0' && rolling && acknowledgement === 'confirmed-rollback') { held = true; return true; }
        }
        return write.call(this, chunk, ...args);
    };
    try {
        await assert.rejects(api.withMySQLUnit(f.owner, f.scope, context, async unit => {
            api.onMySQLOperationRollback(unit, () => { restored = true; });
            await f.run(unit, context, 'INSERT INTO ' + f.target + ' VALUES(65)'); throw api.createError('MAPPING_INVALID', 'Primary operation failure');
        }), (error: any) => error.code === 'MAPPING_INVALID' && error.context.outcome === (acknowledgement === 'confirmed-rollback' ? 'rolled-back' : 'unknown'));
        assert.equal(held, true); assert.equal(restored, acknowledgement === 'confirmed-rollback');
        await assert.rejects(f.scope.acquire(f.context()), {code: 'CONNECTION_CLOSED'});
        await f.owner.closeIsolatedNative(); assert.deepEqual(await f.values(), []);
    } finally { f.stream.write = write; }
});

test('all local restoration callbacks run once and a restoration fault retains the primary cause', async t => {
    const f = await fixture(t), context = f.context(), session = f.sessions.create(f.scope, context); await f.sessions.start(session);
    const calls: number[] = [], primary = api.createError('MAPPING_INVALID', 'Primary mapping failure'), restoration = api.createError('DATABASE_ERROR', 'Injected local restoration failure');
    await f.sessions.run(session, context, async (unit, transaction) => {
        await f.run(unit, transaction, 'INSERT INTO ' + f.target + ' VALUES(6)');
        await assert.rejects(api.withMySQLUnit(f.owner, f.scope, transaction, async same => {
            api.onMySQLOperationRollback(same, () => { calls.push(1); });
            api.onMySQLOperationRollback(same, () => { calls.push(2); throw restoration; });
            throw primary;
        }), (error: any) => {
            const contains = (value: any, expected: Error): boolean => value === expected || value instanceof AggregateError && value.errors.some(member => contains(member, expected)) || value?.cause instanceof Error && contains(value.cause, expected);
            return error.code === 'MAPPING_INVALID' && contains(error, primary) && contains(error, restoration) && error.context.outcome === 'rolled-back';
        });
        assert.deepEqual(calls, [2, 1]); assert.equal(unit.transactionState, 'idle');
    });
    await f.sessions.end(session); assert.deepEqual(await f.values(), []);
    await assert.rejects(f.scope.acquire(f.context()), {code: 'CONNECTION_CLOSED'});
});

test('a real read-only session keeps its business snapshot while a saved operation performs an InnoDB current read', async t => {
    const f = await fixture(t); await f.seed(8);
    const context = f.context({readOnly: true}), session = f.sessions.create(f.scope, context); await f.sessions.start(session);
    await f.sessions.run(session, context, async (unit, transaction) => {
        const read = async (locking: boolean) => {
            let values: number[] = [];
            await api.withMySQLUnit(f.owner, f.scope, api.deriveSqlReadContext(transaction), async same => {
                assert.equal(same, unit);
                const reading = api.deriveSqlReadContext(transaction);
                await same.execute(reading, api.metadataExecution(f.owner, reading, async held => {
                    values = (await held.query('SELECT value FROM ' + f.target + (locking ? ' FOR SHARE' : '')))[0].map((row: any) => row.value);
                    const [header] = await held.query('DO 0'); assert.ok(header.serverStatus & 8192);
                }));
            });
            return values;
        };
        assert.deepEqual(await read(false), [8]); await f.replace(9);
        assert.deepEqual(await read(true), [9]); assert.deepEqual(await read(false), [8]);
    });
    await f.sessions.abort(session); assert.deepEqual(await f.values(), [9]);
});

test('a native duplicate key restores the operation and preserves preceding and subsequent session writes', async t => {
    const f = await fixture(t); await f.seed(80);
    const context = f.context(), session = f.sessions.create(f.scope, context); await f.sessions.start(session);
    await f.sessions.run(session, context, async (unit, transaction) => {
        await f.run(unit, transaction, 'INSERT INTO ' + f.target + ' VALUES(81)'); let restored = false;
        await assert.rejects(api.withMySQLUnit(f.owner, f.scope, transaction, async same => {
            api.onMySQLOperationRollback(same, () => { restored = true; });
            await f.run(same, transaction, 'INSERT INTO ' + f.target + ' VALUES(80)');
        }), (error: any) => error.code === 'DUPLICATE_KEY' && error.context.nativeCode === 1062 && error.context.outcome === 'rolled-back');
        assert.equal(restored, true); assert.equal(unit.transactionState, 'active');
        await f.run(unit, transaction, 'INSERT INTO ' + f.target + ' VALUES(82)');
    });
    await f.sessions.commit(session); assert.deepEqual(await f.values(), [80, 81, 82]);
});

for (const mode of ['signal', 'deadline'] as const) test('a real pending session operation ' + mode + ' failure remains unknown and quarantines its journal', async t => {
    const f = await fixture(t), observer = await mysql.createConnection(input.endpoint); t.after(() => observer.end());
    await f.seed(90); await f.oracle.beginTransaction(); await f.oracle.query('SELECT value FROM ' + f.target + ' WHERE value=90 FOR UPDATE');
    const context = f.context(), session = f.sessions.create(f.scope, context); await f.sessions.start(session);
    await f.sessions.run(session, context, (unit, transaction) => f.run(unit, transaction, 'INSERT INTO ' + f.target + ' VALUES(91)'));
    const controller = new AbortController(); let restored = false, held!: SqlUnitOfWork;
    const pending = f.sessions.run(session, f.context(mode === 'signal' ? {signal: controller.signal} : {deadlineMs: Date.now() + 1500}),
        (unit, transaction) => { held = unit; return api.withMySQLUnit(f.owner, f.scope, transaction, async same => {
            api.onMySQLOperationRollback(same, () => { restored = true; });
            await f.run(same, transaction, 'UPDATE ' + f.target + ' SET value=92 WHERE value=90');
        }); });
    const rejected = assert.rejects(pending, (error: any) => error.code === (mode === 'signal' ? 'OPERATION_CANCELLED' : 'QUERY_TIMEOUT') && error.context.outcome === 'unknown');
    try {
        let waiting = false;
        for (let i = 0; i < 100; i++) {
            const [[row]] = await observer.query<any[]>('SELECT COUNT(*) AS n FROM performance_schema.data_lock_waits w JOIN performance_schema.threads t ON t.THREAD_ID=w.REQUESTING_THREAD_ID WHERE t.PROCESSLIST_ID=?', [f.lease.identity.connectionId]);
            if (Number(row.n) > 0) { waiting = true; break; } await new Promise(resolve => setTimeout(resolve, 10));
        }
        assert.equal(waiting, true); if (mode === 'signal') controller.abort(); await rejected;
        assert.equal(held.transactionState, 'unknown'); assert.equal(restored, false); assert.equal(f.owner.stopped, true);
        await f.owner.closeIsolatedNative(); await assert.rejects(f.sessions.end(session));
    } finally { controller.abort(); await f.oracle.rollback(); }
    assert.deepEqual(await f.values(), [90]);
});
