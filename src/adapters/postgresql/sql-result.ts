import { types } from 'node:util';
import type { SQLNativeValue, SQLResult, SQLValue } from '../../../types/sql';
import { createError } from '../../core/errors';
import { postgreSQLCommandTag } from './driver-gate';
import type { PgResult } from './driver-protocol';

export interface PostgreSQLResultFormat {
    readonly rowMode: 'object' | 'array';
    readonly integers: 'safe-number' | 'bigint';
}
export interface PostgreSQLResultField {
    readonly name: string;
    readonly dataTypeID: number;
    readonly format: 'text' | 'binary';
}

function invalid(reason: string): never { throw createError('VALUE_DECODE_FAILED', 'Invalid exact PostgreSQL SQL result', { reason }); }
const byteLength = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'length')!.get!;
function bytes(value: unknown): Uint8Array {
    if (types.isProxy(value) || !types.isUint8Array(value)) return invalid('BINARY_VALUE_REQUIRED');
    const result = new Uint8Array(byteLength.call(value)); Uint8Array.prototype.set.call(result, value); return result;
}
function descriptor(type: number, encoding: 'text' | 'binary', value: string | Uint8Array): SQLNativeValue<'postgresql'> {
    return encoding === 'text'
        ? Object.freeze({ backend: 'postgresql', type, encoding, value: value as string })
        : Object.freeze({ backend: 'postgresql', type, encoding, value: bytes(value) });
}
function integer(value: bigint, mode: PostgreSQLResultFormat['integers']): number | bigint {
    if (mode === 'bigint') return value;
    if (value < -9007199254740991n || value > 9007199254740991n) return invalid('UNSAFE_INTEGER');
    return Number(value);
}
function binaryData(text: string): Uint8Array {
    if (text.startsWith('\\x')) {
        if (!/^\\x(?:[\da-f]{2})*$/i.test(text)) return invalid('BYTEA_HEX');
        return Uint8Array.from(Buffer.from(text.slice(2), 'hex'));
    }
    const result = new Uint8Array(text.length); let length = 0;
    for (let index = 0; index < text.length; index++) {
        const code = text.charCodeAt(index);
        if (code === 92) {
            if (text[index + 1] === '\\') { result[length++] = 92; index++; }
            else if (/^[0-3][0-7]{2}$/.test(text.slice(index + 1, index + 4))) {
                result[length++] = Number.parseInt(text.slice(index + 1, index + 4), 8); index += 3;
            } else return invalid('BYTEA_ESCAPE');
        } else if (code >= 32 && code <= 126) result[length++] = code;
        else return invalid('BYTEA_ESCAPE');
    }
    return result.slice(0, length);
}
function monthDays(year: number, month: number): number {
    return month === 2 ? (year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28)
        : [4, 6, 9, 11].includes(month) ? 30 : 31;
}

/** No Date conversion: retain microseconds and PostgreSQL's complete year range. */
function utcTimestamp(text: string): string {
    const match = /^(\d{4,6})-(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d)(\.\d{1,6})?([+-])(\d\d)(?::(\d\d))?(?::(\d\d))?( BC)?$/.exec(text);
    if (!match) return invalid('TIMESTAMPTZ_TEXT_PROFILE');
    let year = Number(match[1]); let month = Number(match[2]); let day = Number(match[3]);
    if (!year) return invalid('TIMESTAMPTZ_YEAR');
    if (match[12]) year = 1 - year;
    const hour = Number(match[4]), minute = Number(match[5]), second = Number(match[6]);
    const zoneHour = Number(match[9]), zoneMinute = Number(match[10] ?? 0), zoneSecond = Number(match[11] ?? 0);
    if (month < 1 || month > 12 || day < 1 || day > monthDays(year, month)
        || hour > 23 || minute > 59 || second > 59 || zoneHour > 15 || zoneMinute > 59 || zoneSecond > 59) return invalid('TIMESTAMPTZ_COMPONENT');
    const offset = (zoneHour * 3600 + zoneMinute * 60 + zoneSecond) * (match[8] === '+' ? 1 : -1);
    let time = hour * 3600 + minute * 60 + second - offset;
    if (time < 0) {
        time += 86400; day--;
        if (!day) { if (--month === 0) { month = 12; year--; } day = monthDays(year, month); }
    } else if (time >= 86400) {
        time -= 86400; day++;
        if (day > monthDays(year, month)) { day = 1; if (++month === 13) { month = 1; year++; } }
    }
    const pad = (value: number): string => String(value).padStart(2, '0');
    const yearText = year >= 0 && year <= 9999 ? String(year).padStart(4, '0')
        : `${year < 0 ? '-' : '+'}${String(Math.abs(year)).padStart(6, '0')}`;
    return `${yearText}-${pad(month)}-${pad(day)}T${pad(Math.floor(time / 3600))}:${pad(Math.floor(time / 60) % 60)}:${pad(time % 60)}${match[7] ?? ''}Z`;
}

function decode(value: unknown, field: PostgreSQLResultField, mode: PostgreSQLResultFormat['integers']): SQLValue<'postgresql'> {
    if (value === null) return null;
    const type = field.dataTypeID;
    if (field.format === 'binary') {
        const copy = bytes(value), view = new DataView(copy.buffer, copy.byteOffset, copy.byteLength);
        if (type === 17) return copy;
        if (type === 16) { if (copy.length !== 1 || copy[0] > 1) return invalid('BINARY_BOOLEAN'); return copy[0] === 1; }
        if (type === 20 || type === 21 || type === 23) {
            if (copy.length !== (type === 20 ? 8 : type === 21 ? 2 : 4)) return invalid('BINARY_INTEGER');
            return integer(type === 20 ? view.getBigInt64(0) : BigInt(type === 21 ? view.getInt16(0) : view.getInt32(0)), mode);
        }
        // The pinned managed producer requests text. Other binary types must be
        // accompanied by exact bytes rather than a guessed text conversion.
        return descriptor(type, 'binary', copy);
    }
    if (typeof value !== 'string') return invalid('UNPARSED_TEXT_REQUIRED');
    if (type === 16) { if (value !== 't' && value !== 'f') return invalid('BOOLEAN_TEXT'); return value === 't'; }
    if (type === 20 || type === 21 || type === 23) {
        if (!/^-?(?:0|[1-9]\d*)$/.test(value)) return invalid('INTEGER_TEXT');
        const actual = BigInt(value), bits = type === 20 ? 64n : type === 21 ? 16n : 32n;
        if (actual < -(1n << (bits - 1n)) || actual >= (1n << (bits - 1n))) return invalid('INTEGER_RANGE');
        return integer(actual, mode);
    }
    if (type === 700 || type === 701) {
        if (value === 'NaN' || value === 'Infinity' || value === '-Infinity') return descriptor(type, 'text', value);
        if (!/^-?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value)) return invalid('FLOAT_TEXT');
        const number = Number(value); if (!Number.isFinite(number)) return invalid('FLOAT_RANGE'); return number;
    }
    if (type === 17) return binaryData(value);
    if (type === 1184) return value === 'infinity' || value === '-infinity' ? descriptor(type, 'text', value) : utcTimestamp(value);
    if ([18, 19, 25, 1042, 1043, 1082, 1083, 1114, 1700, 2950].includes(type)) return value;
    return descriptor(type, 'text', value);
}

/** Also used with real RowDescription before dispatch when the producer has it. */
export function validatePostgreSQLSqlColumns(fields: readonly PostgreSQLResultField[], rowMode: PostgreSQLResultFormat['rowMode']): void {
    const seen = new Set<string>();
    for (const field of fields) {
        if (typeof field.name !== 'string' || !Number.isInteger(field.dataTypeID) || field.dataTypeID < 1 || field.dataTypeID > 0xffffffff
            || field.format !== 'text' && field.format !== 'binary') return invalid('COLUMN_METADATA');
        if (rowMode === 'object' && seen.has(field.name)) throw createError('SQL_RESULT_AMBIGUOUS', 'SQL object rows require distinct column names', { column: field.name });
        seen.add(field.name);
    }
}

/** Never use pg's Number rowCount to reconstruct a possibly rounded command tag. */
export function postgreSQLChanges(result: PgResult): bigint {
    if (!result.command) return invalid('COMMAND_MISSING');
    if (!['INSERT', 'UPDATE', 'DELETE', 'MERGE'].includes(result.command)) return 0n;
    const tag = postgreSQLCommandTag(result);
    const match = result.command === 'INSERT' ? /^INSERT \d+ (0|[1-9]\d*)$/.exec(tag ?? '')
        : /^(UPDATE|DELETE|MERGE) (0|[1-9]\d*)$/.exec(tag ?? '');
    if (!match || !tag?.startsWith(`${result.command} `)) return invalid('EXACT_COMMAND_COUNT_MISSING');
    return BigInt(match[result.command === 'INSERT' ? 1 : 2]);
}

/** Materialize inside the caller's protected unit so decoding failure can roll back. */
export function formatPostgreSQLSqlResult(result: Omit<PgResult, 'fields'> & { readonly fields: readonly PostgreSQLResultField[] }, format: PostgreSQLResultFormat): SQLResult<'postgresql'> {
    validatePostgreSQLSqlColumns(result.fields, format.rowMode);
    const columns = Object.freeze(result.fields.map(field => field.name));
    const columnTypes = Object.freeze(result.fields.map(field => Object.freeze({ backend: 'postgresql' as const, type: field.dataTypeID, encoding: field.format })));
    const rows = result.rows.map(values => {
        if (values.length !== columns.length) return invalid('ROW_WIDTH');
        const decoded = values.map((value, index) => decode(value, result.fields[index], format.integers));
        if (format.rowMode === 'array') return Object.freeze(decoded);
        const row: Record<string, SQLValue<'postgresql'>> = {};
        columns.forEach((name, index) => Object.defineProperty(row, name, { value: decoded[index], enumerable: true, writable: true, configurable: true })); return row;
    });
    return { backend: 'postgresql', columns, columnTypes, rows, changes: postgreSQLChanges(result), lastInsertRowid: null, lastInsertId: null };
}
