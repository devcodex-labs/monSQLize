import { types } from 'node:util';
import { createError } from '../errors';

export function assertPlainSqlInput(value: unknown, label: string): asserts value is Record<string, unknown> {
    if (!value || typeof value !== 'object' || types.isProxy(value) ||
        ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
        throw createError('INVALID_ARGUMENT', `${label} must be a plain data object`);
    }
}

export function assertSqlLogicalName(value: unknown, label: string, registered = false): asserts value is string {
    if (typeof value !== 'string' || !value.length || (!registered && !value.trim()) || value.includes('\0')) {
        throw createError('INVALID_ARGUMENT', `Invalid ${label}`);
    }
}
