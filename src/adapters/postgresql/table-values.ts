import { createError } from '../../core/errors';
import { physicalBytes } from './catalog';
import type { PostgreSQLTableColumn, PostgreSQLTableLayout } from './table-mapping';

const integers = new Map([['20', 63n], ['21', 15n], ['23', 31n]]);
const has = (value: object, key: string) => Object.prototype.hasOwnProperty.call(value, key);
function valueFailure(read: boolean): never {
    throw createError(read ? 'VALUE_DECODE_FAILED' : 'VALUE_ENCODE_FAILED', 'Value is outside the mapped PostgreSQL column domain');
}

function decimal(column: PostgreSQLTableColumn, value: string, read: boolean): string {
    const match = /^(-?)([0-9]+)(?:\.([0-9]+))?$/.exec(value);
    if (!match) return valueFailure(read);
    const whole = match[2].replace(/^0+(?=\d)/, '');
    const fraction = (match[3] ?? '').replace(/0+$/, '');
    const zero = whole === '0' && !fraction;
    if (whole.length > 131072 || fraction.length > 16383) return valueFailure(read);
    if (column.modifier >= 4 && !zero) {
        const modifier = column.modifier - 4, precision = modifier >> 16, scale = ((modifier & 2047) ^ 1024) - 1024;
        const first = (whole + fraction).search(/[1-9]/);
        if (whole.length - first > precision - scale || (scale >= 0 ? fraction.length > scale
            : fraction.length !== 0 || !whole.endsWith('0'.repeat(-scale)))) return valueFailure(read);
    }
    return `${zero ? '' : match[1]}${whole}${fraction ? `.${fraction}` : ''}`;
}

function convert(column: PostgreSQLTableColumn, value: unknown, read: boolean): unknown {
    if (value === null) return column.nullable ? null : valueFailure(read);
    switch (column.type) {
        case 'string':
            if (typeof value !== 'string' || value.includes('\0') || Buffer.from(value).toString() !== value
                || (column.modifier >= 4 && [...value].length > column.modifier - 4)) return valueFailure(read);
            return value;
        case 'number':
        case 'bigint': {
            let n: bigint;
            if (read && typeof value === 'string' && /^-?(?:0|[1-9][0-9]*)$/.test(value)) n = BigInt(value);
            else if (!read && column.type === 'bigint' && typeof value === 'bigint') n = value;
            else if (!read && column.type === 'number' && typeof value === 'number' && Number.isSafeInteger(value) && !Object.is(value, -0)) n = BigInt(value);
            else return valueFailure(read);
            const limit = 1n << integers.get(column.oid)!;
            if (n < -limit || n >= limit || (column.type === 'number' && !Number.isSafeInteger(Number(n)))) return valueFailure(read);
            return column.type === 'number' ? Number(n) : n;
        }
        case 'boolean':
            if (read && (value === 't' || value === 'f')) return value === 't';
            if (!read && typeof value === 'boolean') return value;
            return valueFailure(read);
        case 'binary':
            if (read) return typeof value === 'string' ? physicalBytes('\\x' + value) : valueFailure(true);
            if (value instanceof Uint8Array) return value;
            return valueFailure(read);
        case 'decimal-string':
            return typeof value === 'string' ? decimal(column, value, read) : valueFailure(read);
        default:
            return valueFailure(read);
    }
}

function keyValues(layout: PostgreSQLTableLayout, id: unknown): unknown[] {
    if (layout.keys.length === 1) return [convert(layout.keys[0], id, false)];
    if (!id || typeof id !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(id)) || Object.keys(id).length !== layout.keys.length) return valueFailure(false);
    const compound = id as Record<string, unknown>;
    return layout.keys.map(key => has(compound, key.column) ? convert(key, compound[key.column], false) : valueFailure(false));
}

export function postgreSQLTableInsert(layout: PostgreSQLTableLayout, input: Record<string, unknown>): ReadonlyMap<string, unknown> {
    const key = keyValues(layout, has(input, '_id') ? input._id : undefined);
    const values = new Map(layout.keys.map((column, i) => [column.column, key[i]]));
    for (const [name, value] of Object.entries(input)) {
        if (name === '_id') continue;
        const column = layout.fields.get(name);
        if (!column || column.generated) return valueFailure(false);
        values.set(column.column, convert(column, value, false));
    }
    if (layout.required.some(column => !values.has(column.column))) return valueFailure(false);
    return values;
}

export function postgreSQLTablePredicates(layout: PostgreSQLTableLayout, query: Readonly<Record<string, unknown>>): ReadonlyMap<string, unknown> | undefined {
    const values = new Map<string, unknown>();
    let possible = true;
    const put = (column: PostgreSQLTableColumn, value: unknown): boolean => {
        if (values.has(column.column)) return values.get(column.column) === value;
        values.set(column.column, value);
        return true;
    };
    for (const [name, expected] of Object.entries(query)) {
        const operatorValue = expected && typeof expected === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(expected))
            && Object.keys(expected).some(key => key.startsWith('$'));
        if (name === '_id' && (layout.keys.length > 1 || !operatorValue)) {
            const keys = keyValues(layout, expected);
            if (!layout.keys.every((column, index) => put(column, keys[index]))) possible = false;
            continue;
        }
        const literal = layout.fields.get(name), path = name.split('.');
        const component = !literal && path[0] === '_id' && layout.keys.length > 1 && path.length === 2
            ? layout.keys.find(key => key.column === path[1]) : undefined;
        if (operatorValue || !literal && !component && path.some(part => part.startsWith('$'))) {
            throw createError('SQL_POLICY_UNRESOLVED', 'PostgreSQL table query operator compilation is pending');
        }
        const column = literal ?? component ?? layout.fields.get(path[0]);
        if (column && !literal && !component && path.length !== 1) throw createError('SQL_POLICY_UNRESOLVED', 'Nested table equality has no qualified PostgreSQL producer');
        if (!column || expected === undefined || expected === null && !column.nullable) {
            if (!column && expected === undefined) continue;
            possible = false;
            continue;
        }
        if (!put(column, convert(column, expected, false))) possible = false;
    }
    return possible ? values : undefined;
}

export function postgreSQLTableDocument(layout: PostgreSQLTableLayout, row: readonly unknown[]): Record<string, unknown> {
    if (row.length !== layout.keys.length + layout.fields.size) return valueFailure(true);
    const key = layout.keys.map((column, index) => [column.column, convert(column, row[index], true)] as const);
    const id = key.length === 1 ? key[0][1] : Object.fromEntries(key);
    let index = key.length;
    return Object.fromEntries([['_id', id], ...Array.from(layout.fields, ([name, column]) => [name, convert(column, row[index++], true)])]);
}
