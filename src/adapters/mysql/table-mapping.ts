import type { ServerTableMapping, ServerValueKind } from '../../../types/sql-server';
import { createError } from '../../core/errors';
import { lexSql, type SqlToken } from '../../core/query/sql-lex';
import { validateSqlMappingSemantics } from '../../core/runtime/config-mapping';
import type { CurrentMySQLDefinition } from './current-definition';

const integerWidths = new Map([['TINYINT', 8], ['SMALLINT', 16], ['MEDIUMINT', 24], ['INT', 32], ['BIGINT', 64]]);

interface MySQLTableColumnBase {
    readonly name: string;
    readonly physicalType: string;
    readonly nullable: boolean;
    readonly unsigned: boolean;
}

export type MySQLTableColumn = MySQLTableColumnBase & (
    { readonly type: 'decimal-string'; readonly precision: number; readonly scale: number }
    | { readonly type: Exclude<ServerValueKind, 'decimal-string'>; readonly width: number }
);

export interface MySQLTableLayout {
    readonly keys: readonly MySQLTableColumn[];
    readonly fields: ReadonlyMap<string, MySQLTableColumn>;
    readonly required: readonly MySQLTableColumn[];
}

function invalid(reason: string): never {
    throw createError('MAPPING_INVALID', 'MySQL ordinary table shape cannot be verified', { reason });
}

function identifier(token: SqlToken | undefined): string {
    if (token?.kind !== 'quoted-identifier' || !token.raw.startsWith('`')) return invalid('TABLE_IDENTIFIER');
    return token.raw.slice(1, -1).replace(/``/g, '`');
}

function tableBody(tokens: readonly SqlToken[]): { clauses: SqlToken[][]; tail: string } {
    const clauses: SqlToken[][] = [];
    let depth = 0, start = 4;
    for (let index = start; index < tokens.length; index++) {
        const raw = tokens[index].raw;
        if (depth === 0 && (raw === ',' || raw === ')')) {
            clauses.push(tokens.slice(start, index));
            start = index + 1;
            if (raw === ')') return { clauses, tail: tokens.slice(start).map(token => token.raw.toUpperCase()).join(' ') };
            continue;
        }
        if (raw === '(') depth++;
        if (raw === ')') depth--;
    }
    return invalid('TABLE_DEFINITION');
}

function column(tokens: readonly SqlToken[], binaryCollation: boolean): MySQLTableColumn {
    const name = identifier(tokens[0]), physicalType = tokens[1]?.raw.toUpperCase();
    const suffix = tokens.slice(2).map(token => token.raw.toUpperCase()).join(' ');
    const bits = integerWidths.get(physicalType);
    const integer = bits && /^(?:\( 1 \) )?(UNSIGNED )?(NOT NULL|DEFAULT NULL)$/.exec(suffix);
    if (integer) return { name, physicalType, type: bits === 64 ? 'bigint' : 'number', width: bits, nullable: integer[2] === 'DEFAULT NULL', unsigned: !!integer[1] };
    if (physicalType === 'DECIMAL') {
        const decimal = /^\( ([1-9][0-9]?) , (0|[1-9][0-9]?) \) (NOT NULL|DEFAULT NULL)$/.exec(suffix);
        if (!decimal) return invalid('COLUMN_NATIVE_DEPENDENCIES');
        const precision = Number(decimal[1]), scale = Number(decimal[2]);
        if (precision > 65 || scale > Math.min(precision, 30)) return invalid('COLUMN_NATIVE_DEPENDENCIES');
        return { name, physicalType, type: 'decimal-string', precision, scale, nullable: decimal[3] === 'DEFAULT NULL', unsigned: false };
    }
    const variable = /^\( ([1-9][0-9]{0,4}) \) (?:(CHARACTER SET UTF8MB4 COLLATE UTF8MB4_0900_BIN|COLLATE UTF8MB4_0900_BIN) )?(NOT NULL|DEFAULT NULL)$/.exec(suffix);
    if (!variable || physicalType !== 'VARBINARY' && (physicalType !== 'VARCHAR' || !binaryCollation && !variable[2])
        || physicalType === 'VARBINARY' && variable[2]) return invalid('COLUMN_NATIVE_DEPENDENCIES');
    return { name, physicalType, type: physicalType === 'VARCHAR' ? 'string' : 'binary', width: Number(variable[1]), nullable: variable[3] === 'DEFAULT NULL', unsigned: false };
}

function index(tokens: readonly SqlToken[]): { columns: string[]; primary: boolean } {
    const first = tokens[0]?.raw.toUpperCase(), second = tokens[1]?.raw.toUpperCase();
    let opening: number;
    if (first === 'PRIMARY' && second === 'KEY') opening = 2;
    else if (first === 'UNIQUE' && second === 'KEY') { identifier(tokens[2]); opening = 3; }
    else if (first === 'KEY') { identifier(tokens[1]); opening = 2; }
    else return invalid('TABLE_NATIVE_DEPENDENCIES');
    if (tokens[opening]?.raw !== '(' || tokens[tokens.length - 1]?.raw !== ')') return invalid('TABLE_INDEX_DEFINITION');
    const columns: string[] = [];
    for (let at = opening + 1; at < tokens.length - 1; at += 2) {
        columns.push(identifier(tokens[at]));
        if (at + 1 < tokens.length - 1 && tokens[at + 1].raw !== ',') return invalid('TABLE_INDEX_DEFINITION');
    }
    if (!columns.length || new Set(columns).size !== columns.length) return invalid('TABLE_INDEX_DEFINITION');
    return { columns, primary: first === 'PRIMARY' };
}

/** Parse the locked server's canonical table definition. Only the finite
 * ordinary storage profiles below are issued mapped business plans. */
export function inspectMySQLTable(mapping: ServerTableMapping, definition: CurrentMySQLDefinition): MySQLTableLayout {
    validateSqlMappingSemantics(mapping);
    if (definition.engine !== 'InnoDB' || mapping.extra) return invalid('TABLE_NATIVE_DEPENDENCIES');
    const lex = lexSql(definition.ddl, { backend: 'mysql', serverVersion: 80413, characterSet: 'utf8mb4', ansiQuotes: false, noBackslashEscapes: false });
    if (lex.issues.length || lex.executableComments.length) return invalid('TABLE_DEFINITION');
    const tokens = lex.tokens.filter(token => token.channel === 'code');
    const { clauses, tail } = tableBody(tokens);
    const collation = /^ENGINE = INNODB DEFAULT CHARSET = UTF8MB4(?: COLLATE = (UTF8MB4_0900_(?:BIN|AI_CI)))?$/.exec(tail);
    if (!collation) return invalid('TABLE_STORAGE_PROFILE');
    const physical = new Map<string, MySQLTableColumn>();
    const indexes: ReturnType<typeof index>[] = [];
    for (const clause of clauses) {
        if (clause[0]?.kind === 'quoted-identifier') {
            const entry = column(clause, collation[1] === 'UTF8MB4_0900_BIN');
            physical.set(entry.name, entry);
        } else indexes.push(index(clause));
    }
    const mapped = (name: string, type: ServerValueKind): MySQLTableColumn => {
        const field = physical.get(name);
        if (!field) return invalid('COLUMN_CODEC_MISMATCH');
        if (field.type === type) return field;
        if (field.type === 'decimal-string' || !integerWidths.has(field.physicalType)
            || (type !== 'bigint' && type !== 'number' && type !== 'boolean')) return invalid('COLUMN_CODEC_MISMATCH');
        return { ...field, type };
    };
    const keyNames = mapping.key.columns;
    const keys = keyNames.map((name, position) => mapped(name, mapping.key.codecs[position]));
    if (keys.some(key => key.nullable || key.type === 'boolean' || key.physicalType === 'BIGINT' && key.type === 'number')
        || !indexes.some(candidate => candidate.primary && candidate.columns.length === keys.length
        && candidate.columns.every((name, position) => name === keyNames[position]))) return invalid('TABLE_KEY_NOT_PROVED');
    const fields = new Map<string, MySQLTableColumn>();
    if (mapping.fields) {
        for (const [name, declaration] of Object.entries(mapping.fields)) {
            const field = mapped(declaration.column, declaration.type);
            if ((declaration.nullable ?? field.nullable) !== field.nullable || declaration.generated === true) return invalid('COLUMN_DECLARATION_MISMATCH');
            fields.set(name, field);
        }
    } else {
        for (const [name, field] of physical) {
            if (keyNames.includes(name)) continue;
            if (name === '_id' || field.type === 'bigint' || field.type === 'decimal-string') return invalid('COLUMN_EXPLICIT_CODEC_REQUIRED');
            fields.set(name, field);
        }
    }
    const required = [...physical.values()].filter(field => !field.nullable);
    if (mapping.writable !== false) {
        const provided = new Set([...keys, ...fields.values()].map(field => field.name));
        if (required.some(field => !provided.has(field.name))) return invalid('UNMAPPED_REQUIRED_COLUMN');
    }
    return { keys, fields, required };
}
