import {open,lstat} from 'node:fs/promises';
import type {FileHandle} from 'node:fs/promises';
import {createError} from '../errors';
import {combineCleanupFailure} from '../errors/cleanup';
import type {AdministrativeControl} from '../runtime/administration-input';

const maximumBytes=1024*1024,slots=8;
const pathFor=(target:string,index:number)=>target+'.tmp-'+String(index).padStart(6,'0');
const errorCode=(error:unknown)=>error&&typeof error==='object'?Object.getOwnPropertyDescriptor(error,'code')?.value:undefined;
const exhausted=()=>createError('RESOURCE_LIMIT','Administrative staging slots are exhausted',{reason:'ADMINISTRATIVE_STAGING_LIMIT'});

/** Fixed names bound retained partial files. Never unlink a path after a
 * separate identity observation: Node has no inode-conditional unlink. */
export async function reserveAdministrativeStaging(target:string,control:AdministrativeControl):Promise<void>{
    let available=false;
    for(let index=1;index<=slots;index++){
        control.check();try{const actual=await lstat(pathFor(target,index),{bigint:true});if(actual.isFile()&&actual.size>BigInt(maximumBytes))throw exhausted();}catch(error){if(errorCode(error)==='ENOENT'){available=true;continue;}throw error;}
    }
    if(available)return;
    throw exhausted();
}

/** Reuse only exact synchronized content held by this actual file handle.
 * Partial or foreign content occupies its slot and is never overwritten. */
export async function openAdministrativeStaging(target:string,bytes:Buffer,control:AdministrativeControl):Promise<{path:string;handle:FileHandle;reused:boolean}>{
    for(let index=1;index<=slots;index++){
        control.check();const path=pathFor(target,index);
        try{return{path,handle:await open(path,'wx+'),reused:false};}catch(error){if(errorCode(error)!=='EEXIST')throw error;}
        const named=await lstat(path,{bigint:true});control.check();
        if(!named.isFile())continue;
        if(named.size>BigInt(maximumBytes))throw exhausted();
        if(named.size!==BigInt(bytes.length))continue;
        const handle=await open(path,'r+');let primary:unknown,matching=false;
        try{
            const before=await handle.stat({bigint:true}),buffer=Buffer.allocUnsafe(bytes.length+1);let used=0;
            if(before.dev!==named.dev||before.ino!==named.ino||before.size!==named.size||before.mtimeNs!==named.mtimeNs||before.ctimeNs!==named.ctimeNs)throw createError('MAPPING_STALE','Administrative staging changed while opening');
            while(used<buffer.length){control.check();const read=await handle.read(buffer,used,Math.min(65536,buffer.length-used,control.jsonReadCapacity+1),used);used+=read.bytesRead;control.consumeJsonRead(read.bytesRead);if(read.bytesRead===0)break;}
            const after=await handle.stat({bigint:true}),current=await lstat(path,{bigint:true});control.check();
            if(!current.isFile()||before.dev!==after.dev||before.ino!==after.ino||before.size!==after.size||before.mtimeNs!==after.mtimeNs||before.ctimeNs!==after.ctimeNs||after.dev!==current.dev||after.ino!==current.ino||after.size!==current.size||after.mtimeNs!==current.mtimeNs||after.ctimeNs!==current.ctimeNs)throw createError('MAPPING_STALE','Administrative staging changed while reading');
            matching=used===bytes.length&&buffer.subarray(0,used).equals(bytes);
            if(matching)return{path,handle,reused:true};
        }catch(error){primary=error;}
        try{await handle.close();}catch(cleanup){primary=primary?combineCleanupFailure(primary,cleanup,'Administrative staging verification and close failed'):cleanup;}
        if(primary)throw primary;
    }
    throw exhausted();
}
