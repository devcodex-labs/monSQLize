import { createHash } from 'node:crypto';
import { createError } from '../../core/errors';
import type { SQLiteValueKind } from '../../../types/sqlite';
import type { SQLiteTableLayout } from './mapping';

export interface SQLiteRowDescriptor {
    readonly version: 1;
    readonly codecVersion: 1;
    readonly physicalName: string;
    readonly schemaHash: string;
    readonly columns: readonly {
        readonly id: number; readonly name: string; readonly nullable: boolean;
        readonly generated: boolean; readonly defaultSql: string | null;
    }[];
    readonly kind: 'scalar' | 'compound';
    readonly keys: readonly { readonly name: string; readonly ordinal: number; readonly type: SQLiteValueKind }[];
    readonly fields: readonly { readonly name: string; readonly ordinal: number; readonly type: SQLiteValueKind }[];
    readonly extra: number | null;
    readonly rowid: number | null;
}

export interface SQLiteDescriptorRecord {
    readonly hash: string;
    readonly payload: string;
    readonly descriptor: SQLiteRowDescriptor;
}

const kinds: readonly string[] = ['string', 'number', 'bigint', 'boolean', 'date', 'objectId', 'binary', 'json'];

function stale(): never { throw createError('MAPPING_STALE', 'SQLite row descriptor is malformed'); }

function tuple(value: unknown, size: number): unknown[] {
    if (!Array.isArray(value) || value.length !== size) stale();
    return value;
}

function text(value: unknown, physical = false): string {
    if (typeof value !== 'string' || !value || value.includes('\0') || (physical && /[\uD800-\uDFFF]/u.test(value))) stale();
    return value;
}

function flag(value: unknown): boolean {
    if (value !== 0 && value !== 1) stale();
    return value === 1;
}

function ordinal(value: unknown, width: number): number {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value >= width) stale();
    return value;
}

function valueKind(value: unknown): SQLiteValueKind {
    if (typeof value !== 'string' || !kinds.includes(value)) stale();
    return value as SQLiteValueKind;
}

/** Decode only the captured descriptor. Current schema or alias declarations are never consulted. */
export function decodeSQLiteDescriptor(payload: unknown, expectedHash: unknown): SQLiteDescriptorRecord {
    if (typeof payload !== 'string' || typeof expectedHash !== 'string' || !/^[a-f0-9]{64}$/.test(expectedHash)) stale();
    if (createHash('sha256').update(payload).digest('hex') !== expectedHash) stale();
    let parsed: unknown;
    try { parsed = JSON.parse(payload); } catch { return stale(); }
    if (!Array.isArray(parsed) || typeof parsed[0] !== 'number' || !Number.isSafeInteger(parsed[0]) || parsed[0] < 1) stale();
    if (parsed[0] !== 1) throw createError('CODEC_VERSION_UNSUPPORTED', 'SQLite row descriptor version is unsupported');
    const data = tuple(parsed, 10);
    if (typeof data[1] !== 'number' || !Number.isSafeInteger(data[1]) || data[1] < 1) stale();
    if (data[1] !== 1) throw createError('CODEC_VERSION_UNSUPPORTED', 'SQLite row descriptor codec is unsupported');
    const physicalName = text(data[2], true);
    if (typeof data[3] !== 'string' || !/^[a-f0-9]{64}$/.test(data[3])) stale();
    if (!Array.isArray(data[4]) || !data[4].length) stale();
    const names = new Set<string>();
    let previousId = -1;
    const columns = data[4].map(value => {
        const column = tuple(value, 5);
        if (typeof column[0] !== 'number' || !Number.isSafeInteger(column[0]) || column[0] <= previousId) stale();
        previousId = column[0];
        const name = text(column[1], true);
        const folded = name.replace(/[A-Z]/g, character => character.toLowerCase());
        if (names.has(folded)) stale();
        names.add(folded);
        if (column[4] !== null && typeof column[4] !== 'string') stale();
        return Object.freeze({ id: column[0], name, nullable: flag(column[2]), generated: flag(column[3]), defaultSql: column[4] as string | null });
    });
    if (data[5] !== 'scalar' && data[5] !== 'compound') stale();
    if (!Array.isArray(data[6]) || (data[5] === 'scalar' ? data[6].length !== 1 : data[6].length < 2)) stale();
    const used = new Set<number>();
    const keyNames = new Set<string>();
    const keys = data[6].map(value => {
        const key = tuple(value, 3);
        const position = ordinal(key[1], columns.length);
        const name = text(key[0]);
        if (used.has(position) || keyNames.has(name) || columns[position].nullable) stale();
        used.add(position); keyNames.add(name);
        return Object.freeze({ name, ordinal: position, type: valueKind(key[2]) });
    });
    if (!Array.isArray(data[7])) stale();
    let previousName: string | undefined;
    const fields = data[7].map(value => {
        const field = tuple(value, 3);
        const name = text(field[0]);
        const position = ordinal(field[1], columns.length);
        if (name === '_id' || (previousName !== undefined && previousName >= name) || used.has(position)) stale();
        previousName = name; used.add(position);
        return Object.freeze({ name, ordinal: position, type: valueKind(field[2]) });
    });
    const extra = data[8] === null ? null : ordinal(data[8], columns.length);
    const rowid = data[9] === null ? null : ordinal(data[9], columns.length);
    if (extra !== null && (used.has(extra) || !columns[extra].nullable || columns[extra].generated)) stale();
    if (rowid !== null && (columns[rowid].nullable || columns[rowid].generated)) stale();
    const descriptor: SQLiteRowDescriptor = Object.freeze({ version: 1, codecVersion: 1, physicalName, schemaHash: data[3],
        columns: Object.freeze(columns), kind: data[5], keys: Object.freeze(keys), fields: Object.freeze(fields), extra, rowid });
    return Object.freeze({ hash: expectedHash, payload, descriptor });
}

export function describeSQLiteRow(layout: SQLiteTableLayout): SQLiteDescriptorRecord {
    const positions = new Map(layout.columns.map((column, index) => [column.column, index]));
    const position = (name: string) => {
        const index = positions.get(name);
        if (index === undefined) stale();
        return index;
    };
    const fields = Object.entries(layout.fields).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
    const payload = JSON.stringify([1, 1, layout.physicalName, layout.schemaHash,
        layout.columns.map(column => [column.id, column.column, Number(column.nullable), Number(column.generated), column.defaultSql]),
        layout.declaration.key.kind, layout.keys.map((key, index) => [layout.declaration.key.columns[index], position(key.column), key.type]),
        fields.map(([name, field]) => [name, position(field.column), field.type]),
        layout.extra === undefined ? null : position(layout.extra), layout.rowidColumn === undefined ? null : position(layout.rowidColumn)]);
    return decodeSQLiteDescriptor(payload, createHash('sha256').update(payload).digest('hex'));
}
