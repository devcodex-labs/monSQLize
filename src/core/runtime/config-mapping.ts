import type { SqlColumnMapping, SqlMapping, SqlTableMapping } from '../../../types/sql-common';
import { configArray, configBoolean, configEnum, configName, configRecord, invalidConfig } from './config-values';
import { createError } from '../errors';

/** Shape validation only. Adapters prove actual columns, keys and permissions against their catalog. */
export function normalizeSqlMapping<ValueKind extends string>(
    value: unknown,
    field: string,
    kinds: readonly ValueKind[],
    profile: { requireKeyCodecs?: boolean; allowWritable?: boolean; allowWhitespaceIdentifiers?: boolean } = {},
): SqlMapping<ValueKind> & { writable?: boolean } {
    const fields = ['mode', 'table', 'key', 'fields', 'extra', 'ddl'];
    if (profile.allowWritable) fields.push('writable');
    const input = configRecord(value, field, fields);
    const identifier = { identifier: true, allowWhitespace: profile.allowWhitespaceIdentifiers };
    const mode = configEnum(input.mode, `${field}.mode`, ['document', 'table']);
    if (mode === 'document') {
        for (const key of ['key', 'fields', 'extra', 'ddl', 'writable']) {
            if (input[key] !== undefined) invalidConfig(`${field}.${key}`, 'TABLE_MAPPING_ONLY');
        }
        return input.table === undefined ? { mode } : { mode, table: configName(input.table, `${field}.table`, identifier) };
    }
    const key = configRecord(input.key, `${field}.key`, ['columns', 'kind', 'codecs']);
    const columns = configArray(key.columns, `${field}.key.columns`)
        .map((column, index) => configName(column, `${field}.key.columns[${index}]`, identifier));
    const kind = configEnum(key.kind, `${field}.key.kind`, ['scalar', 'compound']);
    if (new Set(columns).size !== columns.length || (kind === 'scalar' ? columns.length !== 1 : columns.length < 2)) {
        invalidConfig(`${field}.key`, 'INVALID_KEY_COLUMNS');
    }
    const result: SqlTableMapping<ValueKind> & { writable?: boolean } = {
        mode, table: configName(input.table, `${field}.table`, identifier), key: { columns, kind },
    };
    if (key.codecs !== undefined) {
        result.key.codecs = configArray(key.codecs, `${field}.key.codecs`)
            .map((codec, index) => configEnum(codec, `${field}.key.codecs[${index}]`, kinds));
        if (result.key.codecs.length !== columns.length) invalidConfig(`${field}.key.codecs`, 'KEY_CODEC_COUNT_MISMATCH');
    } else if (profile.requireKeyCodecs) {
        invalidConfig(`${field}.key.codecs`, 'KEY_CODECS_REQUIRED');
    }
    if (input.fields !== undefined) {
        const normalizedFields: Record<string, SqlColumnMapping<ValueKind>> = Object.create(null);
        for (const [name, value] of Object.entries(configRecord(input.fields, `${field}.fields`))) {
            configName(name, `${field}.fields`);
            const column = configRecord(value, `${field}.fields.${name}`, ['column', 'type', 'nullable', 'generated']);
            const physical = configName(column.column, `${field}.fields.${name}.column`, identifier);
            const declaration: SqlColumnMapping<ValueKind> = {
                column: physical, type: configEnum(column.type, `${field}.fields.${name}.type`, kinds),
            };
            if (column.nullable !== undefined) {
                declaration.nullable = configBoolean(column.nullable, `${field}.fields.${name}.nullable`, false);
            }
            if (column.generated !== undefined) {
                declaration.generated = configBoolean(column.generated, `${field}.fields.${name}.generated`, false);
            }
            normalizedFields[name] = declaration;
        }
        result.fields = normalizedFields;
    }
    if (input.extra !== undefined) {
        const extra = configRecord(input.extra, `${field}.extra`, ['column']);
        const column = configName(extra.column, `${field}.extra.column`, identifier);
        result.extra = { column };
    }
    if (input.ddl !== undefined) {
        const ddl = configRecord(input.ddl, `${field}.ddl`, ['drop', 'rename', 'alter']);
        result.ddl = Object.fromEntries(Object.entries(ddl)
            .map(([key, value]) => [key, configBoolean(value, `${field}.ddl.${key}`, false)]));
    }
    if (input.writable !== undefined) {
        result.writable = configBoolean(input.writable, `${field}.writable`, true);
    }
    return result;
}

/** Mapping relationships are checked at connect, before catalog installation or schema writes. */
export function validateSqlMappingSemantics<ValueKind extends string>(mapping: SqlMapping<ValueKind>): void {
    if (mapping.mode === 'document') return;
    const used = new Set(mapping.key.columns);
    for (const [logical, declaration] of Object.entries(mapping.fields ?? {})) {
        if (logical === '_id') throw createError('MAPPING_INVALID', 'Logical _id is reserved for the mapped key', { reason: 'IDENTITY_FIELD_RESERVED' });
        if (used.has(declaration.column)) throw createError('MAPPING_INVALID', 'Physical column is mapped more than once', { reason: 'COLUMN_MAPPING_CONFLICT' });
        used.add(declaration.column);
    }
    if (mapping.extra && used.has(mapping.extra.column)) {
        throw createError('MAPPING_INVALID', 'Extra column conflicts with another mapped column', { reason: 'COLUMN_MAPPING_CONFLICT' });
    }
}
