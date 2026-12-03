import {createHash,randomUUID} from 'node:crypto';
import type {ConnectionOptions} from 'mysql2';
import type {MySQLConnectConfig,MySQLSource,ServerMapping} from '../../../types/sql-server';
import {createError} from '../../core/errors';
import {combineCleanupFailure} from '../../core/errors/cleanup';
import {observeSqlCancellation} from '../../core/runtime/cancellation';
import type {SqlExecutionContext,SqlSourcePort} from '../../core/runtime/sql-port';
import {normalizeMySQLConfig} from './config';
import {assertMySQLSource} from './physical';
import {assertSourceOwnership,nativeReference,type MySQLLease} from './gate-lazy';
import {commitMySQLSourceAdmissions,MySQLResourceOwner,type MySQLSourceAdmission} from './owner';
import type {MySQLControlContext} from './execution-control';
import {withMySQLCleanupSettlement} from './cleanup-settlement';
import {reserveMySQLRaw} from './raw-peer';

export interface MySQLIsolationNotice {readonly reason:'NATIVE_SESSION_UNCLEAN';ownerClose():Promise<void>}
export interface MySQLRegistryHooks {readonly notifyIsolation?:(notice:MySQLIsolationNotice)=>void}
export interface MySQLCatalogPreparation {
    readonly owner:MySQLResourceOwner;readonly control:MySQLControlContext;readonly runtimeId:string;readonly generation:number;
    readonly physicalDatabase:string;readonly logicalDatabases:readonly string[];readonly readonly:boolean;
    readonly limits:Readonly<{maxRows:number;maxBytes:number}>;
    /** Retain the genuine source immediately after attachment, before awaits. */
    retainSource(source:SqlSourcePort):void;
}
/** Internal composition port: catalog layout/identity stays in its authority.
 * No caller configuration accepts this callback or an authority object. */
export type MySQLCatalogPreparer<Authority extends object>=(input:MySQLCatalogPreparation)=>Promise<{readonly source:SqlSourcePort;readonly authority:Authority}>;
export interface MySQLDatabaseScope<Authority extends object> {
    readonly database:string;readonly mappingContext:string;readonly owner:MySQLResourceOwner;readonly source:SqlSourcePort;readonly authority:Authority;
    readonly observedServerUUID:string;
    readonly readonly:boolean;readonly limits:Readonly<{maxRows:number;maxBytes:number}>;mapping(collection:string):ServerMapping;
}
interface Declaration {name?:string;readonly source:MySQLSource}
interface Group {readonly source:MySQLSource;readonly connection?:object;readonly aliases:Declaration[]}
interface Resource {readonly owner:MySQLResourceOwner;readonly admission?:MySQLSourceAdmission;lease?:MySQLLease;source?:SqlSourcePort;sourceClose?:Promise<void>;raw?:ReturnType<typeof reserveMySQLRaw>;terminal?:boolean;notice?:MySQLIsolationNotice;notified?:boolean}
type Phase='Idle'|'Opening'|'Prepared'|'Published'|'Closing'|'Closed'|'Failed';

function endpointOptions(source:MySQLSource,remaining:number):ConnectionOptions {
    const endpoint=source.endpoint!;
    const transport=endpoint.host?{host:endpoint.host,port:endpoint.port,ssl:endpoint.tls?.mode==='disable'?undefined:{rejectUnauthorized:true,verifyIdentity:true,ca:endpoint.tls?.ca,cert:endpoint.tls?.cert,key:endpoint.tls?.key}}:{socketPath:endpoint.socketPath};
    return {...transport,database:endpoint.database,user:endpoint.user,password:endpoint.password,connectTimeout:Math.max(1,remaining),supportBigNumbers:true,bigNumberStrings:true};
}
function aggregate(failures:unknown[],message:string):void {if(failures.length===1)throw failures[0];if(failures.length)throw new AggregateError(failures,message);}

/** One startup budget and one deferred transfer across every logical alias.
 * Endpoint declarations are never merged by DSN or server UUID. */
export class MySQLSourceRegistry<Authority extends object> {
    readonly #config:MySQLConnectConfig;readonly #controller=new AbortController();readonly #resources:Resource[]=[];
    readonly #scopes=new Map<string,MySQLDatabaseScope<Authority>>();readonly #operationId='mysql-connect:'+randomUUID();
    #phase:Phase='Idle';#default?:string;#deadline?:number;#expired=false;#stopped=false;
    #opening?:Promise<void>;#closing?:Promise<void>;#cleanupDeadline?:number;
    constructor(config:MySQLConnectConfig,private readonly defaultAlias:string|undefined,private readonly runtimeId:string,private readonly generation:number,
        private readonly prepare:MySQLCatalogPreparer<Authority>,private readonly hooks:MySQLRegistryHooks={}){this.#config=normalizeMySQLConfig(config,defaultAlias);}
    get admissionDeadline():number {if(this.#deadline===undefined)throw createError('NOT_CONNECTED','MySQL startup has not begun');return this.#deadline;}
    get admissionSignal():AbortSignal{return this.#controller.signal;}
    get defaultDatabase():string {this.published();return this.#default!;}
    preparedScopes():readonly MySQLDatabaseScope<Authority>[] {this.control();if(this.#phase!=='Prepared')throw createError('NOT_CONNECTED','MySQL source preparation is not complete');return [...this.#scopes.values()];}
    scopes():readonly MySQLDatabaseScope<Authority>[] {this.published();return [...this.#scopes.values()];}
    scope(database?:string):MySQLDatabaseScope<Authority> {
        this.published();const name=database??this.#default;
        if(typeof name!=='string'||!name.length||name.includes('\0'))throw createError('INVALID_DATABASE_NAME','Invalid logical MySQL database');
        const scope=this.#scopes.get(name);if(!scope)throw createError('INVALID_DATABASE_NAME','Logical MySQL database is not registered');return scope;
    }
    private published():void {if(this.#stopped)throw createError('CONNECTION_CLOSED','MySQL registry is closed');if(this.#phase!=='Published')throw createError('NOT_CONNECTED','MySQL sources have not been published');}
    private control():void {
        if(this.#stopped)throw this.startupFault('CONNECTION_CLOSED','MySQL startup was closed');
        if(this.#expired||this.#deadline!==undefined&&Date.now()>=this.#deadline)throw this.startupFault('QUERY_TIMEOUT','MySQL startup deadline expired');
        if(this.#controller.signal.aborted)throw this.startupFault('OPERATION_CANCELLED','MySQL startup was cancelled');
    }
    private startupFault(code:string,message:string):Error {const error=createError(code,message);error.context={backend:'mysql',phase:'validate',outcome:this.#resources.length?'unknown':'not-started',operationId:this.#operationId};return error;}
    private context():MySQLControlContext{return Object.freeze({operationId:this.#operationId,signal:this.#controller.signal,deadlineMs:this.admissionDeadline});}
    private groups():{groups:Group[];first:Declaration} {
        const first:Declaration={name:this.defaultAlias??this.#config.source.endpoint?.database,source:this.#config.source};
        const declarations=[first,...Object.entries(this.#config.databases??{}).map(([name,value])=>({name,source:value.source}))];
        const groups:Group[]=[],native=new Map<object,Group>();
        for(const declaration of declarations){
            if(declaration.source.connection){
                const connection=nativeReference(declaration.source.connection),prior=native.get(connection);
                if(prior){if((prior.source.ownership??'borrowed')!==(declaration.source.ownership??'borrowed'))throw createError('INVALID_CONFIG','One actual MySQL connection cannot have conflicting ownership declarations');prior.aliases.push(declaration);}
                else{const group={source:declaration.source,connection,aliases:[declaration]};native.set(connection,group);groups.push(group);}
            }else groups.push({source:declaration.source,aliases:[declaration]});
        }
        return{groups,first};
    }
    connect():Promise<void> {
        if(this.#stopped)return Promise.reject(this.startupFault('CONNECTION_CLOSED','MySQL startup was closed'));
        if(this.#opening)return this.#opening;this.control();this.#phase='Opening';this.#deadline=Date.now()+(this.#config.connectTimeoutMS??10000);
        const work=Promise.resolve().then(()=>this.openSources());
        this.#opening=this.boundedStartup(work).then(()=>{this.control();this.#phase='Prepared';}).catch(primary=>this.failedStartup(primary));return this.#opening;
    }
    async validatePrepared<T>(action:()=>Promise<T>):Promise<T> {
        this.control();if(this.#phase!=='Prepared')throw createError('NOT_CONNECTED','MySQL source preparation is not complete');
        try{return await this.boundedStartup(Promise.resolve().then(action));}catch(primary){return this.failedStartup(primary);}
    }
    private async failedStartup(primary:unknown):Promise<never> {
        this.#controller.abort();if(!this.#stopped)this.#phase='Failed';else if(this.#phase!=='Closed')this.#phase='Closing';
        let failure=primary;try{await this.cleanup();}catch(cleanup){failure=combineCleanupFailure(primary,cleanup,'MySQL startup and resource cleanup failed');}
        throw this.connectionFailure(failure);
    }
    private boundedStartup<T>(work:Promise<T>):Promise<T> {
        let timer:ReturnType<typeof setTimeout>|undefined,stop=()=>{};
        const interrupted=new Promise<never>((_,reject)=>{
            const fail=()=>{try{this.control();}catch(error){reject(error);}};
            stop=observeSqlCancellation(this.#controller.signal,fail);
            timer=setTimeout(()=>{this.#expired=true;this.#controller.abort();fail();},Math.max(0,this.admissionDeadline-Date.now()));
            fail();
        });
        return Promise.race([work,interrupted]).finally(()=>{if(timer)clearTimeout(timer);stop();});
    }
    private async openSources():Promise<void> {
        const {groups,first}=this.groups();
        for(const group of groups){
            this.control();
            const admission=group.connection?MySQLResourceOwner.nativeForSource(group.connection,group.source.ownership??'borrowed',this.context()):undefined;
            const owner=admission?.owner??MySQLResourceOwner.owned(endpointOptions(group.source,this.admissionDeadline-Date.now()),this.context());
            const record:Resource={owner,admission};this.#resources.push(record); // Before the first await.
            await owner.ready();this.control();const lease=await owner.resource();record.lease=lease;this.control();
            const aliases=group.aliases.map(alias=>alias.name??lease.identity.database);
            for(const name of aliases)if(this.#scopes.has(name))throw createError('INVALID_CONFIG','Default logical MySQL database is also explicitly registered');
            if(new Set(aliases).size!==aliases.length)throw createError('INVALID_CONFIG','Logical MySQL database aliases collide');
            const limits=Object.freeze({maxRows:this.#config.execution?.maxRows??10000,maxBytes:this.#config.execution?.maxBytes??16777216});
            const prepared=await this.prepare(Object.freeze({owner,control:this.context(),runtimeId:this.runtimeId,generation:this.generation,physicalDatabase:lease.identity.database,
                logicalDatabases:Object.freeze(aliases),readonly:this.#config.readonly??false,limits,retainSource:(source:SqlSourcePort)=>this.retainSource(record,source)}));
            this.retainSource(record,prepared.source);this.control();
            const probe:SqlExecutionContext=Object.freeze({...this.context(),source:prepared.source.source,leaseId:prepared.source.leaseId,runtimeId:this.runtimeId,scopeGeneration:this.generation,policyFingerprint:'mysql-admission',projectionFingerprint:'metadata',readOnly:true});
            const validation=await prepared.source.acquire(probe);await validation.release();this.control();
            if(group.source.endpoint&&!this.#config.readonly&&(this.#config.maxConnections??10)>1){
                record.raw=reserveMySQLRaw(owner,lease,endpointOptions(group.source,this.admissionDeadline-Date.now()),aliases,probe);
                await record.raw.settled;this.control();
            }
            for(const database of aliases){
                const definitions=Object.entries(this.#config.mappings??{}).filter(([key])=>JSON.parse(key)[0]===database);
                // This is a logical mapping label, never a proof of physical sharing.
                const mappingContext=createHash('sha256').update(JSON.stringify(['mysql-logical-context-v1',lease.identity.serverUUID,lease.identity.database,database,definitions])).digest('hex');
                this.#scopes.set(database,Object.freeze({database,mappingContext,owner,source:prepared.source,authority:prepared.authority,observedServerUUID:lease.identity.serverUUID,readonly:this.#config.readonly??false,limits,
                    mapping:(collection:string)=>this.#config.mappings?.[JSON.stringify([database,collection])]??{mode:'document',table:collection}}));
            }
            if(group.aliases.includes(first))this.#default=first.name??lease.identity.database;
        }
    }
    /** Called only after the public host has validated every explicit mapping. */
    commitAdmission():void {
        this.control();if(this.#phase!=='Prepared')throw createError('NOT_CONNECTED','MySQL source preparation is not complete');
        for(const record of this.#resources)assertSourceOwnership(record.lease!);
        commitMySQLSourceAdmissions(this.#resources.flatMap(record=>record.admission?[record.admission]:[]));
        this.#phase='Published';
    }
    private retainSource(record:Resource,source:SqlSourcePort):void {
        assertMySQLSource(record.owner,source);
        if(record.source&&record.source!==source)throw createError('TRANSACTION_SCOPE_MISMATCH','One MySQL owner cannot publish another physical source');
        record.source=source;
        if(this.#stopped||this.#controller.signal.aborted||this.#expired){
            record.terminal=false;void this.closeSource(record).catch(()=>{});this.control();
        }
    }
    private closeSource(record:Resource):Promise<void> {
        if(!record.source)return Promise.resolve();
        if(!record.sourceClose){const work=record.source.close();record.sourceClose=work;void work.catch(()=>{if(record.sourceClose===work)record.sourceClose=undefined;});}
        return record.sourceClose;
    }
    private callerOwned(record:Resource):boolean {return !!record.admission&&record.lease?.ownership!=='owned';}
    private isolation(record:Resource):Error {
        const notice=record.notice??=Object.freeze({reason:'NATIVE_SESSION_UNCLEAN' as const,ownerClose:()=>record.owner.closeIsolatedNative()});
        const failure=createError('CONNECTION_FAILED','MySQL caller resource requires explicit owner recovery',{reason:'NATIVE_SESSION_UNCLEAN'});Object.defineProperty(failure,'cause',{value:notice});
        if(!record.notified){record.notified=true;try{this.hooks.notifyIsolation?.(notice);}catch(error){return combineCleanupFailure(failure,error,'MySQL isolation notice listener failed');}}
        return failure;
    }
    private async closeResource(record:Resource,context:MySQLControlContext):Promise<void> {
        if(record.terminal)return;const failures:unknown[]=[];
        if(record.raw)try{await this.closeRaw(record);}catch(error){failures.push(error);}
        if(record.source)try{await this.closeSource(record);}catch(error){failures.push(error);}
        try{await record.owner.close(failures.length?'quarantine':'clean',context);}catch(error){failures.push(error);}
        if(record.owner.state==='Quarantined'&&this.callerOwned(record))failures.push(this.isolation(record));
        if(!record.raw&&(record.owner.state==='Closed'||record.owner.state==='Returned'))record.terminal=true;
        aggregate(failures,'MySQL source cleanup failed');
    }
    private async closeRaw(record:Resource):Promise<void> {
        const raw=record.raw;
        if(raw){await raw.close();record.raw=undefined;}
    }
    private cleanup():Promise<void> {
        if(!this.#resources.length)return Promise.resolve();
        const deadline=this.#cleanupDeadline??=Date.now()+1500,context=Object.freeze({operationId:'mysql-registry-cleanup:'+this.#operationId,deadlineMs:deadline});
        const attempts=this.#resources.map(record=>this.closeResource(record,context));
        const settle=async(work:readonly Promise<unknown>[])=>{const results=await Promise.allSettled(work);aggregate(results.filter((value):value is PromiseRejectedResult=>value.status==='rejected').map(value=>value.reason),'MySQL all-source cleanup failed');};
        const completed=settle(attempts);let timer:ReturnType<typeof setTimeout>|undefined;
        const expired=new Promise<never>((_,reject)=>{timer=setTimeout(()=>{
            const forced=this.#resources.filter(record=>!record.terminal).flatMap(record=>[this.closeRaw(record), (async()=>{
                await record.owner.close('quarantine');
                if(record.owner.state==='Quarantined'&&this.callerOwned(record))throw this.isolation(record);
                record.terminal=!record.raw&&(record.owner.state==='Closed'||record.owner.state==='Returned');
            })()]);
            const terminal=settle([...attempts,...forced]),failure=createError('QUERY_TIMEOUT','MySQL all-source cleanup allowance expired');
            reject(withMySQLCleanupSettlement(failure,terminal));
        },Math.max(0,deadline-Date.now()));});
        return Promise.race([completed,expired]).finally(()=>{if(timer)clearTimeout(timer);});
    }
    private connectionFailure(error:unknown):unknown {
        const code=(error as {code?:string})?.code;
        if(this.#stopped||['INVALID_CONFIG','INVALID_DATABASE_NAME','MAPPING_INVALID','MAPPING_STALE','RESOURCE_LIMIT','SQL_POLICY_UNRESOLVED','MYSQL_DRIVER_UNAVAILABLE'].includes(code??''))return error;
        const details=this.#resources.some(record=>record.notice)||code==='CONNECTION_IN_USE'||(error as {details?:{reason?:string}})?.details?.reason==='NATIVE_SESSION_UNCLEAN'?{reason:'NATIVE_SESSION_UNCLEAN'}:undefined;
        const failure=createError('CONNECTION_FAILED','MySQL source startup failed',details,error instanceof Error?error:undefined);
        if(!(error instanceof Error))Object.defineProperty(failure,'cause',{value:error});
        const context=error&&typeof error==='object'?Object.getOwnPropertyDescriptor(error,'context'):undefined;if(context&&'value'in context)failure.context=context.value;
        return failure;
    }
    close():Promise<void> {
        if(this.#closing)return this.#closing;this.#stopped=true;this.#phase='Closing';this.#controller.abort();
        const work=this.cleanup().then(()=>{this.#phase='Closed';});this.#closing=work;
        void work.catch(()=>{if(this.#closing===work)this.#closing=undefined;});return work;
    }
}
