import type { GateError } from './driver-protocol';

export function property(value: unknown, name: string): unknown {
    if (!value || typeof value !== 'object') return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(value, name);
    return descriptor && 'value' in descriptor ? descriptor.value : undefined;
}
export function codeOf(value: unknown): string | undefined { const code = property(value, 'code'); return typeof code === 'string' ? code : undefined; }
export function failure(reason: string, code = 'CONNECTION_FAILED'): GateError {
    const error: GateError = new Error('PostgreSQL resource admission failed');
    error.code = code;
    error.details = Object.freeze({ reason: code === 'CONNECTION_FAILED' ? 'NATIVE_SESSION_UNCLEAN' : reason, evidence: reason });
    return error;
}
