import { randomUUID } from 'node:crypto';
import type { SQLiteOptions } from '../../types/monsqlize';
import type { InsertOneSimplifiedOptions } from '../../types/collection';
import type { Logger } from '../core/logger';
import { createError } from '../core/errors';
import { decodeLogicalValue, encodeLogicalValue } from '../core/runtime/value-codec';
import type { SqlExecutionContext } from '../core/runtime/sql-port';
import type { LogicalAlias } from '../core/runtime/logical-alias';
import { SqlSessionOwner } from '../core/runtime/sql-session';
import { observeSqlCancellation } from '../core/runtime/cancellation';
import { SQLiteSourceRegistry, type SQLiteDatabaseScope } from '../adapters/sqlite/source-registry';
import { SQLiteDocumentStore } from '../adapters/sqlite/document-store';
import { SQLiteTableStore } from '../adapters/sqlite/table-store';
import { SQLiteManagedSql } from '../adapters/sqlite/sql-runtime';
import { SQLiteSqlPlanOwner } from '../adapters/sqlite/sql-plan';
import { options as sqlOptions } from '../adapters/sqlite/sql-input';
import type { SQLBindings, SQLOptions, SQLScriptStatement } from '../adapters/sqlite/sql-api';
import type { SQLiteSqlResult } from '../adapters/sqlite/sql-result';
import { normalizeWritePathPolicy, assertWritePathAllowed, assertDbLevelWritePathAllowed } from '../capabilities/write-path-policy';
import { normalizeSQLiteRootOptions } from './runtime-sqlite-slice';
import { SQLitePublicTransactions, type SQLitePublicTransaction, type SQLiteTransactionOptions } from './runtime-sqlite-transaction';
import type { SqlCollectionSlice, SqlDatabaseSlice, SqlRootHost } from './runtime-sql-owner';

export interface SQLiteDatabaseSlice extends SqlDatabaseSlice {
    sql: SQLiteManagedSql['sql'];
    prepare: SQLiteManagedSql['prepare'];
}
function plain(value:unknown,label:string):asserts value is Record<string,unknown>{
    if(!value||typeof value!=='object'||![Object.prototype,null].includes(Object.getPrototypeOf(value)))throw createError('INVALID_ARGUMENT',`${label} must be a plain record`);
}
function record(value: unknown, label: string): Record<string, unknown> {
    plain(value,label);
    const output: Record<string,unknown> = {};
    for(const key of Reflect.ownKeys(value)) {
        const descriptor=Object.getOwnPropertyDescriptor(value,key);
        if(typeof key!=='string'||!descriptor||!('value'in descriptor))throw createError('INVALID_ARGUMENT',`${label} requires data properties`);
        if(descriptor.value!==undefined)output[key]=descriptor.value;
    }return output;
}
/** Entry composition only. No cross-adapter imports and no new public config. */
export class SQLitePublicRootHost implements SqlRootHost<'sqlite'> {
    readonly backend = 'sqlite' as const;
    readonly #options: SQLiteOptions; readonly #registry: SQLiteSourceRegistry;
    readonly #sessions = new SqlSessionOwner('sqlite'); readonly #sql = new Map<string,SQLiteManagedSql>();
    readonly #scopes = new Map<string,SQLiteDatabaseScope>(); readonly #aliases = new Map<string,LogicalAlias>();
    readonly #policy; readonly #transactions: SQLitePublicTransactions;
    readonly #work=new Set<Promise<unknown>>();readonly #controls=new Set<AbortController>();
    #transactionsUsed=false; #stopped=false; #closing?:Promise<void>;
    constructor(options:SQLiteOptions,private readonly runtimeId:string,private readonly generation:number,private readonly logger?:Pick<Logger,'warn'>) {
        this.#options=normalizeSQLiteRootOptions(options);this.#policy=normalizeWritePathPolicy(this.#options.writePathPolicy);
        this.#registry=new SQLiteSourceRegistry(this.#options.config,this.#options.databaseName!,runtimeId);
        this.#transactions=new SQLitePublicTransactions(this.#sessions,input=>{
            this.live();
            if(input.pool!==undefined)throw createError('POOL_NOT_FOUND','Transaction pool is not registered',{pool:input.pool});
            const scope=this.scope(input.database??this.#options.databaseName!);
            return{source:scope.source,context:this.context(scope,false,false)};
        },this.#options.transaction);
    }
    async connect():Promise<void>{await this.#registry.connect();this.live();for(const name of [this.#options.databaseName!,...Object.keys(this.#options.config.databases??{})])this.scope(name);}
    private live():void{if(this.#stopped)throw createError('CONNECTION_CLOSED','SQLite root host is closing');}
    private scope(database:string):SQLiteDatabaseScope {
        if(typeof database!=='string'||!database||database.includes('\0'))throw createError('INVALID_DATABASE_NAME','Database must be nonempty without NUL');
        let scope=this.#scopes.get(database);if(!scope){scope=this.#registry.scope(database);this.#scopes.set(database,scope);}return scope;
    }
    private context(scope:SQLiteDatabaseScope,readOnly:boolean,timed=true):SqlExecutionContext {
        return Object.freeze({source:scope.source.source,leaseId:scope.source.leaseId,runtimeId:this.runtimeId,scopeGeneration:this.generation,
            policyFingerprint:JSON.stringify(this.#policy),projectionFingerprint:'full-document',operationId:randomUUID(),readOnly:scope.readonly||readOnly,
            ...(timed?{deadlineMs:Date.now()+this.#options.maxTimeMS!}:{})});
    }
    private namespace(database:string,collection:string):{iid:string;type:'sqlite';db:string;collection:string}{return{iid:JSON.stringify([this.runtimeId,this.generation,database,collection]),type:'sqlite',db:database,collection};}
    private assertPolicy(database:string,collection:string,category:'write'|'management'|'raw',operation:string):void {
        assertWritePathAllowed({policy:this.#policy,namespace:this.namespace(database,collection),source:'collection',category,operation,logger:this.logger});
    }
    private targets(scope:SQLiteDatabaseScope,target:string,persisted:readonly LogicalAlias[]):readonly LogicalAlias[] {
        const aliases=new Map<string,LogicalAlias>(),fold=(name:string)=>name.replace(/[A-Z]/g,c=>c.toLowerCase());
        const include=(alias:LogicalAlias)=>aliases.set(JSON.stringify([alias.context,alias.database,alias.collection]),alias);
        for(const alias of persisted)if(this.#scopes.get(alias.database)?.mappingContext===alias.context&&this.#scopes.get(alias.database)?.source===scope.source)include(alias);
        for(const [key,declaration] of Object.entries(this.#options.config.mappings??{})) {
            const [database,collection]=JSON.parse(key) as [string,string];const mapped=this.#scopes.get(database);
            if(mapped?.source===scope.source&&fold(declaration.table??collection)===fold(target))include({context:mapped.mappingContext,database,collection});
        }
        for(const alias of this.#aliases.values()) {
            const mapped=this.#scopes.get(alias.database);
            if(mapped?.source===scope.source&&fold(mapped.mapping(alias.collection).declaration.table??alias.collection)===fold(target))include(alias);
        }
        if(![...aliases.values()].some(alias=>alias.context===scope.mappingContext))include({context:scope.mappingContext,database:scope.database,collection:target});
        return[...aliases.values()];
    }
    private sql(scope:SQLiteDatabaseScope):SQLiteManagedSql {
        let runtime=this.#sql.get(scope.database);if(runtime)return runtime;
        const plan=new SQLiteSqlPlanOwner(scope.database,scope.mappingContext,[],message=>this.logger?.warn?.(message),{
            assertCompilation:compilation=>{
                const dropped=new Set(compilation.actions.filter(action=>Number(action.action)===11&&action.object!==null).map(action=>action.object!.toLowerCase()));
                for(const action of compilation.actions){
                    const kind=Number(action.action),target=kind===1||kind===10||kind===26?action.member:action.object;
                    if(!target||![1,10,11,26].includes(kind))continue;
                    if((kind===1||kind===10)&&dropped.has(target.toLowerCase()))continue;
                    for(const alias of this.targets(scope,target,[])){
                        const declaration=this.#options.config.mappings?.[JSON.stringify([alias.database,alias.collection])];
                        if(declaration?.mode!=='table')continue;
                        const permitted=kind===11?declaration.ddl?.drop===true:kind===26?declaration.ddl?.alter===true||declaration.ddl?.rename===true:declaration.ddl?.alter===true;
                        if(!permitted)throw createError('INVALID_OPERATION','Mapped table DDL is guarded',{reason:'MAPPING_DDL_GUARD',database:alias.database,collection:alias.collection});
                        // Authorized catalog identity/alias migration belongs to the
                        // mapping DDL owner, not the raw execution bridge.
                        throw createError('SQL_POLICY_UNRESOLVED','Mapped DDL requires the actual catalog migration owner');
                    }
                }
            },
            assertTarget:(target,aliases,management,write)=>{
                if(!write&&!management)return;
                for(const alias of this.targets(scope,target,aliases)) {
                    if(write)this.assertPolicy(alias.database,alias.collection,'write','sql');
                    if(management)this.assertPolicy(alias.database,alias.collection,'management','sql');
                }
            },
            mappedColumns:(target,aliases)=>{
                const columns=new Set<string>();
                for(const alias of this.targets(scope,target,aliases)){
                    const declaration=this.#options.config.mappings?.[JSON.stringify([alias.database,alias.collection])];
                    if(declaration?.mode!=='table')continue;
                    if(!declaration.fields)return undefined;
                    for(const name of declaration.key.columns)columns.add(name);
                    for(const field of Object.values(declaration.fields))columns.add(field.column);
                    if(declaration.extra)columns.add(declaration.extra.column);
                }
                return [...columns];
            },
        });
        runtime=new SQLiteManagedSql(scope.source,this.context(scope,scope.readonly,false),plan,this.#sessions,{maxTimeMS:this.#options.maxTimeMS},scope.limits,
            (context,proof)=>this.#transactions.executed(context,!proof.compilation.readonly));
        this.#sql.set(scope.database,runtime);return runtime;
    }
    private sqlInput(input:unknown,script=false):SQLOptions&{readonly atomic?:boolean} {
        const settings=sqlOptions(input,{maxTimeMS:this.#options.maxTimeMS},script);
        if(settings.session!==undefined)this.#transactions.transaction(settings.session);
        const {atomic,...single}=settings;return script?{...single,atomic}:single;
    }
    private crudInput(input:unknown):{session?:object;maxTimeMS:number;signal?:AbortSignal} {
        const settings=input===undefined?{}:record(input,'CRUD options');
        const allowed=new Set(['session','maxTimeMS','signal','cache','autoInvalidate','comment','writeConcern','bypassDocumentValidation']);
        for(const key of Object.keys(settings))if(!allowed.has(key))throw createError('SQL_POLICY_UNRESOLVED','Public SQLite query/cache option compiler is pending',{field:key});
        if(settings.writeConcern!==undefined)throw createError('INVALID_ARGUMENT','Mongo writeConcern is not a SQLite option',{nativeBoundary:'sqlite'});
        if(settings.cache!==undefined||settings.autoInvalidate===true||settings.bypassDocumentValidation!==undefined)throw createError('SQL_POLICY_UNRESOLVED','Public SQLite cache/validator option owner is pending');
        if(settings.autoInvalidate!==undefined&&typeof settings.autoInvalidate!=='boolean')throw createError('INVALID_ARGUMENT','Invalid autoInvalidate');
        if(settings.comment!==undefined){if(typeof settings.comment!=='string')throw createError('INVALID_ARGUMENT','Invalid comment');throw createError('SQL_POLICY_UNRESOLVED','Public SQLite diagnostic comment propagation is pending');}
        const maxTimeMS=settings.maxTimeMS??this.#options.maxTimeMS!;
        if(typeof maxTimeMS!=='number'||!Number.isInteger(maxTimeMS)||maxTimeMS<1||maxTimeMS>300000)throw createError('INVALID_ARGUMENT','Invalid CRUD maxTimeMS');
        if(settings.signal!==undefined&&!(settings.signal instanceof AbortSignal))throw createError('INVALID_ARGUMENT','CRUD signal must be an AbortSignal');
        if(settings.session!==undefined)this.#transactions.transaction(settings.session);
        return{session:settings.session as object|undefined,maxTimeMS,signal:settings.signal as AbortSignal|undefined};
    }
    db(database=this.#options.databaseName!):SQLiteDatabaseSlice {
        this.live();const scope=this.scope(database),runtime=this.sql(scope),live=()=>this.live();
        const sqlInput=(value:unknown,script=false)=>this.sqlInput(value,script);
        function sql(text:string,bindings?:SQLBindings,options?:SQLOptions):Promise<SQLiteSqlResult>;
        function sql(items:readonly SQLScriptStatement[],options?:SQLOptions&{readonly atomic?:boolean}):Promise<import('../adapters/sqlite/sql-api').SQLScriptResult>;
        function sql(first:string|readonly SQLScriptStatement[],second?:SQLBindings|(SQLOptions&{readonly atomic?:boolean}),third?:SQLOptions){
            try{live();return typeof first==='string'?runtime.sql(first,second as SQLBindings|undefined,sqlInput(third)):runtime.sql(first,sqlInput(second,true));}
            catch(error){return Promise.reject(runtime.validation(error));}
        }
        return Object.freeze({name:database,sql,prepare:(text:string,input?:SQLOptions)=>{
            try{live();return runtime.prepare(text,this.sqlInput(input));}catch(error){return Promise.reject(runtime.validation(error));}
        },raw:()=>{live();assertDbLevelWritePathAllowed({policy:this.#policy,dbName:database,category:'raw',operation:'db.raw',logger:this.logger});return scope.source.raw(database);},collection:(name:string):SqlCollectionSlice=>{
            live();if(typeof name!=='string'||!name.trim()||name.includes('\0'))throw createError('INVALID_COLLECTION_NAME','Collection must be nonempty without NUL');
            const alias={context:scope.mappingContext,database,collection:name};this.#aliases.set(JSON.stringify([database,name]),alias);
            const mapping=scope.mapping(name).declaration;
            const primitive=mapping.mode==='document'?new SQLiteDocumentStore(scope.source,{database,collection:name,mappingContext:scope.mappingContext,table:mapping.table??name},scope.limits)
                :new SQLiteTableStore(scope.source,{database,collection:name,mappingContext:scope.mappingContext,declaration:mapping},scope.limits);
            const perform=<T>(settings:ReturnType<SQLitePublicRootHost['crudInput']>,readOnly:boolean,action:(context:SqlExecutionContext)=>Promise<T>)=>{
                const controller=new AbortController(),stop=observeSqlCancellation(settings.signal,()=>controller.abort());
                if(settings.signal?.aborted)controller.abort();this.#controls.add(controller);
                const base={...this.context(scope,readOnly),deadlineMs:Date.now()+settings.maxTimeMS,signal:controller.signal};
                const work=(settings.session?this.#sessions.run(settings.session,base,(_unit,transaction)=>action(transaction),settings.signal):action(base))
                    .finally(()=>{stop();this.#controls.delete(controller);this.#work.delete(work);});
                this.#work.add(work);return work;
            };
            return Object.freeze({getNamespace:()=>{live();return this.namespace(database,name);},raw:()=>{live();this.assertPolicy(database,name,'raw','collection.raw');return scope.source.raw(database);},
                insertOne:(document:Record<string,unknown>,input?:InsertOneSimplifiedOptions)=>{
                    try{live();plain(document,'Document');const snapshot=decodeLogicalValue(encodeLogicalValue(document)) as Record<string,unknown>,settings=this.crudInput(input);
                        this.assertPolicy(database,name,'write','insertOne');if(scope.readonly)throw createError('SQLITE_READONLY','SQLite source is readonly');
                        return perform(settings,false,async context=>{const result=await primitive.insertOne(context,snapshot);this.#transactions.executed(context,true);return result;});
                    }catch(error){return Promise.reject(error);}
                },findOne:(query:Readonly<Record<string,unknown>>={},input?:unknown)=>{
                    try{live();plain(query,'Query');const snapshot=decodeLogicalValue(encodeLogicalValue(query)) as Readonly<Record<string,unknown>>,settings=this.crudInput(input);
                        if(Object.keys(snapshot).some(key=>key.startsWith('$'))||Object.values(snapshot).some(value=>value&&typeof value==='object'&&Object.keys(value).some(key=>key.startsWith('$'))))throw createError('INVALID_OPERATION','Public SQLite operator query compiler is pending',{reason:'QUERY_COMPILER_PENDING'});
                        return perform(settings,true,context=>primitive.findEqual(context,snapshot));
                    }catch(error){return Promise.reject(error);}
                }});
        }});
    }
    startSession(options?:SQLiteTransactionOptions){this.live();this.#transactionsUsed=true;return this.#transactions.startSession(options);}
    withTransaction<T>(callback:(transaction:SQLitePublicTransaction)=>Promise<T>,options?:SQLiteTransactionOptions):Promise<T>{
        this.live();this.#transactionsUsed=true;return this.#transactions.withTransaction(callback,options);
    }
    getTransactionStats(){return this.#transactionsUsed?this.#transactions.getStats():null;}
    close():Promise<void>{
        this.#stopped=true;this.#transactions.stopAdmission();if(this.#closing)return this.#closing;
        for(const controller of this.#controls)controller.abort();
        this.#closing=(async()=>{
            const work=await Promise.allSettled([...this.#sql.values()].map(runtime=>runtime.close()));
            let failure=work.find((result):result is PromiseRejectedResult=>result.status==='rejected')?.reason;
            await this.#transactions.whenSettled();
            try{await this.#transactions.endAll();}catch(error){failure=failure?new AggregateError([failure,error],'SQLite public transaction close failed'):error;}
            try{await this.#sessions.closeBeforeSources(async()=>{await Promise.allSettled([...this.#work]);await this.#registry.close();});}catch(error){failure=failure?new AggregateError([failure,error],'SQLite public host close failed'):error;}
            if(failure)throw failure;
        })();void this.#closing.catch(()=>{this.#closing=undefined;});return this.#closing;
    }
}
