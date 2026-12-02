import {createError} from '../../core/errors';
import type {PostgreSQLGate,QueryControl,PgResult} from './driver-protocol';

const rpcRows=100000,rpcBytes=67108864;
type Limits={readonly maxRows?:number;readonly maxBytes?:number};

/** Private metadata work accounting. Logical result rows keep their separate
 * public meaning; explicit execution increases can raise this cumulative fuse. */
export class PostgreSQLMetadataBudget{
    #rows:number;#bytes:number;#failure:unknown;#failed=false;#closed=false;
    constructor(limits:Limits={},private readonly parent?:PostgreSQLMetadataBudget){
        for(const value of [limits.maxRows,limits.maxBytes])if(value!==undefined&&(!Number.isSafeInteger(value)||value<1))throw createError('INVALID_ARGUMENT','Invalid internal PostgreSQL metadata allowance');
        this.#rows=Math.max(rpcRows,limits.maxRows??rpcRows);this.#bytes=Math.max(rpcBytes,limits.maxBytes??rpcBytes);
    }
    current():void{
        if(this.#closed)throw createError('INVALID_OPERATION','PostgreSQL metadata operation has already ended');
        if(this.#failed)throw createError('INVALID_OPERATION','PostgreSQL metadata accounting cannot continue after a failed probe',undefined,this.#failure instanceof Error?this.#failure:undefined);
        this.parent?.current();
    }
    limits():{readonly maxRows:number;readonly maxBytes:number}{
        this.current();if(this.parent)return this.parent.limits();if(this.#rows<1||this.#bytes<1)throw this.exhausted();
        return Object.freeze({maxRows:Math.min(rpcRows,this.#rows),maxBytes:Math.min(rpcBytes,this.#bytes)});
    }
    remaining():{readonly maxRows:number;readonly maxBytes:number}{this.current();return this.parent?.remaining()??Object.freeze({maxRows:this.#rows,maxBytes:this.#bytes});}
    charge(rows:number,bytes:number):void{
        this.current();
        if(!Number.isSafeInteger(rows)||rows<0||!Number.isSafeInteger(bytes)||bytes<0)throw createError('INVALID_OPERATION','PostgreSQL metadata usage is not a finite exact count');
        if(this.parent){this.parent.charge(rows,bytes);return;}
        if(rows>this.#rows||bytes>this.#bytes)throw this.exhausted();this.#rows-=rows;this.#bytes-=bytes;
    }
    fail(error:unknown):void{if(!this.#failed){this.#failed=true;this.#failure=error;}}
    close():void{this.#closed=true;}
    private exhausted():Error{const error=createError('RESOURCE_LIMIT','PostgreSQL cumulative metadata budget exceeded',{resource:'metadata'});this.fail(error);return error;}
}

const shared=new WeakMap<object,PostgreSQLMetadataBudget>();
const operations=new WeakMap<object,Map<string,PostgreSQLMetadataBudget>>();
export function bindPostgreSQLMetadataBudget(resource:object,budget:PostgreSQLMetadataBudget):void{
    if(shared.has(resource))throw createError('INVALID_OPERATION','PostgreSQL metadata resource already has a shared budget');shared.set(resource,budget);
}
export function releasePostgreSQLMetadataBudget(resource:object,budget:PostgreSQLMetadataBudget):void{
    if(shared.get(resource)!==budget)throw createError('INVALID_OPERATION','PostgreSQL metadata budget has no matching resource binding');shared.delete(resource);
}
export function beginPostgreSQLMetadataOperation(resource:object,operationId:string,limits?:Limits):()=>void{
    const parent=shared.get(resource);if(parent){parent.current();return()=>{};}
    let active=operations.get(resource);if(!active){active=new Map();operations.set(resource,active);}
    const existing=active.get(operationId);if(existing){existing.current();return()=>{};}
    const budget=new PostgreSQLMetadataBudget(limits);active.set(operationId,budget);
    return()=>{budget.close();if(active!.get(operationId)===budget)active!.delete(operationId);if(active!.size===0&&operations.get(resource)===active)operations.delete(resource);};
}
export function currentPostgreSQLMetadataBudget(resource:object,operationId:string):PostgreSQLMetadataBudget|undefined{
    return operations.get(resource)?.get(operationId)??shared.get(resource);
}
export function beginPostgreSQLOptionalAdmissionProbe(resource:object,operationId:string):()=>void{
    const parent=shared.get(resource);
    if(!parent)throw createError('INVALID_OPERATION','PostgreSQL optional probe requires startup admission');
    parent.current();
    let active=operations.get(resource);
    if(!active){active=new Map();operations.set(resource,active);}
    if(active.has(operationId))throw createError('INVALID_OPERATION','PostgreSQL optional probe already has a budget');
    const budget=new PostgreSQLMetadataBudget({},parent);
    active.set(operationId,budget);
    return()=>{budget.close();active.delete(operationId);if(!active.size)operations.delete(resource);};
}
/** Fixed builtin admission probes use the same cumulative accounting, without
 * requiring a server extension to establish that a namespace is empty. */
export async function queryPostgreSQLMetadata(gate:PostgreSQLGate,text:string,bindings:readonly unknown[],control:QueryControl,budget:PostgreSQLMetadataBudget):Promise<PgResult>{
    try{
        const available=budget.limits(),maxRows=Math.min(available.maxRows,Math.floor(available.maxBytes/512)),maxBytes=Math.floor(available.maxBytes/16);
        if(maxRows<1||maxBytes<1)budget.charge(0,available.maxBytes+1);
        // These fixed probes have at most thirteen columns. Reserve enough for
        // wire text, decoded strings, row arrays and bounded hash serialization
        // before the driver's retaining query sees the first data row.
        const result=await gate.query(text,bindings,{...control,limits:{maxRows,maxBytes}});
        if(Array.isArray(result))throw createError('INVALID_OPERATION','PostgreSQL metadata probe returned multiple results');
        let bytes=0;for(const row of result.rows){bytes+=64+row.length*8;for(const cell of row)if(typeof cell==='string')bytes+=Buffer.byteLength(cell,'utf8')*6;}
        budget.charge(result.rows.length,bytes);return result;
    }catch(error){budget.fail(error);throw error;}
}
