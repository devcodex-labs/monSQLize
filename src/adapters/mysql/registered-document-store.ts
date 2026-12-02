import {createHash} from 'node:crypto';
import {types} from 'node:util';
import {createError} from '../../core/errors';
import {attachFailureContext} from '../../core/errors/cleanup';
import {newDocumentIdentity} from '../../core/runtime/bson-values';
import {decodeLogicalValue,encodeLogicalValue,logicalIdentity} from '../../core/runtime/value-codec';
import {matchesLogicalEquality,snapshotLogicalEquality} from '../../core/query/logical-equality';
import {logicalAliasKey,validateLogicalAlias,type LogicalAlias} from '../../core/runtime/logical-alias';
import {deriveSqlReadContext} from '../../core/runtime/sql-session';
import {beforeSqlUnitReturn} from '../../core/runtime/sql-source';
import type {SqlExecutionContext,SqlSourcePort,SqlUnitOfWork} from '../../core/runtime/sql-port';
import {accessMySQLCatalogAuthority,type MySQLCatalogAuthority} from './catalog-authority';
import {withMySQLMetadataBudget,type MySQLMetadataBudget} from './metadata-budget';
import {assertMySQLSource,templateExecution} from './physical';
import {onMySQLOperationRollback,withMySQLUnit} from './operation';
import {stampMySQLPreDispatch} from './operation-evidence';
import {compileTemplate,quoteIdentifier,type TemplateKind} from './compiler';
import {mySQLStorageShape} from './current-definition';
import {canonicalMySQLPhysicalName} from './physical-name';
import {assertMySQLCurrentDocumentEffects} from './current-effects';
import {consumeMySQLDocumentMapping,type MySQLDocumentMapping} from './document-mapping';
import type {MySQLManifestLimits,MySQLCatalogObject} from './catalog-manifest';
import type {MySQLObjectWitness} from './object-witness';
import type {MySQLResourceOwner} from './owner';

const body='`row_key` bigint NOT NULL,`key_digest` binary(32) NOT NULL,`canonical_key` longblob NOT NULL,`document_payload` longblob NOT NULL,`codec_version` int NOT NULL,`schema_generation` varbinary(36) NOT NULL,PRIMARY KEY (`row_key`),KEY `__msq_digest` (`key_digest`)';
export function mysqlRegisteredDocumentDefinition(database:string,table:string):string{return'CREATE TABLE '+quoteIdentifier(database)+'.'+quoteIdentifier(table)+' ('+body+') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin';}
interface Scope {readonly mappingContext:string;readonly database:string;readonly collection:string;readonly table?:string;readonly readonly?:boolean}
interface Pin {readonly generation:string;readonly witness:MySQLObjectWitness;readonly actual:string}
interface Resolved extends Pin {readonly object:MySQLCatalogObject;readonly access:Awaited<ReturnType<typeof accessMySQLCatalogAuthority>>;readonly registeredAlias:boolean}
const decimal=(value:unknown)=>typeof value==='string'&&/^[0-9]+$/.test(value);
const own=(value:unknown,key:string):unknown=>{if(!value||typeof value!=='object'||types.isProxy(value))return undefined;const descriptor=Object.getOwnPropertyDescriptor(value,key);return descriptor&&'value'in descriptor?descriptor.value:undefined;};
const bytes=(value:unknown):Buffer=>{if(!(value instanceof Uint8Array))throw createError('VALUE_DECODE_FAILED','MySQL document bytes are not binary');return Buffer.from(value);};
function document(payload:Buffer):Record<string,unknown>{const text=payload.toString('utf8');if(!Buffer.from(text).equals(payload))throw createError('VALUE_DECODE_FAILED','MySQL document payload is not exact UTF8');const result=decodeLogicalValue(text);if(!result||typeof result!=='object'||Array.isArray(result)||Object.getPrototypeOf(result)!==Object.prototype||!Object.prototype.hasOwnProperty.call(result,'_id'))throw createError('VALUE_DECODE_FAILED','MySQL document payload has no logical identity');return result as Record<string,unknown>;}

/** Current fixed-manifest document primitive. It never adopts a legacy store,
 * creates DDL, promotes identity or replaces the final default host. */
export class MySQLRegisteredDocumentStore {
    readonly #table:string;readonly #alias:LogicalAlias;readonly #limits:MySQLManifestLimits;readonly #metadataLimits:MySQLManifestLimits;readonly #explicitMapping:boolean;
    readonly #unitPins=new WeakMap<SqlUnitOfWork,Pin>();#pinned?:Pin;#invalid=false;
    readonly #observedUnits=new WeakSet<SqlUnitOfWork>();
    constructor(private readonly owner:MySQLResourceOwner,private readonly source:SqlSourcePort,private readonly authority:MySQLCatalogAuthority,private readonly scope:Scope,limits:MySQLManifestLimits,
        private readonly authorize?:(aliases:readonly LogicalAlias[],table:string,write:boolean)=>void,mapping?:MySQLDocumentMapping,metadataLimits:MySQLManifestLimits=limits,
        private readonly configuredAliases?:()=>ReadonlyArray<{alias:LogicalAlias;table:string}>){
        assertMySQLSource(owner,source);this.#table=scope.table??scope.collection;quoteIdentifier(this.#table);if(/^__msq_/i.test(this.#table))throw createError('MAPPING_INVALID','A document cannot use a reserved physical name');
        this.#alias=Object.freeze({context:scope.mappingContext,database:scope.database,collection:scope.collection});validateLogicalAlias(this.#alias);
        if(!Number.isSafeInteger(limits.maxBytes)||limits.maxBytes<1||!Number.isSafeInteger(limits.maxRows)||limits.maxRows<1)throw createError('INVALID_ARGUMENT','MySQL document allowances must be positive integers');this.#limits=Object.freeze({...limits});
        this.scope=Object.freeze({...scope});this.#metadataLimits=Object.freeze({...metadataLimits});
        if(mapping!==undefined)consumeMySQLDocumentMapping(mapping,source,this.#alias,this.#table);
        this.#explicitMapping=mapping!==undefined;
    }
    private execute(unit:SqlUnitOfWork,context:SqlExecutionContext,table:string,kind:TemplateKind,values:readonly unknown[]=[]){return unit.execute(context,templateExecution(this.owner,context,compileTemplate(kind,this.source.source.namespace,table,values)));}
    private validation(context:SqlExecutionContext,error:Error):Error{
        const prior=own(error,'context'),native=own(prior,'backend')==='mysql'&&own(prior,'operationId')===context.operationId?own(prior,'nativeCode'):undefined;
        return stampMySQLPreDispatch(context,attachFailureContext(error,{backend:'mysql',phase:'validate',outcome:'not-started',operationId:context.operationId,...(context.transactionId===undefined?{}:{transactionId:context.transactionId}),...(typeof native==='string'||typeof native==='number'&&Number.isFinite(native)?{nativeCode:native}:{})}));
    }
    private async resolve(unit:SqlUnitOfWork,context:SqlExecutionContext,write:boolean,budget:MySQLMetadataBudget):Promise<Resolved>{
        if(this.#invalid)throw createError('MAPPING_STALE','MySQL document handle was invalidated');
        const access=await accessMySQLCatalogAuthority(this.authority,this.source,context,unit);
        if(access.observation.kind!=='registered')throw createError('SQL_POLICY_UNRESOLVED','MySQL ordinary catalog initialization has not been qualified',{
            reason:access.observation.kind==='empty-fixed-directory'?'MYSQL_DIRECTORY_BOOTSTRAP_PENDING':'MYSQL_DIRECTORY_ABSENCE_UNVERIFIED',
        });
        const manifest=access.observation.manifest,actual=await canonicalMySQLPhysicalName(this.owner,this.source,context,unit,this.#table,budget),seen=new Set<string>();let object:MySQLCatalogObject|undefined;
        for(const entry of manifest.objects){const name=await canonicalMySQLPhysicalName(this.owner,this.source,context,unit,entry.physicalName,budget);if(seen.has(name))throw createError('MAPPING_INVALID','MySQL catalog names overlap after actual server folding');seen.add(name);if(name!==actual&&entry.aliases.some(alias=>logicalAliasKey(alias)===logicalAliasKey(this.#alias)))throw createError('MAPPING_INVALID','MySQL logical alias already belongs to another physical object');if(name===actual)object=entry;}
        const prior=this.#pinned??this.#unitPins.get(unit);
        if(!object)throw createError(prior?'MAPPING_STALE':'MAPPING_INVALID','MySQL document registration is missing');
        const aliases = [this.#alias, ...object.aliases];
        if (write && this.configuredAliases) {
            for (const mapping of this.configuredAliases()) {
                if (mapping.table === this.#table || mapping.table === actual ||
                    await canonicalMySQLPhysicalName(this.owner, this.source, context, unit, mapping.table, budget) === actual) {
                    aliases.push(mapping.alias);
                }
            }
        }
        try { this.authorize?.(aliases,actual,write); }
        catch (error) { throw error instanceof Error ? this.validation(context,error) : error; }
        const registeredAlias=object.aliases.some(alias=>logicalAliasKey(alias)===logicalAliasKey(this.#alias));
        if(!registeredAlias&&!this.#explicitMapping)throw createError('MAPPING_INVALID','MySQL document alias is not registered');
        if(prior&&(prior.generation!==object.generation||prior.actual!==actual))throw createError('MAPPING_STALE','MySQL document generation changed');
        let witness=prior?.witness;
        if(witness)await access.witnesses.verify(witness,context,unit);
        else{budget.bytes(4096);budget.rows(1);witness=await access.witnesses.bind(context,unit,this.source.source.namespace,this.#table,definition=>{if(definition.physicalName!==actual||definition.engine!=='InnoDB'||mySQLStorageShape(definition.ddl)!==mySQLStorageShape(mysqlRegisteredDocumentDefinition(this.source.source.namespace,actual)))throw createError('MAPPING_INVALID','MySQL document current BASE storage shape differs');});}
        const pin={generation:object.generation,witness,actual},previous=this.#unitPins.get(unit);this.#unitPins.set(unit,pin);onMySQLOperationRollback(unit,()=>{if(this.#unitPins.get(unit)===pin){if(previous)this.#unitPins.set(unit,previous);else this.#unitPins.delete(unit);}});
        if(!this.#observedUnits.has(unit)){this.#observedUnits.add(unit);beforeSqlUnitReturn(this.source,unit,evidence=>{const committed=this.#unitPins.get(unit);if(evidence.commit==='confirmed'&&committed)this.#pinned=committed;this.#unitPins.delete(unit);});}
        return{...pin,object,access,registeredAlias};
    }
    private async run<T>(context:SqlExecutionContext,write:boolean,action:(unit:SqlUnitOfWork,resolved:Resolved,budget:MySQLMetadataBudget)=>Promise<T>):Promise<T>{
        try{return await withMySQLUnit(this.owner,this.source,context,unit=>withMySQLMetadataBudget(this.owner,context,this.#metadataLimits,async budget=>{let resolved:Resolved;try{resolved=await this.resolve(unit,context,write,budget);}catch(error){if(error instanceof Error&&['MAPPING_INVALID','MAPPING_STALE','SQL_POLICY_UNRESOLVED'].includes(Object.getOwnPropertyDescriptor(error,'code')?.value))throw this.validation(context,error);throw error;}return action(unit,resolved,budget);}));}catch(error){if((error as {code?:string})?.code==='MAPPING_STALE'&&this.#pinned)this.#invalid=true;throw error;}
    }
    async inspectMapping(context:SqlExecutionContext):Promise<void>{return this.run(deriveSqlReadContext(context),false,async()=>{});}
    async insertOne(context:SqlExecutionContext,input:Record<string,unknown>):Promise<{acknowledged:true;insertedId:unknown}>{
        if(this.scope.readonly)throw this.validation(context,createError('INVALID_OPERATION','MySQL document source is readonly',{reason:'READ_ONLY_SOURCE'}));
        if(context.readOnly)throw this.validation(context,createError('INVALID_OPERATION','MySQL transaction is readonly',{reason:'READ_ONLY_TRANSACTION'}));
        const snapshot=decodeLogicalValue(encodeLogicalValue(input)) as Record<string,unknown>;if(!snapshot||typeof snapshot!=='object'||Array.isArray(snapshot)||Object.getPrototypeOf(snapshot)!==Object.prototype)throw createError('VALUE_ENCODE_FAILED','Document must be a plain object');if(snapshot._id==null)snapshot._id=newDocumentIdentity();
        const payload=Buffer.from(encodeLogicalValue(snapshot)),canonical=Buffer.from(logicalIdentity(snapshot._id)),digest=createHash('sha256').update(canonical).digest();if(payload.length+canonical.length+8>this.#limits.maxBytes)throw createError('RESOURCE_LIMIT','MySQL document exceeds its materialization allowance');
        return this.run(context,true,async(unit,resolved,budget)=>{
            await assertMySQLCurrentDocumentEffects(this.owner,this.source,context,unit,this.source.source.namespace,resolved.actual,budget);
            if(!resolved.registeredAlias)await resolved.access.catalog.registerAlias(context,unit,resolved.object,this.#alias);
            // The generation counter X lock precedes the current duplicate
            // read. RC must not rely on a missing bucket row's gap lock.
            const row=await resolved.access.catalog.allocateRow(context,unit,resolved.generation);
            if((await this.execute(unit,context,resolved.actual,'bucket-read',[digest,canonical])).rows.length)throw createError('DUPLICATE_KEY','Canonical MySQL document identity already exists');
            await this.execute(unit,context,resolved.actual,'document-insert',[row,digest,canonical,payload,resolved.generation]);return{acknowledged:true as const,insertedId:snapshot._id};
        });
    }
    async findEqual(context:SqlExecutionContext,input:Readonly<Record<string,unknown>>):Promise<Record<string,unknown>|null>{
        const criteria=snapshotLogicalEquality(input),reading=deriveSqlReadContext(context);
        return this.run(reading,false,async(unit,resolved)=>{let after:bigint|null=null,used=0;
            for(let count=0;count<=this.#limits.maxRows;count++){
                const remaining=this.#limits.maxBytes-used;
                const row:readonly unknown[]|undefined=(await this.execute(unit,reading,resolved.actual,'registered-document-page',[remaining,count<this.#limits.maxRows,remaining,count<this.#limits.maxRows,after,after])).rows[0];if(!row)return null;
                if(!decimal(row[5]))throw createError('VALUE_DECODE_FAILED','MySQL document row byte length is invalid');const size=BigInt(row[5] as string);if(count===this.#limits.maxRows||size>BigInt(remaining))throw createError('RESOURCE_LIMIT','MySQL document equality materialization allowance is exhausted');
                const canonical=bytes(row[1]),payload=bytes(row[2]);if(size!==BigInt(canonical.length+payload.length+8)||!decimal(row[0])||BigInt(row[0] as string)<=0n||after!==null&&BigInt(row[0] as string)<=after||row[3]!==1||!bytes(row[4]).equals(Buffer.from(resolved.generation)))throw createError('VALUE_DECODE_FAILED','MySQL document row generation or codec changed');
                after=BigInt(row[0] as string);used+=Number(size);const result=document(payload);if(!Buffer.from(logicalIdentity(result._id)).equals(canonical))throw createError('VALUE_DECODE_FAILED','MySQL document canonical identity differs from its payload');if(matchesLogicalEquality(result,criteria))return result;
            }return null;
        });
    }
}
