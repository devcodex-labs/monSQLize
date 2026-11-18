import { types } from 'node:util';
import type { SQLiteValueKind } from '../../../types/sqlite';
import { createError } from '../../core/errors';
import { decodeBsonValue, encodeBsonValue } from '../../core/runtime/bson-values';
import { decodeLogicalValue, encodeLogicalValue } from '../../core/runtime/value-codec';

type SQLiteCell = null | string | number | bigint | Buffer;

function invalid(direction: 'encode' | 'decode'): never {
    throw createError(direction === 'encode' ? 'VALUE_ENCODE_FAILED' : 'VALUE_DECODE_FAILED', 'SQLite column value does not match its codec');
}

function checkedNumber(value: number, direction: 'encode' | 'decode'): number {
    if (!Number.isFinite(value) || Object.is(value, -0) || (Number.isInteger(value) && !Number.isSafeInteger(value))) invalid(direction);
    return value;
}

/** Physical SQL cells follow the mapped column codec. Missing and undefined are handled by presence metadata. */
export function encodeSQLiteColumn(value: unknown, kind: SQLiteValueKind): SQLiteCell {
    if (value === null) return null;
    switch (kind) {
        case 'string':
            if (typeof value !== 'string' || /[\uD800-\uDFFF]/u.test(value)) invalid('encode');
            return value;
        case 'number':
            if (typeof value !== 'number') invalid('encode');
            checkedNumber(value, 'encode');
            return Number.isInteger(value) ? BigInt(value) : value;
        case 'bigint':
            if (typeof value !== 'bigint') invalid('encode');
            return value.toString();
        case 'boolean':
            if (typeof value !== 'boolean') invalid('encode');
            return value ? 1n : 0n;
        case 'date': {
            if (!types.isDate(value)) invalid('encode');
            const milliseconds = Date.prototype.getTime.call(value);
            if (!Number.isFinite(milliseconds)) invalid('encode');
            return BigInt(milliseconds);
        }
        case 'objectId': {
            if (!value || typeof value !== 'object') invalid('encode');
            let encoded: ReturnType<typeof encodeBsonValue>;
            try { encoded = encodeBsonValue(value); }
            catch { return invalid('encode'); }
            if (encoded?.tag !== 'oid' || typeof encoded.payload !== 'string' || !/^[0-9a-f]{24}$/.test(encoded.payload)) invalid('encode');
            return encoded.payload;
        }
        case 'binary':
            if (!types.isUint8Array(value)) invalid('encode');
            return Buffer.from(value);
        case 'json': return encodeLogicalValue(value);
        default: return invalid('encode');
    }
}

export function decodeSQLiteColumn(value: unknown, kind: SQLiteValueKind): unknown {
    if (value === null) return null;
    switch (kind) {
        case 'string':
            if (typeof value !== 'string' || /[\uD800-\uDFFF]/u.test(value)) invalid('decode');
            return value;
        case 'number':
            if (typeof value === 'bigint') {
                const number = Number(value);
                if (!Number.isSafeInteger(number) || BigInt(number) !== value) invalid('decode');
                return number;
            }
            if (typeof value !== 'number') invalid('decode');
            return checkedNumber(value, 'decode');
        case 'bigint':
            if (typeof value !== 'string' || !/^(0|-?[1-9][0-9]*)$/.test(value)) invalid('decode');
            return BigInt(value);
        case 'boolean':
            if (value === 0n) return false;
            if (value === 1n) return true;
            return invalid('decode');
        case 'date': {
            if (typeof value !== 'bigint' || value < -8640000000000000n || value > 8640000000000000n) invalid('decode');
            return new Date(Number(value));
        }
        case 'objectId':
            if (typeof value !== 'string' || !/^[0-9a-f]{24}$/.test(value)) invalid('decode');
            return decodeBsonValue('oid', value);
        case 'binary':
            if (!types.isUint8Array(value)) invalid('decode');
            return Buffer.from(value);
        case 'json':
            if (typeof value !== 'string') invalid('decode');
            return decodeLogicalValue(value);
        default: return invalid('decode');
    }
}
