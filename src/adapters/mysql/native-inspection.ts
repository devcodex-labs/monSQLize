import {types} from 'node:util';
import {createError} from '../../core/errors';

/** Inspect native state without evaluating caller-replaceable accessors. */
export function nativeData(object: unknown, key: PropertyKey): unknown {
    if (!object || typeof object !== 'object' && typeof object !== 'function' || types.isProxy(object)) throw invalid();
    const descriptor = Object.getOwnPropertyDescriptor(object, key);
    if (!descriptor) return undefined;
    if (!('value' in descriptor) || types.isProxy(descriptor.value)) throw invalid();
    return descriptor.value;
}
function invalid(): Error { return createError('CONNECTION_FAILED', 'Native MySQL state has an altered inspection profile', {reason: 'NATIVE_SESSION_UNCLEAN'}); }
export function nativeQueueEmpty(queue: unknown): boolean {
    if (!queue || typeof queue !== 'object' || types.isProxy(queue)) throw invalid();
    for (const key of Reflect.ownKeys(queue)) {
        if (typeof key !== 'string' || !['_head', '_tail', '_mask', '_list'].includes(key)) throw invalid();
        nativeData(queue, key);
    }
    const head = nativeData(queue, '_head'), tail = nativeData(queue, '_tail');
    if (!Number.isSafeInteger(head) || !Number.isSafeInteger(tail) || (head as number) < 0 || (tail as number) < 0) throw invalid();
    return head === tail;
}
export interface NativeTransportHandle { readonly key: symbol; readonly value: unknown; }
export function nativeTransportHandle(stream: object): NativeTransportHandle {
    if (types.isProxy(stream)) throw invalid();
    const keys = Reflect.ownKeys(stream).filter((key): key is symbol => typeof key === 'symbol' && key.description === 'kHandle');
    if (keys.length !== 1) throw invalid();
    return Object.freeze({key: keys[0]!, value: nativeData(stream, keys[0]!)});
}
