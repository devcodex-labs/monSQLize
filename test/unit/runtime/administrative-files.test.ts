import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtemp,open,readFile,rename,rm,unlink,writeFile} from 'node:fs/promises';
import type {FileHandle} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {AdministrativeControl} from '../../../src/core/runtime/administration-input';
import {AdministrativeJournal,administrativeFileTarget,publishAdministrativeJson,readAdministrativeJson} from '../../../src/core/platform/administrative-files';
const nativeFiles=require('node:fs/promises') as typeof import('node:fs/promises');

async function fixture(t:{after(callback:()=>Promise<void>):void}){
    const directory=await mkdtemp(join(tmpdir(),'monsqlize-administration-'));t.after(()=>rm(directory,{recursive:true,force:true}));
    const control=new AdministrativeControl(Date.now(),10000);t.after(async()=>{control.finish();await control.whenIOSettled();});
    const target=await administrativeFileTarget(join(directory,'approval.json'),control);return{directory,target,control};
}
function contains(error:unknown,wanted:unknown):boolean{if(error===wanted)return true;if(!error||typeof error!=='object')return false;const cause=Object.getOwnPropertyDescriptor(error,'cause')?.value;return contains(cause,wanted)||error instanceof AggregateError&&error.errors.some(child=>contains(child,wanted));}

test('administrative publication never overwrites an existing destination',async t=>{
    const f=await fixture(t);await publishAdministrativeJson(f.target,{installation:'first'},f.control);const before=await readFile(f.target.path);
    await assert.rejects(publishAdministrativeJson(f.target,{installation:'second'},f.control),{code:'EEXIST'});assert.deepEqual(await readFile(f.target.path),before);
});
test('administrative publication detects a substituted temporary inode and preserves foreign published bytes',async t=>{
    const f=await fixture(t),originalLink=nativeFiles.link;let displaced='';
    Object.defineProperty(nativeFiles,'link',{value:async(existing:string,destination:string)=>{
        displaced=existing+'.displaced';await rename(existing,displaced);await writeFile(existing,'{"foreign":true}',{flag:'wx'});return originalLink(existing,destination);
    },writable:true,configurable:true});
    try{await assert.rejects(publishAdministrativeJson(f.target,{approved:true},f.control),{code:'MAPPING_STALE'});
        assert.equal(await readFile(f.target.path,'utf8'),'{"foreign":true}');assert.deepEqual(JSON.parse(await readFile(displaced,'utf8')),{approved:true});}
    finally{Object.defineProperty(nativeFiles,'link',{value:originalLink,writable:true,configurable:true});}
});

test('administrative publication never deletes a foreign replacement at the cleanup dispatch boundary',async t=>{
    const f=await fixture(t),originalUnlink=nativeFiles.unlink,originalLink=nativeFiles.link;let temporary='',displaced='';
    Object.defineProperty(nativeFiles,'link',{value:async(from:string,to:string)=>{temporary=from;return originalLink(from,to);},writable:true,configurable:true});
    Object.defineProperty(nativeFiles,'unlink',{value:async(path:string)=>{if(path===temporary){displaced=path+'.displaced';await rename(path,displaced);await writeFile(path,'foreign-cleanup-sentinel',{flag:'wx'});}return originalUnlink(path);},writable:true,configurable:true});
    try{await publishAdministrativeJson(f.target,{approved:true},f.control);
        if(displaced)assert.equal(await readFile(temporary,'utf8'),'foreign-cleanup-sentinel');
        else assert.ok(temporary,'Publication must have used a real staged file');
        assert.deepEqual(JSON.parse(await readFile(f.target.path,'utf8')),{approved:true});}
    finally{Object.defineProperty(nativeFiles,'unlink',{value:originalUnlink,writable:true,configurable:true});Object.defineProperty(nativeFiles,'link',{value:originalLink,writable:true,configurable:true});}
});
test('administrative journal reopens complete bounded versions and rejects a gap',async t=>{
    const f=await fixture(t),journal=new AdministrativeJournal(f.target,f.control);
    assert.equal(await journal.read(),undefined);
    await journal.append({stage:'reserved'});await journal.append({stage:'db-ready'});await journal.append({stage:'complete'});
    const reopened=new AdministrativeJournal(f.target,f.control);assert.deepEqual(await reopened.read(),{stage:'complete'});assert.equal(reopened.version,3);
    await unlink(f.target.path+'.pending.000002');await assert.rejects(new AdministrativeJournal(f.target,f.control).read(),{code:'MAPPING_INVALID'});
});

test('administrative staging reuses complete bytes after a failed publication without replacing any partial slot',async t=>{
    const f=await fixture(t),nativeLink=nativeFiles.link,partial=f.target.path+'.tmp-000001';await writeFile(partial,'partial',{flag:'wx'});
    const injected=Object.assign(new Error('Injected final publication failure'),{code:'EACCES'});let first='';
    Object.defineProperty(nativeFiles,'link',{value:async(from:string)=>{first=from;throw injected;},writable:true,configurable:true});
    try{await assert.rejects(publishAdministrativeJson(f.target,{approved:'retained'},f.control),error=>error===injected);}
    finally{Object.defineProperty(nativeFiles,'link',{value:nativeLink,writable:true,configurable:true});}
    assert.equal(first,f.target.path+'.tmp-000002');const before=await nativeFiles.stat(first,{bigint:true});
    await publishAdministrativeJson(f.target,{approved:'retained'},f.control);const after=await nativeFiles.stat(f.target.path,{bigint:true});
    assert.equal(after.dev,before.dev);assert.equal(after.ino,before.ino);assert.equal(await readFile(partial,'utf8'),'partial');
    assert.deepEqual((await nativeFiles.readdir(f.directory)).sort(),['approval.json','approval.json.tmp-000001','approval.json.tmp-000002']);
});

test('administrative staging exhaustion is bounded and never overwrites retained conflict files',async t=>{
    const f=await fixture(t);for(let index=1;index<=8;index++)await writeFile(f.target.path+'.tmp-'+String(index).padStart(6,'0'),'foreign-'+index,{flag:'wx'});
    await assert.rejects(publishAdministrativeJson(f.target,{approved:true},f.control),error=>Object.getOwnPropertyDescriptor(error,'code')?.value==='RESOURCE_LIMIT');
    await assert.rejects(new AdministrativeJournal(f.target,f.control).reservePublicationCapacity(4),{code:'RESOURCE_LIMIT'});
    assert.equal((await nativeFiles.readdir(f.directory)).length,8);
    for(let index=1;index<=8;index++)assert.equal(await readFile(f.target.path+'.tmp-'+String(index).padStart(6,'0'),'utf8'),'foreign-'+index);
    await assert.rejects(readFile(f.target.path),{code:'ENOENT'});
});

test('a full staging pool still reuses exact content and rechecks remaining verification budget before link',async t=>{
    const f=await fixture(t),value={approved:true},bytes=Buffer.from(JSON.stringify(value,null,2)+'\n');
    for(let index=1;index<=8;index++)await writeFile(f.target.path+'.tmp-'+String(index).padStart(6,'0'),index===8?bytes:Buffer.alloc(bytes.length,120),{flag:'wx'});
    const before=await nativeFiles.stat(f.target.path+'.tmp-000008',{bigint:true});await publishAdministrativeJson(f.target,value,f.control);
    assert.equal((await nativeFiles.stat(f.target.path,{bigint:true})).ino,before.ino);
    const second={...f.target,path:join(f.directory,'budget.json')};await writeFile(second.path+'.tmp-000001',bytes,{flag:'wx'});
    f.control.consumeJsonRead(f.control.jsonReadCapacity-bytes.length);
    await assert.rejects(publishAdministrativeJson(second,value,f.control),{code:'RESOURCE_LIMIT'});await assert.rejects(readFile(second.path),{code:'ENOENT'});
    assert.deepEqual(await readFile(second.path+'.tmp-000001'),bytes);
});
test('administrative journal detects changed version contents and reserves capacity before another attempt',async t=>{
    const f=await fixture(t),journal=new AdministrativeJournal(f.target,f.control);await journal.append({stage:'reserved'});
    assert.throws(()=>journal.reserveVersions(64,1024),{code:'RESOURCE_LIMIT'});
    const record=JSON.parse(await readFile(journal.locator,'utf8'));record.payload={stage:'complete'};await writeFile(journal.locator,JSON.stringify(record));
    await assert.rejects(new AdministrativeJournal(f.target,f.control).read(),{code:'MAPPING_INVALID'});
});
test('administrative JSON rejects an oversized file before retaining its contents',async t=>{
    const f=await fixture(t),handle=await open(f.target.path,'wx');await handle.truncate(1024*1024+1);await handle.close();const budget={bytes:0,maximum:16*1024*1024};
    await assert.rejects(readAdministrativeJson(f.target.path,f.control,budget),{code:'RESOURCE_LIMIT'});assert.equal(budget.bytes,0);
});

test('administrative JSON and retained staging share one cumulative read limit',async t=>{
    const f=await fixture(t);await writeFile(f.target.path,'{}');f.control.consumeJsonRead(16*1024*1024-1);
    await assert.rejects(readAdministrativeJson(f.target.path,f.control,{bytes:0,maximum:16*1024*1024}),{code:'RESOURCE_LIMIT'});
    await assert.rejects(publishAdministrativeJson({...f.target,path:join(f.directory,'next.json')},{valid:true},f.control),{code:'RESOURCE_LIMIT'});
    await assert.rejects(readFile(join(f.directory,'next.json')),{code:'ENOENT'});
    assert.deepEqual(await nativeFiles.readdir(f.directory),['approval.json']);
    await assert.rejects(new AdministrativeJournal(f.target,f.control).reservePublicationCapacity(4),{code:'RESOURCE_LIMIT'});
    assert.equal(await readFile(f.target.path,'utf8'),'{}');
});
test('administrative JSON preserves a parse failure and a real-close fault together',async t=>{
    const f=await fixture(t);await writeFile(f.target.path,'{');
    const nativeOpen=nativeFiles.open,cleanup=new Error('Injected error after real handle close');
    Object.defineProperty(nativeFiles,'open',{value:async(...args:unknown[])=>{const handle=await Reflect.apply(nativeOpen,nativeFiles,args) as FileHandle;const close=handle.close.bind(handle);handle.close=async()=>{await close();throw cleanup;};return handle;},writable:true,configurable:true});
    try{await assert.rejects(readAdministrativeJson(f.target.path,f.control,{bytes:0,maximum:1024*1024}),error=>error instanceof AggregateError&&contains(error,cleanup)&&Object.getOwnPropertyDescriptor(error,'code')?.value==='INVALID_ARGUMENT');}
    finally{Object.defineProperty(nativeFiles,'open',{value:nativeOpen,writable:true,configurable:true});}
});
test('cancelled administrative JSON keeps late real handle cleanup evidence without publishing a result',async t=>{
    const f=await fixture(t);await writeFile(f.target.path,'{"valid":true}');
    const probe=await open(f.target.path,'r'),prototype=Object.getPrototypeOf(probe),read=prototype.read,nativeOpen=nativeFiles.open;await probe.close();
    let reached!:(value:void)=>void,release!:(value:void)=>void;const arrived=new Promise<void>(yes=>{reached=yes;}),barrier=new Promise<void>(yes=>{release=yes;});
    const cleanup=new Error('Injected late fault after real close');
    Object.defineProperty(prototype,'read',{value:async function(this:FileHandle,...args:unknown[]){const result=await Reflect.apply(read,this,args);reached();await barrier;return result;},writable:true,configurable:true});
    Object.defineProperty(nativeFiles,'open',{value:async(...args:unknown[])=>{const handle=await Reflect.apply(nativeOpen,nativeFiles,args) as FileHandle;const close=handle.close.bind(handle);handle.close=async()=>{await close();throw cleanup;};return handle;},writable:true,configurable:true});
    try{const pending=readAdministrativeJson(f.target.path,f.control,{bytes:0,maximum:1024*1024});await arrived;f.control.cancel('CONNECTION_CLOSED');await assert.rejects(pending,{code:'CONNECTION_CLOSED'});assert.ok(f.control.pendingIO>0);
        release();await f.control.whenIOSettled();assert.ok(f.control.lateFailures.some(error=>contains(error,cleanup)));assert.equal(f.control.pendingIO,0);}
    finally{release();await f.control.whenIOSettled();Object.defineProperty(prototype,'read',{value:read,writable:true,configurable:true});Object.defineProperty(nativeFiles,'open',{value:nativeOpen,writable:true,configurable:true});}
});
