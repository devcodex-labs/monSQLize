'use strict';
const assert=require('node:assert/strict');
const {test}=require('node:test');
const {randomUUID}=require('node:crypto');
const {pathToFileURL}=require('node:url');
const coordinator=require('../../../.generated/test-dist/src/core/runtime/administrative-settlement.cjs');
const {AdministrativeControl}=require('../../../.generated/test-dist/src/core/runtime/administration-input.js');
function deferred(){let resolve;const promise=new Promise(yes=>{resolve=yes;});return{promise,resolve};}
function fixture(t,target='target-'+randomUUID(),check=()=>{}){
 const state={target,lease:undefined,closed:false,io:0,cleaning:false,attached:0,cleanups:0,action:undefined};
 state.hooks={current:check,attached(lease){state.lease=lease;state.attached++;},pendingIO:()=>state.io,cleanupPending:()=>state.cleaning,ownerClosed:()=>state.closed,
  async cleanup(){state.cleanups++;state.cleaning=true;try{await state.action?.();state.closed=true;coordinator.stopped(state.lease,target);}finally{state.cleaning=false;}}};
 t.after(()=>{if(state.lease){state.io=0;state.closed=true;coordinator.endBody(state.lease,target);coordinator.stopped(state.lease,target);}});return state;
}
const identity=()=>({pid:process.pid,created:'test-observed-process-generation'});

test('private settlement reserves before the first await and exposes no owner or source capability',async t=>{
 const a=fixture(t),b=fixture(t,a.target);const first=coordinator.reserveTarget(a.target,a.hooks);assert.ok(a.lease);assert.deepEqual(Object.keys(a.lease),['kind']);assert.equal(Object.isFrozen(a.lease),true);
 assert.equal((await coordinator.reserveTarget(a.target,b.hooks)).status,'busy');assert.equal(b.attached,0);assert.equal((await first).lease,a.lease);
});
test('private settlement rejects forged leases, wrong targets and changed process generations',async t=>{
 const a=fixture(t);await coordinator.reserveTarget(a.target,a.hooks);const id=randomUUID(),processIdentity=identity();
 assert.equal(coordinator.bindAttempt({...a.lease},a.target,id,processIdentity),false);assert.equal(coordinator.bindAttempt(a.lease,'wrong-target',id,processIdentity),false);
 assert.equal(coordinator.bindAttempt(a.lease,a.target,id,{...processIdentity,pid:process.pid+1}),false);assert.equal(coordinator.bindAttempt(a.lease,a.target,id,processIdentity),true);
 assert.equal(coordinator.bindAttempt(a.lease,a.target,id,{...processIdentity,created:'different'}),false);
 assert.equal(coordinator.attemptStopped(id,a.target,processIdentity),false);a.closed=true;assert.equal(coordinator.stopped(a.lease,a.target),false);
 coordinator.endBody(a.lease,a.target);a.io=1;assert.equal(coordinator.stopped(a.lease,a.target),false);a.io=0;assert.equal(coordinator.stopped(a.lease,a.target),true);
 assert.equal(coordinator.attemptStopped(id,a.target,processIdentity),true);assert.equal(coordinator.attemptStopped(id,'wrong-target',processIdentity),false);assert.equal(coordinator.attemptStopped(id,a.target,{...processIdentity,created:'different'}),false);
});
test('private settlement retries failed cleanup once while all concurrent claimants remain busy',async t=>{
 const a=fixture(t),b=fixture(t,a.target),c=fixture(t,a.target),barrier=deferred();await coordinator.reserveTarget(a.target,a.hooks);coordinator.endBody(a.lease,a.target);a.action=()=>barrier.promise;
 const pending=coordinator.reserveTarget(a.target,b.hooks);assert.equal(a.cleanups,1);assert.equal((await coordinator.reserveTarget(a.target,c.hooks)).status,'busy');assert.equal(c.attached,0);
 barrier.resolve();assert.equal((await pending).status,'reserved');assert.equal(a.cleanups,1);assert.equal(b.attached,1);
});
test('private settlement preserves failed cleanup for a later genuine retry',async t=>{
 const a=fixture(t),b=fixture(t,a.target);await coordinator.reserveTarget(a.target,a.hooks);coordinator.endBody(a.lease,a.target);const error=new Error('Injected owner cleanup failure');a.action=async()=>{throw error;};
 const failed=await coordinator.reserveTarget(a.target,b.hooks);assert.equal(failed.status,'cleanup-failed');assert.equal(failed.error,error);assert.equal(b.attached,0);
 a.action=undefined;assert.equal((await coordinator.reserveTarget(a.target,b.hooks)).status,'reserved');assert.equal(a.cleanups,2);assert.equal(b.attached,1);
});
test('private settlement does not retry a running body, pending IO or still-pending cleanup',async t=>{
 const a=fixture(t),b=fixture(t,a.target);await coordinator.reserveTarget(a.target,a.hooks);assert.equal((await coordinator.reserveTarget(a.target,b.hooks)).status,'busy');
 coordinator.endBody(a.lease,a.target);a.io=1;assert.equal((await coordinator.reserveTarget(a.target,b.hooks)).status,'busy');a.io=0;a.cleaning=true;assert.equal((await coordinator.reserveTarget(a.target,b.hooks)).status,'busy');assert.equal(a.cleanups,0);
});
for(const code of ['OPERATION_CANCELLED','QUERY_TIMEOUT','CONNECTION_CLOSED'])test('private settlement '+code+' while retry waits never creates a late lease',async t=>{
 const a=fixture(t),barrier=deferred(),control=new AdministrativeControl(Date.now(),10000);t.after(()=>control.finish());const b=fixture(t,a.target,()=>control.check()),c=fixture(t,a.target);
 await coordinator.reserveTarget(a.target,a.hooks);coordinator.endBody(a.lease,a.target);a.action=()=>barrier.promise;
 const pending=control.wait(coordinator.reserveTarget(a.target,b.hooks));control.cancel(code);await assert.rejects(pending,{code});assert.equal(b.attached,0);
 assert.equal((await coordinator.reserveTarget(a.target,c.hooks)).status,'busy');barrier.resolve();await control.whenIOSettled();assert.equal(b.attached,0);assert.equal(a.cleanups,1);
 assert.equal((await coordinator.reserveTarget(a.target,c.hooks)).status,'reserved');assert.equal(c.attached,1);
});
test('private settlement attaches an immediate lease early enough for cancelled caller cleanup',async t=>{
 const control=new AdministrativeControl(Date.now(),10000);t.after(()=>control.finish());const a=fixture(t,undefined,()=>control.check()),b=fixture(t,a.target);
 const promise=coordinator.reserveTarget(a.target,a.hooks);assert.ok(a.lease);control.cancel('OPERATION_CANCELLED');await assert.rejects(control.wait(promise),{code:'OPERATION_CANCELLED'});await control.whenIOSettled();
 a.closed=true;coordinator.endBody(a.lease,a.target);assert.equal(coordinator.stopped(a.lease,a.target),true);assert.equal((await coordinator.reserveTarget(a.target,b.hooks)).status,'reserved');
});
test('old completion cannot delete a new owner or mark its same-id attempt stopped',async t=>{
 const a=fixture(t),b=fixture(t,a.target),c=fixture(t,a.target),id=randomUUID(),processIdentity=identity();await coordinator.reserveTarget(a.target,a.hooks);coordinator.bindAttempt(a.lease,a.target,id,processIdentity);
 a.closed=true;coordinator.endBody(a.lease,a.target);coordinator.stopped(a.lease,a.target);await coordinator.reserveTarget(a.target,b.hooks);assert.equal(coordinator.bindAttempt(b.lease,b.target,id,processIdentity),true);
 assert.equal(coordinator.attemptStopped(id,a.target,processIdentity),false);coordinator.endBody(a.lease,a.target);coordinator.stopped(a.lease,a.target);
 assert.equal(coordinator.attemptStopped(id,a.target,processIdentity),false);assert.equal((await coordinator.reserveTarget(a.target,c.hooks)).status,'busy');
});
test('private settlement CJS default interop uses the same physical module instance',async()=>{
 const module=await import(pathToFileURL(require.resolve('../../../.generated/test-dist/src/core/runtime/administrative-settlement.cjs')).href);assert.equal(module.default,coordinator);assert.equal(Object.isFrozen(coordinator),true);
});

test('cancelled retry retains a late cleanup error after the original owner really closes',async t=>{
 const a=fixture(t),barrier=deferred(),control=new AdministrativeControl(Date.now(),10000);t.after(()=>control.finish());
 const b=fixture(t,a.target,()=>control.check()),c=fixture(t,a.target),failure=new Error('Injected cleanup acknowledgement failure after native close');
 await coordinator.reserveTarget(a.target,a.hooks);coordinator.endBody(a.lease,a.target);
 a.action=async()=>{await barrier.promise;a.closed=true;throw failure;};
 const operation=coordinator.reserveTarget(a.target,b.hooks).then(result=>{if(result.status==='cleanup-failed')throw result.error;return result;});
 const waiting=control.wait(operation);control.cancel('OPERATION_CANCELLED');await assert.rejects(waiting,{code:'OPERATION_CANCELLED'});
 assert.equal((await coordinator.reserveTarget(a.target,c.hooks)).status,'busy');barrier.resolve();await control.whenIOSettled();
 assert.deepEqual(control.lateFailures,[failure]);assert.equal(b.attached,0);assert.equal(a.cleanups,1);
 assert.equal((await coordinator.reserveTarget(a.target,c.hooks)).status,'reserved');assert.equal(c.attached,1);
});
