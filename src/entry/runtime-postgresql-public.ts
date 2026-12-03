import { randomUUID } from 'node:crypto';
import type { PostgreSQLOptions } from '../../types/monsqlize';
import type { InsertOneSimplifiedOptions } from '../../types/collection';
import type { MonSQLizeError } from '../../types/base';
import type { SqlRootHost, SqlDatabaseSlice, SqlCollectionSlice } from './runtime-sql-owner';
import type { RuntimeSqlHostContext } from './runtime-sql-host-factory';
import { createError } from '../core/errors';
import { attachFailureContext, combineCleanupFailure } from '../core/errors/cleanup';
import { decodeLogicalValue, encodeLogicalValue } from '../core/runtime/value-codec';
import { SqlSessionOwner } from '../core/runtime/sql-session';
import { SqlPublicTransactions, SqlPublicTransactionFacade } from '../core/runtime/sql-public-transactions';
import type { SqlPublicTransaction, SqlTransactionOptions } from '../core/runtime/sql-public-transaction';
import { unusableSqlConnection, type SqlExecutionContext } from '../core/runtime/sql-port';
import { observeSqlCancellation } from '../core/runtime/cancellation';
import type { LogicalAlias } from '../core/runtime/logical-alias';
import { normalizeWritePathPolicy, assertWritePathAllowed, assertDbLevelWritePathAllowed } from '../capabilities/write-path-policy';
import { normalizePostgreSQLConfig } from '../adapters/postgresql/config';
import { PostgreSQLSourceRegistry, type PostgreSQLDatabaseScope, type RegistryHooks } from '../adapters/postgresql/source-registry';
import { PostgreSQLInstallationRegistry } from '../adapters/postgresql/installation-registry';
import { inspectPostgreSQLPolicyAliases, PostgreSQLDocumentStore } from '../adapters/postgresql/document-store';
import { PostgreSQLTableStore, type PostgreSQLTableMappingIdentity } from '../adapters/postgresql/table-store';
import { grantDocumentMapping } from '../adapters/postgresql/document-mapping';
import { bindSqlServerTransaction, sqlServerTransactionOptions } from '../core/runtime/sql-server-transaction-options';
import { isRetryablePostgreSQLFailure } from '../adapters/postgresql/resources';
import { assertPlain, logicalName, optionsRecord } from '../adapters/postgresql/public-input';
import { beginPostgreSQLMetadataOperation } from '../adapters/postgresql/metadata-budget';

interface PublicHooks extends RegistryHooks {readonly logger?:RuntimeSqlHostContext['logger']}
interface PostgreSQLPublicDatabase extends SqlDatabaseSlice {sql(...args:unknown[]):Promise<unknown>;prepare(...args:unknown[]):Promise<unknown>}
interface CrudSettings {readonly session?:object;readonly maxTimeMS:number;readonly signal?:AbortSignal}
function policyInput(value:PostgreSQLOptions['writePathPolicy']):PostgreSQLOptions['writePathPolicy']{
    if(value===undefined)return undefined;const copy=optionsRecord(value,'Write path policy');
    if(copy.default&&typeof copy.default==='object')copy.default=optionsRecord(copy.default,'Default write path policy');
    if(copy.namespaces!==undefined){const namespaces=optionsRecord(copy.namespaces,'Write path namespaces');for(const key of Object.keys(namespaces))if(typeof namespaces[key]==='object'&&namespaces[key]!==null)namespaces[key]=optionsRecord(namespaces[key],'Namespace write path policy');copy.namespaces=namespaces;}
    return copy;
}
/** Internal entry composition. Public values are frozen closures; resource,
 * source/context and registry never become properties of SDK accessors. */
export class PostgreSQLPublicRootHost implements SqlRootHost<'postgresql'> {
    readonly backend='postgresql' as const;
    readonly #registry:PostgreSQLSourceRegistry;readonly #sessions=new SqlSessionOwner('postgresql');readonly #transactions:SqlPublicTransactions<SqlTransactionOptions,SqlPublicTransactionFacade>;
    readonly #policy;readonly #options:PostgreSQLOptions;readonly #defaults:NonNullable<PostgreSQLOptions['transaction']>;readonly #hooks:PublicHooks;
    readonly #collections=new Map<string,PostgreSQLDocumentStore|PostgreSQLTableStore>();readonly #aliases=new Map<string,LogicalAlias>();readonly #work=new Set<Promise<unknown>>();readonly #controls=new Set<AbortController>();
    readonly #rawPolicyAliases = new Map<PostgreSQLDatabaseScope, ReadonlySet<string>>();
    #stopped=false;#closing?:Promise<void>;#transactionsUsed=false;
    constructor(options:PostgreSQLOptions,private readonly runtimeId:string,private readonly generation:number,approvals=new PostgreSQLInstallationRegistry(),hooks:PublicHooks={}){
        approvals.assertSupportedPools([hooks.pool??null]);
        this.#hooks=hooks;this.#options=Object.freeze({...options,config:normalizePostgreSQLConfig(options.config,options.database??options.databaseName)});
        this.#policy=normalizeWritePathPolicy(policyInput(this.#options.writePathPolicy));this.#defaults=Object.freeze(optionsRecord(this.#options.transaction,'PostgreSQL transaction defaults'));
        sqlServerTransactionOptions('postgresql',undefined,this.#defaults);
        this.#registry=new PostgreSQLSourceRegistry(this.#options.config,this.#options.database??this.#options.databaseName,runtimeId,generation,approvals,hooks);
        this.#transactions=new SqlPublicTransactions(this.#sessions,{backend:'postgresql',normalize:input=>this.validated(()=>sqlServerTransactionOptions('postgresql',input,this.#defaults,name=>this.#registry.scopes().some(scope=>scope.database===name))),resolve:input=>this.validated(()=>{
            this.live();if(input.pool!==undefined&&input.pool!==(hooks.pool??undefined))throw createError('POOL_NOT_FOUND','Transaction pool is not registered');
            const scope=this.#registry.scope(input.database);return{source:scope.source,context:bindSqlServerTransaction('postgresql',this.context(scope,false,false),input)};
        }),createTransaction:(source,context,timeout,settled)=>this.validated(()=>new SqlPublicTransactionFacade('postgresql',this.#sessions,source,context,timeout,settled)),isRetryable:isRetryablePostgreSQLFailure,assertAdmission:()=>this.live(),maxStatsSamples:this.#defaults.maxStatsSamples});
    }
    private live():void{if(this.#stopped)throw createError('CONNECTION_CLOSED','PostgreSQL root host is closing');}
    private context(scope:PostgreSQLDatabaseScope,readOnly:boolean,timed=true):SqlExecutionContext{return Object.freeze({source:scope.source.source,leaseId:scope.source.leaseId,runtimeId:this.runtimeId,scopeGeneration:this.generation,policyFingerprint:JSON.stringify(this.#policy),projectionFingerprint:'full-document',operationId:randomUUID(),readOnly:scope.readonly||readOnly,...(timed?{deadlineMs:Date.now()+(this.#options.maxTimeMS??2000)}:{})});}
    private namespace(database:string,collection:string){return{iid:JSON.stringify([this.runtimeId,this.generation,this.#hooks.pool??null,database,collection]),type:'postgresql' as const,db:database,collection,...(this.#hooks.pool===undefined||this.#hooks.pool===null?{}:{pool:this.#hooks.pool})};}
    private assertPolicy(database:string,collection:string,category:'write'|'raw',operation:string):void{assertWritePathAllowed({policy:this.#policy,namespace:this.namespace(database,collection),source:'collection',category,operation,logger:this.#hooks.logger});}
    private qualifiedRawPolicy(key: string, alias: PostgreSQLDatabaseScope): boolean {
        const pool = this.#hooks.pool;
        return key.startsWith(`${alias.database}.`) || pool != null && key.startsWith(`${pool}:${alias.database}.`);
    }
    private async inspectRawPolicyAliases(): Promise<void> {
        const scopes = this.#registry.scopes();
        const keys = Object.keys(this.#policy.namespaces);
        for (const scope of scopes) {
            if (scope.readonly || !scope.physicalDatabaseId) continue;
            const candidates = new Set(keys.filter(key => scopes.some(alias => alias.physicalDatabaseId
                && alias.physicalDatabaseId !== scope.physicalDatabaseId && this.qualifiedRawPolicy(key, alias))));
            if (!candidates.size) continue;
            const context = Object.freeze({ ...this.context(scope, true, false),
                deadlineMs: this.#registry.admissionDeadline, signal: this.#registry.admissionSignal });
            try {
                this.#rawPolicyAliases.set(scope, await inspectPostgreSQLPolicyAliases(scope.resource, scope.source, scope.authority, context, scope, candidates));
            } catch (failure) {
                const error = failure as MonSQLizeError;
                const settled = error?.context?.outcome;
                const rejected = ['CONNECTION_FAILED', 'MAPPING_STALE', 'MAPPING_INVALID', 'EXTENSION_UNAVAILABLE', 'SQL_POLICY_UNRESOLVED', 'WRITE_CONFLICT', 'DATABASE_ERROR'];
                if (error instanceof AggregateError || Object.getOwnPropertyDescriptor(error ?? {}, unusableSqlConnection)?.value
                    || !rejected.includes(error?.code) || !settled || settled === 'unknown'
                    || context.signal.aborted || Date.now() >= context.deadlineMs) throw failure;
                this.#rawPolicyAliases.set(scope, candidates);
            }
            this.live();
        }
    }
    private raw(scope: PostgreSQLDatabaseScope, operation: string, collection?: string): unknown {
        if (collection !== undefined) this.assertPolicy(scope.database, collection, 'raw', operation);
        // Both accessors return a native Client authorized for the physical database.
        const aliases = this.#registry.scopes();
        const inDatabase = aliases.filter(alias => alias.resource.info.database === scope.resource.info.database
            && (!scope.physicalDatabaseId || !alias.physicalDatabaseId || scope.physicalDatabaseId === alias.physicalDatabaseId));
        const appliesTo = (key: string, alias: PostgreSQLDatabaseScope) => {
            if (this.qualifiedRawPolicy(key, alias) || this.#rawPolicyAliases.get(alias)?.has(key)) return true;
            // A registered collection may have the same spelling as another database's qualified key.
            const mappingKey = JSON.stringify([alias.database, key]);
            return this.#aliases.has(mappingKey) || this.#options.config.mappings?.[mappingKey] !== undefined;
        };
        assertDbLevelWritePathAllowed({
            policy: this.#policy, dbName: scope.database, category: 'raw', operation, logger: this.#hooks.logger,
            matchesNamespace: key => inDatabase.some(alias => appliesTo(key, alias)) || !aliases.some(alias => this.qualifiedRawPolicy(key, alias)),
        });
        return scope.source.raw(scope.database);
    }
    private same(scope:PostgreSQLDatabaseScope,other:PostgreSQLDatabaseScope):boolean{return scope.source===other.source||scope.source.source.proof==='verified'&&other.source.source.proof==='verified'&&scope.source.source.physicalSourceId===other.source.source.physicalSourceId&&scope.source.source.generation===other.source.source.generation&&scope.source.source.namespace===other.source.source.namespace;}
    private authorize(scope:PostgreSQLDatabaseScope,aliases:readonly LogicalAlias[],table:string,write:boolean,tableMapping=false):void{
        if(!write)return;const all=new Map<string,LogicalAlias>();const include=(alias:LogicalAlias)=>all.set(JSON.stringify([alias.context,alias.database,alias.collection]),alias);for(const alias of aliases){const other=this.#registry.scopes().find(value=>value.database===alias.database);if(other&&other.mappingContext===alias.context&&this.same(scope,other))include(alias);}
        for (const [key, mapping] of Object.entries(this.#options.config.mappings ?? {})) {
            const [database, collection] = JSON.parse(key) as [string, string];
            const other = this.#registry.scopes().find(value => value.database === database);
            if (!other || (mapping.table ?? collection) !== table) continue;
            const left = scope.resource.info, right = other.resource.info;
            // If the deployment is unattested, matching names and OIDs leave
            // physical equivalence unresolved. Apply restrictive policy here.
            const unresolved = tableMapping && (!scope.physicalDatabaseId || !other.physicalDatabaseId)
                && left.database === right.database && left.schema === right.schema
                && left.databaseOid === right.databaseOid && left.schemaOid === right.schemaOid;
            if (this.same(scope, other) || unresolved) include({ context: other.mappingContext, database, collection });
        }
        for(const alias of this.#aliases.values()){const other=this.#registry.scopes().find(value=>value.database===alias.database);if(other&&this.same(scope,other)&&(other.mapping(alias.collection).table??alias.collection)===table)include(alias);}
        for(const alias of all.values())this.assertPolicy(alias.database,alias.collection,'write','insertOne');
    }
    private store(scope:PostgreSQLDatabaseScope,name:string):PostgreSQLDocumentStore|PostgreSQLTableStore{
        const key=JSON.stringify([scope.database,name]);let store=this.#collections.get(key);if(store)return store;const mapping=scope.mapping(name);
        const alias=Object.freeze({context:scope.mappingContext,database:scope.database,collection:name});this.#aliases.set(key,alias);const table=mapping.table??name;
        store=mapping.mode==='table'
            ? new PostgreSQLTableStore(scope.resource,scope.source,scope.authority,scope.readonly?{...mapping,writable:false}:mapping,scope.limits,()=>this.authorize(scope,[alias],table,true,true))
            : new PostgreSQLDocumentStore(scope.resource,scope.source,scope.authority,{mappingContext:scope.mappingContext,logicalDatabase:scope.database,collection:name,table},scope.limits,(aliases,target,write)=>this.authorize(scope,aliases,target,write),grantDocumentMapping(scope.source,alias,table,scope.resource.info.database));
        this.#collections.set(key,store);return store;
    }
    async connect():Promise<void>{
        await this.#registry.connect();
        this.live();
        const tables: Array<{ scope: PostgreSQLDatabaseScope } & PostgreSQLTableMappingIdentity> = [];
        for (const key of Object.keys(this.#options.config.mappings ?? {})) {
            const [database, collection] = JSON.parse(key) as [string, string];
            const scope = this.#registry.scope(database);
            const table = await this.store(scope, collection).inspectMapping(Object.freeze({ ...this.context(scope, true, false),
                deadlineMs: this.#registry.admissionDeadline, signal: this.#registry.admissionSignal }));
            this.live();
            if (!table) continue;
            for (const prior of tables) {
                if (prior.oid !== table.oid || !this.same(scope, prior.scope)) continue;
                if (prior.key !== table.key) {
                    throw createError('MAPPING_INVALID', 'PostgreSQL aliases declare different identities for the same physical table');
                }
                const sharedConflict = [...table.int8Fields].find(([column, codec]) => {
                    const previousCodec = prior.int8Fields.get(column);
                    return previousCodec === undefined
                        ? codec === 'number' && prior.unmappedWideDefaults.has(column)
                        : previousCodec !== codec;
                });
                const column = sharedConflict?.[0]
                    ?? [...table.unmappedWideDefaults].find(name => prior.int8Fields.get(name) === 'number');
                if (column !== undefined) {
                    throw createError('MAPPING_INVALID', 'PostgreSQL aliases have incompatible ranges for a shared bigint column',
                        { reason: 'TABLE_ALIAS_CODEC_RANGE', column });
                }
            }
            tables.push({ scope, ...table });
        }
        await this.inspectRawPolicyAliases();
        this.#registry.commitAdmission();
    }
    private validation(error:unknown):Error{if(error instanceof Error){if(Object.getOwnPropertyDescriptor(error,'context')?.value)return error;return attachFailureContext(error,{backend:'postgresql',phase:'validate',outcome:'not-started',operationId:randomUUID()});}return createError('INVALID_ARGUMENT','Invalid PostgreSQL public request');}
    private validated<T>(action:()=>T):T{try{return action();}catch(error){throw this.validation(error);}}
    private crudInput(input:unknown):CrudSettings{
        const value=optionsRecord(input,'PostgreSQL CRUD options');const allowed=new Set(['session','maxTimeMS','signal','cache','autoInvalidate','comment','writeConcern','bypassDocumentValidation']);for(const key of Object.keys(value))if(!allowed.has(key))throw createError('SQL_POLICY_UNRESOLVED','PostgreSQL public query option producer is pending',{field:key});
        if(value.writeConcern!==undefined)throw createError('INVALID_ARGUMENT','Mongo writeConcern is not a PostgreSQL option',{nativeBoundary:'postgresql'});
        if(value.cache!==undefined&&value.cache!==false||value.autoInvalidate===true||value.bypassDocumentValidation!==undefined||value.comment!==undefined)throw createError('SQL_POLICY_UNRESOLVED','PostgreSQL cache/validator/diagnostic option owner is pending');
        if(value.autoInvalidate!==undefined&&typeof value.autoInvalidate!=='boolean')throw createError('INVALID_ARGUMENT','Invalid autoInvalidate');
        const maxTimeMS=value.maxTimeMS??this.#options.maxTimeMS??2000;if(typeof maxTimeMS!=='number'||!Number.isInteger(maxTimeMS)||maxTimeMS<1||maxTimeMS>300000)throw createError('INVALID_ARGUMENT','Invalid PostgreSQL CRUD deadline');
        if(value.signal!==undefined&&!(value.signal instanceof AbortSignal))throw createError('INVALID_ARGUMENT','CRUD signal must be an AbortSignal');if(value.session!==undefined)this.#transactions.transaction(value.session);
        return{session:value.session as object|undefined,maxTimeMS,signal:value.signal as AbortSignal|undefined};
    }
    private perform<T>(scope:PostgreSQLDatabaseScope,settings:CrudSettings,readOnly:boolean,action:(context:SqlExecutionContext)=>Promise<T>):Promise<T>{
        const controller=new AbortController();const stop=observeSqlCancellation(settings.signal,()=>controller.abort());if(settings.signal?.aborted)controller.abort();this.#controls.add(controller);
        const context=Object.freeze({...this.context(scope,readOnly,false),deadlineMs:Date.now()+settings.maxTimeMS,signal:controller.signal});
        const run=async(effective:SqlExecutionContext):Promise<T>=>{const end=beginPostgreSQLMetadataOperation(scope.resource,effective.operationId,scope.limits);try{return await action(effective);}finally{end();}};
        const work=(settings.session?this.#sessions.run(settings.session,context,(_unit,transaction)=>run(transaction),settings.signal):run(context)).catch(error=>{throw this.validation(error);}).finally(()=>{stop();this.#controls.delete(controller);this.#work.delete(work);});this.#work.add(work);return work;
    }
    db(database?:string):PostgreSQLPublicDatabase{
        this.live();const logicalDatabase=database??this.#registry.defaultDatabase;logicalName(logicalDatabase,'database',this.#registry.scopes().some(scope=>scope.database===logicalDatabase));const resolve=()=>this.#registry.scope(logicalDatabase);const live=()=>this.live();const pending=(kind:string,args:unknown[])=>{try{live();resolve();if(typeof args[0]!=='string'&&(kind==='prepare'||!Array.isArray(args[0])))throw createError('INVALID_ARGUMENT','SQL request requires text or a script');throw createError('SQL_POLICY_UNRESOLVED','PostgreSQL SQL policy and compilation producer is pending',{reason:'POSTGRESQL_SQL_PRODUCER_PENDING'});}catch(error){return Promise.reject(this.validation(error));}};
        return Object.freeze({name:logicalDatabase,sql:(...args:unknown[])=>pending('sql',args),prepare:(...args:unknown[])=>pending('prepare',args),raw:()=>{live();return this.raw(resolve(),'db.raw');},collection:(name:string):SqlCollectionSlice=>{
            live();logicalName(name,'collection');
            return Object.freeze({getNamespace:()=>{live();return this.namespace(logicalDatabase,name);},raw:()=>{live();return this.raw(resolve(),'collection.raw',name);},insertOne:(document:Record<string,unknown>,input?:InsertOneSimplifiedOptions)=>{
                try{live();const scope=resolve();assertPlain(document,'Document');const snapshot=decodeLogicalValue(encodeLogicalValue(document)) as Record<string,unknown>;const settings=this.crudInput(input);this.assertPolicy(logicalDatabase,name,'write','insertOne');if(scope.readonly)throw createError('INVALID_OPERATION','PostgreSQL source is readonly',{reason:'READ_ONLY_SOURCE'});const primitive=this.store(scope,name);return this.perform(scope,settings,false,async context=>{const result=await primitive.insertOne(context,snapshot);this.#transactions.executed(context,true);return result;});}catch(error){return Promise.reject(this.validation(error));}
            },findOne:(query:Readonly<Record<string,unknown>>={},input?:unknown)=>{
                try {
                    live();
                    const scope = resolve(), mapping = scope.mapping(name);
                    assertPlain(query, 'Equality query');
                    const snapshot = decodeLogicalValue(encodeLogicalValue(query)) as Record<string, unknown>;
                    if (mapping.mode === 'document') {
                        for (const [key, value] of Object.entries(snapshot)) {
                            if (key.startsWith('$') || (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype
                                && Object.keys(value).some(field => field.startsWith('$')))) {
                                throw createError('SQL_POLICY_UNRESOLVED', 'PostgreSQL public query operator producer is pending');
                            }
                        }
                    }
                    const settings = this.crudInput(input), primitive = this.store(scope, name);
                    return this.perform(scope, settings, true, context => primitive.findEqual(context, snapshot));
                } catch (error) { return Promise.reject(this.validation(error)); }
            }});
        }});
    }
    startSession(input?:SqlTransactionOptions):Promise<SqlPublicTransaction>{try{this.live();this.#transactionsUsed=true;return this.#transactions.startSession(input);}catch(error){return Promise.reject(this.validation(error));}}
    withTransaction<T>(callback:(transaction:SqlPublicTransaction)=>Promise<T>,input?:SqlTransactionOptions):Promise<T>{try{this.live();if(typeof callback!=='function')throw createError('INVALID_ARGUMENT','Transaction callback must be a function');this.#transactionsUsed=true;return this.#transactions.withTransaction(callback,input);}catch(error){return Promise.reject(this.validation(error));}}
    getTransactionStats(){return this.#transactionsUsed?this.#transactions.getStats():null;}
    close():Promise<void>{if(this.#closing)return this.#closing;this.#stopped=true;this.#transactions.stopAdmission();for(const controller of this.#controls)controller.abort();const closing=(async()=>{await this.#transactions.whenSettled();await Promise.allSettled([...this.#work]);let failure:unknown;try{await this.#transactions.endAll();}catch(error){failure=error;}try{await this.#sessions.closeBeforeSources(()=>this.#registry.close());}catch(error){failure=failure?combineCleanupFailure(failure,error,'PostgreSQL public source cleanup failed'):error;}if(failure)throw failure;})();this.#closing=closing;void closing.catch(()=>{if(this.#closing===closing)this.#closing=undefined;});return closing;}
}
export function createPostgreSQLHostFactory(approvals=new PostgreSQLInstallationRegistry(),hooks:PublicHooks={}){return(options:PostgreSQLOptions,runtimeId:string,generation:number,context?:RuntimeSqlHostContext)=>new PostgreSQLPublicRootHost(options,runtimeId,generation,approvals,{...hooks,logger:context?.logger??hooks.logger,notifyIsolation:context?.notifyIsolation??hooks.notifyIsolation});}
