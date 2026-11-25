import {createHash} from 'node:crypto';
import {open,realpath,stat,link} from 'node:fs/promises';
import {basename,dirname,join,resolve} from 'node:path';
import {TextDecoder} from 'node:util';
import type {BigIntStats} from 'node:fs';
import {createError} from '../errors';
import {combineCleanupFailure} from '../errors/cleanup';
import type {AdministrativeControl} from '../runtime/administration-input';
import {openAdministrativeStaging,reserveAdministrativeStaging} from './administrative-staging';

export interface AdministrativeFileBudget{bytes:number;readonly maximum:number}
export interface AdministrativeFileIdentity{readonly path:string;readonly dev:string;readonly ino:string}
export interface AdministrativeFileTarget{readonly path:string;readonly parent:AdministrativeFileIdentity}
const maximumFileBytes=1024*1024;
const hash=(value:string)=>createHash('sha256').update(value).digest('hex');
const code=(error:unknown)=>error&&typeof error==='object'?Object.getOwnPropertyDescriptor(error,'code')?.value:undefined;
const same=(a:BigIntStats,b:BigIntStats)=>a.dev===b.dev&&a.ino===b.ino&&a.size===b.size&&a.mtimeNs===b.mtimeNs&&a.ctimeNs===b.ctimeNs;

/** Resolve one explicitly named directory, never a recursive inventory. */
export async function administrativeFileTarget(path:string,control:AdministrativeControl):Promise<AdministrativeFileTarget>{
    const operation=(async()=>{
        control.check();const absolute=resolve(path),parent=await realpath(dirname(absolute));control.check();
        const actual=await stat(parent,{bigint:true});control.check();
        if(!actual.isDirectory()||actual.dev<=0n||actual.ino<=0n)throw createError('CONNECTION_FAILED','Administrative directory has no actual file identity');
        return Object.freeze({path:join(parent,basename(absolute)),parent:Object.freeze({path:parent,dev:String(actual.dev),ino:String(actual.ino)})});
    })();
    return control.wait(operation);
}
export async function assertAdministrativeParent(target:AdministrativeFileTarget,control:AdministrativeControl):Promise<void>{
    const operation=(async()=>{control.check();const actual=await stat(target.parent.path,{bigint:true});control.check();
        if(!actual.isDirectory()||String(actual.dev)!==target.parent.dev||String(actual.ino)!==target.parent.ino)throw createError('MAPPING_STALE','Administrative directory identity changed');})();
    return control.wait(operation);
}

/** Only regular opened files are read, with per-file and aggregate sentinels.
 * The actual operation retains cleanup ownership after caller cancellation. */
export async function readAdministrativeJson(path:string,control:AdministrativeControl,budget:AdministrativeFileBudget):Promise<unknown>{
    const operation=(async()=>{
        control.check();const handle=await open(path,'r');let primary:unknown,result:unknown;
        try{
            control.check();const before=await handle.stat({bigint:true});
            if(!before.isFile()||before.dev<=0n||before.ino<=0n)throw createError('INVALID_ARGUMENT','Administrative JSON must be an identifiable regular file');
            if(before.size>BigInt(maximumFileBytes)||before.size>BigInt(Math.min(control.jsonReadCapacity,Math.max(0,budget.maximum-budget.bytes))))throw createError('RESOURCE_LIMIT','Administrative JSON byte budget exceeded');
            const buffer=Buffer.allocUnsafe(Math.min(maximumFileBytes+1,budget.maximum-budget.bytes+1));let used=0;
            while(used<buffer.length){control.check();const read=await handle.read(buffer,used,Math.min(65536,buffer.length-used,control.jsonReadCapacity+1),used);used+=read.bytesRead;budget.bytes+=read.bytesRead;control.consumeJsonRead(read.bytesRead);
                if(used>maximumFileBytes||budget.bytes>budget.maximum)throw createError('RESOURCE_LIMIT','Administrative JSON byte budget exceeded');if(!read.bytesRead)break;}
            control.check();const after=await handle.stat({bigint:true}),named=await stat(path,{bigint:true});control.check();
            if(!same(before,after)||!same(after,named)||BigInt(used)!==after.size)throw createError('MAPPING_STALE','Administrative JSON changed during reading');
            try{result=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(buffer.subarray(0,used)));}
            catch(cause){throw createError('INVALID_ARGUMENT','Administrative file is not valid UTF-8 JSON',undefined,cause instanceof Error?cause:undefined);}
        }catch(error){primary=error;}
        try{await handle.close();}catch(cleanup){primary=primary?combineCleanupFailure(primary,cleanup,'Administrative JSON read and handle cleanup failed'):cleanup;}
        if(primary)throw primary;return result;
    })();
    return control.wait(operation);
}
export async function readOptionalAdministrativeJson(path:string,control:AdministrativeControl,budget:AdministrativeFileBudget):Promise<{readonly present:false}|{readonly present:true;readonly value:unknown}>{
    try{return{present:true,value:await readAdministrativeJson(path,control,budget)};}catch(error){if(code(error)==='ENOENT')return{present:false};throw error;}
}

/** Sync a complete temporary file and publish without replacing an existing
 * destination. Unsupported hard-link filesystems report their actual failure. */
export async function publishAdministrativeJson(target:AdministrativeFileTarget,value:unknown,control:AdministrativeControl):Promise<void>{
    const bytes=Buffer.from(JSON.stringify(value,null,2)+'\n');
    if(bytes.length>maximumFileBytes)throw createError('RESOURCE_LIMIT','Administrative publication exceeds its byte limit');
    const requireVerificationBudget=()=>{if(control.jsonReadCapacity<bytes.length)throw createError('RESOURCE_LIMIT','Administrative publication has no remaining verification read budget');};
    const operation=(async()=>{
        requireVerificationBudget();
        await assertAdministrativeParent(target,control);control.check();
        const staged=await openAdministrativeStaging(target.path,bytes,control),temporary=staged.path,handle=staged.handle;let primary:unknown,identity:BigIntStats|undefined;
        const owned=(actual:BigIntStats)=>identity!==undefined&&actual.dev===identity.dev&&actual.ino===identity.ino&&actual.isFile();
        const changed=()=>createError('MAPPING_STALE','Administrative publication no longer refers to its synchronized file',{reason:'ADMINISTRATIVE_PUBLICATION_CHANGED'});
        try{identity=await handle.stat({bigint:true});if(!identity.isFile()||identity.dev<=0n||identity.ino<=0n)throw changed();
            if(!staged.reused){for(let position=0;position<bytes.length;){control.check();const result=await handle.write(bytes,position,Math.min(65536,bytes.length-position),position);if(!result.bytesWritten)throw createError('DATABASE_ERROR','Administrative file write made no progress');position+=result.bytesWritten;}
            }control.check();await handle.sync();control.check();
            const synchronized=await handle.stat({bigint:true}),named=await stat(temporary,{bigint:true});
            if(!owned(synchronized)||!owned(named)||synchronized.size!==BigInt(bytes.length)||!same(synchronized,named))throw changed();
            await assertAdministrativeParent(target,control);control.check();requireVerificationBudget();await link(temporary,target.path);control.check();
            const beforeRead=await handle.stat({bigint:true}),published=await stat(target.path,{bigint:true});
            if(!owned(beforeRead)||!owned(published)||beforeRead.size!==BigInt(bytes.length)||!same(beforeRead,published))throw changed();
            const observed=createHash('sha256'),buffer=Buffer.allocUnsafe(65536);let position=0;
            while(position<bytes.length){control.check();const result=await handle.read(buffer,0,Math.min(buffer.length,bytes.length-position,control.jsonReadCapacity+1),position);control.consumeJsonRead(result.bytesRead);if(!result.bytesRead)throw changed();position+=result.bytesRead;observed.update(buffer.subarray(0,result.bytesRead));}
            const afterRead=await handle.stat({bigint:true}),final=await stat(target.path,{bigint:true});control.check();
            if(!same(beforeRead,afterRead)||!same(afterRead,final)||observed.digest('hex')!==createHash('sha256').update(bytes).digest('hex'))throw changed();
            await assertAdministrativeParent(target,control);
        }catch(error){primary=error;}
        try{await handle.close();}catch(cleanup){primary=primary?combineCleanupFailure(primary,cleanup,'Administrative write and handle cleanup failed'):cleanup;}
        // Retain the bounded staging link. A path-based deletion could remove
        // somebody else's replacement between stat and unlink dispatch.
        if(primary)throw primary;
    })();
    return control.wait(operation);
}

interface JournalEnvelope{readonly format:1;readonly version:number;readonly previous:string|null;readonly payload:unknown;readonly checksum:string}
/** Append-only complete versions. A fixed 64-file range and aggregate budget
 * make recovery bounded; the caller owns the physical session lock. */
export class AdministrativeJournal{
    readonly #target:AdministrativeFileTarget;readonly #control:AdministrativeControl;
    #version=0;#checksum:string|null=null;#bytes=0;
    constructor(target:AdministrativeFileTarget,control:AdministrativeControl){this.#target=target;this.#control=control;}
    get locator():string{return this.#target.path+'.pending';}
    get version():number{return this.#version;}
    async read():Promise<unknown|undefined>{
        if(this.#version!==0)throw createError('INVALID_OPERATION','Administrative journal has already been opened');
        const budget={bytes:0,maximum:16*1024*1024};let result:unknown;let missing=false;
        for(let version=1;version<=65;version++){
            const item=await readOptionalAdministrativeJson(this.path(version),this.#control,budget);if(!item.present){missing=true;continue;}
            if(missing)throw createError('MAPPING_INVALID','Administrative journal has a missing version');
            if(version===65)throw createError('RESOURCE_LIMIT','Administrative journal version limit exceeded');
            const record=item.value as Partial<JournalEnvelope>;
            if(!record||typeof record!=='object'||Object.keys(record).length!==5||record.format!==1||record.version!==version||record.previous!==this.#checksum
                ||typeof record.checksum!=='string'||record.checksum!==hash(JSON.stringify({format:record.format,version:record.version,previous:record.previous,payload:record.payload})))throw createError('MAPPING_INVALID','Administrative journal integrity check failed');
            this.#version=version;this.#checksum=record.checksum;result=record.payload;
        }
        this.#bytes=budget.bytes;return result;
    }
    reserveVersions(count:number,payloadMaximumBytes:number):void{
        if(this.#version+count>64||this.#bytes+count*payloadMaximumBytes>16*1024*1024)throw createError('RESOURCE_LIMIT','Administrative journal has no capacity for another attempt');
    }
    async reservePublicationCapacity(count:number):Promise<void>{
        if(!Number.isInteger(count)||count<1||this.#version+count>64)throw createError('RESOURCE_LIMIT','Administrative journal has no staging capacity for another attempt');
        if(this.#control.jsonReadCapacity<(count+1)*maximumFileBytes)throw createError('RESOURCE_LIMIT','Administrative journal has no verification read capacity for another attempt');
        const operation=(async()=>{
            for(let next=this.#version+1;next<=this.#version+count;next++)await reserveAdministrativeStaging(this.path(next),this.#control);
            await reserveAdministrativeStaging(this.#target.path,this.#control);this.#control.check();
        })();
        return this.#control.wait(operation);
    }
    async append(payload:unknown):Promise<void>{
        const base={format:1 as const,version:this.#version+1,previous:this.#checksum,payload},checksum=hash(JSON.stringify(base));const record={...base,checksum};
        const bytes=Buffer.byteLength(JSON.stringify(record,null,2)+'\n');this.reserveVersions(1,bytes);
        if(bytes>maximumFileBytes)throw createError('RESOURCE_LIMIT','Administrative journal record exceeds its byte limit');
        await publishAdministrativeJson({...this.#target,path:this.path(base.version)},record,this.#control);
        this.#version=base.version;this.#checksum=checksum;this.#bytes+=bytes;
    }
    private path(version:number):string{return version===1?this.locator:this.locator+'.'+String(version).padStart(6,'0');}
}
