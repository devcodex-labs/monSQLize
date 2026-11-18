import { types } from 'node:util';
import { createError } from '../errors';

export type SqlBindingValue = null | string | number | bigint | boolean | Uint8Array;

export interface SqlParameterSlot {
    /** Full engine parameter name, including the prefix. Null for a positional slot. */
    readonly name: string | null;
    /** SQLite ?NNN can leave unreferenced positions; those positions must bind null. */
    readonly used: boolean;
    /** Set only after the MySQL adapter proves an unsigned parameter context. */
    readonly unsigned?: boolean;
}

/** Produced by a dialect parser and checked against actual engine parameter metadata. */
export interface SqlBindingLayout {
    readonly backend: 'sqlite' | 'postgresql' | 'mysql';
    readonly style: 'positional' | 'named';
    readonly slots: readonly SqlParameterSlot[];
}

const signedMin = -9223372036854775808n;
const signedMax = 9223372036854775807n;
const unsignedMax = 18446744073709551615n;
const typedArrayLength = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'length')!.get!;
const copyBytes = Uint8Array.prototype.set;

function invalid(reason: string, position?: number): never {
    throw createError('SQL_BINDING_INVALID', 'Invalid physical SQL bindings', {
        reason, ...(position === undefined ? {} : { position }),
    });
}

function validText(value: string): boolean {
    for (let index = 0; index < value.length; index++) {
        const unit = value.charCodeAt(index);
        if (unit >= 0xd800 && unit <= 0xdbff) {
            const next = value.charCodeAt(++index);
            if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
        } else if (unit >= 0xdc00 && unit <= 0xdfff) return false;
    }
    return true;
}

function snapshotValue(value: unknown, layout: SqlBindingLayout, slot: SqlParameterSlot, position: number): SqlBindingValue {
    if (value === null) return null;
    if (typeof value === 'string') {
        if (!validText(value)) invalid('INVALID_TEXT_ENCODING', position);
        return value;
    }
    if (typeof value === 'boolean' && layout.backend !== 'sqlite') return value;
    if (typeof value === 'number') {
        if (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value))) invalid('NUMBER_OUT_OF_RANGE', position);
        return value;
    }
    if (typeof value === 'bigint') {
        const max = layout.backend === 'mysql' && slot.unsigned === true ? unsignedMax : signedMax;
        if (value < signedMin || value > max) invalid('BIGINT_OUT_OF_RANGE', position);
        return value;
    }
    if (!types.isProxy(value) && types.isUint8Array(value)) {
        try {
            // Intrinsic access avoids invoking subclass buffer/length/iterator/species accessors.
            const snapshot = new Uint8Array(typedArrayLength.call(value));
            copyBytes.call(snapshot, value);
            return snapshot;
        } catch { invalid('INVALID_BINARY_BUFFER', position); }
    }
    return invalid('PHYSICAL_VALUE_REQUIRED', position);
}

/** Snapshot before admission; never pass driver-specific implicit object conversion through. */
export function snapshotSqlBindings(input: unknown, layout: SqlBindingLayout): readonly SqlBindingValue[] {
    const { slots } = layout;
    if (input === undefined) {
        if (slots.length) invalid('BINDINGS_REQUIRED');
        return Object.freeze([]);
    }
    if (types.isProxy(input)) invalid('PROXY_FORBIDDEN');
    if (layout.style === 'positional') {
        if (!Array.isArray(input)) invalid('POSITIONAL_ARRAY_REQUIRED');
        if (input.length !== slots.length) invalid('PARAMETER_COUNT_MISMATCH');
        const descriptors = Object.getOwnPropertyDescriptors(input);
        for (const key of Reflect.ownKeys(descriptors)) {
            if (key !== 'length' && (typeof key !== 'string' || !/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= input.length)) invalid('ARRAY_PROPERTY_FORBIDDEN');
        }
        const result = slots.map((slot, index) => {
            const descriptor = descriptors[index];
            if (!descriptor || !('value' in descriptor)) invalid('DENSE_DATA_ARRAY_REQUIRED', index + 1);
            if (!slot.used && descriptor.value !== null) invalid('UNUSED_PARAMETER_MUST_BE_NULL', index + 1);
            return snapshotValue(descriptor.value, layout, slot, index + 1);
        });
        return Object.freeze(result);
    }
    if (layout.backend !== 'sqlite' || input === null || typeof input !== 'object' || Array.isArray(input)
        || ![null, Object.prototype].includes(Object.getPrototypeOf(input))) invalid('NAMED_OBJECT_REQUIRED');
    const keys = Reflect.ownKeys(input);
    const expected = new Set(slots.map(slot => slot.name));
    if (keys.length !== slots.length || keys.some(key => typeof key !== 'string' || !expected.has(key))) invalid('PARAMETER_NAME_MISMATCH');
    const result = slots.map((slot, index) => {
        if (!slot.used || slot.name === null || !/^[:@$].+$/s.test(slot.name)) invalid('INVALID_NAMED_LAYOUT');
        const descriptor = Object.getOwnPropertyDescriptor(input, slot.name);
        if (!descriptor || !('value' in descriptor)) invalid('NAMED_DATA_PROPERTY_REQUIRED', index + 1);
        return snapshotValue(descriptor.value, layout, slot, index + 1);
    });
    return Object.freeze(result);
}
