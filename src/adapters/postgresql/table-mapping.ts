import type { ServerTableMapping, ServerValueKind } from '../../../types/sql-server';
import { createError } from '../../core/errors';
import { quoteIdentifier } from './compiler';

const types = new Map<string, ServerValueKind>([
    ['16', 'boolean'], ['17', 'binary'], ['20', 'bigint'], ['21', 'number'], ['23', 'number'],
    ['25', 'string'], ['1043', 'string'], ['1700', 'decimal-string'],
]);
const keyOpclass = new Map([['20', '3124'], ['21', '1979'], ['23', '1978'], ['25', '3126'], ['1043', '3126'], ['1700', '3125']]);
const standardCollation = new Set(['0', '100', '950', '951']);

export interface PostgreSQLTableColumn {
    readonly column: string;
    readonly type: ServerValueKind;
    readonly oid: string;
    readonly number: string;
    readonly modifier: number;
    readonly collation: string;
    readonly nullable: boolean;
    readonly generated: boolean;
    readonly hasDefault: boolean;
}

export interface PostgreSQLTableLayout {
    readonly oid: string;
    readonly signature: string;
    readonly keys: readonly PostgreSQLTableColumn[];
    readonly fields: ReadonlyMap<string, PostgreSQLTableColumn>;
    readonly required: readonly PostgreSQLTableColumn[];
    readonly unmappedWideDefaults: ReadonlySet<string>;
}

/** Only parse the fixed native guard envelope, after it has locked this relation. */
export function inspectPostgreSQLTable(mapping: ServerTableMapping, row: readonly unknown[] | undefined, established: boolean, write: boolean): PostgreSQLTableLayout {
    const reject = (reason: string): never => {
        throw createError(established ? 'MAPPING_STALE' : 'MAPPING_INVALID', 'PostgreSQL table mapping cannot be verified', { reason });
    };
    if (typeof row?.[8] !== 'string') return reject('TABLE_NOT_FOUND');
    let metadata: Record<string, unknown>;
    try { metadata = JSON.parse(row[8]); } catch { return reject('TABLE_METADATA_INVALID'); }
    if (!metadata || typeof metadata !== 'object') return reject('TABLE_METADATA_INVALID');
    const rows = (key: string, width: number): string[][] => {
        const value = metadata[key];
        if (!Array.isArray(value) || value.some(item => !Array.isArray(item) || item.length !== width)) return reject('TABLE_METADATA_INVALID');
        return value;
    };
    const base = rows('base', 10), attributes = rows('attributes', 13), constraints = rows('constraints', 10);
    const indexes = rows('indexes', 17), opclasses = rows('opclasses', 4);
    const defaults = metadata.defaults === undefined ? undefined : rows('defaults', 7);
    const literalDefaults = new Map<string, 't' | 'wide'>();
    const seenDefaults = new Set<string>();
    for (const [number, oid, literal, notNull, expression, generated, identity] of defaults ?? []) {
        if (!/^[1-9]\d*$/.test(number) || !/^[1-9]\d*$/.test(oid) || !['t', 'f', 'wide'].includes(literal) || !['t', 'f'].includes(notNull)
            || typeof expression !== 'string' && expression !== null
            || literal !== 'f' && (expression === null || generated !== '' || identity !== '')
            || seenDefaults.has(number)) return reject('TABLE_DEFAULT_METADATA_INVALID');
        seenDefaults.add(number);
        if (literal === 't' || literal === 'wide') literalDefaults.set(number, literal);
    }
    if (base.length !== 1 || base[0][0] !== row[0] || base[0].slice(1).join(',') !== 'r,p,f,f,f,2,f,f,0') return reject('TABLE_NATIVE_DEPENDENCIES');
    if (metadata.utf8 !== true) return reject('TABLE_ENCODING_UNQUALIFIED');
    if ((!established && mapping.writable !== false || write) && metadata.insertAllowed !== true) return reject('TABLE_INSERT_PERMISSION');
    if (mapping.extra) return reject('TABLE_EXTRA_UNQUALIFIED');
    if (constraints.some(k => !['p', 'u', 'n'].includes(k[0]) || k.slice(2, 8).join(',') !== 't,f,f,t,t,0')) return reject('TABLE_NATIVE_CONSTRAINT');
    const validatedNotNull = new Set(constraints.filter(k => k[0] === 'n' || k[0] === 'p').flatMap(k => k[9].slice(1, -1).split(',')));
    if (opclasses.some(k => !/^[1-9][0-9]*$/.test(k[1]) || Number(k[1]) >= 16384 || k[2] !== '11')) return reject('TABLE_NATIVE_OPCLASS');

    const physical = new Map<string, PostgreSQLTableColumn>();
    const attrNumbers = new Set<string>();
    for (const [number, column, oid, notNull, hasDefault, generated, dropped, identity, modifier, collation, inherited, hasMissing, local] of attributes) {
        if (dropped === 't') continue;
        const type = types.get(oid);
        if (!type || !standardCollation.has(collation) || inherited !== '0' || local !== 't' || hasMissing !== 'f' || notNull === 't' && !validatedNotNull.has(number)
            || generated === 'v' || (mapping.writable !== false && (generated !== '' || identity !== ''))) return reject('COLUMN_NATIVE_DEPENDENCIES');
        const defaultKind = literalDefaults.get(number);
        if (defaultKind && (hasDefault !== 't' || generated !== '' || identity !== '' || defaultKind === 'wide' && oid !== '20')) {
            return reject('TABLE_DEFAULT_METADATA_INVALID');
        }
        quoteIdentifier(column);
        physical.set(column, { column, type, oid, number, modifier: Number(modifier), collation, nullable: notNull === 'f', generated: generated !== '', hasDefault: hasDefault === 't' });
        attrNumbers.add(number);
    }
    for (const index of indexes) {
        if (index.slice(1, 5).join(',') !== '403,t,t,t' || index.slice(7, 11).join(',') !== 't,t,f,t'
            || !index[13].split(' ').every(k => attrNumbers.has(k)) || !index[15].split(' ').every(k => standardCollation.has(k))) return reject('TABLE_NATIVE_INDEX');
    }

    const compatible = (column: PostgreSQLTableColumn, kind: ServerValueKind) => column.type === kind
        || (['20', '21', '23'].includes(column.oid) && (kind === 'number' || kind === 'bigint'));
    const mapped = (name: string, type: ServerValueKind): PostgreSQLTableColumn => {
        const column = physical.get(name);
        if (!column || !compatible(column, type)) return reject('COLUMN_CODEC_MISMATCH');
        return { ...column, type };
    };
    const keys = mapping.key.columns.map((name, i) => mapped(name, mapping.key.codecs[i]));
    const ordered = keys.map(key => key.number).join(' '), classes = keys.map(key => keyOpclass.get(key.oid)).join(' ');
    const collations = keys.map(key => key.collation).join(' ');
    if (keys.some(key => key.nullable || key.generated || !keyOpclass.has(key.oid) || key.oid === '20' && key.type === 'number') || !indexes.some(i => i[5] === 't'
        && i[12] === String(keys.length) && i[13].split(' ').slice(0, keys.length).join(' ') === ordered
        && i[14] === classes && i[15] === collations)) return reject('TABLE_KEY_NOT_PROVED');
    const fields = new Map<string, PostgreSQLTableColumn>();
    if (mapping.fields) {
        for (const [name, declaration] of Object.entries(mapping.fields)) {
            const column = mapped(declaration.column, declaration.type);
            if ((declaration.nullable ?? column.nullable) !== column.nullable || (declaration.generated ?? column.generated) !== column.generated) return reject('COLUMN_DECLARATION_MISMATCH');
            fields.set(name, column);
        }
    } else {
        const keyNames = new Set(mapping.key.columns);
        for (const [name, column] of physical) {
            if (keyNames.has(name)) continue;
            if (name === '_id' || column.type === 'bigint' || column.type === 'decimal-string') return reject('COLUMN_EXPLICIT_CODEC_REQUIRED');
            fields.set(name, column);
        }
    }
    // A mapped number must be provided when the native default is outside its exact range.
    const numberFields = new Set([...fields.values()].filter(column => column.type === 'number').map(column => column.number));
    const required = [...physical.values()].filter(column => {
        if (column.nullable && !column.hasDefault) return false;
        const defaultKind = literalDefaults.get(column.number);
        return !defaultKind || defaultKind === 'wide' && numberFields.has(column.number);
    });
    const unmappedWideDefaults = new Set<string>();
    if (mapping.writable !== false) {
        const writableColumns = new Set([...keys, ...fields.values()].map(column => column.column));
        if (required.some(column => !writableColumns.has(column.column))) return reject('UNMAPPED_REQUIRED_COLUMN');
        for (const { column, number } of physical.values()) {
            if (!writableColumns.has(column) && literalDefaults.get(number) === 'wide') unmappedWideDefaults.add(column);
        }
    }
    return { oid: base[0][0], signature: JSON.stringify([base[0], attributes, defaults]), keys, fields, required, unmappedWideDefaults };
}
