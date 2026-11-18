import { types } from 'node:util';

export const isDate = types.isDate;
export const isBytes = types.isUint8Array;
export const isRegExp = types.isRegExp;

export function isCodecResourceFailure(error: unknown): boolean {
    return error instanceof RangeError && error.message === 'Maximum call stack size exceeded';
}

export function isPlainObject(value: object): boolean {
    const prototype: unknown = Object.getPrototypeOf(value);
    if (prototype === null || prototype === Object.prototype) return true;
    if (Object.getPrototypeOf(prototype) !== null) return false;
    const constructor: unknown = Object.getOwnPropertyDescriptor(prototype, 'constructor')?.value;
    return typeof constructor === 'function'
        && Function.prototype.toString.call(constructor) === Function.prototype.toString.call(Object);
}

export function encodeBase64(value: Uint8Array): string { return Buffer.from(value).toString('base64'); }
export function decodeBase64(value: string): Uint8Array { return Buffer.from(value, 'base64'); }
export function identityText(value: string): string { return Buffer.from(value, 'utf8').toString('base64url'); }
