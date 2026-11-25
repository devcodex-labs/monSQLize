import { open,stat } from 'node:fs/promises';
import type { BigIntStats } from 'node:fs';
import { TextDecoder } from 'node:util';
import { createError } from '../../core/errors';
import { combineCleanupFailure } from '../../core/errors/cleanup';
import type { AdministrativeControl } from '../../core/runtime/administration-input';
import { reopenLocalInstallationRecordAsync,type LocalInstallation } from './catalog';

const fileLimit=1024*1024,totalLimit=16*1024*1024;
function same(left:BigIntStats,right:BigIntStats):boolean{return left.dev===right.dev&&left.ino===right.ino&&left.size===right.size&&left.mtimeNs===right.mtimeNs&&left.ctimeNs===right.ctimeNs;}
function changed():never{throw createError('MAPPING_STALE','Approved installation manifest changed during reading',{reason:'APPROVAL_MANIFEST_CHANGED'});}
/** Read the opened file, including an overflow sentinel, rather than trusting
 * a path stat followed by an unbounded read. The handle always owns cleanup. */
async function read(path:string,control:AdministrativeControl,budget:{bytes:number}):Promise<LocalInstallation>{
    control.check();
    const handle=await open(path,'r');
    let primary:unknown;let receipt:LocalInstallation|undefined;
    try{
        control.check();const before=await handle.stat({bigint:true});
        if(!before.isFile()||before.dev<=0n||before.ino<=0n)throw createError('INVALID_ARGUMENT','Approved installation manifest must be an identifiable regular file',{reason:'APPROVAL_MANIFEST_INVALID'});
        if(before.size>BigInt(Math.min(fileLimit,control.jsonReadCapacity)))throw createError('RESOURCE_LIMIT','Approved installation manifest exceeds its byte limit');
        const buffer=Buffer.allocUnsafe(fileLimit+1);let used=0;
        while(used<buffer.length){
            control.check();const result=await handle.read(buffer,used,Math.min(65536,buffer.length-used,totalLimit-budget.bytes+1,control.jsonReadCapacity+1),used);
            used+=result.bytesRead;budget.bytes+=result.bytesRead;control.consumeJsonRead(result.bytesRead);
            if(used>fileLimit||budget.bytes>totalLimit)throw createError('RESOURCE_LIMIT','Approved installation manifest byte budget exceeded');
            if(!result.bytesRead)break;
        }
        control.check();const after=await handle.stat({bigint:true});const named=await stat(path,{bigint:true});
        if(!same(before,after)||!same(after,named)||BigInt(used)!==after.size)changed();
        let parsed:unknown;
        try{parsed=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(buffer.subarray(0,used)));}
        catch(cause){throw createError('INVALID_ARGUMENT','Approved installation manifest is not valid UTF-8 JSON',{reason:'APPROVAL_MANIFEST_INVALID'},cause instanceof Error?cause:undefined);}
        control.check();receipt=await reopenLocalInstallationRecordAsync(parsed,control);control.check();
    }catch(error){primary=error;}
    try{await handle.close();}catch(cleanup){primary=primary?combineCleanupFailure(primary,cleanup,'Approval manifest read and handle cleanup failed'):cleanup;}
    if(primary)throw primary;return receipt!;
}
export async function readPostgreSQLApproval(path:string,control:AdministrativeControl,budget:{bytes:number}):Promise<LocalInstallation>{
    const operation=read(path,control,budget).catch(cause=>{
        const code=cause&&typeof cause==='object'?Object.getOwnPropertyDescriptor(cause,'code')?.value:undefined;
        if(typeof code==='string'&&/^[A-Z_]+$/.test(code)&&!['ENOENT','EACCES','EPERM','EISDIR','ENOTDIR','EBUSY','EIO','EMFILE','ENFILE'].includes(code))throw cause;
        throw createError('CONNECTION_FAILED','Approved installation manifest is unavailable',{reason:'APPROVAL_MANIFEST_UNAVAILABLE'},cause);
    });
    return control.wait(operation);
}
