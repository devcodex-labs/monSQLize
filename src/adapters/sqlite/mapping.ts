import { createHash } from 'node:crypto';
import type { SQLiteTableMapping, SQLiteValueKind } from '../../../types/sqlite';
import { createError } from '../../core/errors';
import { validateSqlMappingSemantics } from '../../core/runtime/config-mapping';

export type SQLiteRead = (text: string, bindings?: readonly unknown[]) => Promise<{ readonly rows: readonly (readonly unknown[])[] }>;

export interface SQLiteMappedColumn {
    readonly column: string;
    readonly type: SQLiteValueKind;
    readonly nullable: boolean;
    readonly generated: boolean;
    readonly defaultSql: string | null;
}

export interface SQLiteTableLayout {
    readonly declaration: SQLiteTableMapping;
    readonly physicalName: string;
    readonly columns: readonly (Omit<SQLiteMappedColumn, 'type'> & { readonly id: number })[];
    readonly rowidColumn?: string;
    readonly keys: readonly SQLiteMappedColumn[];
    readonly fields: Readonly<Record<string, SQLiteMappedColumn>>;
    readonly extra?: string;
    readonly foreignKeys: readonly (readonly unknown[])[];
    readonly triggers: readonly { readonly name: string; readonly sql: string }[];
    readonly schemaHash: string;
    readonly bindingHash: string;
}

export function quoteSQLiteIdentifier(value: string): string { return `"${value.replace(/"/g, '""')}"`; }

function invalid(reason: string): never { throw createError('MAPPING_INVALID', 'SQLite table mapping does not match the physical schema', { reason }); }

function affinity(declaration: string): 'integer' | 'text' | 'blob' | 'real' | 'numeric' {
    const type = declaration.toUpperCase();
    if (type.includes('INT')) return 'integer';
    if (/CHAR|CLOB|TEXT/.test(type)) return 'text';
    if (!type || type.includes('BLOB')) return 'blob';
    if (/REAL|FLOA|DOUB/.test(type)) return 'real';
    return 'numeric';
}

function infer(type: string): SQLiteValueKind {
    const storage = affinity(type);
    if (storage === 'integer' || storage === 'real') return 'number';
    if (storage === 'text') return 'string';
    if (storage === 'blob') return 'binary';
    return invalid('COLUMN_CODEC_REQUIRED');
}

function matchesStorage(type: string, kind: SQLiteValueKind, strict: boolean): boolean {
    const storage = affinity(type);
    if (strict && type.toUpperCase() === 'ANY') return true;
    if (kind === 'binary') return !strict || storage === 'blob';
    if (kind === 'number') return storage === 'integer' || storage === 'real' || (!strict && (storage === 'numeric' || storage === 'blob'));
    if (kind === 'boolean' || kind === 'date') return storage === 'integer' || (!strict && (storage === 'numeric' || storage === 'blob'));
    return storage === 'text' || (!strict && storage === 'blob');
}

function identifierKey(value: string): string { return value.replace(/[A-Z]/g, character => character.toLowerCase()); }

/** Inspect only existing schema. This function never creates or alters a business object. */
export async function inspectSQLiteTable(read: SQLiteRead, declaration: SQLiteTableMapping): Promise<SQLiteTableLayout> {
    validateSqlMappingSemantics(declaration);
    const description = (await read('PRAGMA main.table_list')).rows.find(row => row[0] === 'main' && identifierKey(String(row[1])) === identifierKey(declaration.table));
    if (!description || description[2] !== 'table') invalid('EXISTING_TABLE_REQUIRED');
    const physicalName = String(description[1]);
    const table = quoteSQLiteIdentifier(physicalName);
    const strict = Number(description[5]) === 1;
    const sql = (await read('SELECT sql FROM main.sqlite_schema WHERE type=\'table\' AND name=?', [physicalName])).rows[0]?.[0];
    if (typeof sql !== 'string') invalid('EXISTING_TABLE_REQUIRED');
    const rows = (await read(`PRAGMA main.table_xinfo(${table})`)).rows;
    const byName = new Map(rows.map(row => [identifierKey(String(row[1])), row]));
    const primary = rows.filter(row => Number(row[5]) > 0).sort((left, right) => Number(left[5]) - Number(right[5]));
    const keyNames = declaration.key.columns;
    const keyIdentifiers = keyNames.map(identifierKey);
    if (new Set(keyIdentifiers).size !== keyIdentifiers.length) invalid('COLUMN_MAPPING_CONFLICT');
    const provesUnique = (columns: readonly unknown[]) => columns.length > 0 && columns.every(name => keyIdentifiers.includes(identifierKey(String(name))));
    let unique = provesUnique(primary.map(row => row[1]));
    const indexes = (await read(`PRAGMA main.index_list(${table})`)).rows;
    const rowidPrimary = Number(description[4]) === 0 && primary.length === 1 && String(primary[0][2]).toUpperCase() === 'INTEGER'
        && !indexes.some(row => row[3] === 'pk');
    const indexDetails: unknown[] = [];
    for (const index of indexes) {
        const columns = (await read(`PRAGMA main.index_xinfo(${quoteSQLiteIdentifier(String(index[1]))})`)).rows;
        indexDetails.push([index[1], columns]);
        if (Number(index[2]) !== 1 || Number(index[4]) !== 0) continue;
        const indexedKeys = columns.filter(row => Number(row[5]) === 1);
        if (indexedKeys.some(row => Number(row[1]) < 0)) continue;
        if (provesUnique(indexedKeys.map(row => row[2]))) unique = true;
    }
    if (!unique) invalid('UNIQUE_KEY_REQUIRED');

    const describe = (name: string, requested?: { type: SQLiteValueKind; nullable?: boolean; generated?: boolean }): SQLiteMappedColumn => {
        const row = byName.get(identifierKey(name));
        if (!row || Number(row[6]) === 1) invalid('MAPPED_COLUMN_NOT_FOUND');
        const nullable = Number(row[3]) === 0 && !(rowidPrimary && row[1] === primary[0][1]);
        const generated = Number(row[6]) === 2 || Number(row[6]) === 3;
        if (requested?.nullable !== undefined && requested.nullable !== nullable) invalid('NULLABILITY_MISMATCH');
        if (requested?.generated !== undefined && requested.generated !== generated) invalid('GENERATED_MISMATCH');
        const type = requested?.type ?? infer(String(row[2]));
        if (!matchesStorage(String(row[2]), type, strict)) invalid('COLUMN_STORAGE_MISMATCH');
        return { column: String(row[1]), type, nullable, generated, defaultSql: row[4] === null ? null : String(row[4]) };
    };
    const keys = keyNames.map((name, index) => {
        const kind = declaration.key.codecs?.[index];
        const key = describe(name, kind === undefined ? undefined : { type: kind });
        if (key.nullable) invalid('NON_NULL_KEY_REQUIRED');
        return key;
    });
    const fields: Record<string, SQLiteMappedColumn> = Object.create(null);
    if (declaration.fields) {
        for (const [logical, field] of Object.entries(declaration.fields)) fields[logical] = describe(field.column, field);
    } else {
        for (const row of rows) {
            const name = String(row[1]);
            if (keyIdentifiers.includes(identifierKey(name)) || identifierKey(name) === identifierKey(declaration.extra?.column ?? '') || Number(row[6]) === 1) continue;
            if (name === '_id') invalid('IDENTITY_FIELD_RESERVED');
            fields[name] = describe(name);
        }
    }
    if (declaration.extra) {
        const extra = describe(declaration.extra.column, { type: 'json', nullable: true, generated: false });
        if (!extra.nullable) invalid('NULLABLE_EXTRA_REQUIRED');
        if (affinity(String(byName.get(identifierKey(extra.column))![2])) !== 'text') invalid('TEXT_EXTRA_REQUIRED');
    }
    const used = new Set(keys.map(key => identifierKey(key.column)));
    for (const field of Object.values(fields)) {
        const column = identifierKey(field.column);
        if (used.has(column)) invalid('COLUMN_MAPPING_CONFLICT');
        used.add(column);
    }
    if (declaration.extra && used.has(identifierKey(declaration.extra.column))) invalid('COLUMN_MAPPING_CONFLICT');
    const foreignKeys = (await read(`PRAGMA main.foreign_key_list(${table})`)).rows;
    const triggers = (await read("SELECT name,sql FROM main.sqlite_schema WHERE type='trigger' AND tbl_name=? ORDER BY name", [physicalName]))
        .rows.map(row => ({ name: String(row[0]), sql: String(row[1]) }));
    const indexSql = (await read("SELECT name,sql FROM main.sqlite_schema WHERE type='index' AND tbl_name=? ORDER BY name", [physicalName])).rows;
    const fingerprint = (parts: readonly unknown[]) => createHash('sha256').update(JSON.stringify(parts, (_key, value: unknown) =>
        typeof value === 'bigint' ? value.toString() : value)).digest('hex');
    const schemaHash = fingerprint([sql, rows, indexes, indexDetails, indexSql, foreignKeys, triggers]);
    const uniqueIndexes = indexes.filter(index => Number(index[2]) === 1);
    const uniqueNames = new Set(uniqueIndexes.map(index => index[1]));
    const uniqueDefinitions = uniqueIndexes.map(index => index.slice(1)).sort((left, right) => String(left[0]) < String(right[0]) ? -1 : String(left[0]) > String(right[0]) ? 1 : 0);
    const bindingHash = fingerprint([sql, rows, uniqueDefinitions,
        indexDetails.filter(index => uniqueNames.has((index as unknown[])[0])), indexSql.filter(index => uniqueNames.has(index[0])), foreignKeys, triggers]);
    const columns = rows.filter(row => Number(row[6]) !== 1).map(row => ({ id: Number(row[0]), column: String(row[1]),
        nullable: Number(row[3]) === 0 && !(rowidPrimary && row[1] === primary[0][1]),
        generated: Number(row[6]) === 2 || Number(row[6]) === 3, defaultSql: row[4] === null ? null : String(row[4]) }));
    return { declaration, physicalName, columns, ...(rowidPrimary ? { rowidColumn: String(primary[0][1]) } : {}), keys, fields,
        ...(declaration.extra ? { extra: String(byName.get(identifierKey(declaration.extra.column))![1]) } : {}), foreignKeys, triggers, schemaHash, bindingHash };
}
