import assert from 'node:assert/strict';
import {test} from 'node:test';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {bootstrapLocalInstallations,registerPostgreSQLAdministrativeTarget} from '../../../src/entry/runtime-administration';
import {PostgreSQLInstallationRegistry} from '../../../src/adapters/postgresql/installation-registry';
import type {BootstrapLocalInstallationsOptions} from '../../../src/types/internal/administration';
import {installLocalPostgreSQL} from '../../../src/adapters/postgresql/installation-manager';

test('administrative PostgreSQL schema uses the same reserved namespace rules before any installation IO',async()=>{
    for(const schema of ['__msq_private','__MSQ_private'])await assert.rejects(installLocalPostgreSQL({
        endpoint:{host:'127.0.0.1',port:9,database:'app',user:'admin',tls:{mode:'disable'}},schema,businessRole:'app',
        approvedDataDirectory:join(tmpdir(),'nonexistent-data'),approvedExecutable:join(tmpdir(),'nonexistent-server.exe'),manifestPath:join(tmpdir(),'nonexistent-approvals','manifest.json'),
    }),{code:'INVALID_ARGUMENT'});
});

function fixture(){const root={};const registry=new PostgreSQLInstallationRegistry();const lifecycle=registerPostgreSQLAdministrativeTarget(root,registry);return{root,registry,lifecycle};}
function options():BootstrapLocalInstallationsOptions{return{installations:[{type:'postgresql',manifestPath:join(tmpdir(),'missing-'+randomUUID()+'.json'),scopes:[{pool:null,database:'app'}]}]};}
function start(root:object,input:unknown){return bootstrapLocalInstallations(root,input as BootstrapLocalInstallationsOptions);}

test('administrative broker rejects foreign and proxied targets without reading options',async()=>{
    let calls=0;const input={get installations(){calls++;throw new Error('Unexpected getter');}};
    for(const root of [{},Object.create(null),new Proxy({},{get(){calls++;return undefined;}})])await assert.rejects(start(root,input),{code:'INVALID_ARGUMENT'});
    assert.equal(calls,0);
});
test('administrative broker reserves before rejecting accessors and prevents ordinary fallback',async()=>{
    const f=fixture();let calls=0;
    await assert.rejects(start(f.root,{get installations(){calls++;f.lifecycle.beforeAdmission?.();return[];}}),{code:'INVALID_ARGUMENT'});
    assert.equal(calls,0);assert.throws(()=>f.lifecycle.beforeAdmission?.(),error=>Object.getOwnPropertyDescriptor(error,'details')?.value.reason==='BOOTSTRAP_REQUIRED');
});
test('administrative broker rejects options proxies without invoking traps',async()=>{
    const f=fixture();let calls=0;
    const input=new Proxy(options(),{get(){calls++;throw new Error('Unexpected proxy');},ownKeys(){calls++;return[];},getPrototypeOf(){calls++;return null;}});
    await assert.rejects(start(f.root,input),{code:'INVALID_ARGUMENT'});assert.equal(calls,0);
});
test('administrative broker normalizes a revoked array proxy without invoking it',async()=>{
    const f=fixture();const proxy=Proxy.revocable([],{});proxy.revoke();
    await assert.rejects(start(f.root,{installations:proxy.proxy}),{code:'INVALID_ARGUMENT'});
});
for(const input of [
    {installations:[]},{installations:new Array(1)},
    {installations:Array(65).fill(null)},
    {installations:[{type:'postgresql',manifestPath:'x',scopes:[]}]},
    {installations:[{type:'postgresql',manifestPath:'x',scopes:[{pool:null,database:'app'},{pool:null,database:'app'}]}]},
    {installations:[{type:'postgresql',manifestPath:'x',scopes:[{pool:null,database:'app'}],unknown:true}]},
    {...options(),timeoutMS:0},{...options(),timeoutMS:1.5},{...options(),timeoutMS:300001},
    {...options(),signal:{aborted:false}},
])test('administrative broker refuses malformed or over-budget input before admission: '+JSON.stringify(input).slice(0,100),async()=>{
    const f=fixture();await assert.rejects(start(f.root,input),error=>['INVALID_ARGUMENT','RESOURCE_LIMIT'].includes(Object.getOwnPropertyDescriptor(error,'code')?.value));
    assert.throws(()=>f.lifecycle.beforeAdmission?.(),{code:'INVALID_OPERATION'});
});
test('administrative broker rejects an array accessor without evaluating it',async()=>{
    const f=fixture();let calls=0;const input=options();const installations:unknown[]=[];
    Object.defineProperty(installations,'0',{get(){calls++;return input.installations[0];}});
    await assert.rejects(start(f.root,{installations}),{code:'INVALID_ARGUMENT'});assert.equal(calls,0);
});
test('administrative broker serializes bootstrap, admission and close before any host exists',async()=>{
    const f=fixture(),input=options();const pending=start(f.root,input);
    assert.throws(()=>f.lifecycle.beforeAdmission?.(),error=>Object.getOwnPropertyDescriptor(error,'details')?.value.reason==='BOOTSTRAP_IN_PROGRESS');
    await assert.rejects(start(f.root,input),error=>Object.getOwnPropertyDescriptor(error,'details')?.value.reason==='BOOTSTRAP_IN_PROGRESS');
    const closed=f.lifecycle.closeRequested?.();await assert.rejects(pending,{code:'CONNECTION_CLOSED'});await closed;
    await assert.rejects(start(f.root,input),{code:'INVALID_OPERATION'});assert.throws(()=>f.lifecycle.beforeAdmission?.(),{code:'INVALID_OPERATION'});
});
test('administrative broker freezes initialization when actual admission starts',async()=>{
    const f=fixture();f.lifecycle.beforeAdmission?.();await assert.rejects(start(f.root,options()),error=>Object.getOwnPropertyDescriptor(error,'details')?.value.reason==='BOOTSTRAP_FROZEN');
});
test('administrative broker reports a missing explicit file and allows an unadmitted retry',async()=>{
    const f=fixture();for(let index=0;index<2;index++)await assert.rejects(start(f.root,options()),error=>Object.getOwnPropertyDescriptor(error,'code')?.value==='CONNECTION_FAILED'
        &&Object.getOwnPropertyDescriptor(error,'details')?.value.reason==='APPROVAL_MANIFEST_UNAVAILABLE'
        &&Object.getOwnPropertyDescriptor(error,'context')?.value.outcome==='not-started');
});
test('administrative broker honors an already cancelled explicit bootstrap',async()=>{
    const f=fixture();const controller=new AbortController();controller.abort();await assert.rejects(start(f.root,{...options(),signal:controller.signal}),{code:'OPERATION_CANCELLED'});
});
