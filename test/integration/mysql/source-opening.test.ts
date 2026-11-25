import assert from 'node:assert/strict';
import {before, test, type TestContext} from 'node:test';
import {pathToFileURL} from 'node:url';
import mysql from 'mysql2/promise';
import mysqlDriver from 'mysql2';
import {randomUUID} from 'node:crypto';
import events from 'node:events';
import {syncBuiltinESMExports} from 'node:module';

type API = typeof import('../../../src/adapters/mysql/owner') & typeof import('../../../src/adapters/mysql/gate-lazy');
type Owner = ReturnType<API['MySQLResourceOwner']['owned']>;
const configured = process.env.MONSQLIZE_TEST_MYSQL_CONFIG, mechanism = process.env.MONSQLIZE_TEST_MYSQL_MECHANISM;
assert.ok(configured, 'A dedicated real MySQL fixture is required'); assert.ok(mechanism, 'A fresh source-opening mechanism is required');
const input = JSON.parse(configured); let api: API;
before(async () => {
    api = await new Function('url', 'return import(url)')(pathToFileURL(mechanism).href);
    const warm = api.MySQLResourceOwner.owned(input.endpoint); try { await warm.ready(); } finally { await warm.close(); }
});
async function reached(pending: Promise<void>): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try { await Promise.race([pending, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(Error('The selected real opening packet was not observed')), 2000); })]); }
    finally { if (timer) clearTimeout(timer); }
}
async function fixture(t: TestContext) {
    const oracle = await mysql.createConnection(input.endpoint); let raw: any, owner: Owner | undefined, held: any[] | undefined, captured = false;
    let stream: any, original: (...args: any[]) => any, reached!: () => void, writes = 0;
    const started = new Promise<void>(resolve => { reached = resolve; });
    t.after(async () => {
        const errors: unknown[] = [], attempt = async (run: () => Promise<unknown>) => { try { await run(); } catch (error) { errors.push(error); } };
        if (owner) { await attempt(() => owner!.close('quarantine')); if (owner.state === 'Quarantined') await attempt(() => owner!.closeIsolatedNative()); }
        if (stream && original) stream.write = original;
        if (raw && !raw.connection.stream.destroyed) await attempt(() => raw.end()); await attempt(() => oracle.end());
        if (errors.length) throw new AggregateError(errors, 'MySQL source-opening fixture cleanup failed');
    });
    const [[identity]] = await oracle.query<any[]>('SELECT @@server_uuid AS serverUUID,nonce FROM fixture_identity');
    assert.equal(identity.serverUUID, input.serverUUID); assert.equal(identity.nonce, input.nonce);
    raw = await mysql.createConnection(input.endpoint); await raw.reset(); stream = raw.connection.stream; original = stream.write;
    const hold = (stage: 'first' | 'last-charset' | 'last-resources' = 'first') => { stream.write = function (chunk: Buffer, ...args: any[]) {
        writes++;
        if (!captured && Buffer.isBuffer(chunk) && chunk[4] === 3) {
            const sql = chunk.subarray(chunk[5] === 0 && chunk[6] === 1 ? 7 : 5).toString();
            const selected = stage === 'first' ? sql === 'DO 0' : stage === 'last-charset' ? sql.includes('FROM information_schema.COLLATIONS') : sql.includes('user_variables_by_thread');
            if (selected) { captured = true; held = [Buffer.from(chunk), ...args]; reached(); return true; }
        }
        return original.call(this, chunk, ...args);
    }; };
    return {raw, stream, started, hold, get writes() { return writes; }, setOwner(value: Owner) { owner = value; },
        release() { assert.ok(held); const packet = held; held = undefined; original.apply(stream, packet); }};
}

for (const mode of ['cancelled', 'expired'] as const) test('initial ' + mode + ' native admission sends zero SQL and preserves the caller handle', async t => {
    const f = await fixture(t), controller = new AbortController(); if (mode === 'cancelled') controller.abort();
    f.hold();
    const admission = api.MySQLResourceOwner.nativeForSource(f.raw, 'owned', {operationId: randomUUID(), signal: controller.signal,
        ...(mode === 'expired' ? {deadlineMs: Date.now() - 1} : {})}); f.setOwner(admission.owner);
    await assert.rejects(admission.owner.ready(), (error: any) => error.code === (mode === 'cancelled' ? 'OPERATION_CANCELLED' : 'QUERY_TIMEOUT') && error.context.phase === 'validate' && error.context.outcome === 'not-started');
    assert.equal(f.writes, 0); await admission.owner.close(); assert.equal(f.stream.destroyed, false);
    assert.equal((await f.raw.query('SELECT 1 AS value'))[0][0].value, 1);
});

async function withoutNativeAbortSubscription(action:()=>Promise<void>):Promise<void>{
    const module=events as unknown as {addAbortListener:unknown},original=module.addAbortListener;
    try{module.addAbortListener=undefined;syncBuiltinESMExports();await action();}
    finally{module.addAbortListener=original;syncBuiltinESMExports();}
}

test('an already cancelled injected source dispatches zero SQL on the cancellation polling compatibility path',async t=>{
    const f=await fixture(t),controller=new AbortController();controller.abort();f.hold();
    await withoutNativeAbortSubscription(async()=>{
        const admission=api.MySQLResourceOwner.nativeForSource(f.raw,'owned',{operationId:randomUUID(),signal:controller.signal});f.setOwner(admission.owner);
        await assert.rejects(admission.owner.ready(),(error:any)=>error.code==='OPERATION_CANCELLED'&&error.context.phase==='validate'&&error.context.outcome==='not-started');
        assert.equal(f.writes,0);await admission.owner.close();assert.equal(f.stream.destroyed,false);
    });
    assert.equal((await f.raw.query('SELECT 1 AS value'))[0][0].value,1);
});

test('an already cancelled clean return dispatches zero SQL on the cancellation polling compatibility path',async t=>{
    const f=await fixture(t),admission=api.MySQLResourceOwner.nativeForSource(f.raw),controller=new AbortController();f.setOwner(admission.owner);await admission.owner.ready();controller.abort();f.hold();
    await withoutNativeAbortSubscription(async()=>{
        await assert.rejects(admission.owner.close('clean',{operationId:randomUUID(),signal:controller.signal}),(error:any)=>error.code==='OPERATION_CANCELLED'&&error.context.phase==='validate'&&error.context.outcome==='not-started');
        assert.equal(f.writes,0);assert.equal(f.stream.destroyed,false);assert.equal(admission.owner.state,'Quarantined');await admission.owner.closeIsolatedNative();
    });
    assert.equal(admission.owner.state,'Closed');
});

for (const ownership of ['borrowed', 'owned'] as const) test('pending ' + ownership + ' admission deadline isolates without accepting caller responsibility', async t => {
    const f = await fixture(t); f.hold(); const started = Date.now();
    const admission = api.MySQLResourceOwner.nativeForSource(f.raw, ownership, {operationId: randomUUID(), deadlineMs: Date.now() + 150}); f.setOwner(admission.owner);
    await assert.rejects(admission.owner.ready(), (error: any) => error.code === 'QUERY_TIMEOUT' && error.context.outcome === 'unknown');
    assert.ok(Date.now() - started < 1000); assert.equal(f.writes, 1); assert.equal(f.stream.destroyed, false);
    await admission.owner.close(); assert.equal(admission.owner.state, 'Quarantined'); assert.equal(f.stream.destroyed, false);
    assert.throws(() => admission.commit(), {code: 'CONNECTION_CLOSED'});
    await assert.rejects(f.raw.query('SELECT 1'), {code: 'CONNECTION_IN_USE'});
    await admission.owner.closeIsolatedNative(); assert.equal(admission.owner.state, 'Closed'); assert.equal(f.stream.destroyed, true);
});

test('closing an Opening borrowed source promptly settles ready and close without waiting for the withheld packet', async t => {
    const f = await fixture(t); f.hold(); const admission = api.MySQLResourceOwner.nativeForSource(f.raw); f.setOwner(admission.owner);
    const rejected = assert.rejects(admission.owner.ready(), (error: any) => error.code === 'OPERATION_CANCELLED' && error.context.outcome === 'unknown');
    await reached(f.started); const started = Date.now(); await admission.owner.close(); await rejected;
    assert.ok(Date.now() - started < 1000); assert.equal(admission.owner.state, 'Quarantined'); assert.equal(f.stream.destroyed, false);
    await admission.owner.closeIsolatedNative();
});

test('a genuine late admission reply cannot dispatch a later probe or change the delivered timeout', async t => {
    const f = await fixture(t); f.hold(); const admission = api.MySQLResourceOwner.nativeForSource(f.raw, 'borrowed', {operationId: randomUUID(), deadlineMs: Date.now() + 150});
    f.setOwner(admission.owner); let delivered: any;
    await assert.rejects(admission.owner.ready(), (error: any) => { delivered = error; return error.code === 'QUERY_TIMEOUT'; });
    const context = delivered.context, snapshot = {...context}; f.release();
    await new Promise(resolve => setTimeout(resolve, 75)); assert.equal(f.writes, 1);
    assert.equal(delivered.context, context); assert.deepEqual(delivered.context, snapshot);
    assert.throws(() => admission.commit(), {code: 'CONNECTION_CLOSED'}); await admission.owner.closeIsolatedNative();
});

test('the last genuine charset reply cannot revive a timed-out Handoff into an unreachable Lease', async t => {
    const f = await fixture(t); f.hold('last-charset');
    const admission = api.MySQLResourceOwner.nativeForSource(f.raw, 'owned', {operationId: randomUUID(), deadlineMs: Date.now() + 500}); f.setOwner(admission.owner);
    let delivered: any; await assert.rejects(admission.owner.ready(), (error: any) => { delivered = error; return error.code === 'QUERY_TIMEOUT'; });
    await reached(f.started); const writes = f.writes, context = {...delivered.context}; f.release();
    await new Promise(resolve => setTimeout(resolve, 75)); assert.equal(f.writes, writes); assert.equal(api.diagnostics(f.raw)?.phase, 'Quarantined');
    assert.deepEqual(delivered.context, context); assert.throws(() => admission.commit(), {code: 'CONNECTION_CLOSED'});
    await admission.owner.close(); assert.equal(admission.owner.state, 'Quarantined');
    await admission.owner.closeIsolatedNative(); assert.equal(admission.owner.state, 'Closed'); assert.equal(f.stream.destroyed, true);
});

test('a real clean admission refusal and host observer restoration fault retain both causes and a reachable owner close', async t => {
    const f = await fixture(t), sentinel = new Error('Host close observer removal failed'); let target: Function | undefined, failed = false, closeAdds = 0;
    await f.raw.query('SET NAMES latin1');
    const added = (event: string, listener: Function) => { if (event === 'close' && ++closeAdds === 2) target = listener; };
    const removed = (event: string, listener: Function) => { if (event === 'close' && listener === target && !failed) { failed = true; throw sentinel; } };
    f.stream.on('newListener', added); f.stream.on('removeListener', removed);
    const admission = api.MySQLResourceOwner.nativeForSource(f.raw, 'owned'); f.setOwner(admission.owner);
    try {
        await assert.rejects(admission.owner.ready(), (error: any) => {
            const includes = (value: any, expected: unknown): boolean => value === expected || value instanceof AggregateError && value.errors.some(member => includes(member, expected)) || value?.cause instanceof Error && includes(value.cause, expected);
            return error.code === 'CONNECTION_FAILED' && error.cause?.code === 'CONNECTION_FAILED'
                && error.cause.message === 'Actual driver packet and value encodings disagree' && includes(error, sentinel);
        });
        assert.equal(failed, true); assert.equal(api.diagnostics(f.raw)?.phase, 'Quarantined'); assert.equal(f.stream.destroyed, false);
        await admission.owner.close(); assert.equal(admission.owner.state, 'Quarantined'); assert.throws(() => admission.commit(), {code: 'CONNECTION_CLOSED'});
        await admission.owner.closeIsolatedNative(); assert.equal(admission.owner.state, 'Closed'); assert.equal(f.stream.destroyed, true);
    } finally { f.stream.removeListener('newListener', added); f.stream.removeListener('removeListener', removed); }
});

test('a borrowed ready lease retains close recovery when its clean-return observer removal fails', async t => {
    const f = await fixture(t), sentinel = new Error('Host clean-return observer removal failed'); let target: Function | undefined, failed = false, closeAdds = 0;
    const added = (event: string, listener: Function) => { if (event === 'close' && ++closeAdds === 2) target = listener; };
    const removed = (event: string, listener: Function) => { if (event === 'close' && listener === target && !failed) { failed = true; throw sentinel; } };
    f.stream.on('newListener', added); f.stream.on('removeListener', removed);
    const admission = api.MySQLResourceOwner.nativeForSource(f.raw); f.setOwner(admission.owner);
    try {
        await admission.owner.ready();
        await assert.rejects(admission.owner.close(), (error: any) => error === sentinel || error?.cause === sentinel);
        assert.equal(failed, true); assert.equal(api.diagnostics(f.raw)?.phase, 'Quarantined'); assert.equal(f.stream.destroyed, false);
        await admission.owner.closeIsolatedNative(); assert.equal(admission.owner.state, 'Closed'); assert.equal(f.stream.destroyed, true);
        assert.equal(api.diagnostics(f.raw)?.phase, 'Host');
    } finally { f.stream.removeListener('newListener', added); f.stream.removeListener('removeListener', removed); }
});

test('batch ownership preflight rejects native accessors without invoking them or transferring any resource', async t => {
    const a = await fixture(t), b = await fixture(t), first = api.MySQLResourceOwner.nativeForSource(a.raw, 'owned'), second = api.MySQLResourceOwner.nativeForSource(b.raw, 'owned');
    a.setOwner(first.owner); b.setOwner(second.owner); await Promise.all([first.owner.ready(), second.owner.ready()]);
    const native = b.raw.connection, descriptor = Object.getOwnPropertyDescriptor(native, '_fatalError'); assert.ok(descriptor);
    let reads = 0;
    Object.defineProperty(native, '_fatalError', {configurable: true, get() { reads++; a.stream.destroy(); return null; }});
    try {
        assert.throws(() => api.commitMySQLSourceAdmissions([first, second]), {code: 'CONNECTION_FAILED'}); assert.equal(reads, 0);
        assert.equal(a.stream.destroyed, false);
        assert.equal((await first.owner.resource()).ownership, 'borrowed'); assert.equal((await second.owner.resource()).ownership, 'borrowed');
    } finally { Object.defineProperty(native, '_fatalError', descriptor); }
});

test('ownership preflight reads neither replaceable queue methods nor public stream destruction getters', async t => {
    const f = await fixture(t), queue = f.raw.connection._commands, size = Object.getOwnPropertyDescriptor(queue, 'size'); let calls = 0;
    const admission = api.MySQLResourceOwner.nativeForSource(f.raw, 'owned'); f.setOwner(admission.owner); await admission.owner.ready();
    const destroyed = Object.getOwnPropertyDescriptor(f.stream, 'destroyed');
    Object.defineProperty(queue, 'size', {configurable: true, get() { calls++; throw Error('Queue getter ran during ownership'); }});
    Object.defineProperty(f.stream, 'destroyed', {configurable: true, get() { calls++; throw Error('Transport getter ran during ownership'); }});
    try {
        assert.throws(()=>api.commitMySQLSourceAdmissions([admission]),{code:'CONNECTION_FAILED'});assert.equal(calls,0);assert.equal((await admission.owner.resource()).ownership,'borrowed');
        if(size)Object.defineProperty(queue,'size',size);else delete queue.size;
        api.commitMySQLSourceAdmissions([admission]);assert.equal(calls,0);assert.equal((await admission.owner.resource()).ownership,'owned');
    }
    finally { if(size)Object.defineProperty(queue,'size',size);else delete queue.size;if(destroyed)Object.defineProperty(f.stream,'destroyed',destroyed);else delete f.stream.destroyed; }
});

test('cancellation from the real observer-removal callback keeps guards and owner recovery reachable', async t => {
    const f = await fixture(t), controller = new AbortController(); let target: Function | undefined, aborted = false, closeAdds = 0;
    const added = (event: string, listener: Function) => { if(event==='close'&&++closeAdds===2)target=listener; };
    const removed = (event: string, listener: Function) => { if(event==='close'&&listener===target&&!aborted){aborted=true;controller.abort();} };
    f.stream.on('newListener',added);f.stream.on('removeListener',removed);
    const admission=api.MySQLResourceOwner.nativeForSource(f.raw);f.setOwner(admission.owner);
    try{
        await admission.owner.ready();
        await assert.rejects(admission.owner.close('clean',{operationId:randomUUID(),signal:controller.signal,deadlineMs:Date.now()+1000}),{code:'OPERATION_CANCELLED'});
        assert.equal(aborted,true);assert.equal(api.diagnostics(f.raw)?.phase,'Quarantined');assert.equal(f.stream.destroyed,false);
        await assert.rejects(f.raw.query('SELECT 1'),{code:'CONNECTION_IN_USE'});await admission.owner.closeIsolatedNative();assert.equal(admission.owner.state,'Closed');
    }finally{f.stream.removeListener('newListener',added);f.stream.removeListener('removeListener',removed);}
});

test('forced termination never invokes a caller replacement of native close with admission privilege', async t => {
    const f=await fixture(t);f.hold();const admission=api.MySQLResourceOwner.nativeForSource(f.raw,'borrowed',{operationId:randomUUID(),deadlineMs:Date.now()+150});f.setOwner(admission.owner);
    await assert.rejects(admission.owner.ready(),{code:'QUERY_TIMEOUT'});await admission.owner.close();
    const native=f.raw.connection,descriptor=Object.getOwnPropertyDescriptor(native,'close');let calls=0;
    Object.defineProperty(native,'close',{configurable:true,value(){calls++;native.query('SELECT 787');}});
    const writes=f.writes;
    try{await admission.owner.closeIsolatedNative();assert.equal(calls,0);assert.equal(f.writes,writes);assert.equal(f.stream.destroyed,true);assert.equal(admission.owner.state,'Closed');}
    finally{if(descriptor)Object.defineProperty(native,'close',descriptor);else delete native.close;}
});

for (const requested of ['borrowed', 'owned'] as const) test('a finite ' + requested + ' clean-return allowance bounds an actual withheld cleanup reply', async t => {
    const f = await fixture(t), admission = api.MySQLResourceOwner.nativeForSource(f.raw, requested); f.setOwner(admission.owner);
    await admission.owner.ready(); api.commitMySQLSourceAdmissions([admission]); f.hold(); const start = Date.now();
    await assert.rejects(admission.owner.close('clean', {operationId: randomUUID(), deadlineMs: Date.now() + 150}), (error: any) => error.code === 'QUERY_TIMEOUT' && error.context.outcome === 'unknown');
    assert.ok(Date.now() - start < 1000); await reached(f.started);
    if (requested === 'borrowed') {
        assert.equal(f.stream.destroyed, false); assert.equal(admission.owner.state, 'Quarantined');
        const writes = f.writes; f.release(); await new Promise(resolve => setTimeout(resolve, 75));
        assert.equal(f.writes, writes); assert.equal(api.diagnostics(f.raw)?.phase, 'Quarantined'); await admission.owner.closeIsolatedNative();
    } else await admission.owner.close('quarantine');
    assert.equal(f.stream.destroyed, true); assert.equal(admission.owner.state, 'Closed');
});

for (const requested of ['borrowed', 'owned'] as const) test('quarantine upgrades a pending ' + requested + ' clean return without waiting for its native tail', async t => {
    const f = await fixture(t), admission = api.MySQLResourceOwner.nativeForSource(f.raw, requested); f.setOwner(admission.owner);
    await admission.owner.ready(); api.commitMySQLSourceAdmissions([admission]); f.hold();
    const clean = assert.rejects(admission.owner.close(), {code: 'OPERATION_CANCELLED'}); await reached(f.started);
    const start = Date.now(); await admission.owner.close('quarantine'); await clean; assert.ok(Date.now() - start < 1000);
    if (requested === 'borrowed') {
        assert.equal(admission.owner.state, 'Quarantined'); assert.equal(f.stream.destroyed, false);
        const writes = f.writes; f.release(); await new Promise(resolve => setTimeout(resolve, 75));
        assert.equal(f.writes, writes); assert.equal(api.diagnostics(f.raw)?.phase, 'Quarantined'); await admission.owner.closeIsolatedNative();
    }
    assert.equal(f.stream.destroyed, true); assert.equal(admission.owner.state, 'Closed');
});

test('a late final cleanup probe cannot restore a quarantined borrowed resource to Host', async t => {
    const f = await fixture(t), admission = api.MySQLResourceOwner.nativeForSource(f.raw); f.setOwner(admission.owner);
    await admission.owner.ready(); f.hold('last-resources');
    await assert.rejects(admission.owner.close('clean', {operationId: randomUUID(), deadlineMs: Date.now() + 150}), {code: 'QUERY_TIMEOUT'});
    await reached(f.started); f.release(); await new Promise(resolve => setTimeout(resolve, 75));
    assert.equal(api.diagnostics(f.raw)?.phase, 'Quarantined'); assert.equal(f.stream.destroyed, false);
    await admission.owner.closeIsolatedNative(); assert.equal(admission.owner.state, 'Closed');
});

test('a native field accessor installed by the last transport callback is rejected before response handling can evaluate it', async t => {
    const f=await fixture(t),native=f.raw.connection,write=f.stream.write;let installed=false,reads=0,foreignWrites=0;
    f.stream.write=function(chunk:Buffer,...args:any[]){
        if(Buffer.isBuffer(chunk)&&chunk[4]===3){
            const sql=chunk.subarray(chunk[5]===0&&chunk[6]===1?7:5).toString();
            if(sql.includes('787'))foreignWrites++;
            if(!installed&&sql.includes('FROM information_schema.COLLATIONS')){
                installed=true;Object.defineProperty(native,'_fatalError',{configurable:true,get(){reads++;native.query('SELECT 787');return null;}});
            }
        }
        return write.call(this,chunk,...args);
    };
    const admission=api.MySQLResourceOwner.nativeForSource(f.raw,'owned',{operationId:randomUUID(),deadlineMs:Date.now()+1000});f.setOwner(admission.owner);
    await assert.rejects(admission.owner.ready(),{code:'CONNECTION_FAILED'});
    assert.equal(installed,true);assert.equal(reads,0);assert.equal(foreignWrites,0);
    await admission.owner.close();assert.equal(admission.owner.state,'Quarantined');assert.equal(f.stream.destroyed,false);
    await new Promise(resolve=>setTimeout(resolve,75));assert.equal(f.stream.destroyed,false);assert.equal(reads,0);assert.equal(foreignWrites,0);
    await admission.owner.closeIsolatedNative();assert.equal(admission.owner.state,'Closed');
});

test('synchronous handoff preparation and observer restoration faults retain an already reachable native recovery', async t => {
    const f=await fixture(t),sentinel=new Error('Preparation observer cleanup failed');let closeAdds=0,target:Function|undefined,failed=false;
    Object.defineProperty(f.raw.connection,'_paused',{value:false,writable:true,configurable:false});
    const added=(event:string,listener:Function)=>{if(event==='close'&&++closeAdds===2)target=listener;};
    const removed=(event:string,listener:Function)=>{if(event==='close'&&listener===target&&!failed){failed=true;throw sentinel;}};
    f.stream.on('newListener',added);f.stream.on('removeListener',removed);
    const admission=api.MySQLResourceOwner.nativeForSource(f.raw,'owned');f.setOwner(admission.owner);
    try{
        await assert.rejects(admission.owner.ready(),{code:'CONNECTION_FAILED'});assert.equal(failed,true);
        await admission.owner.close();assert.equal(admission.owner.state,'Quarantined');assert.equal(f.stream.destroyed,false);
        await admission.owner.closeIsolatedNative();assert.equal(admission.owner.state,'Closed');assert.equal(f.stream.destroyed,true);
    }finally{f.stream.removeListener('newListener',added);f.stream.removeListener('removeListener',removed);}
});

test('owner listener bookkeeping failure after clean return preserves Returned and the usable caller resource', async t => {
    const f=await fixture(t),sentinel=new Error('Owner error observer removal failed');let failed=false;
    const removed=(event:string)=>{if(event==='error'&&!failed){failed=true;throw sentinel;}};
    const admission=api.MySQLResourceOwner.nativeForSource(f.raw);f.setOwner(admission.owner);await admission.owner.ready();
    f.raw.connection.on('removeListener',removed);
    try{
        await assert.rejects(admission.owner.close(),error=>error===sentinel);assert.equal(failed,true);
        assert.equal(admission.owner.state,'Returned');assert.equal(api.diagnostics(f.raw)?.phase,'Host');
        assert.equal((await f.raw.query('SELECT 1 AS value'))[0][0].value,1);await admission.owner.close();assert.equal(f.stream.destroyed,false);
    }finally{f.raw.connection.removeListener('removeListener',removed);}
});

for (const mode of ['signal', 'deadline'] as const) test('publication ' + mode + ' failure after ready prevents every requested ownership transfer', async t => {
    const a = await fixture(t), b = await fixture(t), controller = new AbortController(), context = {operationId: randomUUID(), signal: controller.signal,
        ...(mode === 'deadline' ? {deadlineMs: Date.now() + 400} : {})};
    const first = api.MySQLResourceOwner.nativeForSource(a.raw, 'owned', context), second = api.MySQLResourceOwner.nativeForSource(b.raw, 'owned', context);
    a.setOwner(first.owner); b.setOwner(second.owner); await Promise.all([first.owner.ready(), second.owner.ready()]);
    if (mode === 'signal') controller.abort(); else await new Promise(resolve => setTimeout(resolve, Math.max(1, context.deadlineMs! - Date.now() + 10)));
    const expected = {code: mode === 'signal' ? 'OPERATION_CANCELLED' : 'QUERY_TIMEOUT'};
    assert.throws(() => api.commitMySQLSourceAdmissions([first, second]), expected);
    await first.owner.close(); await second.owner.close(); assert.equal(a.stream.destroyed, false); assert.equal(b.stream.destroyed, false);
    assert.equal((await a.raw.query('SELECT 1 AS value'))[0][0].value, 1); assert.equal((await b.raw.query('SELECT 1 AS value'))[0][0].value, 1);
});

function ownedOpening(t: TestContext, stage: string, context?: Parameters<API['MySQLResourceOwner']['owned']>[1]) {
    const driver = mysqlDriver as unknown as {createConnection(...args: any[]): any}, create = driver.createConnection;
    let raw: any, stream: any, write: any, captured = false, first = true, names = false, reached!: () => void;
    const started = new Promise<void>(resolve => { reached = resolve; });
    driver.createConnection = function (...args: any[]) {
        raw = create.apply(this, args); stream = raw.stream; write = stream.write;
        stream.write = function (chunk: Buffer, ...rest: any[]) {
            let selected = stage === 'handshake' && first; first = false;
            if (Buffer.isBuffer(chunk) && chunk[4] === 3) {
                const sql = chunk.subarray(chunk[5] === 0 && chunk[6] === 1 ? 7 : 5).toString();
                if (sql.startsWith('SET NAMES ')) names = true;
                selected ||= stage === 'do0' && sql === 'DO 0' || stage === 'charset' && sql.includes('@@session.character_set_client') || stage === 'claim' && names && sql === 'DO 0';
            }
            if (Buffer.isBuffer(chunk) && chunk[4] === 31 && stage === 'reset') selected = true;
            if (!captured && selected) { captured = true; reached(); return true; }
            return write.call(this, chunk, ...rest);
        };
        return raw;
    };
    let owner: Owner;
    try { owner = api.MySQLResourceOwner.owned({...input.endpoint, connectTimeout: 10000}, context); }
    finally { driver.createConnection = create; }
    t.after(async () => { if (stream && write) stream.write = write; await owner.close('quarantine'); });
    return {owner, started, get raw() { return raw; }, get stream() { return stream; }};
}

for (const mode of ['cancelled', 'expired'] as const) test('initial owned opening ' + mode + ' does not create a native resource', async t => {
    const controller = new AbortController(); if (mode === 'cancelled') controller.abort();
    const f = ownedOpening(t, 'none', {operationId: randomUUID(), signal: controller.signal, ...(mode === 'expired' ? {deadlineMs: Date.now() - 1} : {})});
    await assert.rejects(f.owner.ready(), (error: any) => error.code === (mode === 'cancelled' ? 'OPERATION_CANCELLED' : 'QUERY_TIMEOUT') && error.context.phase === 'validate' && error.context.outcome === 'not-started');
    assert.equal(f.raw, undefined); await f.owner.close();
});

for (const stage of ['handshake', 'do0', 'reset', 'charset', 'claim']) test('one owned opening deadline bounds a withheld ' + stage + ' packet and closes the actual socket', async t => {
    const f = ownedOpening(t, stage, {operationId: randomUUID(), deadlineMs: Date.now() + 1000}); const start = Date.now();
    await assert.rejects(f.owner.ready(), (error: any) => error.code === 'QUERY_TIMEOUT' && error.context.outcome === 'unknown');
    await reached(f.started); assert.ok(Date.now() - start < 2000); await f.owner.close();
    assert.equal(f.owner.state, 'Closed'); assert.equal(f.stream.destroyed, true);
});

test('close while an owned handshake is pending settles without waiting for the native tail', async t => {
    const f = ownedOpening(t, 'handshake');
    const ready = assert.rejects(f.owner.ready(), {code: 'OPERATION_CANCELLED'}); await reached(f.started);
    const start = Date.now(); await f.owner.close(); await ready; assert.ok(Date.now() - start < 1000);
    assert.equal(f.stream.destroyed, true); assert.equal(f.owner.state, 'Closed');
});

test('owned opening disposal failure remains observable and a later close retries the same resource', async t => {
    const f = ownedOpening(t, 'do0', {operationId: randomUUID(), deadlineMs: Date.now() + 1000});
    const stream = f.stream, destroy = stream.destroy, sentinel = new Error('Injected opening transport close failure'); let attempts = 0;
    stream.destroy = function (...args: any[]) { if (++attempts === 1) throw sentinel; return destroy.apply(this, args); };
    try {
        let delivered: any; await assert.rejects(f.owner.ready(), (error: any) => { delivered = error; return error.code === 'QUERY_TIMEOUT'; });
        await new Promise<void>(resolve => setImmediate(resolve));
        const all = (error: any): any[] => Object.getOwnPropertyDescriptor(error, 'status')?.get ? [error] : error instanceof AggregateError ? error.errors.flatMap(all) : [];
        assert.ok(all(delivered).some(receipt => receipt.status === 'failed' && receipt.cause === sentinel));
        const context = delivered.context, snapshot = {...context}; await f.owner.close(); assert.equal(stream.destroyed, true);
        assert.equal(delivered.context, context); assert.deepEqual(delivered.context, snapshot); assert.ok(attempts > 1);
    } finally { stream.destroy = destroy; }
});
