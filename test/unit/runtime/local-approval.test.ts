import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtemp,open,rm,stat,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import type {FileHandle} from 'node:fs/promises';
import {AdministrativeControl} from '../../../src/core/runtime/administration-input';
import {approveWindowsLocalInstallation,reopenWindowsLocalApprovalAsync,windowsLocalApprovalRecord} from '../../../src/core/platform/windows-local-peer';

async function fixture(t:{after(callback:()=>Promise<void>):void},size=512*1024){
    const directory=await mkdtemp(join(tmpdir(),'monsqlize-approval-'));const executable=join(directory,'image.bin');
    const handle=await open(executable,'wx');await handle.truncate(size);await handle.close();
    t.after(()=>rm(directory,{recursive:true,force:true}));return{directory,executable};
}
test('asynchronous Windows approval re-observes actual file identities and executable bytes',{skip:process.platform!=='win32'},async t=>{
    const f=await fixture(t),expected=windowsLocalApprovalRecord(approveWindowsLocalInstallation(f.directory,f.executable));
    const control=new AdministrativeControl(Date.now(),10000);
    try{const fresh=await reopenWindowsLocalApprovalAsync(expected,control,f.directory);assert.deepEqual(windowsLocalApprovalRecord(fresh),expected);await control.whenIOSettled();assert.equal(control.pendingIO,0);}
    finally{control.finish();}
});
test('asynchronous approval can be cancelled after a real executable chunk without hashing the remaining image',{skip:process.platform!=='win32'},async t=>{
    const f=await fixture(t,256*1024*1024),identity=async(path:string)=>{const actual=await stat(path,{bigint:true});return{path,dev:String(actual.dev),ino:String(actual.ino),size:String(actual.size)};};
    const expected={version:1,directory:await identity(f.directory),executable:{...await identity(f.executable),sha256:'0'.repeat(64)}};
    const controller=new AbortController(),control=new AdministrativeControl(Date.now(),10000,controller.signal);
    const probe=await open(f.executable,'r'),prototype=Object.getPrototypeOf(probe),read=prototype.read;await probe.close();let reads=0;
    Object.defineProperty(prototype,'read',{value:async function(this:FileHandle,...args:unknown[]){const result=await Reflect.apply(read,this,args) as {bytesRead:number};assert.ok(result.bytesRead>0);reads++;controller.abort();return result;},writable:true,configurable:true});
    try{await assert.rejects(reopenWindowsLocalApprovalAsync(expected,control,f.directory),{code:'OPERATION_CANCELLED'});await control.whenIOSettled();assert.equal(reads,1);assert.equal(control.pendingIO,0);}
    finally{Object.defineProperty(prototype,'read',{value:read,writable:true,configurable:true});control.finish();}
});
test('logical administrative cancellation retains late IO cleanup failure evidence',async()=>{
    let release!:(value:void)=>void;const barrier=new Promise<void>(resolve=>{release=resolve;});
    const cleanup=new Error('Injected late file handle cleanup failure'),recorded:unknown[]=[];
    const control=new AdministrativeControl(Date.now(),10000,undefined,error=>{recorded.push(error);});
    const pending=control.wait(barrier.then(()=>{throw cleanup;}));control.cancel('CONNECTION_CLOSED');
    await assert.rejects(pending,{code:'CONNECTION_CLOSED'});assert.equal(control.pendingIO,1);
    release();await control.whenIOSettled();assert.deepEqual(control.lateFailures,[cleanup]);assert.deepEqual(recorded,[cleanup]);assert.equal(control.pendingIO,0);control.finish();
});
test('administrative cancellation cannot be hidden by an earlier stopImmediatePropagation listener',async()=>{
    const controller=new AbortController();controller.signal.addEventListener('abort',event=>event.stopImmediatePropagation());
    const control=new AdministrativeControl(Date.now(),10000,controller.signal);let release!:(value:void)=>void;
    const barrier=new Promise<void>(resolve=>{release=resolve;});const pending=control.wait(barrier);
    controller.abort();release();
    try{await assert.rejects(pending,{code:'OPERATION_CANCELLED'});assert.throws(()=>control.check(),{code:'OPERATION_CANCELLED'});}
    finally{control.finish();await control.whenIOSettled();}
});
test('asynchronous approval refuses changed executable bytes before producing a receipt',{skip:process.platform!=='win32'},async t=>{
    const f=await fixture(t,4096),expected=windowsLocalApprovalRecord(approveWindowsLocalInstallation(f.directory,f.executable));
    const replacement=Buffer.alloc(4096,1);await writeFile(f.executable,replacement);
    assert.notEqual(createHash('sha256').update(replacement).digest('hex'),expected.executable.sha256);
    const control=new AdministrativeControl(Date.now(),10000);
    try{await assert.rejects(reopenWindowsLocalApprovalAsync(expected,control),{code:'CONNECTION_FAILED'});await control.whenIOSettled();assert.equal(control.pendingIO,0);}
    finally{control.finish();}
});
