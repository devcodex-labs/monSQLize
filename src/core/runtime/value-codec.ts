import { createError } from '../errors';
import { decodeBsonValue, encodeBsonValue } from './bson-values';
import { decodeBase64, encodeBase64, identityText, isBytes, isCodecResourceFailure, isDate, isPlainObject } from './codec-platform';

export const codecVersion = 1;
type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

function codecFailure(code: string, cause?: unknown): never {
    throw createError(code, 'Logical value does not match the version1 codec', undefined, cause instanceof Error ? cause : undefined);
}

function tagged(name: string, payload?: JsonValue): JsonValue {
    return { $msq: payload === undefined ? [codecVersion, name] : [codecVersion, name, payload] };
}

function defineValue(target: Record<string, unknown>, key: string, value: unknown): void {
    Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

function hasOwn(value: object, key: string): boolean { return Object.prototype.hasOwnProperty.call(value, key); }

function encodeValue(value: unknown, ancestors: Set<object>): JsonValue {
    if (value === undefined) return tagged('undefined');
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
    if (typeof value === 'bigint') return tagged('bigint', value.toString());
    if (typeof value === 'number') {
        if (Object.is(value, -0)) return tagged('number', '-0');
        if (!Number.isFinite(value)) return tagged('number', String(value));
        return value;
    }
    if (typeof value !== 'object') codecFailure('VALUE_ENCODE_FAILED');
    if (ancestors.has(value)) codecFailure('VALUE_ENCODE_FAILED');
    if (isDate(value)) {
        const milliseconds = Date.prototype.getTime.call(value);
        if (!Number.isFinite(milliseconds)) codecFailure('VALUE_ENCODE_FAILED');
        return tagged('date', milliseconds.toString());
    }
    if (isBytes(value)) return tagged('binary', encodeBase64(value));
    const bson = encodeBsonValue(value);
    if (bson) {
        // Do not persist a wrapper whose generated EJSON is outside its canonical type domain.
        decodeBsonValue(bson.tag, bson.payload);
        return tagged(bson.tag, bson.payload as JsonValue);
    }
    if (Object.getOwnPropertySymbols(value).length) codecFailure('VALUE_ENCODE_FAILED');
    ancestors.add(value);
    try {
        if (Array.isArray(value)) {
            const keys = Object.keys(value);
            if (keys.length !== value.length || keys.some((key, index) => key !== String(index))) codecFailure('VALUE_ENCODE_FAILED');
            const output: JsonValue[] = [];
            for (let index = 0; index < value.length; index++) output.push(encodeValue(value[index], ancestors));
            return output;
        }
        if (!isPlainObject(value)) codecFailure('VALUE_ENCODE_FAILED');
        const output: Record<string, JsonValue> = {};
        for (const key of Object.keys(value)) defineValue(output, key, encodeValue((value as Record<string, unknown>)[key], ancestors));
        return Object.keys(output).length === 1 && hasOwn(output, '$msq') ? tagged('escaped', output) : output;
    } finally { ancestors.delete(value); }
}

function decodeObject(value: Record<string, JsonValue>): Record<string, unknown> {
    const output: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) defineValue(output, key, decodeValue(item));
    return output;
}

function decimalString(value: JsonValue | undefined): string {
    if (typeof value !== 'string' || !/^(0|-?[1-9][0-9]*)$/.test(value)) codecFailure('VALUE_DECODE_FAILED');
    return value;
}

function decodeTag(value: JsonValue): unknown {
    if (!Array.isArray(value) || value.length < 2 || value.length > 3 || typeof value[1] !== 'string') codecFailure('VALUE_DECODE_FAILED');
    const [version, name, payload] = value;
    if (version !== codecVersion) codecFailure('CODEC_VERSION_UNSUPPORTED');
    if (name === 'undefined') {
        if (value.length !== 2) codecFailure('VALUE_DECODE_FAILED');
        return undefined;
    }
    if (value.length !== 3) codecFailure('VALUE_DECODE_FAILED');
    switch (name) {
        case 'escaped':
            if (!payload || typeof payload !== 'object' || Array.isArray(payload)
                || Object.keys(payload).length !== 1 || !hasOwn(payload, '$msq')) codecFailure('VALUE_DECODE_FAILED');
            return decodeObject(payload);
        case 'date': {
            const milliseconds = Number(decimalString(payload));
            const date = new Date(milliseconds);
            if (!Number.isSafeInteger(milliseconds) || !Number.isFinite(date.getTime())) codecFailure('VALUE_DECODE_FAILED');
            return date;
        }
        case 'bigint': return BigInt(decimalString(payload));
        case 'binary': {
            if (typeof payload !== 'string') codecFailure('VALUE_DECODE_FAILED');
            const bytes = decodeBase64(payload);
            if (encodeBase64(bytes) !== payload) codecFailure('VALUE_DECODE_FAILED');
            return bytes;
        }
        case 'number':
            if (payload === '-0') return -0;
            if (payload === 'NaN') return NaN;
            if (payload === 'Infinity') return Infinity;
            if (payload === '-Infinity') return -Infinity;
            codecFailure('VALUE_DECODE_FAILED');
        default: return decodeBsonValue(name, payload);
    }
}

function decodeValue(value: JsonValue): unknown {
    if (typeof value === 'number' && (!Number.isFinite(value) || Object.is(value, -0))) codecFailure('VALUE_DECODE_FAILED');
    if (value === null || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map(decodeValue);
    if (Object.keys(value).length === 1 && hasOwn(value, '$msq')) return decodeTag(value.$msq);
    return decodeObject(value);
}

/** Deterministic ordered tagged JSON. Object property order participates in document identity. */
export function encodeLogicalValue(value: unknown): string {
    try { return JSON.stringify(encodeValue(value, new Set())); }
    catch (error) {
        if (isCodecResourceFailure(error)) return codecFailure('RESOURCE_LIMIT', error);
        if ((error as { code?: string })?.code === 'VALUE_ENCODE_FAILED') throw error;
        return codecFailure('VALUE_ENCODE_FAILED', error);
    }
}

export function decodeLogicalValue(text: string): unknown {
    try { return decodeValue(JSON.parse(text) as JsonValue); }
    catch (error) {
        if (isCodecResourceFailure(error)) return codecFailure('RESOURCE_LIMIT', error);
        if (['CODEC_VERSION_UNSUPPORTED', 'VALUE_DECODE_FAILED'].includes((error as { code?: string })?.code ?? '')) throw error;
        return codecFailure('VALUE_DECODE_FAILED', error);
    }
}

export function logicalIdentity(value: unknown): string {
    return `msq1:${identityText(encodeLogicalValue(value))}`;
}

export function encodeExportValue(value: unknown): string {
    return JSON.stringify({ version: codecVersion, value: JSON.parse(encodeLogicalValue(value)) as JsonValue });
}

export function decodeExportValue(text: string): unknown {
    let envelope: Record<string, JsonValue>;
    try { envelope = JSON.parse(text) as Record<string, JsonValue>; }
    catch (error) { return codecFailure('VALUE_DECODE_FAILED', error); }
    if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope) || Object.keys(envelope).length !== 2
        || !hasOwn(envelope, 'version') || !hasOwn(envelope, 'value')) codecFailure('VALUE_DECODE_FAILED');
    if (envelope.version !== codecVersion) codecFailure('CODEC_VERSION_UNSUPPORTED');
    return decodeLogicalValue(JSON.stringify(envelope.value));
}
