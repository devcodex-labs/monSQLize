import { types as utilTypes } from 'node:util';
import { Decimal128 } from 'mongodb';

// Use the version marker read by BSON's serializer to recognize values from
// another installed BSON copy. This is a compatibility check for driver values.
const bsonVersion = Symbol.for('@@mdb.bson.version');

export function convertLegacyDecimal128(value: object): object {
    if (utilTypes.isProxy(value) || value instanceof Decimal128) return value;
    const bytes = Object.getOwnPropertyDescriptor(value, 'bytes')?.value as unknown;
    if (!utilTypes.isUint8Array(bytes) || bytes.byteLength !== 16) return value;

    const prototype = Object.getPrototypeOf(value) as object | null;
    if (!prototype || prototype === Object.prototype || utilTypes.isProxy(prototype)
        || Object.prototype.hasOwnProperty.call(value, '_bsontype') || Object.prototype.hasOwnProperty.call(value, bsonVersion)) return value;
    const base = Object.getPrototypeOf(prototype) as object | null;
    if (!base || utilTypes.isProxy(base)) return value;

    const type = Object.getOwnPropertyDescriptor(prototype, '_bsontype')?.get;
    const version = Object.getOwnPropertyDescriptor(base, bsonVersion)?.get;
    if (!type || !version || version.call(value) !== 6 || type.call(value) !== 'Decimal128') return value;

    // BSON's public Decimal128 constructor accepts the little-endian encoding.
    return new Decimal128(Buffer.from(bytes));
}

/** Normalize only BSON data positions in plain documents and arrays, copying changed branches. */
export function normalizeLegacyDecimal128<T>(value: T, forInsert = false): T {
    return normalize(value, new WeakSet(), forInsert);
}

function normalize<T>(value: T, ancestors: WeakSet<object>, forInsert = false): T {
    if (value === null || typeof value !== 'object' || utilTypes.isProxy(value) || ancestors.has(value)) return value;
    const converter = Object.getOwnPropertyDescriptor(value, 'toBSON');
    if (converter && (typeof converter.value === 'function' || converter.get)) return value;
    if (!converter && 'toBSON' in value) return value;
    const converted = convertLegacyDecimal128(value);
    if (converted !== value) return converted as T;

    const prototype = Object.getPrototypeOf(value) as object | null;
    const array = Array.isArray(value);
    if (prototype !== Object.prototype && prototype !== null && (!array || prototype !== Array.prototype)) return value;

    ancestors.add(value);
    try {
        let descriptors: Record<string, PropertyDescriptor> | undefined;
        for (const key of Object.keys(value)) {
            const descriptor = Object.getOwnPropertyDescriptor(value, key);
            if (!descriptor || !('value' in descriptor)) continue;
            const entry = normalize(descriptor.value, ancestors);
            if (entry !== descriptor.value) {
                descriptors ??= Object.getOwnPropertyDescriptors(value);
                descriptors[key] = { ...descriptor, value: entry };
            }
        }
        if (!descriptors) return value;
        if (forInsert && !array) preserveDriverIdAssignment(value as { _id?: unknown }, descriptors);
        const clone = array ? [] : Object.create(prototype) as object;
        return Object.defineProperties(clone, descriptors) as T;
    } finally {
        ancestors.delete(value);
    }
}

function preserveDriverIdAssignment(source: { _id?: unknown }, descriptors: Record<string, PropertyDescriptor>): void {
    const id = Object.prototype.hasOwnProperty.call(descriptors, '_id') ? descriptors._id : undefined;
    if (id && (!('value' in id) || id.value != null)) return;
    // The driver writes its generated ID into the input document. Mirror that
    // assignment even when the BSON payload needed a copy, including batch retries.
    descriptors._id = {
        configurable: true,
        enumerable: id?.enumerable ?? false,
        get: () => source._id,
        set(this: { _id?: unknown }, value: unknown) {
            source._id = value;
            if (!id) delete this._id;
            Object.defineProperty(this, '_id', { ...(id ?? { enumerable: true, writable: true, configurable: true }), value: source._id });
        },
    };
}
