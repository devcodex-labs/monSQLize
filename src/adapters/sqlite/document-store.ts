import { randomUUID } from 'node:crypto';
import { createError } from '../../core/errors';
import { newDocumentIdentity } from '../../core/runtime/bson-values';
import { matchesLogicalEquality, snapshotLogicalEquality } from '../../core/query/logical-equality';
import type { SqlExecutionContext as ExecutionContext, SqlSourcePort, SqlUnitOfWork } from '../../core/runtime/sql-port';
import { decodeLogicalValue, encodeLogicalValue, logicalIdentity } from '../../core/runtime/value-codec';
import { quoteSQLiteIdentifier } from './mapping';
import { withSQLiteUnit } from './operation';
import { deriveSqlReadContext } from '../../core/runtime/sql-session';
import { inspectSQLiteDirectory, inspectSQLiteDocument, sqliteDirectoryDefinition, sqliteDocumentMappingFingerprint, sqliteDocumentSchemaFingerprint } from './catalog';

interface DocumentScope {
    readonly database: string;
    readonly collection: string;
    readonly mappingContext: string;
    readonly table: string;
}

interface DocumentLimits { readonly maxRows: number; readonly maxBytes: number }

/** Document storage primitives. Query compilation and public argument handling belong to their callers. */
export class SQLiteDocumentStore {
    readonly #source: SqlSourcePort;
    readonly #scope: DocumentScope;
    readonly #limits: DocumentLimits;

    constructor(source: SqlSourcePort, scope: DocumentScope, limits: DocumentLimits) {
        this.#source = source;
        this.#scope = Object.freeze({ ...scope });
        this.#limits = Object.freeze({ ...limits });
    }

    async insertOne(context: ExecutionContext, input: Record<string, unknown>): Promise<{ acknowledged: true; insertedId: unknown }> {
        const document = { ...input };
        if (document._id == null) document._id = newDocumentIdentity();
        const text = encodeLogicalValue(document);
        if (Buffer.byteLength(text) > this.#limits.maxBytes) throw createError('RESOURCE_LIMIT', 'Document exceeds the operation byte budget');
        const snapshot = decodeLogicalValue(text) as Record<string, unknown>;
        const identity = logicalIdentity(snapshot._id);
        return this.withUnit(context, async unit => {
            const table = await this.resolve(unit, context, true);
            await unit.execute(context, { text: `INSERT INTO ${table}(_id,doc) VALUES(?,?)`, bindings: [identity, text] });
            return { acknowledged: true, insertedId: snapshot._id };
        });
    }

    async findEqual(context: ExecutionContext, query: Readonly<Record<string, unknown>>): Promise<Record<string, unknown> | null> {
        const criteria = snapshotLogicalEquality(query);
        const key = criteria.find(criterion => criterion.path.length === 1 && criterion.path[0] === '_id');
        const identity = key ? logicalIdentity(decodeLogicalValue(key.encoded)) : undefined;
        const reading = deriveSqlReadContext(context);
        return this.withUnit(reading, async unit => {
            const table = await this.resolve(unit, reading, false);
            if (!table) return null;
            const where = identity === undefined ? '' : ' WHERE _id=?';
            let examined = 0;
            let materializedBytes = 0;
            const rowBytes = 'length(CAST(doc AS BLOB))+length(CAST(_id AS BLOB))+8';
            while (examined <= this.#limits.maxRows) {
                const remaining = this.#limits.maxBytes - materializedBytes;
                const page = await unit.execute(reading, {
                    text: `SELECT CASE WHEN (${rowBytes})<=? THEN doc END,(${rowBytes}),CASE WHEN (${rowBytes})<=? THEN _id END FROM ${table}${where} ORDER BY rowid LIMIT 1 OFFSET ?`,
                    bindings: [remaining, remaining, ...(identity === undefined ? [] : [identity]), examined],
                });
                for (const row of page.rows) {
                    if (++examined > this.#limits.maxRows || typeof row[1] !== 'bigint' || row[1] > BigInt(this.#limits.maxBytes - materializedBytes)) {
                        throw createError('RESOURCE_LIMIT', 'Document query exceeds the operation materialization budget');
                    }
                    materializedBytes += Number(row[1]);
                    if (typeof row[0] !== 'string') throw createError('VALUE_DECODE_FAILED', 'Document payload is not text');
                    const document = decodeLogicalValue(row[0]) as Record<string, unknown>;
                    if (!document || typeof document !== 'object' || Array.isArray(document) || Object.getPrototypeOf(document) !== Object.prototype
                        || !Object.prototype.hasOwnProperty.call(document, '_id') || logicalIdentity(document._id) !== row[2]) {
                        throw createError('VALUE_DECODE_FAILED', 'Document identity does not match the physical key');
                    }
                    if (matchesLogicalEquality(document, criteria)) return document;
                }
                if (!page.rows.length || identity !== undefined) return null;
            }
            throw createError('RESOURCE_LIMIT', 'Document query exceeds the operation row budget');
        });
    }

    private async withUnit<T>(context: ExecutionContext, action: (unit: SqlUnitOfWork) => Promise<T>): Promise<T> {
        return withSQLiteUnit(this.#source, context, action);
    }

    private async resolve(unit: SqlUnitOfWork, context: ExecutionContext, create: boolean): Promise<string | undefined> {
        const scope = this.#scope;
        const execute = (text: string, bindings: readonly unknown[] = []) => unit.execute(context, { text, bindings });
        const record = await inspectSQLiteDocument(execute, scope.table, create ? {
            context: scope.mappingContext, database: scope.database, collection: scope.collection,
        } : undefined);
        if (record) {
            if (create) {
                if (!record.aliases.some(alias => alias.context === scope.mappingContext && alias.database === scope.database && alias.collection === scope.collection)) {
                    record.aliases.push({ context: scope.mappingContext, database: scope.database, collection: scope.collection });
                    await execute('UPDATE main.__msq_catalog SET logicalAliases=? WHERE objectUUID=?', [JSON.stringify(record.aliases), record.objectUUID]);
                }
            }
            return `main.${quoteSQLiteIdentifier(record.physicalName)}`;
        }
        if (!create) return undefined;
        if (!await inspectSQLiteDirectory(execute)) await execute(sqliteDirectoryDefinition.replace('CREATE TABLE ', 'CREATE TABLE main.'));
        const objectUUID = randomUUID();
        const table = `main.${quoteSQLiteIdentifier(scope.table)}`;
        await execute(`CREATE TABLE ${table}(_id TEXT PRIMARY KEY NOT NULL,doc TEXT NOT NULL CHECK(json_valid(doc)),CHECK(monsqlize_document_valid(_id,doc)))`);
        const trigger = quoteSQLiteIdentifier(`__msq_identity_${objectUUID.replace(/-/g, '')}`);
        await execute(`CREATE TRIGGER main.${trigger} BEFORE UPDATE ON ${quoteSQLiteIdentifier(scope.table)} WHEN NEW._id IS NOT OLD._id BEGIN SELECT RAISE(ABORT,'immutable document identity'); END`);
        const sql = (await execute("SELECT sql FROM main.sqlite_schema WHERE type='table' AND name=?", [scope.table])).rows[0][0];
        const guards = (await execute("SELECT name,sql FROM main.sqlite_schema WHERE type='trigger' AND tbl_name=? ORDER BY name", [scope.table])).rows;
        const aliases = JSON.stringify([{ context: scope.mappingContext, database: scope.database, collection: scope.collection }]);
        await execute("INSERT INTO main.__msq_catalog VALUES(?,?,?,'document',?,?,NULL)", [objectUUID, aliases, scope.table, sqliteDocumentMappingFingerprint, sqliteDocumentSchemaFingerprint(sql, guards)]);
        return table;
    }
}
