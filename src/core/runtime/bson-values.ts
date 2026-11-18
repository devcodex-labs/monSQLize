import { BSONRegExp, EJSON, ObjectId } from 'bson';
import { isPlainObject, isRegExp } from './codec-platform';

const types = {
    int32: 'Int32', double: 'Double', long: 'Long', decimal128: 'Decimal128', bsonBinary: 'Binary',
    timestamp: 'Timestamp', regexp: 'BSONRegExp', minkey: 'MinKey', maxkey: 'MaxKey',
} as const;

export function encodeBsonValue(value: object): { tag: string; payload: unknown } | undefined {
    if (value instanceof ObjectId) return { tag: 'oid', payload: value.toHexString() };
    if (isRegExp(value)) {
        const pattern: string = Object.getOwnPropertyDescriptor(RegExp.prototype, 'source')!.get!.call(value);
        const options: string = Object.getOwnPropertyDescriptor(RegExp.prototype, 'flags')!.get!.call(value);
        return { tag: 'regexp', payload: { $regularExpression: { pattern, options } } };
    }
    if (isPlainObject(value)) return undefined;
    const type = (value as { _bsontype?: string })._bsontype;
    if (type === 'ObjectId') return { tag: 'oid', payload: EJSON.serialize(value, { relaxed: false }).$oid };
    const tag = Object.entries(types).find(([, name]) => name === type)?.[0];
    if (!tag) return undefined;
    // EJSON owns exact numeric formatting, binary subtypes and unsigned timestamp components.
    return { tag, payload: EJSON.serialize(value, { relaxed: false }) };
}

export function decodeBsonValue(tag: string, payload: unknown): unknown {
    if (tag === 'oid') {
        if (typeof payload !== 'string' || !/^[0-9a-f]{24}$/.test(payload)) throw new TypeError('invalid ObjectId payload');
        return new ObjectId(payload);
    }
    if (!(tag in types)) throw new TypeError('unknown logical value tag');
    if (tag === 'regexp') {
        const expression = (payload as { $regularExpression?: { pattern?: unknown; options?: unknown } })?.$regularExpression;
        if (!expression || typeof expression.pattern !== 'string' || typeof expression.options !== 'string') {
            throw new TypeError('invalid regular expression payload');
        }
        let value: BSONRegExp | RegExp;
        try { value = new BSONRegExp(expression.pattern, expression.options); }
        catch { value = new RegExp(expression.pattern, expression.options); }
        if (JSON.stringify(encodeBsonValue(value)?.payload) !== JSON.stringify(payload)) throw new TypeError('noncanonical regular expression payload');
        return value;
    }
    const value: unknown = EJSON.deserialize(payload as Record<string, unknown>, { relaxed: false });
    if (!value || typeof value !== 'object' || (value as { _bsontype?: string })._bsontype !== types[tag as keyof typeof types]
        || JSON.stringify(encodeBsonValue(value)?.payload) !== JSON.stringify(payload)) {
        throw new TypeError('invalid canonical BSON payload');
    }
    return value;
}

export function newDocumentIdentity(): ObjectId { return new ObjectId(); }
