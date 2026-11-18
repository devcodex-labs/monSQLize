import { createError } from '../../core/errors';
import { decodeLogicalValue, encodeLogicalValue } from '../../core/runtime/value-codec';
import { columnState, createRowPresence, validateRowPresence, type ColumnState, type RowPresence } from '../../core/runtime/row-presence';
import { decodeSQLiteColumn, encodeSQLiteColumn } from './column-codec';
import { quoteSQLiteIdentifier, type SQLiteTableLayout } from './mapping';
import { describeSQLiteRow, type SQLiteRowDescriptor } from './row-descriptor';

export type SQLitePresence = RowPresence;

export interface SQLiteInsertPlan {
    readonly text: string;
    readonly bindings: readonly unknown[];
    readonly presence: SQLitePresence;
}

function defineValue(output: Record<string, unknown>, name: string, value: unknown): void {
    Object.defineProperty(output, name, { value, enumerable: true, configurable: true, writable: true });
}

export function encodeSQLiteIdentity(layout: SQLiteTableLayout, identity: unknown): readonly unknown[] {
    let values: unknown[];
    if (layout.declaration.key.kind === 'scalar') values = [identity];
    else {
        const names = layout.declaration.key.columns;
        if (!identity || typeof identity !== 'object' || Array.isArray(identity) || Object.keys(identity).length !== names.length
            || names.some(name => !Object.prototype.hasOwnProperty.call(identity, name))) {
            throw createError('VALUE_ENCODE_FAILED', 'Compound identity must contain the configured key columns');
        }
        values = names.map(name => (identity as Record<string, unknown>)[name]);
    }
    return layout.keys.map((key, index) => {
        if (values[index] === null || values[index] === undefined) throw createError('VALUE_ENCODE_FAILED', 'Mapped identity components cannot be null or undefined');
        return encodeSQLiteColumn(values[index], key.type);
    });
}

/** Compile exact physical assignments while preserving defaults and generated values. */
export function planSQLiteTableInsert(layout: SQLiteTableLayout, input: Record<string, unknown>): SQLiteInsertPlan {
    const snapshot = decodeLogicalValue(encodeLogicalValue({ ...input })) as Record<string, unknown>;
    const assigned = new Map<string, unknown>();
    const presence = new Map<string, ColumnState>();
    for (const column of layout.columns) {
        presence.set(column.column, column.generated || column.defaultSql !== null || column.column === layout.rowidColumn
            || layout.keys.some(key => key.column === column.column) ? 'present' : 'missing');
    }
    if (!Object.prototype.hasOwnProperty.call(snapshot, '_id') && (layout.keys.length !== 1 || layout.keys[0].column !== layout.rowidColumn)) {
        throw createError('VALUE_ENCODE_FAILED', 'Mapped identity is required unless the physical key generates an integer rowid');
    }
    if (Object.prototype.hasOwnProperty.call(snapshot, '_id')) {
        const values = encodeSQLiteIdentity(layout, snapshot._id);
        layout.keys.forEach((key, index) => {
            if (key.generated) throw createError('MAPPING_INVALID', 'Generated key columns cannot be assigned');
            assigned.set(key.column, values[index]);
        });
    }
    const extra: Record<string, unknown> = Object.create(null);
    for (const [name, value] of Object.entries(snapshot)) {
        if (name === '_id') continue;
        const field = layout.fields[name];
        if (!field) {
            if (!layout.extra) throw createError('MAPPING_INVALID', 'Document contains a field without a physical mapping', { field: name });
            defineValue(extra, name, value);
            continue;
        }
        if (field.generated) throw createError('MAPPING_INVALID', 'Generated columns cannot be assigned', { field: name });
        if (value === undefined && field.column === layout.rowidColumn) {
            throw createError('VALIDATION_ERROR', 'Undefined cannot be stored in a non-null generated rowid column', { field: name });
        }
        assigned.set(field.column, value === undefined ? null : encodeSQLiteColumn(value, field.type));
        presence.set(field.column, value === undefined ? 'undefined' : 'present');
    }
    if (Object.keys(extra).length) {
        assigned.set(layout.extra!, encodeLogicalValue(extra));
        presence.set(layout.extra!, 'present');
    }
    const table = `main.${quoteSQLiteIdentifier(layout.physicalName)}`;
    const columns = [...assigned.keys()];
    const insert = columns.length
        ? `INSERT INTO ${table}(${columns.map(quoteSQLiteIdentifier).join(',')}) VALUES(${columns.map(() => '?').join(',')})`
        : `INSERT INTO ${table} DEFAULT VALUES`;
    return { text: `${insert} RETURNING ${layout.columns.map(column => quoteSQLiteIdentifier(column.column)).join(',')}`,
        bindings: [...assigned.values()], presence: createRowPresence(layout.columns.map(column => presence.get(column.column)!)) };
}

/** Existing/native rows have all columns present unless an authoritative presence record says otherwise. */
export function decodeSQLiteTableRow(layout: SQLiteTableLayout, values: Readonly<Record<string, unknown>>, presence?: SQLitePresence): Record<string, unknown> {
    return decodeSQLiteDescriptorRow(describeSQLiteRow(layout).descriptor, values, presence);
}

export function decodeSQLiteDescriptorRow(descriptor: SQLiteRowDescriptor, values: Readonly<Record<string, unknown>>, presence?: SQLitePresence): Record<string, unknown> {
    const states = presence === undefined ? createRowPresence(descriptor.columns.map(() => 'present'))
        : validateRowPresence(presence.version, presence.missing, presence.undefined, descriptor.columns.length);
    const required = (name: string) => {
        if (!Object.prototype.hasOwnProperty.call(values, name)) throw createError('VALUE_DECODE_FAILED', 'Mapped physical column is missing from the row');
        return values[name];
    };
    descriptor.columns.forEach((column, ordinal) => {
        const value = required(column.name);
        if (columnState(states, ordinal) !== 'present'
            && (value !== null || !column.nullable || column.generated || descriptor.rowid === ordinal)) {
            throw createError('MAPPING_STALE', 'Row presence disagrees with the physical value or column constraints');
        }
    });
    const keys = descriptor.keys.map(key => {
        if (columnState(states, key.ordinal) !== 'present') throw createError('MAPPING_STALE', 'Mapped identity has a non-present state');
        const value = decodeSQLiteColumn(required(descriptor.columns[key.ordinal].name), key.type);
        if (value === null || value === undefined) throw createError('VALUE_DECODE_FAILED', 'Mapped identity contains a null component');
        return value;
    });
    let identity: unknown = keys[0];
    if (descriptor.kind === 'compound') {
        const compound: Record<string, unknown> = {};
        descriptor.keys.forEach((key, index) => defineValue(compound, key.name, keys[index]));
        identity = compound;
    }
    const document: Record<string, unknown> = { _id: identity };
    for (const field of descriptor.fields) {
        const state = columnState(states, field.ordinal);
        if (state === 'missing') continue;
        defineValue(document, field.name, state === 'undefined' ? undefined : decodeSQLiteColumn(required(descriptor.columns[field.ordinal].name), field.type));
    }
    if (descriptor.extra !== null && columnState(states, descriptor.extra) === 'present') {
        const physical = required(descriptor.columns[descriptor.extra].name);
        if (physical !== null) {
            const extra = decodeSQLiteColumn(physical, 'json');
            if (!extra || typeof extra !== 'object' || Array.isArray(extra) || Object.getPrototypeOf(extra) !== Object.prototype) {
                throw createError('VALUE_DECODE_FAILED', 'Extra column must contain a version1 object');
            }
            for (const [name, value] of Object.entries(extra)) {
                if (name === '_id' || descriptor.fields.some(field => field.name === name)) {
                    throw createError('VALUE_DECODE_FAILED', 'Extra column conflicts with a mapped logical field');
                }
                defineValue(document, name, value);
            }
        }
    }
    return document;
}
