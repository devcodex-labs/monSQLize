import { createHash, randomUUID } from 'node:crypto';
import { createError } from '../../core/errors';
import { decodeLogicalValue, encodeLogicalValue, logicalIdentity } from '../../core/runtime/value-codec';
import { newDocumentIdentity } from '../../core/runtime/bson-values';
import { matchesLogicalEquality, snapshotLogicalEquality } from '../../core/query/logical-equality';
import { claimLogicalAliases, logicalAliasKey, validateLogicalAlias, type LogicalAlias } from '../../core/runtime/logical-alias';
import type { SqlExecutionContext, SqlSourcePort, SqlUnitOfWork } from '../../core/runtime/sql-port';
import { deriveSqlReadContext } from '../../core/runtime/sql-session';
import { beforeSqlUnitReturn } from '../../core/runtime/sql-source';
import type { Resource } from './resources';
import { quoteIdentifier, type TemplateKind } from './compiler';
import { checkMeta, documentTypes, physicalBytes, runTemplate } from './catalog';
import { validateCatalogAuthority, type CatalogAuthority } from './catalog-authority';
import { onPostgreSQLOperationRollback, withPostgreSQLUnit } from './operation';
import { consumeDocumentMapping, type DocumentMappingGrant } from './document-mapping';
import {beginPostgreSQLOptionalAdmissionProbe,currentPostgreSQLMetadataBudget,type PostgreSQLMetadataBudget} from './metadata-budget';

export interface DocumentScope { readonly mappingContext: string; readonly logicalDatabase: string; readonly collection: string; readonly table?: string }
export interface DocumentLimits { readonly maxRows: number; readonly maxBytes: number }
interface Descriptor { readonly generation: string; readonly oid: string; readonly aliases: LogicalAlias[] }
function decodeAliases(value: unknown,implicitDatabase:string,budget:PostgreSQLMetadataBudget): LogicalAlias[] {
    if(typeof value!=='string'||!value.startsWith('\\x')||value.length%2!==0)throw createError('MAPPING_STALE','PostgreSQL alias bytes are not native hex');
    budget.charge(0,(value.length-2)*3+128);
    const bytes = physicalBytes(value); const text = bytes.toString('utf8');
    if (!Buffer.from(text).equals(bytes)) throw createError('MAPPING_STALE', 'PostgreSQL aliases are not exact UTF8');
    let aliases: unknown; try { aliases = JSON.parse(text); } catch { throw createError('MAPPING_STALE', 'Invalid PostgreSQL document alias registration'); }
    if (!Array.isArray(aliases) || aliases.some(alias => !Array.isArray(alias) || alias.length !== 3)) throw createError('MAPPING_STALE', 'Invalid PostgreSQL document aliases');
    return aliases.map(alias => { const value = { context: alias[0], database: alias[1], collection: alias[2] }; validateLogicalAlias(value,implicitDatabase); return value; });
}
function encodeAliases(aliases: readonly LogicalAlias[]): Buffer { return Buffer.from(JSON.stringify(aliases.map(alias => [alias.context, alias.database, alias.collection]))); }
async function scanRegisteredAliases(resource:Resource,unit:SqlUnitOfWork,context:SqlExecutionContext,visit:(table:string,aliases:readonly LogicalAlias[])=>void):Promise<void>{
    const schema=resource.info.schema;
    const budget=currentPostgreSQLMetadataBudget(resource,context.operationId);
    if(!budget)throw createError('INVALID_OPERATION','PostgreSQL alias scan has no active metadata budget');
    let after:string|null=null;
    const seen=new Set<string>();
    while(true){
        const row:readonly unknown[]|undefined=(await runTemplate(resource,unit,context,'registry-alias-page',{schema,values:[after]})).rows[0];
        if(!row)return;
        const table:unknown=row[0];
        if(typeof table!=='string'||!table||table.includes('\0')||Buffer.from(table).toString()!==table||after===table)throw createError('MAPPING_STALE','Invalid PostgreSQL alias owner');
        budget.charge(0,Buffer.byteLength(table)*6+128);
        after=table;
        const aliases=decodeAliases(row[1],resource.info.database,budget);
        claimLogicalAliases(aliases,seen,resource.info.database);
        visit(table,aliases);
    }
}
export async function inspectPostgreSQLPolicyAliases(resource:Resource,source:SqlSourcePort,authority:CatalogAuthority,context:SqlExecutionContext,
    scope:{readonly database:string;readonly mappingContext:string},candidates:ReadonlySet<string>):Promise<ReadonlySet<string>>{
    const finish=beginPostgreSQLOptionalAdmissionProbe(resource,context.operationId);
    try{
        return await withPostgreSQLUnit(source,context,async unit=>{
            const matched=new Set<string>();
            if(await validateCatalogAuthority(resource,unit,context,authority,false)){
                await scanRegisteredAliases(resource,unit,context,(_table,aliases)=>{
                    for(const alias of aliases){
                        if(alias.database===scope.database&&alias.context===scope.mappingContext&&candidates.has(alias.collection))matched.add(alias.collection);
                    }
                });
            }
            return matched;
        });
    }finally{finish();}
}
const keyBytes = (value: unknown): Buffer => Buffer.from(logicalIdentity(value));
function decodePayload(value: unknown): Record<string, unknown> {
    const bytes = physicalBytes(value); const text = bytes.toString('utf8'); if (!Buffer.from(text).equals(bytes)) throw createError('VALUE_DECODE_FAILED', 'PostgreSQL document payload is not exact UTF8');
    const document = decodeLogicalValue(text);
    if (!document || typeof document !== 'object' || Array.isArray(document) || Object.getPrototypeOf(document) !== Object.prototype || !Object.prototype.hasOwnProperty.call(document, '_id')) throw createError('VALUE_DECODE_FAILED', 'PostgreSQL document payload is not a document');
    return document as Record<string, unknown>;
}
export class PostgreSQLDocumentStore {
    readonly #table: string; readonly #alias: LogicalAlias; #pinned: { readonly generation: string; readonly oid: string } | undefined; #invalid = false;
    readonly #unitPins = new WeakMap<SqlUnitOfWork, {readonly generation: string; readonly oid: string}>();
    readonly #observedUnits = new WeakSet<SqlUnitOfWork>();
    readonly #mappedRead: boolean;
    constructor(private readonly resource: Resource, private readonly source: SqlSourcePort, private readonly installation: CatalogAuthority, scope: DocumentScope, private readonly limits: DocumentLimits, private readonly authorize?: (aliases: readonly LogicalAlias[], table: string, write: boolean) => void, mapping?: DocumentMappingGrant) {
        this.#table = scope.table ?? scope.collection; quoteIdentifier(this.#table);
        if (this.#table.startsWith('__msq_')) throw createError('MAPPING_INVALID', 'PostgreSQL document logical scope is invalid');
        const alias = { context: scope.mappingContext, database: scope.logicalDatabase, collection: scope.collection };
        try { validateLogicalAlias(alias,resource.info.database); } catch { throw createError('MAPPING_INVALID', 'PostgreSQL document logical scope is invalid'); }
        if (!Number.isSafeInteger(limits.maxRows) || limits.maxRows < 1 || !Number.isSafeInteger(limits.maxBytes) || limits.maxBytes < 1) throw createError('INVALID_ARGUMENT', 'Invalid PostgreSQL document budget');
        this.#alias = Object.freeze(alias);
        if(mapping)consumeDocumentMapping(mapping,source,this.#alias,this.#table);this.#mappedRead=mapping!==undefined;
    }
    private execute(unit: SqlUnitOfWork, context: SqlExecutionContext, kind: TemplateKind, values?: readonly unknown[], generation?: string) {
        return runTemplate(this.resource, unit, context, kind, { schema: this.source.source.namespace, table: this.#table, values, generation });
    }
    private async resolve(unit: SqlUnitOfWork, context: SqlExecutionContext, write: boolean): Promise<Descriptor | undefined> {
        const present = await validateCatalogAuthority(this.resource, unit, context, this.installation, write, this.#table);
        if (!present) {
            this.authorize?.([this.#alias],this.#table,write);
            if ((await this.execute(unit,context,'object-exists',[this.source.source.namespace,this.#table])).rows.length) throw createError('MAPPING_INVALID','Unregistered existing PostgreSQL object cannot be adopted');
            return undefined;
        }
        const pinned = this.#pinned ?? this.#unitPins.get(unit);
        const budget=currentPostgreSQLMetadataBudget(this.resource,context.operationId);if(!budget)throw createError('INVALID_OPERATION','PostgreSQL alias scan has no active metadata budget');
        const owners = new Map<string, string>(); const targetAliases: LogicalAlias[] = [];
        await scanRegisteredAliases(this.resource,unit,context,(table,aliases)=>{
            if(table===this.#table)targetAliases.push(...aliases);
            for(const alias of aliases)owners.set(logicalAliasKey(alias),table);
        });
        const assigned = owners.get(logicalAliasKey(this.#alias));
        if (assigned !== undefined && assigned !== this.#table) throw createError('MAPPING_INVALID', 'PostgreSQL logical alias is already assigned to another physical object');
        this.authorize?.([this.#alias,...targetAliases],this.#table,write);
        const found = (await this.execute(unit, context, 'registry-find', [this.#table])).rows;
        let descriptor: Descriptor;
        if (!found.length) {
            if (pinned) throw createError('MAPPING_STALE', 'PostgreSQL document registration disappeared');
            if ((await this.execute(unit, context, 'object-exists', [this.source.source.namespace, this.#table])).rows.length) throw createError('MAPPING_INVALID', 'Unregistered existing PostgreSQL object cannot be adopted');
            if (!write) return undefined;
            const generation = randomUUID(); await this.execute(unit, context, 'document-ddl'); await this.execute(unit, context, 'document-index', undefined, generation);
            const oid = checkMeta((await this.execute(unit, context, 'meta', [this.source.source.namespace, this.#table])).rows[0], undefined, documentTypes);
            const aliases = [this.#alias]; await this.execute(unit, context, 'registry-insert', [generation, this.#table, oid, encodeAliases(aliases)]); descriptor = { generation, oid, aliases };
        } else {
            const row = found[0];
            if (found.length !== 1 || !row || typeof row[0] !== 'string' || typeof row[1] !== 'string' || row[4] !== '1') throw createError('MAPPING_STALE', 'Invalid PostgreSQL document registration');
            descriptor = { generation: row[0], oid: row[1], aliases: decodeAliases(row[2],this.resource.info.database,budget) };
            if (pinned && (pinned.generation !== descriptor.generation || pinned.oid !== descriptor.oid)) throw createError('MAPPING_STALE', 'PostgreSQL document handle belongs to another generation');
            checkMeta((await this.execute(unit, context, 'meta', [this.source.source.namespace, this.#table])).rows[0], descriptor.oid, documentTypes);
            await this.execute(unit, context, write ? 'document-lock-write' : 'document-lock-read');
            checkMeta((await this.execute(unit, context, 'meta', [this.source.source.namespace, this.#table])).rows[0], descriptor.oid, documentTypes);
            if (!descriptor.aliases.some(alias => logicalAliasKey(alias) === logicalAliasKey(this.#alias))) {
                if (!write) { if(!this.#mappedRead)throw createError('MAPPING_INVALID', 'PostgreSQL document alias has not been registered'); }
                else { descriptor.aliases.push(this.#alias); await this.execute(unit, context, 'registry-alias', [encodeAliases(descriptor.aliases), descriptor.generation]); }
            }
        }
        const previous=this.#unitPins.get(unit);const pin={generation:descriptor.generation,oid:descriptor.oid};this.#unitPins.set(unit,pin);onPostgreSQLOperationRollback(unit,()=>{if(this.#unitPins.get(unit)===pin){if(previous)this.#unitPins.set(unit,previous);else this.#unitPins.delete(unit);}});
        if(!this.#observedUnits.has(unit)){this.#observedUnits.add(unit);beforeSqlUnitReturn(this.source,unit,evidence=>{const committed=this.#unitPins.get(unit);if(evidence.commit==='confirmed'&&committed)this.#pinned=committed;this.#unitPins.delete(unit);});}return descriptor;
    }
    async inspectMapping(context: SqlExecutionContext): Promise<void> { const reading=deriveSqlReadContext(context); await withPostgreSQLUnit(this.source,reading,unit=>this.resolve(unit,reading,false).then(()=>{})); }
    async insertOne(context: SqlExecutionContext, input: Record<string, unknown>): Promise<{ acknowledged: true; insertedId: unknown }> {
        if (this.#invalid) throw createError('MAPPING_STALE', 'PostgreSQL document handle was invalidated');
        if (this.resource.info.readonly) throw createError('INVALID_OPERATION', 'PostgreSQL document source is read only', { reason: 'READ_ONLY_SOURCE' });
        if (context.readOnly) throw createError('INVALID_OPERATION', 'PostgreSQL transaction is read only', { reason: 'READ_ONLY_TRANSACTION' });
        const inputSnapshot = decodeLogicalValue(encodeLogicalValue(input)) as Record<string, unknown>;
        if (!inputSnapshot || typeof inputSnapshot !== 'object' || Array.isArray(inputSnapshot) || Object.getPrototypeOf(inputSnapshot) !== Object.prototype) throw createError('VALUE_ENCODE_FAILED', 'Document must be a plain object');
        if (inputSnapshot._id == null) inputSnapshot._id = newDocumentIdentity();
        const payload = Buffer.from(encodeLogicalValue(inputSnapshot)); const canonical = keyBytes(inputSnapshot._id); const hash = createHash('sha256').update(canonical).digest();
        if (payload.length + canonical.length > this.limits.maxBytes) throw createError('RESOURCE_LIMIT', 'Document exceeds its byte budget');
        return withPostgreSQLUnit(this.source, context, async unit => {
            const descriptor = await this.resolve(unit, context, true); if (!descriptor) throw createError('MAPPING_STALE', 'Document registration was not created');
            const bucket = await this.execute(unit, context, 'bucket', [hash, canonical]);
            if (bucket.rows.length) throw createError('DUPLICATE_KEY', 'PostgreSQL document identity already exists');
            const rowKey = (await this.execute(unit, context, 'next-row', [descriptor.generation])).rows[0]?.[0];
            if (typeof rowKey !== 'string' || !/^[1-9][0-9]*$/.test(rowKey)) throw createError('VALUE_DECODE_FAILED', 'Transactional row key was not observed');
            await this.execute(unit, context, 'insert', [BigInt(rowKey), hash, canonical, payload, descriptor.generation]);
            return { acknowledged: true as const, insertedId: inputSnapshot._id };
        }).catch(error => { if (error?.code === 'MAPPING_STALE' && this.#pinned) this.#invalid = true; throw error; });
    }
    async findEqual(context: SqlExecutionContext, query: Readonly<Record<string, unknown>>): Promise<Record<string, unknown> | null> {
        if (this.#invalid) throw createError('MAPPING_STALE', 'PostgreSQL document handle was invalidated');
        const criteria = snapshotLogicalEquality(query); const reading = deriveSqlReadContext(context);
        return withPostgreSQLUnit(this.source, reading, async unit => {
            const descriptor = await this.resolve(unit, reading, false); if (!descriptor) return null;
            let after: bigint | null = null; let bytes = 0;
            for (let seen = 0; seen <= this.limits.maxRows; seen++) {
                const remaining = this.limits.maxBytes - bytes;
                const row: readonly unknown[] | undefined = (await this.execute(unit, reading, 'page', [after, BigInt(remaining), seen < this.limits.maxRows])).rows[0]; if (!row) return null;
                if (typeof row[5] !== 'string' || !/^[0-9]+$/.test(row[5])) throw createError('VALUE_DECODE_FAILED', 'PostgreSQL document byte length is invalid');
                const rowBytes = BigInt(row[5]);
                if (seen === this.limits.maxRows || rowBytes > BigInt(remaining)) throw createError('RESOURCE_LIMIT', 'Document equality query exceeds its materialization budget');
                const canonical = physicalBytes(row[1]); const payload = physicalBytes(row[2]);
                if (rowBytes !== BigInt(canonical.length + payload.length + 8)) throw createError('VALUE_DECODE_FAILED', 'PostgreSQL document byte length changed'); bytes += Number(rowBytes);
                if (typeof row[0] !== 'string' || !/^[1-9][0-9]*$/.test(row[0]) || row[3] !== '1' || row[4] !== descriptor.generation) throw createError('VALUE_DECODE_FAILED', 'Document row generation or codec is invalid');
                after = BigInt(row[0]); const document = decodePayload(row[2]);
                if (!keyBytes(document._id).equals(canonical)) throw createError('VALUE_DECODE_FAILED', 'Document canonical key differs from its payload');
                if (matchesLogicalEquality(document, criteria)) return document;
            }
            return null;
        }).catch(error => { if (error?.code === 'MAPPING_STALE' && this.#pinned) this.#invalid = true; throw error; });
    }
}
