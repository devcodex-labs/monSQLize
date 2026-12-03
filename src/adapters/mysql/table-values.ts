import { createError } from '../../core/errors';
import { encodeLogicalValue } from '../../core/runtime/value-codec';
import type { MySQLTableColumn, MySQLTableLayout } from './table-mapping';

const own = (value: object, name: string) => Object.prototype.hasOwnProperty.call(value, name);

function failure(read: boolean): never {
    throw createError(read ? 'VALUE_DECODE_FAILED' : 'VALUE_ENCODE_FAILED', 'Value is outside the mapped MySQL column domain');
}

function decimal(column: Extract<MySQLTableColumn, { type: 'decimal-string' }>, value: unknown, read: boolean): string {
    const match = typeof value === 'string' ? /^(-?)([0-9]+)(?:\.([0-9]+))?$/.exec(value) : null;
    if (!match || match[0] !== value) return failure(read);
    const whole = match[2].replace(/^0+(?=\d)/, ''), fraction = match[3] ?? '';
    let scale = fraction.length;
    while (scale > 0 && fraction[scale - 1] === '0') scale--;
    const integerDigits = whole === '0' ? 0 : whole.length;
    if (integerDigits > column.precision - column.scale || scale > column.scale) return failure(read);
    if (!integerDigits && !scale) return '0';
    return match[1] + whole + (scale ? '.' + fraction.slice(0, scale) : '');
}

function convert(column: MySQLTableColumn, value: unknown, read: boolean): unknown {
    if (value === null) return column.nullable ? null : failure(read);
    switch (column.type) {
        case 'string':
            if (typeof value !== 'string' || Buffer.from(value).toString() !== value || [...value].length > column.width) return failure(read);
            return value;
        case 'binary': {
            const bytes = read && typeof value === 'string' && /^(?:[0-9a-f]{2})*$/i.test(value) ? Buffer.from(value, 'hex') : value;
            if (!(bytes instanceof Uint8Array) || bytes.byteLength > column.width) return failure(read);
            return Buffer.from(bytes);
        }
        case 'boolean':
            if (read && (value === '0' || value === '1')) return value === '1';
            if (!read && typeof value === 'boolean') return value ? 1 : 0;
            return failure(read);
        case 'decimal-string':
            return decimal(column, value, read);
        case 'number':
        case 'bigint': {
            let integer: bigint;
            if (read && typeof value === 'string' && /^-?(?:0|[1-9][0-9]*)$/.test(value)) integer = BigInt(value);
            else if (!read && column.type === 'bigint' && typeof value === 'bigint') integer = value;
            else if (!read && column.type === 'number' && typeof value === 'number' && Number.isSafeInteger(value) && !Object.is(value, -0)) integer = BigInt(value);
            else return failure(read);
            const signedLimit = 1n << BigInt(column.width - 1);
            if (column.unsigned ? integer < 0n || integer >= signedLimit * 2n : integer < -signedLimit || integer >= signedLimit) return failure(read);
            if (column.type === 'number' && !Number.isSafeInteger(Number(integer))) return failure(read);
            return column.type === 'number' ? Number(integer) : integer;
        }
        default:
            return failure(read);
    }
}

export type MySQLTableBindings = ReadonlyMap<MySQLTableColumn, unknown>;

function identity(layout: MySQLTableLayout, value: unknown): Map<MySQLTableColumn, unknown> {
    if (layout.keys.length === 1) return new Map([[layout.keys[0], convert(layout.keys[0], value, false)]]);
    if (!value || typeof value !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(value))
        || Object.keys(value).length !== layout.keys.length) return failure(false);
    const compound = value as Record<string, unknown>;
    return new Map(layout.keys.map(column => [column, own(compound, column.name) ? convert(column, compound[column.name], false) : failure(false)]));
}

export function planMySQLTableInsert(layout: MySQLTableLayout, input: Record<string, unknown>): { bindings: MySQLTableBindings; key?: MySQLTableBindings } {
    const supplied = own(input, '_id');
    const key = !supplied && layout.generatedKey ? undefined : identity(layout, supplied ? input._id : undefined);
    // Zero can ask MySQL to generate a different value depending on sql_mode.
    if (layout.generatedKey && key && (input._id === 0 || input._id === 0n)) return failure(false);
    const bindings = new Map(key);
    for (const [name, value] of Object.entries(input)) {
        if (name === '_id') continue;
        const column = layout.fields.get(name);
        if (!column) return failure(false);
        bindings.set(column, convert(column, value, false));
    }
    const provided = new Set(Array.from(bindings.keys(), column => column.name));
    if (layout.required.some(column => !provided.has(column.name))) return failure(false);
    return { bindings, key };
}

export function decodeMySQLGeneratedKey(column: MySQLTableColumn | undefined, value: unknown): MySQLTableBindings {
    if (!column?.autoIncrement || typeof value !== 'bigint' || value <= 0n) return failure(true);
    return new Map([[column, convert(column, value.toString(), true)]]);
}

export function planMySQLTablePredicate(layout: MySQLTableLayout, input: Readonly<Record<string, unknown>>): MySQLTableBindings | undefined {
    const bindings = new Map<MySQLTableColumn, unknown>();
    let possible = true;
    const put = (column: MySQLTableColumn, value: unknown) => {
        if (bindings.has(column)) return encodeLogicalValue(bindings.get(column)) === encodeLogicalValue(value);
        bindings.set(column, value);
        return true;
    };
    for (const [name, value] of Object.entries(input)) {
        const operatorValue = value && typeof value === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(value))
            && Object.keys(value).some(key => key.startsWith('$'));
        if (name === '_id' && (layout.keys.length > 1 || !operatorValue)) {
            if (![...identity(layout, value)].every(([column, binding]) => put(column, binding))) possible = false;
            continue;
        }
        const literal = layout.fields.get(name), path = name.split('.');
        const component = !literal && path[0] === '_id' && layout.keys.length > 1 && path.length === 2
            ? layout.keys.find(key => key.name === path[1]) : undefined;
        if (operatorValue || !literal && !component && path.some(part => part.startsWith('$'))) {
            throw createError('SQL_POLICY_UNRESOLVED', 'MySQL table query operator compilation is pending');
        }
        const column = literal ?? component ?? layout.fields.get(path[0]);
        if (column && !literal && !component && path.length !== 1) throw createError('SQL_POLICY_UNRESOLVED', 'Nested table equality has no qualified MySQL producer');
        if (!column && value === undefined) continue;
        if (!column || value === undefined || (value === null && !column.nullable)) {
            possible = false;
            continue;
        }
        if (!put(column, convert(column, value, false))) possible = false;
    }
    return possible ? bindings : undefined;
}

export function decodeMySQLTableRow(layout: MySQLTableLayout, row: readonly unknown[]): Record<string, unknown> {
    if (layout.keys.length + layout.fields.size !== row.length) return failure(true);
    const key = layout.keys.map((column, index) => [column.name, convert(column, row[index], true)] as const);
    let offset = key.length;
    return Object.fromEntries([['_id', key.length === 1 ? key[0][1] : Object.fromEntries(key)],
        ...Array.from(layout.fields, ([name, column]) => [name, convert(column, row[offset++], true)])]);
}
