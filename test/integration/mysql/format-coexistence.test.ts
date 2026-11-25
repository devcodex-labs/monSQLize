import assert from 'node:assert/strict';
import {before, test, type TestContext} from 'node:test';
import {dirname, join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import mysql from 'mysql2/promise';
import mysqlDriver from 'mysql2';
import type {SqlExecutionContext} from '../../../src/core/runtime/sql-port';

type API = typeof import('../../../src/adapters/mysql/owner') & typeof import('../../../src/adapters/mysql/physical')
    & typeof import('../../../src/core/runtime/sql-source') & typeof import('../../../src/core/runtime/sql-port');
type Native = mysql.Connection & {connection: {stream: any}};
type Owner = ReturnType<API['MySQLResourceOwner']['owned']>;
const config = process.env.MONSQLIZE_TEST_MYSQL_CONFIG;
const mechanism = process.env.MONSQLIZE_TEST_MYSQL_MECHANISM;
assert.ok(config, 'A dedicated real MySQL fixture is required');
assert.ok(mechanism, 'Fresh paired MySQL mechanism assets are required');
const input = JSON.parse(config);
let first: API, second: API;
async function load(file: string): Promise<API> { return new Function('url', 'return import(url)')(pathToFileURL(file).href); }
async function warm(api: API) {
    const owner = api.MySQLResourceOwner.owned(input.endpoint);
    try { await owner.ready(); } finally { await owner.close(); }
}
before(async () => {
    first = await load(mechanism); await warm(first);
    const prototype = Object.getPrototypeOf((mysqlDriver as any).Connection.prototype);
    const commandHook = prototype.addCommand, packetHook = prototype.handlePacket;
    second = await load(join(dirname(mechanism), mechanism.endsWith('.mjs') ? 'mechanism.cjs' : 'mechanism.mjs')); await warm(second);
    assert.equal(prototype.addCommand, commandHook); assert.equal(prototype.handlePacket, packetHook);
    const oracle = await mysql.createConnection(input.endpoint);
    try {
        const [[row]] = await oracle.query<any[]>('SELECT @@server_uuid AS serverUUID,nonce FROM fixture_identity');
        assert.equal(row.serverUUID, input.serverUUID); assert.equal(row.nonce, input.nonce);
    } finally { await oracle.end(); }
});
async function rawFixture(t: TestContext) {
    const raw = await mysql.createConnection(input.endpoint) as Native;
    raw.on('error', () => {});
    const owned = new Set<Owner>();
    t.after(async () => {
        const failures: unknown[] = [];
        const attempt = async (action: () => Promise<unknown>) => { try { await action(); } catch (error) { failures.push(error); } };
        for (const owner of owned) {
            await attempt(() => owner.close('quarantine'));
            if (owner.state === 'Quarantined') await attempt(() => owner.closeIsolatedNative());
        }
        if (!raw.connection.stream.destroyed) await attempt(() => raw.end());
        if (failures.length) throw new AggregateError(failures, 'Mixed-format native cleanup failed');
    });
    await raw.reset();
    let writes = 0;
    const stream = raw.connection.stream, original = stream.write;
    stream.write = function (...args: any[]) { writes++; return original.apply(this, args); };
    t.after(() => { stream.write = original; });
    async function claim(api: API, ownership: 'owned' | 'borrowed' = 'borrowed') {
        const owner = api.MySQLResourceOwner.native(raw, ownership); owned.add(owner); await owner.ready(); return owner;
    }
    return {raw, claim, add(owner: Owner) { owned.add(owner); }, get writes() { return writes; }};
}
function attach(api: API, owner: Owner, lease: Awaited<ReturnType<Owner['resource']>>) {
    const runtimeId = randomUUID();
    const scope = api.attachMySQLSource(owner, {physicalSourceId: lease.identity.authority + ':' + lease.identity.connectionId,
        namespace: 'b02_fixture', proof: 'connection-local', generation: lease.identity.generation, codecVersion: '1'}, runtimeId);
    const context: SqlExecutionContext = {source: scope.source, runtimeId, leaseId: scope.leaseId, scopeGeneration: 1,
        policyFingerprint: 'mixed-format', projectionFingerprint: 'mixed-format', operationId: randomUUID()};
    return {scope, context};
}

test('interleaved owned connections survive either entry format loading first', async () => {
    const active: Owner[] = [];
    try {
        for (const api of [first, second, first, second]) { const owner = api.MySQLResourceOwner.owned(input.endpoint); active.push(owner); await owner.ready(); }
        const ids = await Promise.all(active.map(async owner => (await owner.resource()).identity.connectionId));
        assert.equal(new Set(ids).size, 4);
        for (const owner of active) assert.equal((await (await owner.resource()).query('SELECT 37 AS n'))[0][0].n, 37);
    } finally {
        const failures: unknown[] = [];
        for (const owner of active.reverse()) try { await owner.close(); } catch (error) { failures.push(error); }
        if (failures.length) throw new AggregateError(failures, 'Interleaved owned cleanup failed');
    }
});

test('a foreign format cannot claim, close or take responsibility for an active native handle', async t => {
    for (const [a, b] of [[first, second], [second, first]]) {
        const f = await rawFixture(t), owner = await f.claim(a), before = f.writes;
        const rejected = b.MySQLResourceOwner.native(f.raw, 'owned'); f.add(rejected);
        await assert.rejects(rejected.ready(), {code: 'CONNECTION_IN_USE'}); await rejected.close();
        assert.equal(f.writes, before); assert.equal(f.raw.connection.stream.destroyed, false);
        assert.equal((await (await owner.resource()).query('SELECT 41 AS n'))[0][0].n, 41);
        await owner.close(); assert.equal(owner.state, 'Returned');
        const next = await f.claim(b); await next.close();
    }
});

test('both formats preserve actual unsafe history and require a newly acknowledged reset', async t => {
    for (const [a, b] of [[first, second], [second, first]]) {
        const f = await rawFixture(t); await f.raw.query('DO 0'); const before = f.writes;
        const rejected = b.MySQLResourceOwner.native(f.raw); f.add(rejected);
        await assert.rejects(rejected.ready(), {code: 'CONNECTION_FAILED'}); await rejected.close();
        assert.equal(f.writes, before);
        await f.raw.reset(); const owner = await f.claim(a); await owner.close();
        const next = await f.claim(b); await next.close();
    }
});

test('returned admission and lease capabilities cannot mutate a new foreign claim', async t => {
    for (const [a, b] of [[first, second], [second, first]]) {
        const f = await rawFixture(t), admission = a.MySQLResourceOwner.nativeForSource(f.raw); f.add(admission.owner);
        await admission.owner.ready(); const old = await admission.owner.resource(); await admission.owner.close();
        const next = await f.claim(b), before = f.writes;
        assert.throws(() => admission.commit(), {code: 'CONNECTION_CLOSED'});
        await assert.rejects(old.query('SELECT 51 AS n'), {code: 'CONNECTION_IN_USE'});
        let invoked = false;
        await assert.rejects(old.controlled({} as SqlExecutionContext, async () => { invoked = true; }), {code: 'CONNECTION_IN_USE'});
        assert.throws(() => old.ownerClose(() => { invoked = true; }), {code: 'CONNECTION_IN_USE'});
        await assert.rejects(old.closeInterrupted(), {code: 'CONNECTION_IN_USE'});
        await old.release(); assert.equal(invoked, false); assert.equal(f.writes, before);
        assert.equal((await (await next.resource()).query('SELECT 53 AS n'))[0][0].n, 53); await next.close();
    }
});

test('core unit and sealed execution authority remain local to each format', async t => {
    for (const [a, b] of [[first, second], [second, first]]) {
        const f = await rawFixture(t), owner = await f.claim(a), lease = await owner.resource();
        const {scope, context} = attach(a, owner, lease); t.after(() => scope.close());
        const unit = await scope.acquire(context);
        try {
            await unit.begin(context); const plan = a.literalExecution(owner, context, 61), before = f.writes;
            assert.throws(() => b.executeSqlUnit(scope, unit, context, plan), {code: 'INVALID_OPERATION'});
            assert.equal(f.writes, before);
            assert.equal((await a.executeSqlUnit(scope, unit, context, plan)).rows[0][0], 61);
            await unit.rollback(context);
        } finally { await unit.release(); }
    }
});

test('the shared gate never repairs externally replaced native hooks', async t => {
    const f = await rawFixture(t), native = f.raw.connection as any, original = native.addCommand;
    native.addCommand = function (...args: any[]) { return original.apply(this, args); };
    try {
        const before = f.writes, rejected = second.MySQLResourceOwner.native(f.raw); f.add(rejected);
        await assert.rejects(rejected.ready(), {code: 'CONNECTION_FAILED'}); await rejected.close();
        assert.equal(f.writes, before);
    } finally { delete native.addCommand; }
    const owner = await f.claim(first); await owner.close();
});

test('current-format cancellation stays unusable and no older or foreign claim can close it', async t => {
    for (const [a, b] of [[first, second], [second, first]]) {
        const f = await rawFixture(t), previous = await f.claim(a), stale = await previous.resource(); await previous.close();
        const oracle = await mysql.createConnection(input.endpoint);
        const target = '`b02_fixture`.`mix_' + randomUUID().replaceAll('-', '') + '`';
        t.after(async () => {
            let failure: unknown;
            try { await oracle.query('DROP TABLE IF EXISTS ' + target); } catch (error) { failure = error; }
            try { await oracle.end(); } catch (error) { if (failure) throw new AggregateError([failure, error], 'Mixed-format oracle cleanup failed'); throw error; }
            if (failure) throw failure;
        });
        const blocker = await mysql.createConnection(input.endpoint);
        let blockerEnded = false;
        t.after(async () => { if (!blockerEnded) await blocker.end(); });
        await oracle.query('CREATE TABLE ' + target + '(value INT) ENGINE=InnoDB');
        const current = await f.claim(b), lease = await current.resource(), {scope, context} = attach(b, current, lease);
        t.after(() => scope.close());
        const controller = new AbortController(), execution = {...context, signal: controller.signal};
        const unit = await scope.acquire(context); await unit.begin(context);
        let locked = false;
        try {
            await blocker.query('LOCK TABLES ' + target + ' WRITE'); locked = true;
            const pending = unit.execute(execution, b.metadataExecution(current, execution, async held => { await held.query('INSERT INTO ' + target + ' VALUES(1)'); }));
            void pending.catch(() => {});
            const deadline = Date.now() + 5000;
            let waiting = false;
            do {
                const [rows] = await oracle.query<any[]>('SELECT l.LOCK_STATUS FROM performance_schema.metadata_locks l JOIN performance_schema.threads t ON t.THREAD_ID=l.OWNER_THREAD_ID WHERE t.PROCESSLIST_ID=? AND l.LOCK_STATUS=\'PENDING\'', [lease.identity.connectionId]);
                waiting = rows.length > 0; if (!waiting) await delay(10);
            } while (!waiting && Date.now() < deadline);
            assert.equal(waiting, true, 'The exact SDK connection must actually be waiting'); controller.abort();
            let failure: any;
            await assert.rejects(pending, error => { failure = error; return (error as any).code === 'OPERATION_CANCELLED'; });
            assert.equal(failure[b.unusableSqlConnection], true); assert.equal(failure[a.unusableSqlConnection], undefined);
            assert.equal(unit.transactionState, 'unknown'); assert.equal(current.state, 'Quarantined');
            const before = f.writes, rejected = a.MySQLResourceOwner.native(f.raw, 'owned'); f.add(rejected);
            await assert.rejects(rejected.ready(), {code: 'CONNECTION_IN_USE'}); await rejected.close();
            let invoked = false;
            assert.throws(() => stale.ownerClose(() => { invoked = true; }), {code: 'CONNECTION_IN_USE'});
            await assert.rejects(stale.closeInterrupted(), {code: 'CONNECTION_IN_USE'});
            assert.equal(invoked, false); assert.equal(f.writes, before); assert.equal(f.raw.connection.stream.destroyed, false);
            await current.closeIsolatedNative(); assert.equal(f.raw.connection.stream.destroyed, true);
        } finally {
            const failures: unknown[] = [];
            if (locked) try { await blocker.query('UNLOCK TABLES'); } catch (error) { failures.push(error); }
            try { await blocker.end(); blockerEnded = true; } catch (error) { failures.push(error); }
            try { await unit.release(); } catch (error) { failures.push(error); }
            if (failures.length) throw new AggregateError(failures, 'Mixed-format cancellation cleanup failed');
        }
        assert.equal((await oracle.query<any[]>('SELECT COUNT(*) n FROM ' + target))[0][0].n, 0);
    }
});
