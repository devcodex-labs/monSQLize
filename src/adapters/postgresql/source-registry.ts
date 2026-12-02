import { createHash } from 'node:crypto';
import type { PostgreSQLConnectConfig, PostgreSQLSource, ServerMapping } from '../../../types/sql-server';
import { createError } from '../../core/errors';
import { combineCleanupFailure } from '../../core/errors/cleanup';
import type { SqlSourcePort } from '../../core/runtime/sql-port';
import { PostgreSQLResourceOwner, type Endpoint, type OwnerHooks, type Resource, type IsolationNotice } from './resources';
import { openConnectionLocalCatalog } from './local-catalog';
import type { CatalogAuthority } from './catalog-authority';
import { PostgreSQLInstallationRegistry } from './installation-registry';
import { quoteIdentifier } from './compiler';
import { PostgreSQLMetadataBudget } from './metadata-budget';
import { installationDatabaseIdentity, type LocalInstallation } from './catalog';
export interface PostgreSQLDatabaseScope {
    readonly database:string;readonly mappingContext:string;readonly source:SqlSourcePort;readonly resource:Resource;readonly authority:CatalogAuthority;
    readonly physicalDatabaseId?: string;
    readonly readonly:boolean;readonly limits:{readonly maxRows:number;readonly maxBytes:number};mapping(collection:string):ServerMapping;
}
interface Declaration {name?:string;readonly source:PostgreSQLSource;readonly schema:string}
interface Group {readonly source:PostgreSQLSource;readonly schema:string;readonly aliases:Declaration[]}
export interface RegistryHooks {readonly owner?:OwnerHooks;readonly notifyIsolation?:(notice:IsolationNotice)=>void;readonly pool?:string|null}
export class PostgreSQLSourceRegistry {
    readonly #owner:PostgreSQLResourceOwner;readonly #scopes=new Map<string,PostgreSQLDatabaseScope>();readonly #controller=new AbortController();
    readonly #deferred=new Set<Resource>();
    #default?:string;#stopped=false;#published=false;#opening?:Promise<void>;#closing?:Promise<void>;#deadline?:number;#timer?:ReturnType<typeof setTimeout>;
    constructor(private readonly config:PostgreSQLConnectConfig,private readonly defaultAlias:string|undefined,runtimeId:string,generation:number,
        private readonly approvals=new PostgreSQLInstallationRegistry(),private readonly hooks:RegistryHooks={}){this.#owner=new PostgreSQLResourceOwner(hooks.owner,{runtimeId,scopeGeneration:generation},new PostgreSQLMetadataBudget(config.execution));}
    get defaultDatabase():string{if(!this.#published||!this.#default)throw createError('NOT_CONNECTED','PostgreSQL registry is not connected');return this.#default;}
    scopes():readonly PostgreSQLDatabaseScope[]{return [...this.#scopes.values()];}
    get admissionSignal():AbortSignal{return this.#controller.signal;}
    get admissionDeadline():number{if(this.#deadline===undefined)throw createError('NOT_CONNECTED','PostgreSQL admission deadline has not started');return this.#deadline;}
    commitAdmission():void{this.live();if(!this.#published)throw createError('NOT_CONNECTED','PostgreSQL source admission is not ready');if(Date.now()>=this.admissionDeadline)throw createError('QUERY_TIMEOUT','PostgreSQL startup deadline expired');if(this.#controller.signal.aborted)throw createError('OPERATION_CANCELLED','PostgreSQL startup was cancelled');this.#owner.assertMetadataAdmission();this.#owner.commitNativeOwnership([...this.#deferred]);this.#owner.finishMetadataAdmission();this.#deferred.clear();clearTimeout(this.#timer);}
    scope(database=this.defaultDatabase):PostgreSQLDatabaseScope{if(this.#stopped)throw createError('CONNECTION_CLOSED','PostgreSQL source registry is closing');if(!this.#published)throw createError('NOT_CONNECTED','PostgreSQL registry is not connected');if(typeof database!=='string'||!database.length||database.includes('\0'))throw createError('INVALID_DATABASE_NAME','Invalid logical database');const scope=this.#scopes.get(database);if(!scope)throw createError('INVALID_DATABASE_NAME','Logical PostgreSQL database is not registered');return scope;}
    private live():void{if(this.#stopped)throw createError('CONNECTION_CLOSED','PostgreSQL registry startup was closed');}
    connect():Promise<void>{if(this.#opening)return this.#opening;if(this.#published)return Promise.resolve();this.live();this.#opening=this.open();return this.#opening;}
    private async open():Promise<void>{
        const timeout=this.config.connectTimeoutMS??10000;const deadline=Date.now()+timeout;this.#deadline=deadline;this.#timer=setTimeout(()=>this.#controller.abort(),timeout);this.#timer.unref?.();
        try{
            const declarations:Declaration[]=[{name:this.defaultAlias??this.config.source.endpoint?.database,source:this.config.source,schema:this.config.schema??'public'},...Object.entries(this.config.databases??{}).map(([name,value])=>({name,source:value.source,schema:value.schema??'public'}))];
            const groups:Group[]=[];const native=new Map<object,Group>();
            for(const declaration of declarations){quoteIdentifier(declaration.schema);const connection=declaration.source.connection;if(connection){const old=native.get(connection);if(old){if((old.source.ownership??'borrowed')!==(declaration.source.ownership??'borrowed'))throw createError('INVALID_CONFIG','One injected PostgreSQL Client cannot declare conflicting ownership');if(old.schema!==declaration.schema)throw createError('SQL_POLICY_UNRESOLVED','One injected Client across physical schemas needs a namespace-reserving lease owner');old.aliases.push(declaration);continue;}const group={source:declaration.source,schema:declaration.schema,aliases:[declaration]};native.set(connection,group);groups.push(group);}else groups.push({source:declaration.source,schema:declaration.schema,aliases:[declaration]});}
            const pool=this.hooks.pool??null;for(const group of groups)this.approvals.selected(pool,group.aliases.flatMap(alias=>alias.name===undefined?[]:[alias.name]),group.schema);
            const knownEndpointSessions = new Map<string, number>();
            const unprovenEndpointSessions = new Map<string, number>();
            const rawReservations: Array<{ address: Endpoint; resource: Resource; installation: LocalInstallation; physicalDatabaseId: string }> = [];
            for(const group of groups){this.live();const remaining=deadline-Date.now();if(remaining<=0)throw createError('QUERY_TIMEOUT','PostgreSQL startup deadline expired');const options={schema:group.schema,readonly:this.config.readonly??false,connectTimeoutMS:remaining,deadlineMs:deadline,signal:this.#controller.signal};
                const notify=(notice:IsolationNotice)=>{let listenerFailure:unknown;try{this.hooks.notifyIsolation?.(notice);}catch(error){listenerFailure=error;}const failure=createError('CONNECTION_FAILED','Borrowed PostgreSQL session requires explicit owner recovery',{reason:'NATIVE_SESSION_UNCLEAN'});Object.defineProperty(failure,'cause',{value:notice});if(listenerFailure)throw combineCleanupFailure(failure,listenerFailure,'PostgreSQL isolation notice and listener failure');throw failure;};
                const endpoint=group.source.endpoint;
                const address=endpoint&&{host:endpoint.host??endpoint.socketPath!,port:endpoint.port,database:endpoint.database,user:endpoint.user,password:endpoint.password,tls:endpoint.host?endpoint.tls:{mode:'disable' as const}};
                const resource=address?await this.#owner.connectEndpoint(address,options):await this.#owner.acceptNative({...options,connection:group.source.connection,ownership:group.source.ownership,deferOwnership:group.source.ownership==='owned',onIsolation:notify});
                if(!endpoint&&group.source.ownership==='owned')this.#deferred.add(resource);
                this.live();for(const alias of group.aliases)alias.name??=resource.info.database;
                const databases=group.aliases.map(alias=>alias.name!);const authenticated=await this.approvals.authenticate(resource,pool,databases);const opened=authenticated??await openConnectionLocalCatalog(resource,{signal:this.#controller.signal,deadlineMs:deadline});
                const physicalDatabaseId = authenticated && installationDatabaseIdentity(authenticated.authority);
                if (address) {
                    const counts = physicalDatabaseId ? knownEndpointSessions : unprovenEndpointSessions;
                    const key = physicalDatabaseId ?? resource.info.database;
                    counts.set(key, (counts.get(key) ?? 0) + 1);
                    if (authenticated && physicalDatabaseId && !options.readonly) {
                        rawReservations.push({ address, resource, installation: authenticated.authority, physicalDatabaseId });
                    }
                }
                this.live();if(Date.now()>=deadline)throw createError('QUERY_TIMEOUT','PostgreSQL startup deadline expired');
                for(const alias of group.aliases){const database=alias.name!;if(this.#scopes.has(database))throw createError('INVALID_CONFIG','Default logical PostgreSQL database is also explicitly registered');const definitions=Object.entries(this.config.mappings??{}).filter(([key])=>JSON.parse(key)[0]===database);const mappingContext=createHash('sha256').update(JSON.stringify(['postgresql-logical-context-v1',resource.info.database,resource.info.databaseOid,resource.info.schema,resource.info.schemaOid,database,definitions])).digest('hex');
                    const scope:PostgreSQLDatabaseScope=Object.freeze({database,mappingContext,source:opened.source,resource,authority:opened.authority,physicalDatabaseId,readonly:this.config.readonly??false,limits:Object.freeze({maxRows:this.config.execution?.maxRows??10000,maxBytes:this.config.execution?.maxBytes??16777216}),mapping:(collection:string)=>this.config.mappings?.[JSON.stringify([database,collection])]??{mode:'document',table:collection}});this.#scopes.set(database,scope);
                }
                if(group.aliases.includes(declarations[0]))this.#default=declarations[0].name;
            }
            this.approvals.assertPoolConsumed(this.hooks.pool??null,new Set(this.#scopes.keys()));
            for (const { address, resource, installation, physicalDatabaseId } of rawReservations) {
                this.live();
                const count = knownEndpointSessions.get(physicalDatabaseId) ?? 0;
                const unproven = unprovenEndpointSessions.get(resource.info.database) ?? 0;
                if (count + unproven >= (this.config.maxConnections ?? 10)) continue;
                const remaining = deadline - Date.now();
                if (remaining <= 0) throw createError('QUERY_TIMEOUT','PostgreSQL startup deadline expired');
                const reserved = await this.#owner.reserveEndpointRaw(resource, address, {
                    schema: resource.info.schema, connectTimeoutMS: remaining, deadlineMs: deadline, signal: this.#controller.signal,
                }, installation);
                if (reserved) knownEndpointSessions.set(physicalDatabaseId, count + 1);
            }
            this.live();this.#published=true;
        }catch(primary){try{await this.#owner.close();}catch(cleanup){throw combineCleanupFailure(primary,cleanup,'PostgreSQL registry startup and cleanup failed');}throw primary;}
        finally{if(!this.#published)clearTimeout(this.#timer);}
    }
    close():Promise<void>{if(this.#closing)return this.#closing;this.#stopped=true;this.#published=false;clearTimeout(this.#timer);this.#controller.abort();const closing=(async()=>{await this.#opening?.catch(()=>{});await this.#owner.close();})();this.#closing=closing;void closing.catch(()=>{if(this.#closing===closing)this.#closing=undefined;});return closing;}
}
