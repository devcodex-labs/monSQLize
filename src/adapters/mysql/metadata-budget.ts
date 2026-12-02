import {AsyncLocalStorage} from 'node:async_hooks';
import {createError} from '../../core/errors';
import type {SqlExecutionContext} from '../../core/runtime/sql-port';
import type {MySQLResourceOwner} from './owner';
import type {MySQLManifestLimits} from './catalog-manifest';

interface Frame {readonly owner:MySQLResourceOwner;readonly operationId:string;readonly budget:MySQLMetadataBudget}
const frames=new AsyncLocalStorage<Frame>();

/** Conservative retained/wire metadata accounting, separate from business rows.
 * It is not a process RSS bound or a limit on server-side query execution. */
export class MySQLMetadataBudget {
    #bytes:number;#rows:number;#failed=false;
    constructor(limits:MySQLManifestLimits){
        if(!Number.isSafeInteger(limits.maxBytes)||limits.maxBytes<1||!Number.isSafeInteger(limits.maxRows)||limits.maxRows<1)throw createError('INVALID_ARGUMENT','MySQL metadata allowances must be positive integers');
        this.#bytes=limits.maxBytes;this.#rows=limits.maxRows;
    }
    private refuse():never {this.#failed=true;throw createError('RESOURCE_LIMIT','MySQL cumulative metadata allowance is exhausted',{resource:'metadata'});}
    recordFailure(error:unknown):void {
        if(!error||typeof error!=='object')return;
        const code=Object.getOwnPropertyDescriptor(error,'code'),details=Object.getOwnPropertyDescriptor(error,'details');
        if(code&&'value'in code&&code.value==='RESOURCE_LIMIT'&&details&&'value'in details&&details.value&&Object.getOwnPropertyDescriptor(details.value,'resource')?.value==='metadata')this.#failed=true;
    }
    assert():void {if(this.#failed)this.refuse();}
    canAfford(bytes:number,rows:number):boolean {this.assert();return bytes<=this.#bytes&&rows<=this.#rows;}
    bytes(count:number):void {this.assert();if(!Number.isSafeInteger(count)||count<0||count>this.#bytes)this.refuse();this.#bytes-=count;}
    rows(count:number):void {this.assert();if(!Number.isSafeInteger(count)||count<0||count>this.#rows)this.refuse();this.#rows-=count;}
    /** Prepaid fixed response plus a conservative binary/UTF-16/tree multiplier.
     * SQL CASE applies this byte ceiling before the blob reaches the driver. */
    blobAllowance():number {this.bytes(256);return Math.floor(this.#bytes/16);}
    blob(count:number):void {if(!Number.isSafeInteger(count)||count<0||count>Math.floor(this.#bytes/16))this.refuse();this.bytes(count*16);}
}

export function withMySQLMetadataBudget<T>(owner:MySQLResourceOwner,context:SqlExecutionContext,limits:MySQLManifestLimits,action:(budget:MySQLMetadataBudget)=>Promise<T>):Promise<T>{
    const prior=frames.getStore();
    const run=async(budget:MySQLMetadataBudget):Promise<T>=>{budget.assert();try{const value=await action(budget);budget.assert();return value;}catch(error){budget.recordFailure(error);throw error;}};
    if(prior?.owner===owner&&prior.operationId===context.operationId)return run(prior.budget);
    const budget=new MySQLMetadataBudget(limits);
    return frames.run({owner,operationId:context.operationId,budget},()=>run(budget));
}
