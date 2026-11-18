import { createHash, randomUUID } from 'node:crypto';
import type { SQLiteTableMapping } from '../../../types/sqlite';
import { createError } from '../../core/errors';
import { matchesLogicalEquality, snapshotLogicalEquality } from '../../core/query/logical-equality';
import type { SqlExecutionContext, SqlSourcePort, SqlUnitOfWork } from '../../core/runtime/sql-port';
import { decodeLogicalValue, encodeLogicalValue } from '../../core/runtime/value-codec';
import { inspectSQLiteDirectory, inspectSQLiteRegistration, sqliteDirectoryDefinition } from './catalog';
import { inspectSQLiteTable, quoteSQLiteIdentifier } from './mapping';
import { withSQLiteUnit } from './operation';
import { deriveSqlReadContext } from '../../core/runtime/sql-session';
import { sqlitePhysicalRowExpression, sqliteTextEncoding } from './physical-row';
import { describeSQLiteRow } from './row-descriptor';
import { SQLiteRowMetadata } from './row-metadata';
import { decodeSQLiteDescriptorRow, encodeSQLiteIdentity, planSQLiteTableInsert } from './table-values';

interface TableScope {
    readonly database: string;
    readonly collection: string;
    readonly mappingContext: string;
    readonly declaration: SQLiteTableMapping;
}

interface TableLimits { readonly maxRows: number; readonly maxBytes: number }

/** Managed row primitives. The capture dispatcher is connected separately to the same physical unit. */
export class SQLiteTableStore {
    readonly #source: SqlSourcePort;
    readonly #scope: TableScope;
    readonly #limits: TableLimits;

    constructor(source: SqlSourcePort, scope: TableScope, limits: TableLimits) {
        this.#source = source;
        this.#scope = Object.freeze({ ...scope, declaration: decodeLogicalValue(encodeLogicalValue(scope.declaration)) as SQLiteTableMapping });
        this.#limits = Object.freeze({ ...limits });
    }

    async insertOne(context: SqlExecutionContext, input: Record<string, unknown>): Promise<{ acknowledged: true; insertedId: unknown }> {
        const payload = encodeLogicalValue({ ...input });
        if (Buffer.byteLength(payload) > this.#limits.maxBytes) throw createError('RESOURCE_LIMIT', 'Table input exceeds the operation byte budget');
        const snapshot = decodeLogicalValue(payload) as Record<string, unknown>;
        return withSQLiteUnit(this.#source, context, async unit => {
            const resolved = await this.resolve(unit, context, true);
            const plan = planSQLiteTableInsert(resolved.layout, snapshot);
            const result = await unit.execute(context, { ...plan, limits: { maxRows: 1, maxBytes: this.#limits.maxBytes } });
            if (result.rows.length !== 1) throw createError('DATABASE_ERROR', 'SQLite table insert did not return its actual row');
            const values = Object.fromEntries(resolved.layout.columns.map((column, index) => [column.column, result.rows[0][index]]));
            const document = decodeSQLiteDescriptorRow(resolved.descriptor.descriptor, values, plan.presence);
            const allocatedLogicalBytes = Buffer.byteLength(encodeLogicalValue(document));
            if (allocatedLogicalBytes > this.#limits.maxBytes) throw createError('RESOURCE_LIMIT', 'Table defaults or generated values exceed the operation byte budget');
            const encodedKey = encodeSQLiteIdentity(resolved.layout, document._id);
            const key = await this.identity(unit, context, resolved, encodedKey);
            const insertSeq = await resolved.metadata.allocateInsertSequence();
            await resolved.metadata.putPresence(resolved.objectUUID!, key, resolved.descriptor, plan.presence,
                { insertSeq, allocatedLogicalBytes: BigInt(allocatedLogicalBytes) });
            return { acknowledged: true, insertedId: document._id };
        });
    }

    async findById(context: SqlExecutionContext, identity: unknown): Promise<Record<string, unknown> | null> {
        const snapshot = decodeLogicalValue(encodeLogicalValue(identity));
        const reading = deriveSqlReadContext(context);
        return withSQLiteUnit(this.#source, reading, async unit => {
            const resolved = await this.resolve(unit, reading, false);
            const bindings = encodeSQLiteIdentity(resolved.layout, snapshot);
            const columns = resolved.layout.columns.map(column => `r.${quoteSQLiteIdentifier(column.column)}`).join(',');
            const where = resolved.layout.keys.map(key => `r.${quoteSQLiteIdentifier(key.column)} COLLATE BINARY=?`).join(' AND ');
            const result = await unit.execute(reading, { text: `SELECT ${columns} FROM main.${quoteSQLiteIdentifier(resolved.layout.physicalName)} AS r WHERE ${where} LIMIT 1`,
                bindings, limits: { maxRows: 1, maxBytes: this.#limits.maxBytes } });
            const row = result.rows[0];
            if (!row) return null;
            const key = await this.identity(unit, reading, resolved, bindings);
            const presence = resolved.objectUUID === undefined ? undefined
                : await resolved.metadata.presence(resolved.objectUUID, key, resolved.descriptor);
            const values = Object.fromEntries(resolved.layout.columns.map((column, index) => [column.column, row[index]]));
            // The current alias projects the live row. Stored descriptors remain authoritative for historical images.
            const document = decodeSQLiteDescriptorRow(resolved.descriptor.descriptor, values, presence?.presence);
            if (Buffer.byteLength(encodeLogicalValue(document)) > this.#limits.maxBytes) {
                throw createError('RESOURCE_LIMIT', 'Table query exceeds the operation materialization budget');
            }
            return document;
        });
    }

    async findEqual(context: SqlExecutionContext, query: Readonly<Record<string, unknown>>): Promise<Record<string, unknown> | null> {
        const criteria = snapshotLogicalEquality(query);
        const identity = criteria.find(criterion => criterion.path.length === 1 && criterion.path[0] === '_id');
        if (identity) {
            const document = await this.findById(context, decodeLogicalValue(identity.encoded));
            // Compound key component order is fixed by the actual table mapping.
            return document && matchesLogicalEquality(document, criteria.filter(criterion => criterion !== identity)) ? document : null;
        }
        const reading = deriveSqlReadContext(context);
        return withSQLiteUnit(this.#source, reading, async unit => {
            const resolved = await this.resolve(unit, reading, false);
            const table = `main.${quoteSQLiteIdentifier(resolved.layout.physicalName)}`;
            const columns = resolved.layout.columns.map(column => `r.${quoteSQLiteIdentifier(column.column)}`).join(',');
            const order = resolved.layout.keys.map(key => `r.${quoteSQLiteIdentifier(key.column)} COLLATE BINARY`).join(',');
            let examined = 0;
            let materializedBytes = 0;
            for (;;) {
                const remaining = this.#limits.maxBytes - materializedBytes;
                if (examined >= this.#limits.maxRows || remaining <= 0) {
                    const more = await unit.execute(reading, { text: `SELECT 1 FROM ${table} AS r ORDER BY ${order} LIMIT 1 OFFSET ?`, bindings: [BigInt(examined)] });
                    if (more.rows.length) throw createError('RESOURCE_LIMIT', 'Table query exceeds the operation materialization budget');
                    return null;
                }
                const result = await unit.execute(reading, { text: `SELECT ${columns} FROM ${table} AS r ORDER BY ${order} LIMIT 1 OFFSET ?`,
                    bindings: [BigInt(examined)], limits: { maxRows: 1, maxBytes: remaining } });
                const row = result.rows[0];
                if (!row) return null;
                examined++;
                const values = Object.fromEntries(resolved.layout.columns.map((column, index) => [column.column, row[index]]));
                const key = resolved.objectUUID === undefined ? undefined
                    : await this.identity(unit, reading, resolved, resolved.layout.keys.map(key => values[key.column]));
                const presence = key === undefined ? undefined : await resolved.metadata.presence(resolved.objectUUID!, key, resolved.descriptor);
                const document = decodeSQLiteDescriptorRow(resolved.descriptor.descriptor, values, presence?.presence);
                materializedBytes += Buffer.byteLength(encodeLogicalValue(document));
                if (materializedBytes > this.#limits.maxBytes) throw createError('RESOURCE_LIMIT', 'Table query exceeds the operation materialization budget');
                if (matchesLogicalEquality(document, criteria)) return document;
            }
        });
    }

    private async identity(unit: SqlUnitOfWork, context: SqlExecutionContext,
        resolved: Awaited<ReturnType<SQLiteTableStore['resolve']>>, bindings: readonly unknown[]): Promise<string> {
        const encoding = await sqliteTextEncoding((text, values) => unit.execute(context, { text, bindings: values ?? [] }));
        const expression = sqlitePhysicalRowExpression('r', resolved.layout.keys.map(key => key.column), encoding);
        const where = resolved.layout.keys.map(key => `r.${quoteSQLiteIdentifier(key.column)} COLLATE BINARY=?`).join(' AND ');
        const result = await unit.execute(context, { text: `SELECT ${expression} FROM main.${quoteSQLiteIdentifier(resolved.layout.physicalName)} AS r WHERE ${where} LIMIT 1`, bindings,
            limits: { maxRows: 1, maxBytes: this.#limits.maxBytes } });
        const key = result.rows[0]?.[0];
        if (typeof key !== 'string') throw createError('MAPPING_STALE', 'Inserted SQLite identity is no longer available');
        return key;
    }

    private async resolve(unit: SqlUnitOfWork, context: SqlExecutionContext, create: boolean) {
        const read = (text: string, bindings: readonly unknown[] = []) => unit.execute(context, { text, bindings });
        const layout = await inspectSQLiteTable(read, this.#scope.declaration);
        const descriptor = describeSQLiteRow(layout);
        const mappingFingerprint = createHash('sha256').update(JSON.stringify([layout.declaration.key.kind,
            layout.keys.map(key => [key.column, key.type])])).digest('hex');
        const alias = { context: this.#scope.mappingContext, database: this.#scope.database, collection: this.#scope.collection };
        let registration = await inspectSQLiteRegistration(read, layout.physicalName, create ? alias : undefined);
        if (registration && registration.mode !== 'table') throw createError('MAPPING_INVALID', 'SQLite table is registered with another storage mode');
        if (registration && (registration.mappingFingerprint !== mappingFingerprint || registration.schemaFingerprint !== layout.bindingHash)) {
            throw createError('MAPPING_STALE', 'SQLite table schema or identity changed after registration');
        }
        const metadata = new SQLiteRowMetadata(unit, context);
        const available = await metadata.prepare(create);
        if (registration && !available) throw createError('MAPPING_STALE', 'Registered SQLite table is missing row metadata');
        if (create) {
            if (!registration) {
                if (!await inspectSQLiteDirectory(read)) await read(sqliteDirectoryDefinition.replace('CREATE TABLE ', 'CREATE TABLE main.'));
                const objectUUID = randomUUID();
                await read("INSERT INTO main.__msq_catalog VALUES(?,?,?,'table',?,?,NULL)", [objectUUID, JSON.stringify([alias]), layout.physicalName, mappingFingerprint, layout.bindingHash]);
                registration = await inspectSQLiteRegistration(read, layout.physicalName);
            } else if (!registration.aliases.some(value => value.context === alias.context && value.database === alias.database && value.collection === alias.collection)) {
                await read('UPDATE main.__msq_catalog SET logicalAliases=? WHERE objectUUID=?', [JSON.stringify([...registration.aliases, alias]), registration.objectUUID]);
            }
            await metadata.putDescriptor(registration!.objectUUID, descriptor);
        }
        return { layout, descriptor, metadata, objectUUID: registration?.objectUUID };
    }
}
