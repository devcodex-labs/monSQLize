import assert from 'node:assert/strict';
import {before,test,type TestContext} from 'node:test';
import {pathToFileURL} from 'node:url';
import {randomUUID} from 'node:crypto';
import mysql from 'mysql2/promise';
import type {MySQLCatalogPreparation} from '../../../src/adapters/mysql/source-registry';
import type {SqlExecutionContext} from '../../../src/core/runtime/sql-port';

type API=typeof import('../../../src/adapters/mysql/source-registry')&typeof import('../../../src/adapters/mysql/owner')&typeof import('../../../src/adapters/mysql/physical')&typeof import('../../../src/adapters/mysql/operation');
type Registry=InstanceType<API['MySQLSourceRegistry']>;
const configured=process.env.MONSQLIZE_TEST_MYSQL_CONFIG,mechanism=process.env.MONSQLIZE_TEST_MYSQL_MECHANISM;
assert.ok(configured,'A dedicated MySQL fixture is required');assert.ok(mechanism,'A fresh registry mechanism is required');
const input=JSON.parse(configured),endpoint={...input.endpoint,tls:{mode:'disable' as const}};let api:API;
const delay=(ms:number)=>new Promise<void>(resolve=>setTimeout(resolve,ms));
before(async()=>{api=await new Function('url','return import(url)')(pathToFileURL(mechanism).href);const warm=api.MySQLResourceOwner.owned(input.endpoint);try{await warm.ready();}finally{await warm.close();}});

async function fixture(t:TestContext){
    const raw:any[]=[],registries:Registry[]=[],recoveries:Array<{ownerClose():Promise<void>}>=[],restores:Array<()=>void>=[];
    t.after(async()=>{
        const errors:unknown[]=[],attempt=async(action:()=>Promise<unknown>|void)=>{try{await action();}catch(error){errors.push(error);}};
        for(const restore of restores)await attempt(restore);
        for(const recovery of recoveries)await attempt(()=>recovery.ownerClose());
        for(const registry of registries)await attempt(()=>registry.close());
        for(const connection of raw)if(!connection.connection.stream.destroyed)await attempt(()=>connection.end());
        if(errors.length)throw new AggregateError(errors,'MySQL registry fixture cleanup failed');
    });
    const connect=async()=>{const connection:any=await mysql.createConnection(input.endpoint);raw.push(connection);await connection.reset();const [[identity]]=await connection.query('SELECT @@server_uuid AS serverUUID,nonce FROM fixture_identity');assert.equal(identity.serverUUID,input.serverUUID);assert.equal(identity.nonce,input.nonce);await connection.reset();return connection;};
    const hold=(connection:any)=>{
        const stream=connection.connection.stream,write=stream.write;let held=false,writes=0,observed!:()=>void;
        const started=new Promise<void>(resolve=>{observed=resolve;});
        stream.write=function(chunk:Buffer,...args:any[]){writes++;if(!held&&Buffer.isBuffer(chunk)&&chunk[4]===3){const sql=chunk.subarray(chunk[5]===0&&chunk[6]===1?7:5).toString();if(sql==='DO 0'){held=true;observed();return true;}}return write.call(this,chunk,...args);};
        restores.push(()=>{stream.write=write;});return{started,get writes(){return writes;},stream};
    };
    return{connect,hold,recoveries,register(registry:Registry){registries.push(registry);return registry;}};
}

/** The preparer uses a genuine physical source and readonly native query.
 * Its token is test-only; these cases do not claim catalog implementation. */
async function prepare(options:MySQLCatalogPreparation){
    const lease=await options.owner.resource(),source=api.attachMySQLSource(options.owner,{physicalSourceId:JSON.stringify(['test-mysql-connection',lease.identity.authority,lease.identity.generation]),
        namespace:lease.identity.database,generation:lease.identity.generation,proof:'connection-local',codecVersion:'1'},options.runtimeId);
    options.retainSource(source);
    const context:SqlExecutionContext={...options.control,source:source.source,leaseId:source.leaseId,runtimeId:options.runtimeId,scopeGeneration:options.generation,policyFingerprint:'registry-fixture',projectionFingerprint:'metadata',readOnly:true};
    await api.withMySQLUnit(options.owner,source,context,unit=>unit.execute(context,api.metadataExecution(options.owner,context,async native=>{
        const [rows]=await native.query('SELECT nonce FROM fixture_identity');assert.equal(rows[0].nonce,input.nonce);
    })));
    return{source,authority:Object.freeze({kind:'test-only-catalog-preparer'})};
}
function nested(value:any,expected:unknown):boolean{return value===expected||value instanceof AggregateError&&value.errors.some(error=>nested(error,expected))||!!value?.cause&&nested(value.cause,expected);}

test('actual native and promise aliases share one preparation and publish only after the batch commit',async t=>{
    const f=await fixture(t),raw=await f.connect();let preparations=0;
    const registry=f.register(new api.MySQLSourceRegistry({source:{connection:raw},databases:{right:{source:{connection:raw.connection}}}},'left',randomUUID(),1,async options=>{preparations++;return prepare(options);}));
    await registry.connect();assert.equal(preparations,1);assert.throws(()=>registry.defaultDatabase,{code:'NOT_CONNECTED'});assert.throws(()=>registry.scope('left'),{code:'NOT_CONNECTED'});
    const scopes=registry.preparedScopes();assert.equal(scopes.length,2);assert.equal(scopes[0].source,scopes[1].source);assert.equal(scopes[0].owner,scopes[1].owner);
    registry.commitAdmission();assert.equal(registry.defaultDatabase,'left');assert.equal(registry.scope('right').source,registry.scope('left').source);
    await registry.close();assert.equal(raw.connection.stream.destroyed,false);assert.equal((await raw.query('SELECT 1 AS value'))[0][0].value,1);
});

test('conflicting ownership of one actual native fails before catalog work and leaves the caller usable',async t=>{
    const f=await fixture(t),raw=await f.connect();let calls=0;
    const registry=f.register(new api.MySQLSourceRegistry({source:{connection:raw,ownership:'borrowed'},databases:{right:{source:{connection:raw.connection,ownership:'owned'}}}},'left',randomUUID(),1,async options=>{calls++;return prepare(options);}));
    await assert.rejects(registry.connect(),{code:'INVALID_CONFIG'});assert.equal(calls,0);assert.equal(raw.connection.stream.destroyed,false);assert.equal((await raw.query('SELECT 1 AS value'))[0][0].value,1);
});

test('identical endpoint declarations retain distinct actual connections and connection-local sources',async t=>{
    const f=await fixture(t);let calls=0;
    const registry=f.register(new api.MySQLSourceRegistry({source:{endpoint},databases:{right:{source:{endpoint}}}},'left',randomUUID(),1,async options=>{calls++;return prepare(options);}));
    await registry.connect();const scopes=registry.preparedScopes();assert.equal(calls,2);assert.notEqual(scopes[0].source,scopes[1].source);
    assert.notEqual(scopes[0].source.source.physicalSourceId,scopes[1].source.source.physicalSourceId);assert.equal(scopes[0].source.source.proof,'connection-local');
    const a=await scopes[0].owner.resource(),b=await scopes[1].owner.resource();assert.notEqual(a.identity.connectionId,b.identity.connectionId);
    registry.commitAdmission();await registry.close();assert.equal(scopes[0].owner.state,'Closed');assert.equal(scopes[1].owner.state,'Closed');
});

test('later catalog failure leaves every requested-owned caller resource borrowed and clean',async t=>{
    const f=await fixture(t),first=await f.connect(),second=await f.connect(),sentinel=Object.assign(new Error('Second catalog refused'),{code:'MAPPING_INVALID'});let calls=0;
    const registry=f.register(new api.MySQLSourceRegistry({source:{connection:first,ownership:'owned'},databases:{right:{source:{connection:second,ownership:'owned'}}}},'left',randomUUID(),1,async options=>{if(++calls===2)throw sentinel;return prepare(options);}));
    await assert.rejects(registry.connect(),error=>error===sentinel);assert.equal(calls,2);
    for(const raw of [first,second]){assert.equal(raw.connection.stream.destroyed,false);assert.equal((await raw.query('SELECT 1 AS value'))[0][0].value,1);}
});

test('one deadline includes cumulative source and catalog preparation and suppresses late publication',async t=>{
    const f=await fixture(t),first=await f.connect(),second=await f.connect(),deadlines:number[]=[],signals:AbortSignal[]=[];let calls=0;
    const registry=f.register(new api.MySQLSourceRegistry({source:{connection:first},databases:{right:{source:{connection:second}}},connectTimeoutMS:500},'left',randomUUID(),1,async options=>{
        calls++;deadlines.push(options.control.deadlineMs!);signals.push(options.control.signal!);await delay(300);return prepare(options);
    }));
    const started=Date.now();await assert.rejects(registry.connect(),{code:'CONNECTION_FAILED'});assert.ok(Date.now()-started<2000);assert.equal(calls,2);assert.equal(deadlines[0],deadlines[1]);assert.equal(signals[0],signals[1]);
    await delay(350);assert.throws(()=>registry.scope('left'),{code:'NOT_CONNECTED'});
    for(const raw of [first,second])assert.equal((await raw.query('SELECT 1 AS value'))[0][0].value,1);
});

test('explicit mapping validation uses the original deadline and prevents every requested ownership transfer',async t=>{
    const f=await fixture(t),raw=await f.connect(),registry=f.register(new api.MySQLSourceRegistry({source:{connection:raw,ownership:'owned'},connectTimeoutMS:200},'left',randomUUID(),1,prepare));
    await registry.connect();const deadline=registry.admissionDeadline;
    await assert.rejects(registry.validatePrepared(async()=>{await delay(350);}),{code:'CONNECTION_FAILED'});assert.equal(registry.admissionDeadline,deadline);
    assert.throws(()=>registry.commitAdmission(),{code:'QUERY_TIMEOUT'});assert.equal(raw.connection.stream.destroyed,false);assert.equal((await raw.query('SELECT 1 AS value'))[0][0].value,1);
});

for(const listenerThrows of [false,true])test('startup isolation publishes a reachable caller recovery and cleans other sources; listenerThrows='+listenerThrows,async t=>{
    const f=await fixture(t),first=await f.connect(),second=await f.connect(),held=f.hold(second),sentinel=new Error('Isolation observer failed');
    const registry=f.register(new api.MySQLSourceRegistry({source:{connection:first,ownership:'owned'},databases:{right:{source:{connection:second,ownership:'owned'}}},connectTimeoutMS:200},'left',randomUUID(),1,prepare,
        {notifyIsolation:notice=>{f.recoveries.push(notice);if(listenerThrows)throw sentinel;}}));
    let failure:unknown;await assert.rejects(registry.connect(),error=>{failure=error;return (error as any).code==='CONNECTION_FAILED'&&(error as any).details?.reason==='NATIVE_SESSION_UNCLEAN';});
    await held.started;assert.equal(f.recoveries.length,1);assert.ok(nested(failure,f.recoveries[0]));if(listenerThrows)assert.ok(nested(failure,sentinel));
    assert.equal(first.connection.stream.destroyed,false);assert.equal((await first.query('SELECT 1 AS value'))[0][0].value,1);
    assert.equal(second.connection.stream.destroyed,false);await assert.rejects(second.query('SELECT 1'),{code:'CONNECTION_IN_USE'});
    await f.recoveries[0].ownerClose();assert.equal(second.connection.stream.destroyed,true);
});

test('closing while catalog preparation is paused settles without waiting for its late continuation',async t=>{
    const f=await fixture(t),raw=await f.connect();let release!:()=>void,entered!:()=>void;
    const pending=new Promise<void>(resolve=>{release=resolve;}),started=new Promise<void>(resolve=>{entered=resolve;});
    const registry=f.register(new api.MySQLSourceRegistry({source:{connection:raw,ownership:'owned'}},'left',randomUUID(),1,async options=>{entered();await pending;return prepare(options);}));
    const rejected=assert.rejects(registry.connect(),{code:'CONNECTION_CLOSED'});await started;const now=Date.now();await registry.close();await rejected;assert.ok(Date.now()-now<1000);
    release();await delay(50);assert.throws(()=>registry.scope('left'),{code:'CONNECTION_CLOSED'});await assert.rejects(registry.connect(),{code:'CONNECTION_CLOSED'});
    assert.equal(raw.connection.stream.destroyed,false);assert.equal((await raw.query('SELECT 1 AS value'))[0][0].value,1);
});

test('all-source cleanup has one finite allowance and closes cleanly after explicit caller recovery',async t=>{
    const f=await fixture(t),raw=await f.connect();
    const registry=f.register(new api.MySQLSourceRegistry({source:{connection:raw}},'left',randomUUID(),1,prepare,{notifyIsolation:notice=>{f.recoveries.push(notice);}}));
    await registry.connect();registry.commitAdmission();const held=f.hold(raw),started=Date.now();
    await assert.rejects(registry.close(),{code:'QUERY_TIMEOUT'});assert.ok(Date.now()-started<2500);await held.started;await delay(25);
    assert.equal(f.recoveries.length,1);assert.equal(raw.connection.stream.destroyed,false);assert.equal(held.writes,1);
    await f.recoveries[0].ownerClose();assert.equal(raw.connection.stream.destroyed,true);
    await registry.close();
});

test('an attached source is closed while its preparer is paused and cannot be published by a late return',async t=>{
    const f=await fixture(t),raw=await f.connect(),runtimeId=randomUUID();
    let release!:()=>void,entered!:()=>void,finished!:()=>void,prepared!:Awaited<ReturnType<typeof prepare>>;
    const pending=new Promise<void>(resolve=>{release=resolve;}),started=new Promise<void>(resolve=>{entered=resolve;}),done=new Promise<void>(resolve=>{finished=resolve;});
    t.after(()=>release());
    const registry=f.register(new api.MySQLSourceRegistry({source:{connection:raw,ownership:'owned'}},'left',runtimeId,1,async options=>{
        prepared=await prepare(options);entered();try{await pending;return prepared;}finally{finished();}
    }));
    const rejected=assert.rejects(registry.connect(),{code:'CONNECTION_CLOSED'});await started;
    await registry.close();await rejected;
    const source=prepared.source,context:SqlExecutionContext={source:source.source,leaseId:source.leaseId,runtimeId,scopeGeneration:1,operationId:randomUUID(),policyFingerprint:'registry-fixture',projectionFingerprint:'metadata',readOnly:true};
    await assert.rejects(source.acquire(context),{code:'CONNECTION_CLOSED'});
    assert.equal(raw.connection.stream.destroyed,false);assert.equal((await raw.query('SELECT 1 AS value'))[0][0].value,1);
    release();await done;await delay(0);await assert.rejects(source.acquire(context),{code:'CONNECTION_CLOSED'});
    assert.throws(()=>registry.scope('left'),{code:'CONNECTION_CLOSED'});await registry.close();
});
