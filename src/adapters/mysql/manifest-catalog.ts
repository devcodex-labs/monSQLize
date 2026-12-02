import {createError} from '../../core/errors';
import {attachFailureContext} from '../../core/errors/cleanup';
import type {SqlExecutionContext,SqlSourcePort,SqlUnitOfWork} from '../../core/runtime/sql-port';
import {executeSqlUnit,beforeSqlUnitReturn} from '../../core/runtime/sql-source';
import {logicalAliasKey,type LogicalAlias} from '../../core/runtime/logical-alias';
import {lexSql} from '../../core/query/sql-lex';
import {assertMySQLSource,metadataExecution} from './physical';
import type {MySQLResourceOwner} from './owner';
import type {MySQLLease} from './gate-lazy';
import {quoteIdentifier} from './compiler';
import {appendMySQLCatalogAlias,decodeMySQLCatalogManifest,encodeMySQLCatalogManifest,type MySQLCatalogManifest,type MySQLCatalogObject,type MySQLManifestLimits} from './catalog-manifest';
import {MySQLObjectWitnesses,type MySQLObjectWitness} from './object-witness';
import {onMySQLOperationRollback} from './operation';
import {stampMySQLPreDispatch} from './operation-evidence';
import {withMySQLMetadataBudget,type MySQLMetadataBudget} from './metadata-budget';
import {assertMySQLCurrentMetadataEffects} from './current-effects';

const catalogName='__msq_scope_catalog',counterName='__msq_row_counters';
const catalogBody='`format` int NOT NULL,`manifest` longblob NOT NULL,PRIMARY KEY (`format`),CONSTRAINT `__msq_scope_format` CHECK ((`format` = 1))';
const counterBody='`object_generation` varbinary(36) NOT NULL,`next_row` bigint NOT NULL,PRIMARY KEY (`object_generation`)';
const tail=' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin';
const names=[catalogName,counterName,'__msq_source','__msq_catalog'];
const maxRow=9223372036854775807n;
function layout(count:number){return{backend:'mysql' as const,style:'positional' as const,slots:Array.from({length:count},()=>({name:null,used:true}))};}
function rows(result:any):Record<string,unknown>[] {
    if(!Array.isArray(result)||!Array.isArray(result[0])||result[0].some((row:unknown)=>!row||typeof row!=='object'||Array.isArray(row)))throw createError('MAPPING_STALE','MySQL manifest metadata result is malformed');
    return result[0];
}
function exactLength(value:unknown):number {
    if(typeof value==='number'&&Number.isSafeInteger(value)&&value>=0)return value;
    if(typeof value==='string'&&/^(?:0|[1-9][0-9]{0,19})$/.test(value)&&BigInt(value)<=BigInt(Number.MAX_SAFE_INTEGER))return Number(value);
    throw createError('MAPPING_STALE','MySQL manifest byte length is invalid');
}
function shape(ddl:string):string {
    const lex=lexSql(ddl,{backend:'mysql',serverVersion:80400,characterSet:'utf8mb4',ansiQuotes:false,noBackslashEscapes:false});
    if(lex.issues.length)throw createError('MAPPING_STALE','MySQL manifest definition cannot be compared');
    const tokens=lex.tokens.filter(token=>token.channel==='code');
    // The already pinned native object supplies its actual name. Everything
    // after the name must match the closed numeric/binary storage definition.
    return tokens.slice(3).map(token=>token.kind==='word'?token.raw.toUpperCase():token.raw).join('\0');
}
export function mysqlManifestCatalogDefinition(database:string):string{return'CREATE TABLE '+quoteIdentifier(database)+'.'+quoteIdentifier(catalogName)+' ('+catalogBody+')'+tail;}
export function mysqlRowCounterDefinition(database:string):string{return'CREATE TABLE '+quoteIdentifier(database)+'.'+quoteIdentifier(counterName)+' ('+counterBody+')'+tail;}

/** Existing fixed-row metadata only. This guard executes no DDL and never
 * turns registration UUIDs, schema hashes or server UUIDs into strong proof.
 * Explicit management installs these objects outside user transactions. */
export class MySQLManifestCatalog {
    readonly #database:string;readonly #serverUUID:string;
    readonly #limits:MySQLManifestLimits;#generation?:string;#stale=false;
    readonly #unitGenerations=new WeakMap<SqlUnitOfWork,string>();readonly #observedUnits=new WeakSet<SqlUnitOfWork>();
    #catalog?:MySQLObjectWitness;#counter?:MySQLObjectWitness;
    constructor(private readonly owner:MySQLResourceOwner,private readonly source:SqlSourcePort,private readonly witnesses:MySQLObjectWitnesses,
        scope:{readonly database:string;readonly serverUUID:string},limits:MySQLManifestLimits){
        assertMySQLSource(owner,source);this.#database=scope.database;this.#serverUUID=scope.serverUUID;this.#limits=Object.freeze({...limits});
    }
    private async native<T>(context:SqlExecutionContext,unit:SqlUnitOfWork,run:(lease:MySQLLease)=>Promise<T>):Promise<T>{
        let result:T|undefined,entered=false;
        await executeSqlUnit(this.source,unit,context,metadataExecution(this.owner,context,async lease=>{entered=true;result=await run(lease);}));
        if(!entered)throw createError('INVALID_OPERATION','MySQL manifest requires genuine metadata execution');return result as T;
    }
    private async existing(context:SqlExecutionContext,unit:SqlUnitOfWork,budget:MySQLMetadataBudget):Promise<boolean>{
        budget.bytes(1024);
        const actual=await this.native(context,unit,async lease=>rows(await lease.query('SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA=? AND TABLE_NAME IN (?,?,?,?) LIMIT 5',[this.#database,...names],layout(5))));
        if(!actual.length){if(this.#generation!==undefined||this.#unitGenerations.has(unit))throw createError('MAPPING_STALE','MySQL manifest catalog disappeared');return false;}
        if(actual.length!==2||!names.slice(0,2).every(name=>actual.some(row=>row.name===name)))throw createError('MAPPING_INVALID','MySQL manifest catalog has an incomplete or mixed registration');
        return true;
    }
    private async pin(context:SqlExecutionContext,unit:SqlUnitOfWork,counter=false):Promise<void>{
        const key=counter?'#counter':'#catalog',prior=counter?this.#counter:this.#catalog;
        if(prior){await this.witnesses.verify(prior,context,unit);return;}
        const name=counter?counterName:catalogName,body=counter?counterBody:catalogBody;
        const expected=shape('CREATE TABLE '+quoteIdentifier(name)+' ('+body+')'+tail);
        const proof=await this.witnesses.bind(context,unit,this.#database,name,definition=>{
            if(definition.engine!=='InnoDB'||shape(definition.ddl)!==expected)throw createError('MAPPING_INVALID','MySQL manifest storage definition changed',{object:key});
        });
        if(counter)this.#counter=proof;else this.#catalog=proof;
    }
    /** Presence alone does not authorize a view, a different storage shape or
     * an inaccessible companion table. Called by the full directory reader. */
    async verifyStorage(context:SqlExecutionContext,unit:SqlUnitOfWork):Promise<void>{await this.pin(context,unit);await this.pin(context,unit,true);}
    /** The same current read holds the one authority row through unit end.
     * RC and RR use identical S/X barriers, including READ ONLY readers. */
    read(context:SqlExecutionContext,unit:SqlUnitOfWork,write:boolean|'nowait'=false):Promise<MySQLCatalogManifest|undefined>{
        return withMySQLMetadataBudget(this.owner,context,this.#limits,async budget=>{
            if(this.#stale)throw createError('MAPPING_STALE','MySQL manifest authority is stale');
            if(write&&context.readOnly)throw createError('INVALID_OPERATION','Readonly MySQL metadata cannot be modified');
            try{
                if(!await this.existing(context,unit,budget))return undefined;
                await this.pin(context,unit);const allowance=budget.blobAllowance(),target=quoteIdentifier(this.#database)+'.'+quoteIdentifier(catalogName);
                const lock=write==='nowait'?'UPDATE NOWAIT':write?'UPDATE':'SHARE';
                const result=await this.native(context,unit,async lease=>{
                    try {
                        return rows(await lease.query('SELECT OCTET_LENGTH(manifest) AS bytes,CASE WHEN OCTET_LENGTH(manifest)<=? THEN manifest END AS body FROM '+target+' WHERE format=1 FOR '+lock,[allowance],layout(1)));
                    } catch (error) {
                        if (write!=='nowait'||!(error instanceof Error)||(error as {errno?:number}).errno!==3572) throw error;
                        const conflict=attachFailureContext(createError('WRITE_CONFLICT','MySQL alias registration could not lock the catalog',undefined,error),{
                            backend:'mysql',phase:'validate',outcome:'not-started',operationId:context.operationId,nativeCode:3572,
                            ...(context.transactionId===undefined?{}:{transactionId:context.transactionId}),
                        });
                        throw stampMySQLPreDispatch(context,conflict);
                    }
                });
                if(result.length!==1)throw createError('MAPPING_STALE','MySQL manifest authority row is missing');
                const length=exactLength(result[0]!.bytes);
                budget.blob(length);const manifest=decodeMySQLCatalogManifest(result[0]!.body,{database:this.#database,serverUUID:this.#serverUUID},this.#limits);
                budget.rows(1+manifest.objects.reduce((count,object)=>count+1+object.aliases.length,0));
                const pinned=this.#generation??this.#unitGenerations.get(unit);
                if(pinned!==undefined&&pinned!==manifest.generation)throw createError('MAPPING_STALE','MySQL manifest generation changed');
                const previous=this.#unitGenerations.get(unit);this.#unitGenerations.set(unit,manifest.generation);
                onMySQLOperationRollback(unit,()=>{if(this.#unitGenerations.get(unit)===manifest.generation){if(previous!==undefined)this.#unitGenerations.set(unit,previous);else this.#unitGenerations.delete(unit);}});
                if(!this.#observedUnits.has(unit)){this.#observedUnits.add(unit);beforeSqlUnitReturn(this.source,unit,evidence=>{const generation=this.#unitGenerations.get(unit);if(evidence.commit==='confirmed'&&generation!==undefined)this.#generation=generation;this.#unitGenerations.delete(unit);});}
                return manifest;
            }catch(error){if((error as {code?:string})?.code==='MAPPING_STALE')this.#stale=true;throw error;}
        });
    }
    replace(context:SqlExecutionContext,unit:SqlUnitOfWork,next:MySQLCatalogManifest):Promise<void>{
        return withMySQLMetadataBudget(this.owner,context,this.#limits,async budget=>{
            const current=await this.read(context,unit,true);
            if(!current)throw createError('MAPPING_INVALID','MySQL manifest must be explicitly installed before writing');
            if(next.generation!==current.generation||next.serverUUID!==this.#serverUUID||next.database!==this.#database)throw createError('MAPPING_STALE','MySQL manifest replacement belongs to another source');
            const bytes=encodeMySQLCatalogManifest(next,this.#limits);budget.blob(bytes.byteLength);
            // Equality here is semantic, as the manifest codec explicitly does
            // not preserve original JSON whitespace/key order. No UPDATE is
            // required for an unchanged directory, regardless of FOUND_ROWS.
            const previous=encodeMySQLCatalogManifest(current,this.#limits);budget.blob(previous.byteLength);
            if(Buffer.from(bytes).equals(Buffer.from(previous)))return;
            await this.update(context,unit,bytes,budget);
        });
    }
    registerAlias(context:SqlExecutionContext,unit:SqlUnitOfWork,object:MySQLCatalogObject,alias:LogicalAlias):Promise<void>{
        return withMySQLMetadataBudget(this.owner,context,this.#limits,async budget=>{
            // The caller verified the object while holding the shared manifest
            // lock. Avoid waiting for a lock upgrade against another reader.
            const manifest=await this.read(context,unit,'nowait');
            const current=manifest?.objects.find(entry=>entry.generation===object.generation);
            if(!manifest||!current||current.physicalName!==object.physicalName)throw createError('MAPPING_STALE','MySQL alias target registration changed');
            const key=logicalAliasKey(alias);
            const assigned=manifest.objects.find(entry=>entry.aliases.some(candidate=>logicalAliasKey(candidate)===key));
            if(assigned===current)return;
            if(assigned)throw createError('MAPPING_INVALID','MySQL alias belongs to another registered object');
            budget.rows(1);
            const next=appendMySQLCatalogAlias(manifest,current,alias,this.#limits);
            const bytes=encodeMySQLCatalogManifest(next,this.#limits);
            budget.blob(bytes.byteLength);
            await this.update(context,unit,bytes,budget);
        });
    }
    private async update(context:SqlExecutionContext,unit:SqlUnitOfWork,bytes:Uint8Array,budget:MySQLMetadataBudget):Promise<void>{
        await assertMySQLCurrentMetadataEffects(this.owner,this.source,context,unit,this.#database,catalogName,budget);
        await this.native(context,unit,async lease=>{
            const [result]=await lease.query('UPDATE '+quoteIdentifier(this.#database)+'.'+quoteIdentifier(catalogName)+' SET manifest=? WHERE format=1',[bytes],layout(1));
            if(result.affectedRows!==1)throw createError('MAPPING_STALE','MySQL manifest replacement did not match its authority row');
        });
    }
    /** The counter has its own transaction row; digest buckets never generate
     * identities. The manifest S lock still protects object/alias registration. */
    allocateRow(context:SqlExecutionContext,unit:SqlUnitOfWork,generation:string):Promise<bigint>{
        return withMySQLMetadataBudget(this.owner,context,this.#limits,async budget=>{
            if(context.readOnly)throw createError('INVALID_OPERATION','Readonly MySQL metadata cannot allocate a row');
            const manifest=await this.read(context,unit);
            if(!manifest?.objects.some(object=>object.generation===generation))throw createError('MAPPING_INVALID','MySQL object generation is not registered');
            await this.pin(context,unit,true);budget.bytes(512);budget.rows(1);
            await assertMySQLCurrentMetadataEffects(this.owner,this.source,context,unit,this.#database,counterName,budget);
            return this.native(context,unit,async lease=>{
                const target=quoteIdentifier(this.#database)+'.'+quoteIdentifier(counterName);
                const actual=rows(await lease.query('SELECT CAST(next_row AS CHAR) AS value FROM '+target+' WHERE object_generation=? FOR UPDATE',[generation],layout(1)));
                if(actual.length!==1||typeof actual[0]!.value!=='string'||!/^[1-9][0-9]*$/.test(actual[0]!.value))throw createError('MAPPING_STALE','MySQL transactional row counter is malformed');
                const value=BigInt(actual[0]!.value);if(value>=maxRow)throw createError('RESOURCE_LIMIT','MySQL transactional row counter is exhausted');
                const [updated]=await lease.query('UPDATE '+target+' SET next_row=? WHERE object_generation=? AND next_row=?',[(value+1n).toString(),generation,value.toString()],layout(3));
                if(updated.affectedRows!==1)throw createError('MAPPING_STALE','MySQL transactional row counter changed unexpectedly');return value;
            });
        });
    }
}
