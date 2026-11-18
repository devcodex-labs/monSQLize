import { TextDecoder } from 'node:util';
import { createError } from '../../core/errors';
import { quoteSQLiteIdentifier, type SQLiteRead } from './mapping';

export type SQLiteTextEncoding = 'UTF-8' | 'UTF-16le' | 'UTF-16be';
export type SQLitePhysicalCell = null | bigint | number | string | Buffer;

function invalid(): never { throw createError('VALUE_DECODE_FAILED', 'SQLite physical row image is malformed'); }

export async function sqliteTextEncoding(read: SQLiteRead): Promise<SQLiteTextEncoding> {
    const encoding = (await read('PRAGMA main.encoding')).rows[0]?.[0];
    if (encoding !== 'UTF-8' && encoding !== 'UTF-16le' && encoding !== 'UTF-16be') invalid();
    return encoding;
}

/** Use only built-in SQLite SQL, including for ordinary external simple-table writers. */
export function sqlitePhysicalRowExpression(alias: string, columns: readonly string[], encoding: SQLiteTextEncoding): string {
    const chunks: string[] = [];
    for (let start = 0; start < columns.length; start += 64) {
        const cells = columns.slice(start, start + 64).map(name => {
            const value = `${quoteSQLiteIdentifier(alias)}.${quoteSQLiteIdentifier(name)}`;
            return `CASE typeof(${value}) WHEN 'null' THEN json_array('n',NULL) WHEN 'integer' THEN json_array('i',CAST(${value} AS TEXT)) WHEN 'real' THEN json_array('r',printf('%!.26g',${value})) WHEN 'text' THEN json_array('t',hex(CAST(${value} AS BLOB))) WHEN 'blob' THEN json_array('b',hex(${value})) END`;
        });
        chunks.push(`json_array(${cells.join(',')})`);
    }
    return `json_array(1,'${encoding}',json_array(${chunks.join(',')}))`;
}

/** Text bytes retain the source encoding. They are validated when the captured image is consumed. */
export function decodeSQLitePhysicalRow(payload: unknown, expectedWidth: number): readonly SQLitePhysicalCell[] {
    if (typeof payload !== 'string' || !Number.isSafeInteger(expectedWidth) || expectedWidth < 0) invalid();
    let value: unknown;
    try { value = JSON.parse(payload); } catch { return invalid(); }
    if (!Array.isArray(value) || typeof value[0] !== 'number' || !Number.isSafeInteger(value[0]) || value[0] < 1) invalid();
    if (value[0] !== 1) throw createError('CODEC_VERSION_UNSUPPORTED', 'SQLite physical row image version is unsupported');
    if (value.length !== 3 || !['UTF-8', 'UTF-16le', 'UTF-16be'].includes(value[1]) || !Array.isArray(value[2])) invalid();
    const decoder = new TextDecoder(value[1].toLowerCase(), { fatal: true, ignoreBOM: true });
    const cells: SQLitePhysicalCell[] = [];
    for (const chunk of value[2]) {
        if (!Array.isArray(chunk) || !chunk.length || chunk.length > 64) invalid();
        for (const cell of chunk) {
            if (cells.length >= expectedWidth || !Array.isArray(cell) || cell.length !== 2) invalid();
            const [kind, data] = cell;
            if (kind === 'n') {
                if (data !== null) invalid();
                cells.push(null); continue;
            }
            if (typeof data !== 'string') invalid();
            if (kind === 'i') {
                if (!/^(0|-?[1-9][0-9]*)$/.test(data)) invalid();
                const integer = BigInt(data);
                if (integer < -9223372036854775808n || integer > 9223372036854775807n) invalid();
                cells.push(integer); continue;
            }
            if (kind === 'r') {
                if (data === 'Inf' || data === '-Inf') { cells.push(data === 'Inf' ? Infinity : -Infinity); continue; }
                if (!/^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:e[+-]?[0-9]+)?$/i.test(data)) invalid();
                const number = Number(data);
                if (!Number.isFinite(number)) invalid();
                cells.push(number); continue;
            }
            if ((kind !== 't' && kind !== 'b') || !/^(?:[0-9A-F]{2})*$/.test(data)) invalid();
            const bytes = Buffer.from(data, 'hex');
            if (kind === 'b') { cells.push(bytes); continue; }
            try { cells.push(decoder.decode(bytes)); } catch { return invalid(); }
        }
    }
    if (cells.length !== expectedWidth) invalid();
    return Object.freeze(cells);
}
