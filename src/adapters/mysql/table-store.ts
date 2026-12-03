import type { ServerTableMapping } from '../../../types/sql-server';
import type { DatabaseErrorContext, MonSQLizeError } from '../../../types/base';
import { createError } from '../../core/errors';
import { attachFailureContext, copyFailureContext } from '../../core/errors/cleanup';
import type { SqlExecutionContext, SqlSourcePort, SqlUnitOfWork } from '../../core/runtime/sql-port';
import { deriveSqlReadContext } from '../../core/runtime/sql-session';
import { bindSqlServerTransaction } from '../../core/runtime/sql-server-transaction-options';
import { decodeLogicalValue, encodeLogicalValue } from '../../core/runtime/value-codec';
import { accessMySQLCatalogAuthority, type MySQLCatalogAuthority } from './catalog-authority';
import type { MySQLManifestLimits } from './catalog-manifest';
import { compileMappedMySQLQuery, quoteIdentifier, type CompiledTemplate } from './compiler';
import { assertMySQLCurrentMappedEffects } from './current-effects';
import { withMySQLMetadataBudget, type MySQLMetadataBudget } from './metadata-budget';
import type { MySQLObjectWitness } from './object-witness';
import { withMySQLUnit } from './operation';
import { hasMySQLBusinessDispatch, stampMySQLPreDispatch } from './operation-evidence';
import type { MySQLResourceOwner } from './owner';
import { metadataExecution, templateExecution } from './physical';
import { canonicalMySQLPhysicalName } from './physical-name';
import { inspectMySQLTable, type MySQLTableLayout } from './table-mapping';
import { decodeMySQLGeneratedKey, decodeMySQLTableRow, planMySQLTableInsert, planMySQLTablePredicate, type MySQLTableBindings } from './table-values';

interface MappingProof { readonly actual: string; readonly witness: MySQLObjectWitness; readonly layout: MySQLTableLayout }
const allocatorFailures = new WeakMap<Error, DatabaseErrorContext>();

export function mySQLAllocatorFailureContext(error: Error): DatabaseErrorContext | undefined {
    return allocatorFailures.get(error);
}

export class MySQLTableStore {
    #mapping?: MappingProof;
    #invalid = false;
    constructor(private readonly owner: MySQLResourceOwner, private readonly source: SqlSourcePort, private readonly authority: MySQLCatalogAuthority,
        private readonly mapping: ServerTableMapping, private readonly limits: MySQLManifestLimits,
        private readonly authorize: (unit: SqlUnitOfWork, context: SqlExecutionContext, actual: string, budget: MySQLMetadataBudget) => Promise<void>) {
        quoteIdentifier(mapping.table);
        if (/^__msq_/i.test(mapping.table)) throw createError('MAPPING_INVALID', 'MySQL mapped table name is reserved');
    }

    async inspectMapping(context: SqlExecutionContext): Promise<{ readonly actual: string; readonly key: string }> {
        const reading = bindSqlServerTransaction('mysql', deriveSqlReadContext(context), {});
        const { actual, witness, layout } = await this.run(reading, false, async (_unit, resolved) => resolved);
        this.#mapping = { actual, witness, layout };
        return { actual, key: JSON.stringify(layout.keys.map(({ name, type }) => [name, type])) };
    }

    async insertOne(context: SqlExecutionContext, input: Record<string, unknown>): Promise<{ acknowledged: true; insertedId: unknown }> {
        if (this.mapping.writable === false || context.readOnly) throw createError('INVALID_OPERATION', 'MySQL mapped write is read only', {
            reason: context.readOnly ? 'READ_ONLY_TRANSACTION' : 'READ_ONLY_MAPPING',
        });
        const snapshot = this.snapshot(input);
        const writing = context.transactionId === undefined ? bindSqlServerTransaction('mysql', context, {}) : context;
        let allocatorMayHaveAdvanced = false;
        try { return await this.run(writing, true, async (unit, proof) => {
            let plan;
            try { plan = planMySQLTableInsert(proof.layout, snapshot); }
            catch (error) { throw this.beforeDispatch(writing, error); }
            const generatedKey = proof.layout.generatedKey, explicitKey = generatedKey && plan.key?.get(generatedKey);
            // The signed negative key is outside InnoDB's unsigned allocator.
            const safeKey = (typeof explicitKey === 'bigint' || typeof explicitKey === 'number') && explicitKey < 0;
            const mayAdvanceAllocator = generatedKey !== undefined && !safeKey;
            if (mayAdvanceAllocator && writing.transactionId !== undefined) {
                throw this.beforeDispatch(writing, createError('INVALID_OPERATION', 'MySQL generated-key allocator may advance outside rollback', {
                    reason: 'ATOMICITY_UNAVAILABLE',
                }));
            }
            const statement = compileMappedMySQLQuery(this.source.source.namespace, proof.actual, proof.layout, plan.bindings, 'insert', this.limits.maxBytes);
            let result;
            try { result = await this.execute(unit, writing, statement); }
            finally { allocatorMayHaveAdvanced = mayAdvanceAllocator && hasMySQLBusinessDispatch(writing); }
            if (result.changes !== 1n) throw createError('DATABASE_ERROR', 'MySQL mapped INSERT did not affect its expected row');
            const key = plan.key ?? decodeMySQLGeneratedKey(generatedKey, result.lastInsertId);
            const row = await this.find(unit, writing, proof, key);
            if (!row) throw createError('VALUE_DECODE_FAILED', 'MySQL mapped INSERT did not return a verifiable identity');
            return { acknowledged: true, insertedId: row._id };
        }); } catch (error) {
            if (!allocatorMayHaveAdvanced || !(error instanceof Error)) throw error;
            const failure = error as MonSQLizeError;
            if (!failure.context) throw error;
            const reported = copyFailureContext(failure, failure.context) as MonSQLizeError<object>;
            reported.details = { ...failure.details, autoIncrementMayHaveAdvanced: true };
            allocatorFailures.set(reported, failure.context);
            throw reported;
        }
    }

    async findEqual(context: SqlExecutionContext, input: Readonly<Record<string, unknown>>): Promise<Record<string, unknown> | null> {
        const snapshot = this.snapshot(input);
        const read = deriveSqlReadContext(context);
        const reading = read.transactionId === undefined ? bindSqlServerTransaction('mysql', read, {}) : read;
        return this.run(reading, false, async (unit, proof) => {
            let predicates;
            try { predicates = planMySQLTablePredicate(proof.layout, snapshot); }
            catch (error) { throw this.beforeDispatch(reading, error); }
            return predicates ? this.find(unit, reading, proof, predicates) : null;
        });
    }

    private async run<T>(context: SqlExecutionContext, write: boolean, action: (unit: SqlUnitOfWork, proof: MappingProof) => Promise<T>): Promise<T> {
        if (this.#invalid) throw createError('MAPPING_STALE', 'MySQL mapped table handle was invalidated');
        try {
            return await withMySQLUnit(this.owner, this.source, context, unit => withMySQLMetadataBudget(this.owner, context, this.limits, async budget => {
                let proof: MappingProof;
                try { proof = await this.resolve(unit, context, write, budget); }
                catch (error) { throw this.beforeDispatch(context, this.permissionFailure(context, error, true)); }
                return action(unit, proof);
            }));
        } catch (error) {
            if (error instanceof Error && Object.getOwnPropertyDescriptor(error, 'code')?.value === 'MAPPING_STALE' && this.#mapping) this.#invalid = true;
            throw error;
        }
    }

    private async resolve(unit: SqlUnitOfWork, context: SqlExecutionContext, write: boolean, budget: MySQLMetadataBudget): Promise<MappingProof> {
        await this.verifySession(unit, context, budget);
        const { observation, witnesses } = await accessMySQLCatalogAuthority(this.authority, this.source, context, unit);
        if (observation.kind !== 'empty-fixed-directory') throw createError('SQL_POLICY_UNRESOLVED', 'MySQL mapped table requires verified directory separation');
        const database = this.source.source.namespace;
        const actual = await canonicalMySQLPhysicalName(this.owner, this.source, context, unit, this.mapping.table, budget);
        const expected = this.#mapping;
        const observe = (rows: readonly Record<string, unknown>[]) => this.charge(context, budget, rows);
        let proof: MappingProof;
        if (expected) {
            if (actual !== expected.actual) throw createError('MAPPING_STALE', 'MySQL mapped table changed physical name');
            await witnesses.verify(expected.witness, context, unit, observe);
            proof = expected;
        } else {
            let layout: MySQLTableLayout | undefined;
            const witness = await witnesses.bind(context, unit, database, actual, definition => {
                if (definition.physicalName !== actual) throw createError('MAPPING_STALE', 'MySQL mapped table witness named a different object');
                layout = inspectMySQLTable(this.mapping, definition);
            }, observe);
            if (!layout) throw createError('MAPPING_INVALID', 'MySQL mapped table layout is unavailable');
            proof = { actual, witness, layout };
        }
        const verifyWrite = write || !expected && this.mapping.writable !== false;
        await this.verifyPrivileges(unit, context, proof, verifyWrite, budget);
        if (write) await this.authorize(unit, context, actual, budget);
        if (verifyWrite) await assertMySQLCurrentMappedEffects(this.owner, this.source, context, unit, database, actual, proof.layout.keys[0].name, budget, expected !== undefined);
        return proof;
    }

    private async verifySession(unit: SqlUnitOfWork, context: SqlExecutionContext, budget: MySQLMetadataBudget): Promise<void> {
        await unit.execute(context, metadataExecution(this.owner, context, async lease => {
            const [[profile]] = await lease.query('SELECT @@character_set_client AS client,@@character_set_connection AS connection_set,@@character_set_results AS result_set,@@unique_checks AS unique_checks,@@sql_mode AS sql_mode');
            this.charge(context, budget, [profile]);
            if (profile?.client !== 'utf8mb4' || profile?.connection_set !== 'utf8mb4' || profile?.result_set !== 'utf8mb4') {
                throw this.beforeDispatch(context, createError('MAPPING_INVALID', 'MySQL mapped table requires verified UTF-8 session settings'));
            }
            if (typeof profile.sql_mode !== 'string' || profile.sql_mode.split(',').includes('NO_BACKSLASH_ESCAPES')) {
                throw this.beforeDispatch(context, createError('MAPPING_INVALID', 'MySQL mapped table parser profile is unqualified'));
            }
            if (Number(profile.unique_checks) !== 1) {
                throw this.beforeDispatch(context, createError('MAPPING_INVALID', 'MySQL mapped table requires enforced uniqueness checks'));
            }
        }));
    }

    private async verifyPrivileges(unit: SqlUnitOfWork, context: SqlExecutionContext, proof: MappingProof, write: boolean, budget: MySQLMetadataBudget): Promise<void> {
        const target = `${quoteIdentifier(this.source.source.namespace)}.${quoteIdentifier(proof.actual)}`;
        const columns = [...proof.layout.keys, ...proof.layout.fields.values()];
        await unit.execute(context, metadataExecution(this.owner, context, async lease => {
            const [actual] = await lease.query('SHOW FULL COLUMNS FROM ' + target);
            if (!Array.isArray(actual)) throw this.beforeDispatch(context, createError('MAPPING_STALE', 'MySQL mapped column permissions are unavailable'));
            this.charge(context, budget, actual);
            const privileges = new Map(actual.map(row => [row.Field, typeof row.Privileges === 'string' ? row.Privileges.split(',') : []]));
            if (columns.some(column => !privileges.get(column.name)?.includes('select') || write && !privileges.get(column.name)?.includes('insert'))) {
                throw this.beforeDispatch(context, createError(this.#mapping ? 'MAPPING_STALE' : 'MAPPING_INVALID', 'MySQL mapped column permissions cannot be verified'));
            }
        }));
    }

    private charge(context: SqlExecutionContext, budget: MySQLMetadataBudget, rows: readonly unknown[]): void {
        try {
            budget.rows(rows.length);
            budget.bytes(Buffer.byteLength(JSON.stringify(rows)));
        } catch (error) { throw this.beforeDispatch(context, error); }
    }

    private async find(unit: SqlUnitOfWork, context: SqlExecutionContext, proof: MappingProof, predicates: MySQLTableBindings): Promise<Record<string, unknown> | null> {
        const statement = compileMappedMySQLQuery(this.source.source.namespace, proof.actual, proof.layout, predicates, 'find', this.limits.maxBytes);
        const rows = (await this.execute(unit, context, statement)).rows;
        if (!rows.length) return null;
        const row = rows[0], bytes = row[row.length - 1];
        if (typeof bytes !== 'string' || !/^\d+$/.test(bytes)) throw createError('VALUE_DECODE_FAILED', 'MySQL mapped row size is unavailable');
        if (BigInt(bytes) > BigInt(this.limits.maxBytes)) throw createError('RESOURCE_LIMIT', 'MySQL mapped row exceeds its byte budget');
        const decoded = decodeMySQLTableRow(proof.layout, row.slice(0, -1));
        this.checkBytes(encodeLogicalValue(decoded));
        return decoded;
    }

    private async execute(unit: SqlUnitOfWork, context: SqlExecutionContext, statement: CompiledTemplate) {
        try { return await unit.execute(context, templateExecution(this.owner, context, statement)); }
        catch (error) { throw this.permissionFailure(context, error, false); }
    }

    private permissionFailure(context: SqlExecutionContext, error: unknown, metadata: boolean): unknown {
        if (!(error instanceof Error)) return error;
        const prior = error as MonSQLizeError, evidence = prior.context;
        if (prior.code !== 'DATABASE_ERROR' || evidence?.backend !== 'mysql' || evidence.operationId !== context.operationId
            || (evidence.nativeCode !== 1142 && evidence.nativeCode !== 1143)) return error;
        const denied = copyFailureContext(error, metadata ? { ...evidence, phase: 'validate', outcome: 'not-started' } : evidence) as MonSQLizeError<{ reason: string }>;
        denied.code = metadata && !this.#mapping ? 'MAPPING_INVALID' : 'MAPPING_STALE';
        denied.details = { reason: 'MYSQL_MAPPED_PERMISSION_CHANGED' };
        return metadata ? stampMySQLPreDispatch(context, denied) : denied;
    }

    private beforeDispatch(context: SqlExecutionContext, error: unknown): unknown {
        if (!(error instanceof Error)) return error;
        const code = Object.getOwnPropertyDescriptor(error, 'code')?.value;
        if (!['MAPPING_INVALID', 'MAPPING_STALE', 'SQL_POLICY_UNRESOLVED', 'VALUE_ENCODE_FAILED', 'INVALID_OPERATION', 'RESOURCE_LIMIT'].includes(code)) return error;
        const prior = Object.getOwnPropertyDescriptor(error, 'context')?.value;
        if (prior?.operationId === context.operationId) {
            if (prior.backend === 'mysql' && prior.phase === 'validate' && prior.outcome === 'not-started') {
                return stampMySQLPreDispatch(context, error);
            }
            return error;
        }
        return stampMySQLPreDispatch(context, attachFailureContext(error, { backend: 'mysql', phase: 'validate', outcome: 'not-started', operationId: context.operationId, transactionId: context.transactionId }));
    }

    private snapshot<T>(value: T): T {
        const encoded = encodeLogicalValue(value);
        this.checkBytes(encoded);
        return decodeLogicalValue(encoded) as T;
    }

    private checkBytes(encoded: string): void {
        if (Buffer.byteLength(encoded) > this.limits.maxBytes) throw createError('RESOURCE_LIMIT', 'MySQL mapped row exceeds its byte budget');
    }
}
