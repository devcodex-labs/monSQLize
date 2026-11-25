import type { PostgreSQLOptions } from '../../../types/monsqlize';
import { createError } from '../../core/errors';
import type { SqlTransactionOptions } from '../../core/runtime/sql-public-transaction';
import type { SqlPublicTransactionSettings } from '../../core/runtime/sql-public-transactions';
import { logicalName, optionsRecord } from './public-input';
type Defaults=NonNullable<PostgreSQLOptions['transaction']>;
const fields=new Set(['database','pool','maxDuration','timeout','enableRetry','maxRetries','retryDelay','retryBackoff','enableCacheLock','lockCleanupInterval','readOnly','isolationLevel']);
export function postgreSQLTransactionOptions(input:SqlTransactionOptions|undefined,defaults:Defaults={},registeredDatabase?:(name:string)=>boolean):{options:SqlTransactionOptions;settings:SqlPublicTransactionSettings}{
    const value=optionsRecord(input,'PostgreSQL transaction options'),base=optionsRecord(defaults,'PostgreSQL transaction defaults');
    for(const key of ['readConcern','readPreference','causalConsistency','writeConcern'])if(value[key]!==undefined)throw createError('INVALID_ARGUMENT','Mongo transaction concern is not a PostgreSQL option',{nativeBoundary:'postgresql',field:key});
    for(const key of Object.keys(value))if(!fields.has(key))throw createError('INVALID_ARGUMENT','Unknown PostgreSQL transaction option',{field:key});
    for(const key of ['defaultReadConcern','defaultWriteConcern','defaultReadPreference'])if(base[key]!==undefined)throw createError('INVALID_CONFIG','Mongo transaction defaults are not PostgreSQL defaults',{nativeBoundary:'postgresql',field:key});
    for(const key of ['database','pool'])if(value[key]!==undefined)logicalName(value[key],`transaction ${key}`,key==='database'&&typeof value[key]==='string'&&registeredDatabase?.(value[key] as string)===true);
    const number=(input:unknown,label:string,minimum:number,integer=true):number=>{if(typeof input!=='number'||!Number.isFinite(input)||input<minimum||(integer&&!Number.isSafeInteger(input)))throw createError('INVALID_ARGUMENT',`Invalid transaction ${label}`);return input;};
    for(const key of ['timeout','maxDuration','maxRetries','retryDelay','lockCleanupInterval'])if(value[key]!==undefined)number(value[key],key,0);
    for(const key of ['defaultTimeout','maxDuration','maxRetries','retryDelay','maxStatsSamples','lockMaxDuration','lockCleanupInterval'])if(base[key]!==undefined)number(base[key],key,key==='maxStatsSamples'?1:0);
    for(const key of ['enableRetry','enableCacheLock','readOnly'])if(value[key]!==undefined&&typeof value[key]!=='boolean')throw createError('INVALID_ARGUMENT',`Invalid transaction ${key}`);
    if(base.enableRetry!==undefined&&typeof base.enableRetry!=='boolean')throw createError('INVALID_CONFIG','Invalid transaction enableRetry default');
    if(value.isolationLevel!==undefined&&!['read-committed','repeatable-read','serializable'].includes(value.isolationLevel as string))throw createError('INVALID_ARGUMENT','Invalid PostgreSQL isolation level');
    if(value.enableCacheLock===true||base.distributedLock!==undefined)throw createError('SQL_POLICY_UNRESOLVED','PostgreSQL transaction cache-lock owner is pending');
    return{options:Object.freeze(value) as SqlTransactionOptions,settings:Object.freeze({timeout:number(value.timeout??value.maxDuration??base.defaultTimeout??base.maxDuration??30000,'timeout',0),enableRetry:(value.enableRetry??base.enableRetry??true) as boolean,maxRetries:number(value.maxRetries??base.maxRetries??3,'maxRetries',0),retryDelay:number(value.retryDelay??base.retryDelay??100,'retryDelay',0),retryBackoff:number(value.retryBackoff??base.retryBackoff??2,'retryBackoff',1,false)})};
}
