import { createError } from '../../core/errors';
import type { SqlExecutionContext } from '../../core/runtime/sql-port';
import type { SqlTransactionOptions } from '../../core/runtime/sql-public-transaction';
const key=Symbol('postgresql-private-transaction-profile');
interface Profile {readonly source:SqlExecutionContext['source'];readonly runtimeId:string;readonly leaseId:string;readonly generation:number;readonly readOnly:boolean;readonly isolation?:SqlTransactionOptions['isolationLevel']}
const profiles=new WeakMap<object,Profile>();
export function bindPostgreSQLTransaction(context:SqlExecutionContext,options:Pick<SqlTransactionOptions,'readOnly'|'isolationLevel'>):SqlExecutionContext {
    const readOnly=context.readOnly===true||options.readOnly===true;const receipt=Object.freeze({});
    profiles.set(receipt,{source:context.source,runtimeId:context.runtimeId,leaseId:context.leaseId,generation:context.scopeGeneration,readOnly,isolation:options.isolationLevel});
    return Object.freeze({...context,readOnly,[key]:receipt});
}
export function postgreSQLTransactionExpectation(context:SqlExecutionContext,sourceReadonly:boolean):{readonly isolation:NonNullable<Profile['isolation']>;readonly readOnly:boolean}|undefined {
    const receipt=Object.getOwnPropertyDescriptor(context,key)?.value;
    if(receipt===undefined)return undefined;
    const profile=profiles.get(receipt);if(!profile||profile.source!==context.source||profile.runtimeId!==context.runtimeId||profile.leaseId!==context.leaseId||profile.generation!==context.scopeGeneration||profile.readOnly!==(context.readOnly===true))throw createError('TRANSACTION_SCOPE_MISMATCH','PostgreSQL transaction profile has no actual scope receipt');
    return{isolation:profile.isolation??'read-committed',readOnly:sourceReadonly||profile.readOnly};
}
export function postgreSQLBegin(context:SqlExecutionContext,sourceReadonly:boolean):string {
    const expectation=postgreSQLTransactionExpectation(context,sourceReadonly),isolation=expectation?.isolation;
    const text=isolation==='read-committed'?' READ COMMITTED':isolation==='repeatable-read'?' REPEATABLE READ':isolation==='serializable'?' SERIALIZABLE':undefined;
    if(isolation!==undefined&&text===undefined)throw createError('INVALID_ARGUMENT','Unknown PostgreSQL isolation level');
    return 'BEGIN'+(text?' ISOLATION LEVEL'+text:'')+(sourceReadonly||context.readOnly?' READ ONLY':expectation?' READ WRITE':'');
}
