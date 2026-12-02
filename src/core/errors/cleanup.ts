import { types } from 'node:util';
import type { DatabaseErrorContext } from '../../../types/base';

function copyFailureMetadata(primary: unknown, combined: Error): void {
    if (primary !== null && (typeof primary === 'object' || typeof primary === 'function') && !types.isProxy(primary)) {
        for (const key of ['code', 'details', 'context', 'statementIndex', 'nativeCode']) {
            const descriptor = Object.getOwnPropertyDescriptor(primary, key);
            if (descriptor && 'value' in descriptor) {
                Object.defineProperty(combined, key, { value: descriptor.value, enumerable: descriptor.enumerable, writable: true, configurable: true });
            }
        }
        for (const key of Object.getOwnPropertySymbols(primary)) {
            const descriptor = Object.getOwnPropertyDescriptor(primary, key);
            if (descriptor && 'value' in descriptor) {
                Object.defineProperty(combined, key, { value: descriptor.value, enumerable: descriptor.enumerable, writable: true, configurable: true });
            }
        }
    }
}

/** Preserve the primary failure and both causes when cleanup also fails. */
export function combineCleanupFailure(primary: unknown, cleanup: unknown, message: string): AggregateError {
    const combined = new AggregateError([primary, cleanup], message);
    copyFailureMetadata(primary, combined);
    Object.defineProperty(combined, 'cause', { value: primary });
    return combined;
}

/** Preserve an already delivered error while adding an enclosing operation's
 * context. Aggregate members and the original error remain observable. */
export function copyFailureContext(error: Error, context: DatabaseErrorContext): Error {
    const message = Object.getOwnPropertyDescriptor(error, 'message');
    const text = message && 'value' in message && typeof message.value === 'string' ? message.value : 'Database operation failed';
    const members = Object.getOwnPropertyDescriptor(error, 'errors');
    const wrapped = error instanceof AggregateError && members && 'value' in members && Array.isArray(members.value)
        ? new AggregateError(members.value, text) : new Error(text);
    copyFailureMetadata(error, wrapped);
    Object.defineProperty(wrapped, 'cause', {value: error});
    Object.defineProperty(wrapped, 'context', {value: context, enumerable: true, writable: true, configurable: true});
    return wrapped;
}

/** A frozen user error must remain observable when the operation adds its settlement context. */
export function attachFailureContext(error: Error, context: DatabaseErrorContext): Error {
    const descriptor = Object.getOwnPropertyDescriptor(error, 'context');
    if ((descriptor && 'value' in descriptor && descriptor.writable) || (!descriptor && Object.isExtensible(error))) {
        Object.defineProperty(error, 'context', { value: context, enumerable: descriptor?.enumerable ?? true,
            writable: true, configurable: descriptor?.configurable ?? true });
        return error;
    }
    const message = Object.getOwnPropertyDescriptor(error, 'message');
    const wrapped = new Error(message && 'value' in message && typeof message.value === 'string' ? message.value : 'Database operation failed');
    copyFailureMetadata(error, wrapped);
    Object.defineProperty(wrapped, 'cause', { value: error });
    Object.defineProperty(wrapped, 'context', { value: context, enumerable: true, writable: true, configurable: true });
    return wrapped;
}

/** Keep the primary failure observable when native settlement attestation must
 * be added to a frozen error or a non-configurable evidence property. */
export function attachFailureEvidence(error: Error, key: symbol, value: unknown): Error {
    const descriptor = Object.getOwnPropertyDescriptor(error, key);
    if ((!descriptor && Object.isExtensible(error)) || descriptor?.configurable || descriptor && 'value' in descriptor && descriptor.writable) {
        Object.defineProperty(error, key, { value });
        return error;
    }
    const message = Object.getOwnPropertyDescriptor(error, 'message');
    const wrapped = new Error(message && 'value' in message && typeof message.value === 'string' ? message.value : 'Database operation failed');
    copyFailureMetadata(error, wrapped);
    Object.defineProperty(wrapped, 'cause', { value: error });
    Object.defineProperty(wrapped, key, { value });
    return wrapped;
}
