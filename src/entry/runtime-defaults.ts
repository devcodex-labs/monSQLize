/**
 * Runtime public defaults builder.
 *
 * Merges the scattered optional parameters from `MonSQLizeOptions` into a single
 * immutable public defaults object, giving all capability layers (query, slow-log,
 * auto-convert, etc.) a unified source of truth and eliminating repeated
 * `options.X ?? defaultValue` compatibility logic throughout.
 */

import type { MonSQLizeOptions } from '../../types/monsqlize';
import { projectPublicDefaults } from './runtime-public-config';
export { hideRuntimeInternals, projectPublicAutoConvert, projectPublicRuntimeExtras } from './runtime-public-config';

function isPlainObject(value: unknown): value is Record<string, unknown> {
    if (value === null || typeof value !== 'object') return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

function cloneSnapshotValue(value: unknown): unknown {
    if (Array.isArray(value)) {
        return value.map(cloneSnapshotValue);
    }
    if (isPlainObject(value)) {
        const output: Record<string, unknown> = {};
        for (const [key, nested] of Object.entries(value)) {
            Object.defineProperty(output, key, { value: cloneSnapshotValue(nested), enumerable: true, writable: true, configurable: true });
        }
        return output;
    }
    return value;
}

function deepFreezeSnapshotValue<T>(value: T): T {
    if (Array.isArray(value)) {
        for (const item of value) {
            deepFreezeSnapshotValue(item);
        }
        return Object.freeze(value) as T;
    }
    if (isPlainObject(value)) {
        for (const nested of Object.values(value)) {
            deepFreezeSnapshotValue(nested);
        }
        return Object.freeze(value) as T;
    }
    return value;
}

export function buildPublicSnapshot<T extends Record<string, unknown>>(value: T): T {
    return deepFreezeSnapshotValue(cloneSnapshotValue(value) as T);
}

/**
 * Deep-merge two objects: non-undefined values from `patch` override the corresponding fields in `base`.
 * Nested objects are merged recursively without mutating the original `base` reference.
 */
function deepMerge(base: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
    const output: Record<string, unknown> = { ...base };
    for (const key of Object.keys(patch || {})) {
        const value = patch[key];
        if (value && typeof value === 'object' && !Array.isArray(value)) {
            const previous = Object.getOwnPropertyDescriptor(base, key);
            const nested = previous && 'value' in previous && isPlainObject(previous.value) ? previous.value : {};
            Object.defineProperty(output, key, { value: deepMerge(nested, value as Record<string, unknown>), enumerable: true, writable: true, configurable: true });
        } else if (value !== undefined) {
            Object.defineProperty(output, key, { value, enumerable: true, writable: true, configurable: true });
        }
    }
    return output;
}

/**
 * Build a frozen public defaults object from `MonSQLizeOptions`.
 *
 * Built-in defaults (maxTimeMS: 2000 / findLimit: 500 / slowQueryMs: 500, etc.)
 * are overridden by the corresponding options fields (undefined preserves the built-in value).
 */
export function buildPublicDefaults(options: MonSQLizeOptions): Readonly<Record<string, unknown>> {
    const cacheOptions = options.cache && typeof options.cache === 'object' && !Array.isArray(options.cache)
        ? options.cache as Record<string, unknown>
        : undefined;
    const cacheAutoInvalidate = typeof cacheOptions?.autoInvalidate === 'boolean'
        ? cacheOptions.autoInvalidate
        : options.cacheAutoInvalidate;
    const projected = projectPublicDefaults(options);
    return buildPublicSnapshot(deepMerge({
        maxTimeMS: 2000,
        findLimit: 500,
        findMaxLimit: 10000,
        findMaxSkip: 50000,
        slowQueryMs: 500,
        namespace: { scope: 'database' },
        findPageMaxLimit: 500,
        cursorSecret: undefined,
        log: { slowQueryTag: { event: 'slow_query', code: 'SLOW_QUERY' } },
    }, {
        ...projected,
        cursorSecret: options.cursorSecret === undefined ? undefined : '***',
        cacheAutoInvalidate,
    } as Record<string, unknown>));
}

export function shouldWarnUnsignedCursorSecret(options: MonSQLizeOptions): boolean {
    const warning = options.cursorSecretWarning ?? 'production';
    return !options.cursorSecret
        && (warning === 'always' || (warning === 'production' && process.env.NODE_ENV === 'production'));
}

function isEnabledDistributedLockConfig(value: unknown): boolean {
    if (value === null || typeof value !== 'object') return false;
    return (value as Record<string, unknown>).enabled !== false;
}

export function shouldWarnTransactionDistributedLock(options: MonSQLizeOptions): boolean {
    if (isEnabledDistributedLockConfig(options.transaction?.distributedLock)) return true;

    const cacheOptions = options.cache;
    if (cacheOptions === null || typeof cacheOptions !== 'object') return false;
    const nestedTransaction = (cacheOptions as Record<string, unknown>).transaction;
    if (nestedTransaction === null || typeof nestedTransaction !== 'object') return false;
    return isEnabledDistributedLockConfig((nestedTransaction as Record<string, unknown>).distributedLock);
}
