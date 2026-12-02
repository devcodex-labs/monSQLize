import {test} from 'node:test';
import assert from 'node:assert/strict';
import {PostgreSQLMetadataBudget,beginPostgreSQLMetadataOperation,currentPostgreSQLMetadataBudget,bindPostgreSQLMetadataBudget,releasePostgreSQLMetadataBudget} from '../../../src/adapters/postgresql/metadata-budget';
import {executePostgreSQLGuard,postgreSQLGuardIdentity} from '../../../src/adapters/postgresql/metadata-guard';
import type {PostgreSQLGate,QueryControl,PgResult} from '../../../src/adapters/postgresql/driver-protocol';
import type {SessionSnapshot} from '../../../src/adapters/postgresql/snapshot';
import {issuePostgreSQLReadyReceipt,consumePostgreSQLReadyReceipt,issuePostgreSQLReadyFailure,consumePostgreSQLReadyFailure,forwardPostgreSQLReadyFailure} from '../../../src/adapters/postgresql/ready-receipt';
import type {NativeClient} from '../../../src/adapters/postgresql/driver-protocol';

const baseline:SessionSnapshot={database:'db',schema:'public',databaseOid:'1',schemaOid:'2',backendPid:'3',effectiveUser:'u',sessionUser:'u',roleOid:'4',settingsHash:'h'};
const operation={opcode:'status',schema:'public',table:null,key:null,access:'read' as const};
function result(rows:unknown[][]):PgResult{return{rows,fields:[],command:'SELECT',rowCount:rows.length};}
function wireGate(usage:{rows:string;bytes:string},mutate?:(value:Record<string,unknown>)=>void){
    const controls:QueryControl[]=[],requests:Record<string,unknown>[]=[];
    const gate={status:()=> 'T',query:async(_text:string,bindings:unknown[]=[],control:QueryControl={})=>{
        controls.push(control);if(!bindings.length)return result([['monsqlize_guard',postgreSQLGuardIdentity.version]]);
        const request=JSON.parse(bindings[0] as string) as Record<string,unknown>;requests.push(request);
        const value:Record<string,unknown>={protocol:postgreSQLGuardIdentity.protocol,opcode:request.opcode,nonce:request.nonce,module:{version:postgreSQLGuardIdentity.version,build:postgreSQLGuardIdentity.build,postgresVersion:postgreSQLGuardIdentity.postgresVersion},
            scope:{backendPid:3,databaseOid:'1',schemaOid:'2',roleOid:'4',virtualTransaction:'1/2'},usage,columns:[],rows:[]};
        mutate?.(value);return result([[JSON.stringify(value)]]);
    }} as unknown as PostgreSQLGate;
    return{gate,controls,requests};
}

test('metadata frames share one operation across derived contexts but reset between business calls',()=>{
    const resource={},end=beginPostgreSQLMetadataOperation(resource,'first',{maxRows:2,maxBytes:2});
    const budget=currentPostgreSQLMetadataBudget(resource,'first')!;budget.charge(99999,67108863);
    const nested=beginPostgreSQLMetadataOperation(resource,'first');assert.equal(currentPostgreSQLMetadataBudget(resource,'first'),budget);nested();
    assert.deepEqual(budget.limits(),{maxRows:1,maxBytes:1});end();assert.throws(()=>budget.current(),{code:'INVALID_OPERATION'});
    const next=beginPostgreSQLMetadataOperation(resource,'second');assert.deepEqual(currentPostgreSQLMetadataBudget(resource,'second')!.limits(),{maxRows:100000,maxBytes:67108864});next();
});
test('validated execution increases raise cumulative metadata allowance without increasing native RPC caps',()=>{
    const budget=new PostgreSQLMetadataBudget({maxRows:200000,maxBytes:134217728});
    assert.deepEqual(budget.limits(),{maxRows:100000,maxBytes:67108864});budget.charge(100000,67108864);
    assert.deepEqual(budget.limits(),{maxRows:100000,maxBytes:67108864});budget.charge(99999,67108863);assert.deepEqual(budget.limits(),{maxRows:1,maxBytes:1});
});
test('admission and management resources share one budget across operation identifiers',()=>{
    const first={},second={},budget=new PostgreSQLMetadataBudget();bindPostgreSQLMetadataBudget(first,budget);bindPostgreSQLMetadataBudget(second,budget);
    const end=beginPostgreSQLMetadataOperation(first,'a');budget.charge(4,7);end();
    assert.equal(currentPostgreSQLMetadataBudget(second,'b'),budget);assert.deepEqual(budget.limits(),{maxRows:99996,maxBytes:67108857});
    assert.throws(()=>releasePostgreSQLMetadataBudget(first,new PostgreSQLMetadataBudget()),{code:'INVALID_OPERATION'});
    releasePostgreSQLMetadataBudget(first,budget);releasePostgreSQLMetadataBudget(second,budget);budget.close();
});
test('multiple native probes debit their reported work and never reuse the full per-RPC allowance',async()=>{
    const f=wireGate({rows:'40000',bytes:'10000000'}),budget=new PostgreSQLMetadataBudget(),control={deadlineMs:Date.now()+5000,limits:{maxRows:2,maxBytes:2000}};
    await executePostgreSQLGuard(f.gate,baseline,operation,control,budget);await executePostgreSQLGuard(f.gate,baseline,operation,control,budget);
    assert.equal(f.requests[0].maxRows,'99999');assert.equal(f.requests[1].maxRows,'59998');
    assert.ok(Number(f.requests[1].maxBytes)<28554432);assert.ok(f.controls.every(value=>value.deadlineMs===control.deadlineMs));
    await assert.rejects(executePostgreSQLGuard(f.gate,baseline,operation,control,budget),{code:'EXTENSION_UNAVAILABLE'});
    const count=f.controls.length;await assert.rejects(executePostgreSQLGuard(f.gate,baseline,operation,control,budget),{code:'INVALID_OPERATION'});assert.equal(f.controls.length,count);
});
for(const malformed of ['999999999999999999999999999999999999999','-1','1.0','01'])test('malformed native counters poison the frame: '+malformed,async()=>{
    const f=wireGate({rows:malformed,bytes:'1000'}),budget=new PostgreSQLMetadataBudget();
    await assert.rejects(executePostgreSQLGuard(f.gate,baseline,operation,{},budget),{code:'EXTENSION_UNAVAILABLE'});assert.throws(()=>budget.current(),{code:'INVALID_OPERATION'});
});
test('native accounting cannot claim fewer bytes than its actual wire payload',async()=>{
    const f=wireGate({rows:'0',bytes:'1'});await assert.rejects(executePostgreSQLGuard(f.gate,baseline,operation,{}),{code:'EXTENSION_UNAVAILABLE'});
});
test('unknown native failure poisons shared accounting and retains its primary cause',async()=>{
    const primary=new Error('Unconfirmed native probe failure'),budget=new PostgreSQLMetadataBudget();
    const gate={query:async()=>{throw primary;}} as unknown as PostgreSQLGate;
    await assert.rejects(executePostgreSQLGuard(gate,baseline,operation,{},budget),error=>error===primary);
    assert.throws(()=>budget.current(),error=>error instanceof Error&&Object.getOwnPropertyDescriptor(error,'cause')?.value===primary);
});
test('ready settlement evidence binds the actual result, client and statement and is consumed once',()=>{
    const client={} as NativeClient,other={} as NativeClient,output={...result([]),command:'COMMIT'};
    issuePostgreSQLReadyReceipt(client,'COMMIT',output,'I');
    assert.equal(consumePostgreSQLReadyReceipt(other,'COMMIT',output),undefined);assert.equal(consumePostgreSQLReadyReceipt(client,'ROLLBACK',output),undefined);
    assert.equal(consumePostgreSQLReadyReceipt(client,'COMMIT',{...output}),undefined);assert.equal(consumePostgreSQLReadyReceipt(client,'COMMIT',output),'I');
    assert.equal(consumePostgreSQLReadyReceipt(client,'COMMIT',output),undefined);
    issuePostgreSQLReadyReceipt(client,'COMMIT',output,'I');output.command='ROLLBACK';assert.equal(consumePostgreSQLReadyReceipt(client,'COMMIT',output),undefined);
});
test('error settlement evidence requires the exact issued error and preserves native Ready facts across a budget wrapper',()=>{
    const client={} as NativeClient,other={} as NativeClient,error=new Error('Commit conflict'),wrapped=new Error('Budget wrapper');
    assert.equal(consumePostgreSQLReadyFailure(client,'COMMIT',error),undefined);issuePostgreSQLReadyFailure(client,'COMMIT',error,'I',null,'40001');
    assert.equal(consumePostgreSQLReadyFailure(other,'COMMIT',error),undefined);assert.equal(consumePostgreSQLReadyFailure(client,'ROLLBACK',error),undefined);
    assert.equal(consumePostgreSQLReadyFailure(client,'COMMIT',new Error(error.message)),undefined);forwardPostgreSQLReadyFailure(client,'COMMIT',error,wrapped);
    assert.equal(consumePostgreSQLReadyFailure(client,'COMMIT',error),undefined);const receipt=consumePostgreSQLReadyFailure(client,'COMMIT',wrapped)!;
    assert.equal(receipt.state,'I');assert.equal(receipt.nativeCode,'40001');assert.equal(consumePostgreSQLReadyFailure(client,'COMMIT',wrapped),undefined);
});
for(const [label,change] of Object.entries({
    'unknown envelope field':(value:Record<string,unknown>)=>{value.extra=true;},
    'old mapped module':(value:Record<string,unknown>)=>{(value.module as Record<string,unknown>).build='metadata-2';},
    'foreign backend':(value:Record<string,unknown>)=>{(value.scope as Record<string,unknown>).backendPid=99;},
    'replayed nonce':(value:Record<string,unknown>)=>{value.nonce='previous';},
    'zero role OID':(value:Record<string,unknown>)=>{(value.scope as Record<string,unknown>).roleOid='0';},
    'wrong protocol':(value:Record<string,unknown>)=>{value.protocol='monsqlize-pg-guard/2';},
}))test('native wire refuses '+label,async()=>{
    const budget=new PostgreSQLMetadataBudget(),f=wireGate({rows:'0',bytes:'1000'},change);
    await assert.rejects(executePostgreSQLGuard(f.gate,baseline,operation,{},budget),{code:'EXTENSION_UNAVAILABLE'});assert.throws(()=>budget.current(),{code:'INVALID_OPERATION'});
});
