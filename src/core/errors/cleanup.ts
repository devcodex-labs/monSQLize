import type { DatabaseErrorContext } from '../../../types/base';

function copyFailureMetadata(primary: unknown, combined: Error): void {
    if (primary !== null && (typeof primary === 'object' || typeof primary === 'function')) {
        for (const key of ['code', 'details', 'context', 'statementIndex', 'nativeCode']) {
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
