/** Pure validation of owned configuration data. Never invokes configuration accessors. */
import { createError, ErrorCodes } from '../errors';
import { types } from 'node:util';
import type { DbType, MonSQLizeError } from '../../../types/base';

export function invalidConfig(path: string, reason: string): never {
    throw createError(ErrorCodes.INVALID_CONFIG, 'Invalid database configuration', { path, reason });
}

export function validateConfiguration<Result>(backend: DbType, validate: () => Result): Result {
    try {
        return validate();
    } catch (error) {
        if (error instanceof Error && (error as MonSQLizeError).code === ErrorCodes.INVALID_CONFIG) {
            (error as MonSQLizeError).context = { backend, phase: 'validate', outcome: 'not-started' };
        }
        throw error;
    }
}

export function configRecord(value: unknown, path: string, allowed?: readonly string[]): Record<string, unknown> {
    if (types.isProxy(value)) invalidConfig(path, 'PROXY_FORBIDDEN');
    if (value === null || typeof value !== 'object' || Array.isArray(value)) invalidConfig(path, 'PLAIN_OBJECT_REQUIRED');
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== null && prototype !== Object.prototype) invalidConfig(path, 'PLAIN_OBJECT_REQUIRED');
    const result: Record<string, unknown> = Object.create(null);
    for (const key of Reflect.ownKeys(value)) {
        if (typeof key !== 'string') invalidConfig(path, 'STRING_KEY_REQUIRED');
        if (['__proto__', 'constructor', 'prototype'].includes(key)) invalidConfig(`${path}.${key}`, 'CONTROL_KEY_FORBIDDEN');
        const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
        if (!('value' in descriptor)) invalidConfig(`${path}.${key}`, 'ACCESSOR_FORBIDDEN');
        if (allowed && !allowed.includes(key)) invalidConfig(`${path}.${key}`, 'UNKNOWN_FIELD');
        if (descriptor.value === undefined) continue;
        result[key] = descriptor.value;
    }
    return result;
}

export function configName(value: unknown, path: string, options: { identifier?: boolean; allowWhitespace?: boolean } = {}): string {
    if (typeof value !== 'string' || value.length === 0 || (!options.allowWhitespace && !value.trim()) || value.includes('\0')) {
        invalidConfig(path, 'NONEMPTY_STRING_REQUIRED');
    }
    if (options.identifier && value.toLowerCase().startsWith('__msq_')) invalidConfig(path, 'RESERVED_IDENTIFIER');
    return value;
}

export function configBoolean(value: unknown, path: string, fallback: boolean): boolean {
    if (value === undefined) return fallback;
    if (typeof value !== 'boolean') invalidConfig(path, 'BOOLEAN_REQUIRED');
    return value;
}

export function configInteger(value: unknown, path: string, fallback: number, min: number, max: number, options: { safe?: boolean } = {}): number {
    const selected = value === undefined ? fallback : value;
    const integer = options.safe === false ? Number.isInteger(selected) : Number.isSafeInteger(selected);
    if (typeof selected !== 'number' || !integer || selected < min || selected > max) {
        invalidConfig(path, 'INTEGER_OUT_OF_RANGE');
    }
    return selected;
}

export function configEnum<const Values extends readonly string[]>(value: unknown, path: string, allowed: Values, fallback?: Values[number]): Values[number] {
    const selected = value === undefined ? fallback : value;
    if (typeof selected !== 'string' || !allowed.includes(selected)) invalidConfig(path, 'INVALID_ENUM_VALUE');
    return selected;
}

export function configArray(value: unknown, path: string): unknown[] {
    if (types.isProxy(value)) invalidConfig(path, 'PROXY_FORBIDDEN');
    if (!Array.isArray(value)) invalidConfig(path, 'ARRAY_REQUIRED');
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const result: unknown[] = [];
    for (let index = 0; index < value.length; index++) {
        const descriptor = descriptors[index];
        if (!descriptor || !('value' in descriptor)) invalidConfig(`${path}[${index}]`, 'DENSE_DATA_ARRAY_REQUIRED');
        result.push(descriptor.value);
    }
    for (const key of Reflect.ownKeys(descriptors)) {
        if (key !== 'length' && (typeof key !== 'string' || !/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= value.length)) {
            invalidConfig(path, 'ARRAY_PROPERTY_FORBIDDEN');
        }
    }
    return result;
}
