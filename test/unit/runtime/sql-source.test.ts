import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { SqlSource, beforeSqlUnitReturn, bindSqlUnitCleanupContext, invalidateSqlUnit } from '../../../src/core/runtime/sql-source';
import { SqlSessionOwner } from '../../../src/core/runtime/sql-session';
import { SqlPublicTransactionFacade, SqlPublicTransactions } from '../../../src/core/runtime/sql-public-transactions';
import type { SourceBinding } from '../../../src/core/runtime/ports';
import type { SqlExecutionContext, SqlPhysicalOperations } from '../../../src/core/runtime/sql-port';
import {unusableSqlConnection} from '../../../src/core/runtime/sql-port';

function barrier() {
    let release!: () => void;
    const promise = new Promise<void>(resolve => { release = resolve; });
    return { promise, release };
}

function fixture(overrides: Partial<SqlPhysicalOperations> = {}) {
    const calls: string[] = [];
    const binding: SourceBinding = { physicalSourceId: 'actual-source', namespace: 'main', proof: 'verified', generation: 3, codecVersion: '1' };
    const operations: SqlPhysicalOperations = {
        async execute(_context, statement) { calls.push(statement.text); return { columns: [], rows: [], changes: 0n, lastInsertId: null }; },
        async begin() { calls.push('begin'); }, async commit() { calls.push('commit'); }, async rollback() { calls.push('rollback'); },
        async dispose(disposition) { calls.push(`dispose:${disposition}`); }, ...overrides,
    };
    const raw = Object.freeze({ independent: true });
    const source = new SqlSource(binding, 'runtime', operations, () => raw);
    const context: SqlExecutionContext = { source: binding, runtimeId: 'runtime', scopeGeneration: 7, leaseId: source.leaseId,
        policyFingerprint: 'policy', projectionFingerprint: 'projection', operationId: 'op' };
    return { source, calls, context, raw };
}

function publicTransactions(f: ReturnType<typeof fixture>, timeout = 0) {
    const sessions = new SqlSessionOwner();
    const transactions = new SqlPublicTransactions(sessions, {
        backend: 'mysql', normalize: () => ({ options: {}, settings: { timeout, enableRetry: false, maxRetries: 0, retryDelay: 0, retryBackoff: 1 } }),
        resolve: () => ({ source: f.source, context: f.context }),
        createTransaction: (source, context, duration, settled) => new SqlPublicTransactionFacade('mysql', sessions, source, context, duration, settled),
    });
    return { sessions, transactions };
}

test('unit return publishes confirmed commit only after actual physical settlement',async()=>{
    const entered=barrier(),settled=barrier(),f=fixture({async commit(){entered.release();await settled.promise;}}),unit=await f.source.acquire(f.context);await unit.begin(f.context);let evidence:string|undefined;beforeSqlUnitReturn(f.source,unit,fact=>{evidence=fact.commit;});const committing=unit.commit(f.context);await entered.promise;const returning=unit.release();assert.equal(evidence,undefined);settled.release();await committing;await returning;assert.equal(evidence,'confirmed');
});

for(const outcome of ['not-started','committed'] as const)test('commit return evidence preserves a delivered '+outcome+' failure',async()=>{
    const failure=Object.assign(new Error('native commit acknowledgement'),{context:{outcome}}),f=fixture({async commit(){throw failure;}}),unit=await f.source.acquire(f.context);await unit.begin(f.context);let evidence:string|undefined;beforeSqlUnitReturn(f.source,unit,fact=>{evidence=fact.commit;});await assert.rejects(unit.commit(f.context),error=>error===failure);await unit.release();assert.equal(evidence,outcome==='committed'?'confirmed':'unconfirmed');
});

test('rollback and an uncertain BEGIN never manufacture confirmed commit evidence',async()=>{
    for(const uncertain of [false,true]){const failure=Object.assign(new Error('uncertain begin'),{context:{outcome:'committed'}}),f=fixture(uncertain?{async begin(){throw failure;}}:{}),unit=await f.source.acquire(f.context);let evidence:string|undefined;beforeSqlUnitReturn(f.source,unit,fact=>{evidence=fact.commit;});if(uncertain)await assert.rejects(unit.begin(f.context),error=>error===failure);else{await unit.begin(f.context);await unit.rollback(f.context);}await unit.release();assert.equal(evidence,'unconfirmed');}
});

test('private return restoration runs after physical rollback and before the next unit', async () => {
    const f = fixture(), unit = await f.source.acquire(f.context), foreign = fixture(); let restored = false;
    await unit.begin(f.context);
    assert.throws(() => beforeSqlUnitReturn(f.source, {} as typeof unit, () => {}), {code: 'INVALID_OPERATION'});
    assert.throws(() => beforeSqlUnitReturn(foreign.source, unit, () => {}), {code: 'TRANSACTION_SCOPE_MISMATCH'});
    beforeSqlUnitReturn(f.source, unit, () => { assert.deepEqual(f.calls, ['begin', 'rollback']); restored = true; });
    const next = f.source.acquire(f.context).then(value => { assert.equal(restored, true); return value; });
    const releasing = unit.release();
    assert.throws(() => beforeSqlUnitReturn(f.source, unit, () => {}), {code: 'CONNECTION_CLOSED'});
    await releasing; await (await next).release(); await f.source.close(); await foreign.source.close();
});

test('failed return restoration preserves known rollback and rejects queued successors', async () => {
    const f = fixture(), unit = await f.source.acquire(f.context), primary = new Error('local restore failed'); const calls: number[] = [];
    await unit.begin(f.context);
    beforeSqlUnitReturn(f.source, unit, () => { calls.push(1); throw primary; });
    beforeSqlUnitReturn(f.source, unit, () => { calls.push(2); });
    const rejected = assert.rejects(f.source.acquire(f.context), {code: 'CONNECTION_CLOSED'});
    await assert.rejects(unit.release(), error => error === primary); await rejected;
    assert.equal(unit.transactionState, 'idle'); assert.deepEqual(calls, [1, 2]);
    await f.source.close(); assert.deepEqual(f.calls, ['begin', 'rollback', 'dispose:quarantine']);
});

test('asynchronous return restoration is refused and never admits a successor', async () => {
    const f = fixture(), unit = await f.source.acquire(f.context);
    beforeSqlUnitReturn(f.source, unit, async () => { throw new Error('asynchronous restore failed'); });
    await assert.rejects(unit.release(), {code: 'INVALID_OPERATION'});
    await assert.rejects(f.source.acquire(f.context), {code: 'CONNECTION_CLOSED'}); await f.source.close();
});

test('a rejected commit still uses physical rollback and the return hook before reuse', async () => {
    const primary = Object.assign(new Error('commit was not dispatched'), {context: {outcome: 'not-started'}});
    const f = fixture({async commit() { throw primary; }}), unit = await f.source.acquire(f.context); let restored = false;
    await unit.begin(f.context); beforeSqlUnitReturn(f.source, unit, () => { restored = true; });
    await assert.rejects(unit.commit(f.context), error => error === primary);
    await assert.rejects(unit.rollback(f.context), {code: 'INVALID_OPERATION'});
    const next = f.source.acquire(f.context).then(value => { assert.equal(restored, true); return value; });
    await unit.release(); await (await next).release(); await f.source.close();
    assert.deepEqual(f.calls, ['begin', 'rollback', 'dispose:clean']);
});

test('cleanup bindings authenticate the unit and an old disposer cannot remove a new binding of the same getter', async () => {
    const f = fixture(), foreign = fixture(), unit = await f.source.acquire(f.context); let calls = 0;
    const context = () => { calls++; return f.context; };
    assert.throws(() => bindSqlUnitCleanupContext(f.source, {} as typeof unit, context), {code: 'INVALID_OPERATION'});
    assert.throws(() => bindSqlUnitCleanupContext(foreign.source, unit, context), {code: 'TRANSACTION_SCOPE_MISMATCH'});
    const previous = bindSqlUnitCleanupContext(f.source, unit, context); previous();
    bindSqlUnitCleanupContext(f.source, unit, context); previous();
    await unit.begin(f.context); await unit.release(); assert.equal(calls, 1);
    await f.source.close(); await foreign.source.close();
});

test('a foreign cleanup context quarantines before physical rollback and grants no rollback evidence', async () => {
    const f = fixture(), foreign = fixture(), unit = await f.source.acquire(f.context); let evidence: unknown;
    bindSqlUnitCleanupContext(f.source, unit, () => foreign.context);
    beforeSqlUnitReturn(f.source, unit, fact => { evidence = fact.rollback; });
    await unit.begin(f.context); await assert.rejects(unit.release(), {code: 'TRANSACTION_SCOPE_MISMATCH'});
    assert.equal(evidence, 'unknown'); assert.equal(unit.transactionState, 'unknown');
    await assert.rejects(f.source.acquire(f.context), {code: 'CONNECTION_CLOSED'});
    await f.source.close(); await foreign.source.close(); assert.deepEqual(f.calls, ['begin', 'dispose:quarantine']);
});

for (const invalid of [null, undefined]) test('a bound ' + invalid + ' cleanup result cannot fall back to a renewed allowance', async () => {
    const f = fixture(), unit = await f.source.acquire(f.context); let evidence: unknown;
    bindSqlUnitCleanupContext(f.source, unit, () => invalid as unknown as SqlExecutionContext);
    beforeSqlUnitReturn(f.source, unit, fact => { evidence = fact.rollback; });
    await unit.begin(f.context); await assert.rejects(unit.release(), {code: 'TRANSACTION_SCOPE_MISMATCH'});
    assert.equal(evidence, 'unknown'); assert.equal(unit.transactionState, 'unknown');
    await f.source.close(); assert.deepEqual(f.calls, ['begin', 'dispose:quarantine']);
});

test('physical quarantine authenticates the exact source and unit and dispatches no recovery SQL', async () => {
    const a = fixture(), b = fixture(), unit = await a.source.acquire(a.context); await unit.begin(a.context);
    assert.throws(() => invalidateSqlUnit(a.source, {} as typeof unit), {code: 'INVALID_OPERATION'});
    assert.throws(() => invalidateSqlUnit(b.source, unit), {code: 'TRANSACTION_SCOPE_MISMATCH'});
    assert.equal(unit.transactionState, 'active');
    invalidateSqlUnit(a.source, unit); assert.equal(unit.transactionState, 'unknown');
    await assert.rejects(unit.execute(a.context, {text: 'must-not-run', bindings: []}), {code: 'CONNECTION_CLOSED'});
    await unit.release(); await a.source.close(); await b.source.close();
    assert.deepEqual(a.calls, ['begin', 'dispose:quarantine']);
});

for (const terminal of ['commit', 'rollback'] as const) test('quarantine preserves already confirmed idle after ' + terminal, async () => {
    const f = fixture(), unit = await f.source.acquire(f.context); await unit.begin(f.context); await unit[terminal](f.context);
    invalidateSqlUnit(f.source, unit); assert.equal(unit.transactionState, 'idle'); await unit.release();
    await assert.rejects(f.source.acquire(f.context), {code: 'CONNECTION_CLOSED'}); await f.source.close();
    assert.deepEqual(f.calls, ['begin', terminal, 'dispose:quarantine']);
});

test('SQL source close retains both cleanup failures and retries disposal while admission stays closed', async () => {
    const rollback = new Error('rollback failed'); const disposal = new Error('disposal failed');
    let disposals = 0;
    const { source, context, calls } = fixture({
        async rollback() { calls.push('rollback'); throw rollback; },
        async dispose(disposition) { calls.push(`dispose:${disposition}`); if (++disposals === 1) throw disposal; },
    });
    const unit = await source.acquire(context); await unit.begin(context);
    const closing = source.close(); assert.equal(source.close(), closing);
    await assert.rejects(closing, (error: unknown) => {
        assert.ok(error instanceof AggregateError); assert.deepEqual(error.errors, [rollback, disposal]); return true;
    });
    await assert.rejects(source.acquire(context), { code: 'CONNECTION_CLOSED' });
    await source.close(); assert.equal(disposals, 2);
    assert.deepEqual(calls, ['begin', 'rollback', 'dispose:quarantine', 'dispose:quarantine']);
});

test('confirmed rollback followed by a post failure retains idle and does not repeat rollback on release',async()=>{
    const primary=Object.assign(new Error('Post rollback observation failed'),{context:{backend:'sqlite',phase:'post',outcome:'rolled-back',operationId:'op'}});
    const {source,context,calls}=fixture({async rollback(){calls.push('rollback');throw primary;}});
    const unit=await source.acquire(context);await unit.begin(context);await assert.rejects(unit.rollback(context),error=>error===primary);
    assert.equal(unit.transactionState,'idle');await unit.release();assert.deepEqual(calls,['begin','rollback']);
    const next=await source.acquire(context);await next.release();await source.close();assert.deepEqual(calls,['begin','rollback','dispose:clean']);
});

test('unconfirmed rollback on an unusable connection becomes unknown and is never retried on release',async()=>{
    const primary=Object.assign(new Error('Rollback acknowledgement is unavailable'),{[unusableSqlConnection]:true,context:{backend:'sqlite',phase:'execute',outcome:'unknown',operationId:'op'}});
    const {source,context,calls}=fixture({async rollback(){calls.push('rollback');throw primary;}});
    const unit=await source.acquire(context);await unit.begin(context);await assert.rejects(unit.rollback(context),error=>error===primary);
    assert.equal(unit.transactionState,'unknown');await unit.release();await assert.rejects(source.acquire(context),{code:'CONNECTION_CLOSED'});
    await source.close();assert.deepEqual(calls,['begin','rollback','dispose:quarantine']);
});

for(const terminal of ['commit','rollback'] as const)test('confirmed '+terminal+' does not make an unusable physical connection reusable',async()=>{
    const primary=Object.assign(new Error('Confirmed settlement with failed connection'),{[unusableSqlConnection]:true,context:{backend:'sqlite',phase:'post',outcome:terminal==='commit'?'committed':'rolled-back',operationId:'op'}});
    const {source,context,calls}=fixture({[terminal]:async()=>{calls.push(terminal);throw primary;}});
    const unit=await source.acquire(context);await unit.begin(context);await assert.rejects(unit[terminal](context),error=>error===primary);
    assert.equal(unit.transactionState,'idle');await unit.release();await assert.rejects(source.acquire(context),{code:'CONNECTION_CLOSED'});
    await source.close();assert.deepEqual(calls,['begin',terminal,'dispose:quarantine']);
});

for(const trigger of ['execute','inspect'] as const)test(trigger+' known terminal error never permits queued or later work on an unusable autocommit unit',async()=>{
    const primary=Object.assign(new Error('Post statement connection failure'),{[unusableSqlConnection]:true,context:{backend:'sqlite',phase:'post',outcome:'rolled-back',operationId:'op'}});
    const {source,context,calls}=fixture({[trigger]:async(_context:SqlExecutionContext,_request:unknown)=>{calls.push(trigger);throw primary;}});
    const unit=await source.acquire(context),first=trigger==='execute'?unit.execute(context,{text:'first',bindings:[]}):unit.inspect(context,'first');
    const queuedExecute=unit.execute(context,{text:'queued',bindings:[]}),queuedInspect=unit.inspect(context,'queued');
    await assert.rejects(first,error=>error===primary);await assert.rejects(queuedExecute,{code:'CONNECTION_CLOSED'});await assert.rejects(queuedInspect,{code:'CONNECTION_CLOSED'});
    assert.equal(unit.transactionState,'idle');await assert.rejects(unit.execute(context,{text:'later',bindings:[]}),{code:'CONNECTION_CLOSED'});
    await assert.rejects(unit.inspect(context,'later'),{code:'CONNECTION_CLOSED'});await assert.rejects(unit.begin(context),{code:'CONNECTION_CLOSED'});
    await unit.release();await assert.rejects(source.acquire(context),{code:'CONNECTION_CLOSED'});await source.close();assert.deepEqual(calls,[trigger,'dispose:quarantine']);
});

test('SQL sources with equal physical identity reject contexts from another actual lease', async () => {
    const first = fixture(); const second = fixture();
    assert.notEqual(first.source.leaseId, second.source.leaseId);
    await assert.rejects(second.source.acquire(first.context), { code: 'TRANSACTION_SCOPE_MISMATCH' });
    const unit = await first.source.acquire(first.context); await unit.begin(first.context);
    await assert.rejects(unit.execute({ ...first.context, leaseId: second.source.leaseId }, { text: 'foreign lease', bindings: [] }), { code: 'TRANSACTION_SCOPE_MISMATCH' });
    assert.deepEqual(second.calls, []);
    await unit.rollback(first.context); await unit.release(); await first.source.close(); await second.source.close();
});

test('SQL source rechecks the lease of queued admission before returning a unit', async () => {
    const { source, context, calls } = fixture(); const active = await source.acquire(context);
    const queued = { ...context }; const waiting = source.acquire(queued);
    const rejected = assert.rejects(waiting, { code: 'TRANSACTION_SCOPE_MISMATCH' });
    queued.leaseId = 'retired-lease';
    await active.release(); await rejected; assert.deepEqual(calls, []); await source.close();
});

test('SQL unit binds runtime, physical source, scope generation and transaction before dispatch', async () => {
    const { source, calls, context } = fixture();
    const unit = await source.acquire(context);
    const transaction = { ...context, transactionId: 'A' };
    await unit.begin(transaction);
    for (const wrong of [{ ...transaction, transactionId: 'B' }, { ...transaction, scopeGeneration: 99 },
        { ...transaction, runtimeId: 'other' }, { ...transaction, source: { ...context.source, generation: 4 } }]) {
        await assert.rejects(unit.execute(wrong, { text: 'forbidden', bindings: [] }), { code: 'TRANSACTION_SCOPE_MISMATCH' });
        await assert.rejects(unit.commit(wrong), { code: 'TRANSACTION_SCOPE_MISMATCH' });
    }
    await unit.execute(transaction, { text: 'permitted', bindings: [] });
    await unit.rollback(transaction);
    await unit.release();
    await source.close();
    assert.deepEqual(calls, ['begin', 'permitted', 'rollback', 'dispose:clean']);
});

test('SQL commit closes admission immediately and waits for admitted execution', async () => {
    const reached = barrier(); const finish = barrier();
    const { source, context, calls } = fixture({ async execute() {
        calls.push('execute'); reached.release(); await finish.promise;
        return { columns: [], rows: [], changes: 0n, lastInsertId: null };
    } });
    const transaction = { ...context, transactionId: 'A' };
    const unit = await source.acquire(transaction);
    await unit.begin(transaction);
    const running = unit.execute(transaction, { text: 'write', bindings: [] });
    await reached.promise;
    const committed = unit.commit(transaction);
    assert.equal(unit.commit(transaction), committed);
    await assert.rejects(unit.execute(transaction, { text: 'late', bindings: [] }), { code: 'CONNECTION_CLOSED' });
    assert.deepEqual(calls, ['begin', 'execute']);
    finish.release(); await running; await committed;
    const released = unit.release(); assert.equal(unit.release(), released); await released;
    await source.close();
    assert.deepEqual(calls, ['begin', 'execute', 'commit', 'dispose:clean']);
});

test('SQL unknown BEGIN blocks later business execution and quarantines on release', async () => {
    const lost = new Error('lost BEGIN acknowledgement');
    const { source, context, calls } = fixture({ async begin() { calls.push('begin'); throw lost; } });
    const unit = await source.acquire(context);
    await assert.rejects(unit.begin(context), error => error === lost);
    await assert.rejects(unit.execute(context, { text: 'forbidden', bindings: [] }), { code: 'INVALID_OPERATION' });
    await unit.release();
    await assert.rejects(source.acquire(context), { code: 'CONNECTION_CLOSED' });
    await source.close();
    assert.deepEqual(calls, ['begin', 'dispose:quarantine']);
});

test('SQL unit with transaction identity requires confirmed BEGIN before any business dispatch', async () => {
    const { source, context, calls } = fixture();
    const transaction = { ...context, transactionId: 'A' };
    const unit = await source.acquire(transaction);
    await assert.rejects(unit.execute(transaction, { text: 'forbidden-autocommit', bindings: [] }), { code: 'INVALID_OPERATION' });
    assert.deepEqual(calls, []);
    await unit.begin(transaction);
    await unit.execute(transaction, { text: 'in-transaction', bindings: [] });
    await unit.rollback(transaction); await unit.release(); await source.close();
    assert.deepEqual(calls, ['begin', 'in-transaction', 'rollback', 'dispose:clean']);
});

test('SQL source dispatch rechecks expired queue entries when timer callbacks are delayed', async () => {
    const { source, context, calls } = fixture();
    const first = await source.acquire(context);
    const deadline = Date.now() + 20;
    const expired = assert.rejects(source.acquire({ ...context, deadlineMs: deadline }), { code: 'QUERY_TIMEOUT' });
    while (Date.now() <= deadline + 5) { /* Simulate a busy host event loop delaying timer delivery. */ }
    await first.release(); await expired;
    const successor = await source.acquire(context); await successor.release();
    await source.close();
    assert.deepEqual(calls, ['dispose:clean']);
});

test('SQL unit promptly cancels queued work and skips its physical dispatch', async () => {
    const reached = barrier(); const finish = barrier();
    const { source, context, calls } = fixture({ async execute(_context, statement) {
        calls.push(statement.text); reached.release(); await finish.promise;
        return { columns: [], rows: [], changes: 0n, lastInsertId: null };
    } });
    const unit = await source.acquire(context);
    const running = unit.execute(context, { text: 'first', bindings: [] }); await reached.promise;
    const controller = new globalThis.AbortController();
    controller.signal.addEventListener('abort', event => event.stopImmediatePropagation());
    const cancelled = assert.rejects(unit.execute({ ...context, signal: controller.signal }, { text: 'cancelled', bindings: [] }),
        { code: 'OPERATION_CANCELLED' });
    const expired = assert.rejects(unit.execute({ ...context, deadlineMs: Date.now() + 10 }, { text: 'expired', bindings: [] }),
        { code: 'QUERY_TIMEOUT' });
    controller.abort(); await cancelled; await expired;
    assert.deepEqual(calls, ['first']);
    finish.release(); await running; await unit.release(); await source.close();
    assert.deepEqual(calls, ['first', 'dispose:clean']);
});

test('SQL source close settles work and rolls back despite the original cancellation', async () => {
    const reached = barrier(); const finish = barrier();
    const controller = new globalThis.AbortController();
    const { source, context, calls, raw } = fixture({ async execute() {
        calls.push('execute'); reached.release(); await finish.promise;
        return { columns: [], rows: [], changes: 0n, lastInsertId: null };
    }, async rollback(cleanupContext) { calls.push(`rollback:${cleanupContext.signal?.aborted}`); } });
    assert.equal(source.raw(), raw);
    const transaction = { ...context, signal: controller.signal, transactionId: 'A' };
    const unit = await source.acquire(transaction); await unit.begin(transaction);
    const running = unit.execute(transaction, { text: 'write', bindings: [] }); await reached.promise;
    const waiting = assert.rejects(source.acquire(context), { code: 'CONNECTION_CLOSED' });
    controller.abort();
    const closing = source.close(); assert.equal(source.close(), closing);
    assert.throws(() => source.raw(), { code: 'INVALID_OPERATION' });
    await waiting;
    assert.deepEqual(calls, ['begin', 'execute']);
    finish.release(); await running; await closing;
    assert.deepEqual(calls, ['begin', 'execute', 'rollback:true', 'dispose:clean']);
});

test('a requested session commit expires while an admitted action is still settling', async () => {
    const f = fixture();
    const { sessions, transactions } = publicTransactions(f, 120);
    const entered = barrier();
    const settled = barrier();
    let work: Promise<void> | undefined;
    let transaction: SqlPublicTransactionFacade | undefined;
    const expired = assert.rejects(transactions.withTransaction(async tx => {
        transaction = tx;
        work = sessions.run(tx.session, f.context, async () => { entered.release(); await settled.promise; });
        await entered.promise;
    }), error => {
        const failure = error as { code: string; context?: { phase: string; outcome: string } };
        return !(error instanceof AggregateError) && failure.code === 'QUERY_TIMEOUT' && failure.context?.phase === 'commit'
            && failure.context.outcome === 'rolled-back';
    });
    await entered.promise;
    await delay(130);
    settled.release();
    await Promise.all([expired, work]);
    assert.equal(transaction?.outcome, 'aborted');
    await transaction?.abort();
    assert.equal(transactions.getStats().failedTransactions, 1);
    assert.deepEqual(f.calls, ['begin', 'rollback']);
    await f.source.close();
});

test('an actively started session treats a long timeout as an absolute deadline', async () => {
    const f = fixture();
    const sessions = new SqlSessionOwner();
    const transaction = new SqlPublicTransactionFacade('mysql', sessions, f.source, f.context, 2147483648, () => {});
    await transaction.start();
    await delay(25);
    assert.equal(transaction.outcome, 'active');
    await transaction.commit();
    assert.deepEqual(f.calls, ['begin', 'commit']);
    await f.source.close();
});

test('once dispatched a session commit is governed by terminal settlement', async () => {
    const entered = barrier();
    const settled = barrier();
    const f = fixture({ async commit(context) {
        assert.equal(context.deadlineMs, undefined);
        assert.ok(context.commitDeadlineMs! > Date.now());
        entered.release();
        await settled.promise;
    } });
    const sessions = new SqlSessionOwner();
    const outcomes: string[] = [];
    const transaction = new SqlPublicTransactionFacade('mysql', sessions, f.source, f.context, 120, tx => outcomes.push(tx.outcome));
    await transaction.start();
    const commitment = transaction.commit();
    await entered.promise;
    await delay(130);
    assert.throws(() => transaction.assertAcceptingWrites(), { code: 'INVALID_OPERATION' });
    await assert.rejects(transaction.abort(), { code: 'INVALID_OPERATION' });
    assert.deepEqual(outcomes, []);
    settled.release();
    await commitment;
    assert.equal(transaction.outcome, 'committed');
    assert.deepEqual(outcomes, ['committed']);
    await f.source.close();
});

test('public transaction close can finish pending source disposal after a rejected end', async () => {
    const primary = Object.assign(new Error('rollback settlement was lost'), { [unusableSqlConnection]: true, context: { outcome: 'unknown' } });
    const disposal = new Error('source cleanup was interrupted');
    let releases = 0;
    const f = fixture({ async rollback() { throw primary; }, async dispose(disposition) {
        assert.equal(disposition, 'quarantine');
        if (++releases === 1) throw disposal;
    } });
    const { transactions } = publicTransactions(f);
    const tx = await transactions.startSession();
    await tx.start();
    await assert.rejects(tx.end(), error => error === primary);
    assert.equal(tx.outcome, 'unknown');
    assert.equal(transactions.getStats().activeTransactions, 0);
    await assert.rejects(transactions.closeBeforeSources(() => f.source.close()), AggregateError);
    await transactions.closeBeforeSources(() => f.source.close());
    assert.equal(releases, 2);
    await assert.rejects(tx.end(), error => error === primary);
});

test('cleanup aggregation keeps the callback value when its proxy has been revoked', async () => {
    const rollback = Object.assign(new Error('rollback settlement was lost'), { [unusableSqlConnection]: true, context: { outcome: 'unknown' } });
    const f = fixture({ async rollback() { throw rollback; } });
    const { transactions } = publicTransactions(f);
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    await transactions.withTransaction(() => Promise.reject(revoked.proxy)).then(
        () => assert.fail('Expected the callback and cleanup failure'), error => {
            assert.ok(error instanceof AggregateError);
            assert.equal(Object.getOwnPropertyDescriptor(error, 'cause')?.value === revoked.proxy, true);
            assert.equal(error.errors[0] === revoked.proxy, true);
            assert.equal(error.errors[1], rollback);
        });
    await transactions.closeBeforeSources(() => f.source.close());
});
