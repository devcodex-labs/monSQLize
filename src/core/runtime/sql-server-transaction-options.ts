import { createError } from '../errors';
import { assertPlainSqlInput, assertSqlLogicalName } from './sql-public-input';
import type { SqlTransactionOptions } from './sql-public-transaction';
import type { SqlPublicTransactionSettings } from './sql-public-transactions';
import type { SqlExecutionContext } from './sql-port';

type Server = 'mysql' | 'postgresql';
type Isolation = NonNullable<SqlTransactionOptions['isolationLevel']>;
const names = { mysql: 'MySQL', postgresql: 'PostgreSQL' } as const;
const fields = new Set(['database', 'pool', 'maxDuration', 'timeout', 'enableRetry', 'maxRetries', 'retryDelay',
    'retryBackoff', 'enableCacheLock', 'lockCleanupInterval', 'readOnly', 'isolationLevel']);

export function sqlPublicOptions(value: unknown, label: string): Record<string, unknown> {
    if (value === undefined) return {};
    assertPlainSqlInput(value, label);
    const result: Record<string, unknown> = {};
    for (const key of Reflect.ownKeys(value)) {
        const property = Object.getOwnPropertyDescriptor(value, key);
        if (typeof key !== 'string' || !property || !('value' in property)) {
            throw createError('INVALID_ARGUMENT', `${label} requires string data properties`);
        }
        if (property.value !== undefined) Object.defineProperty(result, key, {
            value: property.value, enumerable: true, writable: true, configurable: true,
        });
    }
    return result;
}

function number(value: unknown, label: string, minimum: number, integer = true): number {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < minimum || (integer && !Number.isSafeInteger(value))) {
        throw createError('INVALID_ARGUMENT', `Invalid transaction ${label}`);
    }
    return value;
}

export function sqlServerTransactionOptions(backend: Server, input?: SqlTransactionOptions, defaults?: unknown,
    registeredDatabase?: (name: string) => boolean): { options: SqlTransactionOptions; settings: SqlPublicTransactionSettings } {
    const name = names[backend];
    const value = sqlPublicOptions(input, `${name} transaction options`);
    const base = sqlPublicOptions(defaults, `${name} transaction defaults`);
    for (const field of ['readConcern', 'readPreference', 'causalConsistency', 'writeConcern']) {
        if (value[field] !== undefined) throw createError('INVALID_ARGUMENT', `Mongo transaction concern is not a ${name} option`, { nativeBoundary: backend, field });
    }
    for (const field of Object.keys(value)) {
        if (!fields.has(field)) throw createError('INVALID_ARGUMENT', `Unknown ${name} transaction option`, { field });
    }
    for (const field of ['defaultReadConcern', 'defaultWriteConcern', 'defaultReadPreference']) {
        if (base[field] !== undefined) throw createError('INVALID_CONFIG', `Mongo transaction defaults are not ${name} defaults`, { nativeBoundary: backend, field });
    }
    for (const key of ['database', 'pool']) {
        const selection = value[key];
        if (selection !== undefined) assertSqlLogicalName(selection, `transaction ${key}`,
            key === 'database' && typeof selection === 'string' && registeredDatabase?.(selection) === true);
    }
    for (const key of ['timeout', 'maxDuration', 'maxRetries', 'retryDelay', 'lockCleanupInterval']) {
        if (value[key] !== undefined) number(value[key], key, 0);
    }
    for (const key of ['defaultTimeout', 'maxDuration', 'maxRetries', 'retryDelay', 'maxStatsSamples', 'lockMaxDuration', 'lockCleanupInterval']) {
        if (base[key] !== undefined) number(base[key], key, key === 'maxStatsSamples' ? 1 : 0);
    }
    for (const key of ['enableRetry', 'enableCacheLock', 'readOnly']) {
        if (value[key] !== undefined && typeof value[key] !== 'boolean') throw createError('INVALID_ARGUMENT', `Invalid transaction ${key}`);
    }
    if (base.enableRetry !== undefined && typeof base.enableRetry !== 'boolean') throw createError('INVALID_CONFIG', 'Invalid transaction enableRetry default');
    if (value.isolationLevel !== undefined && !['read-committed', 'repeatable-read', 'serializable'].includes(value.isolationLevel as string)) {
        throw createError('INVALID_ARGUMENT', `Invalid ${name} isolation level`);
    }
    if (value.enableCacheLock === true || base.distributedLock !== undefined) throw createError('SQL_POLICY_UNRESOLVED', `${name} transaction cache-lock owner is pending`);
    return {
        options: Object.freeze(value) as SqlTransactionOptions,
        settings: Object.freeze({
            timeout: number(value.timeout ?? value.maxDuration ?? base.defaultTimeout ?? base.maxDuration ?? 30000, 'timeout', 0),
            enableRetry: (value.enableRetry ?? base.enableRetry ?? true) as boolean,
            maxRetries: number(value.maxRetries ?? base.maxRetries ?? 3, 'maxRetries', 0),
            retryDelay: number(value.retryDelay ?? base.retryDelay ?? 100, 'retryDelay', 0),
            retryBackoff: number(value.retryBackoff ?? base.retryBackoff ?? 2, 'retryBackoff', 1, false),
        }),
    };
}

const profileKey = Symbol('server-transaction-profile');
const profiles = new WeakMap<object, { backend: Server; context: SqlExecutionContext; isolation: Isolation; readOnly: boolean }>();

export function bindSqlServerTransaction(backend: Server, context: SqlExecutionContext,
    options: Pick<SqlTransactionOptions, 'readOnly' | 'isolationLevel'>): SqlExecutionContext {
    const readOnly = context.readOnly === true || options.readOnly === true;
    const receipt = Object.freeze({});
    profiles.set(receipt, { backend, context, readOnly, isolation: options.isolationLevel ?? 'read-committed' });
    return Object.freeze({ ...context, readOnly, [profileKey]: receipt });
}

export function sqlServerTransactionProfile(backend: Server, context: SqlExecutionContext, sourceReadonly: boolean):
    { readonly isolation: Isolation; readonly readOnly: boolean } | undefined {
    const receipt = Object.getOwnPropertyDescriptor(context, profileKey)?.value;
    if (receipt === undefined) return undefined;
    const profile = profiles.get(receipt);
    const prior = profile?.context;
    if (profile?.backend !== backend || !prior || prior.source !== context.source || prior.runtimeId !== context.runtimeId ||
        prior.leaseId !== context.leaseId || prior.scopeGeneration !== context.scopeGeneration || profile.readOnly !== (context.readOnly === true)) {
        throw createError('TRANSACTION_SCOPE_MISMATCH', `${names[backend]} transaction profile has no actual scope receipt`);
    }
    return { isolation: profile.isolation, readOnly: sourceReadonly || profile.readOnly };
}
