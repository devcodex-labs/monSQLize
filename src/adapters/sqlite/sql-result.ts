import { createError } from '../../core/errors';
import type { NativeResult } from './native';

export type SQLiteSqlValue = null | string | number | bigint | Uint8Array;
export interface SQLiteSqlFormat {
    readonly rowMode: 'object' | 'array';
    readonly integers: 'safe-number' | 'bigint';
}
export interface SQLiteSqlResult {
    readonly columns: readonly string[];
    readonly rows: readonly (Record<string, SQLiteSqlValue> | readonly SQLiteSqlValue[])[];
    readonly changes: bigint;
    readonly lastInsertRowid: bigint | null;
}

/** Call with actual prepared column metadata before dispatching a write. */
export function validateSQLiteSqlColumns(columns: readonly string[], rowMode: SQLiteSqlFormat['rowMode']): void {
    if (rowMode !== 'object') return;
    const seen = new Map<string, number>();
    columns.forEach((name, index) => {
        if (seen.has(name)) {
            throw createError('SQL_RESULT_AMBIGUOUS', 'SQL object rows require distinct column names',
                { column: name, index, firstIndex: seen.get(name) });
        }
        seen.set(name, index);
    });
}

export type SQLiteSqlFormatInput = Pick<NativeResult, 'columns' | 'rows' | 'changes' | 'lastInsertRowid'>;

function decode(value: NativeResult['rows'][number][number], integers: SQLiteSqlFormat['integers']): SQLiteSqlValue {
    if (typeof value === 'bigint') {
        if (integers === 'bigint') return value;
        if (value < -9007199254740991n || value > 9007199254740991n) {
            throw createError('VALUE_DECODE_FAILED', 'SQLite integer is outside the safe number range');
        }
        return Number(value);
    }
    if (value instanceof Uint8Array) {
        const copy = new Uint8Array(value.byteLength);
        copy.set(value);
        return copy;
    }
    // SQLite REAL is the actual native number; it is never inferred from text.
    return value;
}

/** Result materialization stays inside the caller's operation/transaction boundary. */
export function formatSQLiteSqlResult(result: SQLiteSqlFormatInput, format: SQLiteSqlFormat): SQLiteSqlResult {
    validateSQLiteSqlColumns(result.columns, format.rowMode);
    const columns = Object.freeze([...result.columns]);
    const rows = result.rows.map(values => {
        if (values.length !== columns.length) throw createError('VALUE_DECODE_FAILED', 'SQLite result width does not match its columns');
        const row = values.map(value => decode(value, format.integers));
        if (format.rowMode === 'array') return Object.freeze(row);
        const object: Record<string, SQLiteSqlValue> = {};
        columns.forEach((name, index) => Object.defineProperty(object, name,
            { value: row[index], enumerable: true, configurable: true, writable: true }));
        return object;
    });
    return { columns, rows, changes: result.changes, lastInsertRowid: result.lastInsertRowid };
}
