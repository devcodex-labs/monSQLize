import type { ServerTableMapping, ServerValueKind } from '../../../types/sql-server';
import { createError } from '../../core/errors';
import { validateSqlMappingSemantics } from '../../core/runtime/config-mapping';
import type { SqlExecutionContext, SqlSourcePort, SqlUnitOfWork } from '../../core/runtime/sql-port';
import { deriveSqlReadContext } from '../../core/runtime/sql-session';
import { bindSqlServerTransaction } from '../../core/runtime/sql-server-transaction-options';
import { encodeLogicalValue } from '../../core/runtime/value-codec';
import { runTemplate } from './catalog';
import { validateCatalogAuthority, type CatalogAuthority } from './catalog-authority';
import { compilePostgreSQLTableQuery, quoteIdentifier } from './compiler';
import { withPostgreSQLUnit } from './operation';
import type { Resource } from './resources';
import { inspectPostgreSQLTable, type PostgreSQLTableLayout } from './table-mapping';
import { postgreSQLTableDocument, postgreSQLTableInsert, postgreSQLTablePredicates } from './table-values';

interface Limits { readonly maxRows: number; readonly maxBytes: number }

export interface PostgreSQLTableMappingIdentity {
    readonly oid: string;
    readonly key: string;
    readonly int8Fields: ReadonlyMap<string, ServerValueKind>;
    readonly unmappedWideDefaults: ReadonlySet<string>;
}

export class PostgreSQLTableStore {
    #signature?: string;
    #invalid = false;
    constructor(private readonly resource: Resource, private readonly source: SqlSourcePort,
        private readonly authority: CatalogAuthority, private readonly mapping: ServerTableMapping,
        private readonly limits: Limits, private readonly authorize: () => void) {
        validateSqlMappingSemantics(mapping);
        quoteIdentifier(mapping.table);
        if (mapping.table.startsWith('__msq_')) throw createError('MAPPING_INVALID', 'PostgreSQL table mapping targets a reserved name');
    }

    async inspectMapping(context: SqlExecutionContext): Promise<PostgreSQLTableMappingIdentity> {
        const reading = bindSqlServerTransaction('postgresql', deriveSqlReadContext(context), {});
        const layout = await withPostgreSQLUnit(this.source, reading, unit => this.resolve(unit, reading, false));
        this.#signature = layout.signature;
        const int8Fields = new Map([...layout.fields.values()].filter(column => column.oid === '20')
            .map(({ column, type }) => [column, type] as const));
        return { oid: layout.oid, key: JSON.stringify(layout.keys.map(({ column, type }) => [column, type])),
            int8Fields, unmappedWideDefaults: layout.unmappedWideDefaults };
    }

    async insertOne(context: SqlExecutionContext, input: Record<string, unknown>): Promise<{ acknowledged: true; insertedId: unknown }> {
        if (this.mapping.writable === false) throw createError('INVALID_OPERATION', 'PostgreSQL table mapping is read only', { reason: 'READ_ONLY_MAPPING' });
        if (context.readOnly) throw createError('INVALID_OPERATION', 'PostgreSQL transaction is read only', { reason: 'READ_ONLY_TRANSACTION' });
        this.authorize();
        this.checkBytes(input);
        const writing = context.transactionId === undefined ? bindSqlServerTransaction('postgresql', context, {}) : context;
        return this.use(writing, true, async (unit, layout) => {
            const result = await this.query(unit, writing, layout, postgreSQLTableInsert(layout, input), true);
            if (!result) throw createError('VALUE_DECODE_FAILED', 'PostgreSQL table insert did not return its actual row');
            return { acknowledged: true, insertedId: result._id };
        });
    }

    async findEqual(context: SqlExecutionContext, input: Readonly<Record<string, unknown>>): Promise<Record<string, unknown> | null> {
        this.checkBytes(input);
        const read = deriveSqlReadContext(context);
        const reading = read.transactionId === undefined ? bindSqlServerTransaction('postgresql', read, {}) : read;
        return this.use(reading, false, async (unit, layout) => {
            const predicates = postgreSQLTablePredicates(layout, input);
            return predicates ? this.query(unit, reading, layout, predicates, false) : null;
        });
    }

    private use<T>(context: SqlExecutionContext, write: boolean, action: (unit: SqlUnitOfWork, layout: PostgreSQLTableLayout) => Promise<T>): Promise<T> {
        if (!this.#signature || this.#invalid) throw createError('MAPPING_STALE', 'PostgreSQL table handle has no live mapping');
        return withPostgreSQLUnit(this.source, context, async unit => action(unit, await this.resolve(unit, context, write)))
            .catch(error => { if (error?.code === 'MAPPING_STALE') this.#invalid = true; throw error; });
    }

    private async resolve(unit: SqlUnitOfWork, context: SqlExecutionContext, write: boolean): Promise<PostgreSQLTableLayout> {
        const schema = this.resource.info.schema, table = this.mapping.table;
        // Keep the catalog provenance check read-only even on a table write.
        // Table mappings never create or modify the document directory.
        const registered = await validateCatalogAuthority(this.resource, unit, context, this.authority, false);
        const result = await runTemplate(this.resource, unit, context, 'table-metadata', { schema, table, access: write ? 'write' : 'read' })
            .catch(error => {
                if (error?.context?.nativeCode === '42501') throw createError(this.#signature ? 'MAPPING_STALE' : 'MAPPING_INVALID', 'PostgreSQL table read permission cannot be verified');
                throw error;
            });
        const row = result.rows[0];
        if (registered && typeof row?.[0] === 'string') {
            const owners = await runTemplate(this.resource, unit, context, 'registry-owner', { schema, table, values: [row[0]] });
            if (owners.rows.length) throw createError(this.#signature ? 'MAPPING_STALE' : 'MAPPING_INVALID', 'PostgreSQL table belongs to the managed document directory');
        }
        const layout = inspectPostgreSQLTable(this.mapping, row, this.#signature !== undefined, write);
        if (this.#signature !== undefined && this.#signature !== layout.signature) throw createError('MAPPING_STALE', 'PostgreSQL table generation or columns changed');
        return layout;
    }

    private async query(unit: SqlUnitOfWork, context: SqlExecutionContext, layout: PostgreSQLTableLayout,
        values: ReadonlyMap<string, unknown>, write: boolean): Promise<Record<string, unknown> | null> {
        const keys = layout.keys.map(column => column.column);
        const returning = [...layout.keys, ...layout.fields.values()];
        const query = compilePostgreSQLTableQuery({ schema: this.resource.info.schema, table: this.mapping.table, returning, values }, write ? undefined : keys);
        const result = await unit.execute(context, this.resource.execution(query, context, { maxRows: 1, maxBytes: this.limits.maxBytes }));
        const row = result.rows[0];
        if (!row) return null;
        const document = postgreSQLTableDocument(layout, row);
        this.checkBytes(document);
        return document;
    }

    private checkBytes(value: unknown): void {
        if (Buffer.byteLength(encodeLogicalValue(value)) > this.limits.maxBytes) throw createError('RESOURCE_LIMIT', 'PostgreSQL mapped row exceeds its byte budget');
    }
}
