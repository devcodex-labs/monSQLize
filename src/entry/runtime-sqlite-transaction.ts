import { createError } from '../core/errors';
import type { TransactionOptions } from '../../types/transaction';
import type { SQLiteOptions } from '../../types/monsqlize';
import type { SqlExecutionContext, SqlSourcePort } from '../core/runtime/sql-port';
import { SqlSessionOwner } from '../core/runtime/sql-session';
import { SqlPublicTransactionFacade, SqlPublicTransactions, type SqlPublicTransactionSettings } from '../core/runtime/sql-public-transactions';

export interface SQLiteTransactionOptions extends TransactionOptions { readonly database?: string; readonly pool?: string }
type Defaults = NonNullable<SQLiteOptions['transaction']>;
type Settings = SqlPublicTransactionSettings;
const fields = new Set(['database','pool','readConcern','readPreference','causalConsistency','writeConcern','maxDuration','timeout',
    'enableRetry','maxRetries','retryDelay','retryBackoff','enableCacheLock','lockCleanupInterval']);
export function sqliteTransactionOptions(input: SQLiteTransactionOptions = {}, defaults: Defaults = {}): { options: SQLiteTransactionOptions; settings: Settings } {
    if (!input || typeof input !== 'object' || ![Object.prototype,null].includes(Object.getPrototypeOf(input))) throw createError('INVALID_ARGUMENT','Transaction options must be a plain record');
    const result: Record<string, unknown> = {};
    for (const key of Reflect.ownKeys(input)) {
        const value = Object.getOwnPropertyDescriptor(input,key);
        if (typeof key !== 'string' || !fields.has(key) || !value || !('value' in value)) throw createError('INVALID_ARGUMENT','Unknown or accessor transaction option');
        if (value.value !== undefined) result[key] = value.value;
    }
    for (const key of ['database','pool']) if (result[key] !== undefined && (typeof result[key] !== 'string' || !result[key] || (result[key] as string).includes('\0'))) throw createError('INVALID_ARGUMENT',`Invalid transaction ${key}`);
    for (const key of ['readConcern','readPreference','causalConsistency','writeConcern']) if (result[key] !== undefined) throw createError('INVALID_ARGUMENT','Mongo transaction concern is not a SQLite option',{nativeBoundary:'sqlite',field:key});
    if (defaults.defaultReadConcern !== undefined || defaults.defaultWriteConcern !== undefined || defaults.defaultReadPreference !== undefined) throw createError('INVALID_CONFIG','Mongo transaction defaults are not SQLite defaults',{nativeBoundary:'sqlite'});
    const number = (value: unknown, name: string, minimum: number, integer = true): number => {
        if (typeof value !== 'number' || !Number.isFinite(value) || value < minimum || (integer && !Number.isSafeInteger(value))) throw createError('INVALID_ARGUMENT',`Invalid transaction ${name}`);
        return value;
    };
    for (const key of ['maxDuration','timeout','maxRetries','retryDelay','lockCleanupInterval']) if (result[key] !== undefined) number(result[key],key,0);
    if (result.retryBackoff !== undefined) number(result.retryBackoff,'retryBackoff',1,false);
    for (const key of ['enableRetry','enableCacheLock']) if (result[key] !== undefined && typeof result[key] !== 'boolean') throw createError('INVALID_ARGUMENT',`Invalid transaction ${key}`);
    // Positive cache locking needs the actual root cache owner; it is not a no-op.
    if (result.enableCacheLock === true) throw createError('SQL_POLICY_UNRESOLVED','SQLite transaction cache-lock owner is pending');
    const enabled = result.enableRetry ?? defaults.enableRetry ?? true;
    if (typeof enabled !== 'boolean') throw createError('INVALID_CONFIG','Invalid transaction enableRetry default');
    return { options: Object.freeze(result) as SQLiteTransactionOptions, settings: Object.freeze({
        timeout: number(result.timeout ?? result.maxDuration ?? defaults.defaultTimeout ?? defaults.maxDuration ?? 30000,'timeout',0),
        enableRetry: enabled, maxRetries: number(result.maxRetries ?? defaults.maxRetries ?? 3,'maxRetries',0),
        retryDelay: number(result.retryDelay ?? defaults.retryDelay ?? 100,'retryDelay',0),
        retryBackoff: number(result.retryBackoff ?? defaults.retryBackoff ?? 2,'retryBackoff',1,false),
    }) };
}


/** Compatibility wrappers retain existing constructor and instance identity. */
export class SQLitePublicTransaction extends SqlPublicTransactionFacade {
    constructor(owner:SqlSessionOwner,source:SqlSourcePort,context:SqlExecutionContext,timeout:number,
        settled:(transaction:SQLitePublicTransaction)=>void) {
        super('sqlite',owner,source,context,timeout,transaction=>settled(transaction));
    }
}
export class SQLitePublicTransactions extends SqlPublicTransactions<SQLiteTransactionOptions,SQLitePublicTransaction> {
    constructor(owner:SqlSessionOwner,resolve:(options:SQLiteTransactionOptions)=>{source:SqlSourcePort;context:SqlExecutionContext},defaults:Defaults={}) {
        super(owner,{backend:'sqlite',normalize:input=>sqliteTransactionOptions(input,defaults),resolve,
            createTransaction:(source,context,timeout,settled)=>new SQLitePublicTransaction(owner,source,context,timeout,settled),
            maxStatsSamples:defaults.maxStatsSamples});
    }
}
