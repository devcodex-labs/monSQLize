import { createError } from '../../core/errors';
import { snapshotSqlBindings, type SqlBindingLayout, type SqlBindingValue } from '../../core/query/sql-bindings';
import type { MySQLTableColumn, MySQLTableLayout } from './table-mapping';
import type { MySQLTableBindings } from './table-values';

export type TemplateKind = 'source-read' | 'probe' | 'document-lock' | 'catalog-read' | 'catalog-lock'
    | 'aliases-update' | 'counter-update' | 'bucket-read' | 'document-insert' | 'document-page' | 'registered-document-page' | 'catalog-page' | 'name-open' | 'held-table-name';

interface TemplateData {
    readonly text: string;
    readonly values: readonly SqlBindingValue[];
    readonly layout: SqlBindingLayout;
    readonly readonly: boolean;
    readonly business: boolean;
    readonly returnsGeneratedKey?: boolean;
}

/** Module-private provenance, independent of any caller-supplied trusted flag. */
const templates = new WeakMap<object, TemplateData>();

export interface CompiledTemplate {
    readonly kind: TemplateKind | 'table-find' | 'table-insert';
}

export function quoteIdentifier(name: string): string {
    if (typeof name !== 'string' || !name.trim() || name.includes('\0')) {
        throw createError('MAPPING_INVALID', 'MySQL identifier is not a single valid name');
    }
    for (let index = 0; index < name.length; index++) {
        const unit = name.charCodeAt(index);
        if (unit >= 0xd800 && unit <= 0xdbff) {
            const low = name.charCodeAt(++index);
            if (!(low >= 0xdc00 && low <= 0xdfff)) throw createError('MAPPING_INVALID', 'MySQL physical identifier has invalid UTF-16');
        } else if (unit >= 0xdc00 && unit <= 0xdfff) {
            throw createError('MAPPING_INVALID', 'MySQL physical identifier has invalid UTF-16');
        }
    }
    return '`' + name.replace(/`/g, '``') + '`';
}

/** Only this closed set of SQL programs can obtain a template receipt. */
export function compileTemplate(kind: TemplateKind, database: string, table: string, values: readonly unknown[] = []): CompiledTemplate {
    const namespace = quoteIdentifier(database);
    const target = namespace + '.' + quoteIdentifier(table);
    const catalog = namespace + '.`__msq_catalog`';
    let text: string;
    let count: number;
    let readonly = true;
    switch (kind) {
        case 'source-read':
            text = `SELECT format,server_uuid,database_name,installation_anchor,source_generation FROM ${namespace}.\`__msq_source\``;
            count = 0;
            break;
        case 'probe':
            text = `SELECT ${namespace}.\`__msq_probe\`(?) AS proof`;
            count = 1;
            break;
        case 'document-lock':
            // The real table is opened inside the unit and keeps transaction MDL.
            text = `SELECT row_key FROM ${target} LIMIT 0`;
            count = 0;
            break;
        case 'name-open':
            text = `SELECT * FROM ${target} LIMIT 0`;
            count = 0;
            break;
        case 'held-table-name':
            text = "SELECT OBJECT_NAME AS physical_name FROM performance_schema.metadata_locks WHERE OWNER_THREAD_ID=PS_CURRENT_THREAD_ID() AND OBJECT_TYPE='TABLE' AND LOCK_STATUS='GRANTED' AND OBJECT_SCHEMA=?";
            count = 1;
            break;
        case 'catalog-read':
        case 'catalog-lock':
            text = `SELECT object_generation,physical_name,CAST(table_id AS CHAR) AS table_id,aliases,CAST(next_row AS CHAR) AS next_row,codec_version FROM ${catalog} WHERE physical_name=?`;
            if (kind === 'catalog-lock') {
                text += ' FOR UPDATE';
                readonly = false;
            }
            count = 1;
            break;
        case 'catalog-page':
            text = `SELECT physical_name,aliases FROM ${catalog} WHERE ? IS NULL OR physical_name>? ORDER BY physical_name LIMIT 64`;
            count = 2;
            break;
        case 'aliases-update':
            text = `UPDATE ${catalog} SET aliases=? WHERE object_generation=? AND table_id=?`;
            count = 3;
            readonly = false;
            break;
        case 'counter-update':
            text = `UPDATE ${catalog} SET next_row=? WHERE object_generation=? AND next_row=?`;
            count = 3;
            readonly = false;
            break;
        case 'bucket-read':
            // A consistent read could retain the snapshot created before the
            // catalog lock. Current locking read must observe its predecessor.
            text = `SELECT CAST(row_key AS CHAR) AS row_key FROM ${target} WHERE key_digest=? AND canonical_key=? LIMIT 1 FOR SHARE`;
            count = 2;
            readonly = false;
            break;
        case 'document-insert':
            text = `INSERT INTO ${target}(row_key,key_digest,canonical_key,document_payload,codec_version,schema_generation) VALUES(?,?,?,?,1,?)`;
            count = 5;
            readonly = false;
            break;
        case 'document-page':
            // Internal pagination must stay exact for ordinary driver defaults,
            // including BIGINT keys beyond JavaScript's safe integer range.
            text = `SELECT CAST(row_key AS CHAR) AS row_key,CASE WHEN OCTET_LENGTH(canonical_key)+OCTET_LENGTH(document_payload)<=? THEN canonical_key END AS canonical_key,CASE WHEN OCTET_LENGTH(canonical_key)+OCTET_LENGTH(document_payload)<=? THEN document_payload END AS document_payload,codec_version,schema_generation,OCTET_LENGTH(canonical_key)+OCTET_LENGTH(document_payload) AS row_bytes FROM ${target} WHERE row_key>? ORDER BY row_key LIMIT 1`;
            count = 3;
            break;
        case 'registered-document-page':
            text = `SELECT CAST(row_key AS CHAR) AS row_key,CASE WHEN OCTET_LENGTH(canonical_key)+OCTET_LENGTH(document_payload)+8<=? AND ? THEN canonical_key END AS canonical_key,CASE WHEN OCTET_LENGTH(canonical_key)+OCTET_LENGTH(document_payload)+8<=? AND ? THEN document_payload END AS document_payload,codec_version,schema_generation,CAST(OCTET_LENGTH(canonical_key)+OCTET_LENGTH(document_payload)+8 AS CHAR) AS row_bytes FROM ${target} WHERE ? IS NULL OR row_key>? ORDER BY row_key LIMIT 1`;
            count = 6;
            break;
        default:
            throw createError('SQL_POLICY_UNRESOLVED', 'Unknown internal MySQL document program');
    }
    const layout: SqlBindingLayout = Object.freeze({
        backend: 'mysql',
        style: 'positional',
        slots: Object.freeze(Array.from({ length: count }, () => Object.freeze({ name: null, used: true }))),
    });
    const snapshot = snapshotSqlBindings(values, layout);
    const receipt = Object.freeze({ kind });
    const business = ['aliases-update', 'counter-update', 'bucket-read', 'document-insert', 'document-page', 'registered-document-page'].includes(kind);
    templates.set(receipt, Object.freeze({ text, values: snapshot, layout, readonly, business }));
    return receipt;
}

export function templateData(value: CompiledTemplate): TemplateData {
    const data = templates.get(value);
    if (!data) throw createError('SQL_POLICY_UNRESOLVED', 'MySQL template provenance is unavailable');
    return data;
}

function parameter(column: MySQLTableColumn): string {
    if (column.type === 'string') return 'CAST(? AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_0900_bin';
    if (column.type === 'binary') return 'CAST(? AS BINARY)';
    if (column.type === 'decimal-string') return `CAST(? AS DECIMAL(${column.precision},${column.scale}))`;
    return 'CAST(? AS DECIMAL(20,0))';
}

function projected(column: MySQLTableColumn): string {
    const name = `mapped.${quoteIdentifier(column.name)}`;
    if (column.type === 'string') return name;
    if (column.type === 'binary') return `HEX(${name})`;
    return `CAST(${name} AS CHAR CHARACTER SET ascii)`;
}

/** Bounded, identifier-only ordinary table programs. Column layout belongs
 * to the caller's current native proof, and values are all physical bindings. */
export function compileMappedMySQLQuery(database: string, table: string, resolved: MySQLTableLayout, bindings: MySQLTableBindings,
    mode: 'find' | 'insert', maxBytes: number): CompiledTemplate {
    const target = `${quoteIdentifier(database)}.${quoteIdentifier(table)}`;
    const slots: Array<SqlBindingLayout['slots'][number]> = [], values: unknown[] = [];
    const bind = (column: MySQLTableColumn, value: unknown) => {
        slots.push({ name: null, used: true, unsigned: column.unsigned });
        values.push(value);
        return parameter(column);
    };
    let text: string;
    if (mode === 'insert') {
        const columns = Array.from(bindings.keys(), column => quoteIdentifier(column.name));
        const parameters = Array.from(bindings, ([column, value]) => bind(column, value));
        text = `INSERT INTO ${target} (${columns.join(',')}) VALUES (${parameters.join(',')})`;
    } else {
        if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw createError('INVALID_ARGUMENT', 'MySQL mapped result budget is invalid');
        const xs = [...resolved.keys, ...resolved.fields.values()].map(projected);
        const predicates = Array.from(bindings, ([column, value]) => value === null ? `mapped.${quoteIdentifier(column.name)} IS NULL` : `mapped.${quoteIdentifier(column.name)}=${bind(column, value)}`);
        const filter = predicates.length ? ` WHERE ${predicates.join(' AND ')}` : '';
        const order = resolved.keys.map(column => `mapped.${quoteIdentifier(column.name)}`).join(',');
        const size = xs.map(expression => `COALESCE(OCTET_LENGTH(${expression}),0)`).join('+');
        const columns = xs.map((expression, i) => `${expression} AS c${i}`).join(',');
        const bounded = xs.map((_, i) => `CASE WHEN bytes<=${maxBytes} THEN c${i} END AS c${i}`).join(',');
        text = `SELECT ${bounded},CAST(bytes AS CHAR) AS bytes FROM (SELECT ${columns},${size} AS bytes FROM ${target} AS mapped${filter} ORDER BY ${order} LIMIT 1) AS bounded_row`;
    }
    const bindingLayout: SqlBindingLayout = { backend: 'mysql', style: 'positional', slots };
    const receipt: CompiledTemplate = Object.freeze({ kind: mode === 'find' ? 'table-find' : 'table-insert' });
    const returnsGeneratedKey = mode === 'insert' && resolved.generatedKey !== undefined && !bindings.has(resolved.generatedKey);
    templates.set(receipt, { text, values: snapshotSqlBindings(values, bindingLayout), layout: bindingLayout, readonly: mode === 'find', business: true, returnsGeneratedKey });
    return receipt;
}
