import { randomUUID } from 'node:crypto';
import { types } from 'node:util';
import { createError } from '../errors';
import { attachFailureContext } from '../errors/cleanup';
import { observeSqlCancellation } from './cancellation';

const aborted=Object.getOwnPropertyDescriptor(AbortSignal.prototype,'aborted')!.get!;

/** Snapshot explicit administrative input without invoking user getters or proxies. */
export function administrativeRecord(value:unknown,keys:readonly string[],label:string):Record<string,unknown>{
    if(!value||typeof value!=='object'||types.isProxy(value))throw createError('INVALID_ARGUMENT',`${label} must be a plain data object`);
    const prototype=Object.getPrototypeOf(value);
    if(prototype!==Object.prototype&&prototype!==null)throw createError('INVALID_ARGUMENT',`${label} must be a plain data object`);
    const result:Record<string,unknown>=Object.create(null);
    for(const key of Reflect.ownKeys(value)){
        const descriptor=Object.getOwnPropertyDescriptor(value,key)!;
        if(typeof key!=='string'||!keys.includes(key)||!('value'in descriptor))throw createError('INVALID_ARGUMENT',`${label} contains an unknown field or accessor`);
        result[key]=descriptor.value;
    }
    return result;
}
export function administrativeArray(value:unknown,maximum:number,label:string):readonly unknown[]{
    if(!value||typeof value!=='object'||types.isProxy(value)||!Array.isArray(value))throw createError('INVALID_ARGUMENT',`${label} must be an array`);
    const length=Object.getOwnPropertyDescriptor(value,'length')!.value as number;
    if(length>maximum)throw createError('RESOURCE_LIMIT',`${label} exceeds its item limit`);
    if(!length)throw createError('INVALID_ARGUMENT',`${label} must not be empty`);
    const result:unknown[]=[];
    for(const key of Reflect.ownKeys(value))if(key!=='length'&&(typeof key!=='string'||!/^(0|[1-9][0-9]*)$/.test(key)||Number(key)>=length))throw createError('INVALID_ARGUMENT',`${label} contains an unsupported field`);
    for(let index=0;index<length;index++){
        const descriptor=Object.getOwnPropertyDescriptor(value,String(index));
        if(!descriptor||!('value'in descriptor))throw createError('INVALID_ARGUMENT',`${label} must contain only data elements`);
        result.push(descriptor.value);
    }
    return Object.freeze(result);
}
export function administrativeString(value:unknown,label:string,allowWhitespace=false):string{
    if(typeof value!=='string'||!value.length||!allowWhitespace&&!value.trim()||value.includes('\0'))throw createError('INVALID_ARGUMENT',`${label} must be a nonempty string`);
    return value;
}
export function administrativeTimeout(value:unknown):number{
    if(value===undefined)return 10000;
    if(typeof value!=='number'||!Number.isInteger(value)||value<1||value>300000)throw createError('INVALID_ARGUMENT','Administrative timeout must be an integer from 1 to 300000 milliseconds');
    return value;
}
export function administrativeSignal(value:unknown):AbortSignal|undefined{
    if(value===undefined)return undefined;
    try{if(!value||typeof value!=='object'||types.isProxy(value))throw undefined;aborted.call(value);return value as AbortSignal;}
    catch{throw createError('INVALID_ARGUMENT','Administrative signal must be an actual AbortSignal');}
}

/** One absolute budget and a revocable publication token. Cancellation settles
 * the caller; pending OS operations retain their own cleanup responsibility. */
export class AdministrativeControl{
    readonly deadlineMs:number;
    readonly operationId=randomUUID();
    readonly #signal?:AbortSignal;
    readonly #timer:ReturnType<typeof setTimeout>;
    readonly #stopped:Promise<never>;
    #reject!:(error:Error)=>void;
    #failure?:Error;
    readonly #pending=new Set<Promise<unknown>>();
    readonly #lateFailures:unknown[]=[];
    #jsonBytes=0;
    readonly #controller=new AbortController();
    readonly #reportLate?:(failure:unknown)=>void;
    readonly #stopObserving:()=>void;
    readonly #abort=()=>this.cancel('OPERATION_CANCELLED');
    constructor(startedAt:number,timeout:number,signal?:AbortSignal,reportLate?:(failure:unknown)=>void){
        this.deadlineMs=startedAt+timeout;this.#signal=signal;
        this.#reportLate=reportLate;
        this.#stopped=new Promise<never>((_,reject)=>{this.#reject=reject;});
        void this.#stopped.catch(()=>{});
        this.#timer=setTimeout(()=>this.cancel('QUERY_TIMEOUT'),Math.max(0,this.deadlineMs-Date.now()));
        this.#stopObserving=observeSqlCancellation(signal,this.#abort);
        if(signal&&aborted.call(signal))this.#abort();
    }
    cancel(code:'OPERATION_CANCELLED'|'QUERY_TIMEOUT'|'CONNECTION_CLOSED'):void{
        if(this.#failure)return;
        this.#failure=createError(code,'Administrative operation was stopped');this.#controller.abort();this.#reject(this.#failure);
    }
    check():void{if(!this.#failure&&this.#signal&&aborted.call(this.#signal))this.#abort();if(!this.#failure&&Date.now()>=this.deadlineMs)this.cancel('QUERY_TIMEOUT');if(this.#failure)throw this.#failure;}
    get pendingIO():number{return this.#pending.size;}
    get jsonReadCapacity():number{return Math.max(0,16*1024*1024-this.#jsonBytes);}
    consumeJsonRead(bytes:number):void{
        this.#jsonBytes+=bytes;
        if(this.#jsonBytes>16*1024*1024)throw createError('RESOURCE_LIMIT','Administrative cumulative JSON read budget exceeded');
    }
    get signal():AbortSignal{return this.#controller.signal;}
    get lateFailures():readonly unknown[]{return Object.freeze([...this.#lateFailures]);}
    async whenIOSettled():Promise<void>{await Promise.allSettled([...this.#pending]);}
    async wait<T>(operation:Promise<T>):Promise<T>{
        this.#pending.add(operation);
        const observed=operation.then(value=>{this.check();return value;},error=>{
            if(this.#failure&&error!==this.#failure){this.#lateFailures.push(error);this.#reportLate?.(error);}
            throw error;
        }).finally(()=>{this.#pending.delete(operation);});
        return Promise.race([observed,this.#stopped]);
    }
    finish():void{clearTimeout(this.#timer);this.#stopObserving();}
}
export function administrativeFailure(error:unknown,operationId=randomUUID()):Error{
    const failure=error instanceof Error?error:createError('INVALID_ARGUMENT','Administrative operation failed');
    if(!(error instanceof Error))Object.defineProperty(failure,'cause',{value:error});
    return attachFailureContext(failure,{backend:'postgresql',phase:'validate',outcome:'not-started',operationId});
}
