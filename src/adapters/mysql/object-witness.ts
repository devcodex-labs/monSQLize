import {randomUUID} from 'node:crypto';
import {types} from 'node:util';
import {createError} from '../../core/errors';
import {attachFailureContext,attachFailureEvidence,combineCleanupFailure} from '../../core/errors/cleanup';
import type {SqlExecutionContext,SqlSourcePort,SqlUnitOfWork} from '../../core/runtime/sql-port';
import {unusableSqlConnection} from '../../core/runtime/sql-port';
import {executeSqlUnit} from '../../core/runtime/sql-source';
import type {MySQLLease} from './gate-lazy';
import {MySQLResourceOwner} from './owner';
import {assertMySQLSource,metadataExecution} from './physical';
import {quoteIdentifier} from './compiler';
import {currentMySQLDefinition,type CurrentMySQLDefinition} from './current-definition';
import {stampMySQLPreDispatch} from './operation-evidence';

interface Tuple {readonly ownerThread:string;readonly id:string;readonly instance:string;readonly timer:string;readonly reprepare:string}
interface Entry {readonly database:string;readonly table:string;readonly statement:string;readonly tuple:Tuple;readonly definition:CurrentMySQLDefinition;readonly generation:number;stale:boolean}
type ObserveMetadata=(rows:readonly Record<string,unknown>[])=>void;
export interface MySQLObjectWitness {readonly kind:'connection-local-mysql-object'}
const oneBinding=Object.freeze({backend:'mysql' as const,style:'positional' as const,slots:Object.freeze([{name:null,used:true}])});
const displayQuery='SELECT VERSION() AS version,@@session.sql_mode AS mode,@@session.sql_quote_show_create AS quoted,@@session.show_gipk_in_create_table_and_information_schema AS gipk,@@session.character_set_results AS results';
const displayVariables=['sql_mode','sql_quote_show_create','show_gipk_in_create_table_and_information_schema','character_set_results'] as const;
const displayKeys=['mode','quoted','gipk','results'] as const;
const managers=new WeakMap<SqlSourcePort,MySQLObjectWitnesses>();

function rows(result:any):Record<string,unknown>[] {
 if(!Array.isArray(result)||!Array.isArray(result[0])||result[0].some((row:unknown)=>!row||typeof row!=='object'||Array.isArray(row)))throw createError('MAPPING_INVALID','MySQL metadata result shape is unavailable');
 return result[0];
}
function nativeCodeOf(context:SqlExecutionContext,error:Error|undefined):string|number|undefined {
 if(!error||types.isProxy(error))return undefined;
 const own=(value:object,key:string):unknown=>{const descriptor=Object.getOwnPropertyDescriptor(value,key);return descriptor&&'value'in descriptor?descriptor.value:undefined;};
 const prior=own(error,'context');
 if(prior&&typeof prior==='object'&&!types.isProxy(prior)&&own(prior,'backend')==='mysql'&&own(prior,'operationId')===context.operationId){
  const code=own(prior,'nativeCode');if(typeof code==='string'||typeof code==='number'&&Number.isFinite(code))return code;
 }
 const errno=own(error,'errno');if(typeof errno==='number'&&Number.isFinite(errno))return errno;
 const code=own(error,'code');
 return typeof code==='string'&&(/^(?:ER_|PROTOCOL_)/.test(code)||['ECONNRESET','EPIPE','ETIMEDOUT'].includes(code))?code:undefined;
}
function failure(context:SqlExecutionContext,reason:string,code:'MAPPING_STALE'|'MAPPING_INVALID'|'RESOURCE_LIMIT'='MAPPING_STALE',cause?:Error):Error {
 const error=createError(code,'MySQL object proof is unavailable',{reason},cause);
 const nativeCode=nativeCodeOf(context,cause);
 error.context={backend:'mysql',phase:'validate',outcome:'not-started',operationId:context.operationId,...(context.transactionId===undefined?{}:{transactionId:context.transactionId}),...(nativeCode===undefined?{}:{nativeCode})};return stampMySQLPreDispatch(context,error);
}
function decimal(value:unknown):string {
 if(typeof value!=='string'||!/^\d+$/.test(value))throw createError('MAPPING_STALE','MySQL prepared object statistics are not exact');
 return BigInt(value).toString();
}
function sameTuple(left:Tuple,right:Tuple):boolean {return left.ownerThread===right.ownerThread&&left.id===right.id&&left.instance===right.instance&&left.timer===right.timer&&left.reprepare===right.reprepare;}
function mappingNativeFailure(error:unknown):boolean {
 return [1031,1044,1054,1059,1102,1103,1142,1143,1146,1347,1356,1412].includes((error as {errno?:number})?.errno??-1);
}
function databaseFailure(context:SqlExecutionContext,error:Error):Error {
 const mapped=createError('DATABASE_ERROR','MySQL native metadata operation failed',undefined,error);
 const native=nativeCodeOf(context,error);
 mapped.context={backend:'mysql',phase:'validate',outcome:'not-started',operationId:context.operationId,...(context.transactionId===undefined?{}:{transactionId:context.transactionId}),...(native===undefined?{}:{nativeCode:native})};
 return Object.getOwnPropertyDescriptor(error,unusableSqlConnection)?.value===true?attachFailureEvidence(mapped,unusableSqlConnection,true):mapped;
}
function operationalFailure(context:SqlExecutionContext,error:unknown):Error|undefined {
 const native=error as {errno?:number;code?:string};
 const conflict=native?.errno===1213||native?.errno===1205||native?.code==='ER_LOCK_DEADLOCK'||native?.code==='ER_LOCK_WAIT_TIMEOUT';
 const limit=native?.errno===1461||native?.code==='ER_MAX_PREPARED_STMT_COUNT_REACHED';
 if(!conflict&&!limit)return undefined;
 const mapped=createError(conflict?'WRITE_CONFLICT':'RESOURCE_LIMIT','MySQL metadata operation could not acquire its native resource',undefined,error instanceof Error?error:undefined);
 mapped.context={backend:'mysql',phase:'validate',outcome:'not-started',operationId:context.operationId,...(context.transactionId===undefined?{}:{transactionId:context.transactionId}),nativeCode:native.errno??(limit?1461:native.code==='ER_LOCK_DEADLOCK'?1213:1205)};
 return error instanceof Error&&Object.getOwnPropertyDescriptor(error,unusableSqlConnection)?.value===true?attachFailureEvidence(mapped,unusableSqlConnection,true):mapped;
}

/** One held physical lease only. Published generations are never rebaselined,
 * evicted into new proofs, or promoted into durable/strong object identity. */
export class MySQLObjectWitnesses {
 readonly #owner:MySQLResourceOwner;
 readonly #source:SqlSourcePort;
 readonly #limits:Readonly<{maxObjects:number;maxDDLBytes:number}>;
 readonly #entries=new Map<string,Entry>();
 readonly #proofs=new WeakMap<MySQLObjectWitness,Entry>();
 constructor(owner:MySQLResourceOwner,source:SqlSourcePort,limits:{maxObjects:number;maxDDLBytes:number}){
  assertMySQLSource(owner,source);
  if(managers.has(source))throw createError('INVALID_OPERATION','MySQL object witness manager is already bound to this source');
  if(!Number.isSafeInteger(limits.maxObjects)||limits.maxObjects<1||!Number.isSafeInteger(limits.maxDDLBytes)||limits.maxDDLBytes<1)throw createError('INVALID_ARGUMENT','MySQL metadata budgets must be positive integers');
  this.#owner=owner;this.#source=source;this.#limits=Object.freeze({...limits});
  managers.set(source,this);
 }
 async #run<T>(context:SqlExecutionContext,unit:SqlUnitOfWork,run:(lease:MySQLLease)=>Promise<T>):Promise<T>{
  if(context.leaseId!==this.#source.leaseId)throw failure(context,'ACTIVE_SAME_SOURCE_UNIT_REQUIRED');
  let entered=false,result:T|undefined;
  const program=metadataExecution(this.#owner,context,async lease=>{
   entered=true;
   try{result=await run(lease);}
   catch(error){
    const operational=operationalFailure(context,error);if(operational)throw operational;
    const code=(error as {code?:string})?.code;
    const unusable=error instanceof Error&&Object.getOwnPropertyDescriptor(error,unusableSqlConnection)?.value===true;
    if(error instanceof Error&&(code==='MAPPING_STALE'||code==='MAPPING_INVALID'||code==='RESOURCE_LIMIT'||code==='WRITE_CONFLICT'||code==='DATABASE_ERROR')){
     const nativeCode=nativeCodeOf(context,error);
     throw attachFailureContext(error,{backend:'mysql',phase:'validate',outcome:'not-started',operationId:context.operationId,...(context.transactionId===undefined?{}:{transactionId:context.transactionId}),...(nativeCode===undefined?{}:{nativeCode})});
    }
    if(typeof (error as {errno?:unknown})?.errno==='number'){
     if(!mappingNativeFailure(error))throw databaseFailure(context,error as Error);
     const mapped=failure(context,'CURRENT_OBJECT_METADATA_UNAVAILABLE','MAPPING_INVALID',error instanceof Error?error:undefined);
     throw unusable?attachFailureEvidence(mapped,unusableSqlConnection,true):mapped;
    }
    if(unusable){
     const mapped=createError('DATABASE_ERROR','MySQL object metadata cleanup is unconfirmed',undefined,error as Error);
     throw attachFailureEvidence(attachFailureContext(mapped,{backend:'mysql',phase:'validate',outcome:'not-started',operationId:context.operationId,...(context.transactionId===undefined?{}:{transactionId:context.transactionId})}),unusableSqlConnection,true);
    }
    throw error;
   }
  });
  try{await executeSqlUnit(this.#source,unit,context,program);}
  catch(error){
   if((error as {details?:{reason?:string}})?.details?.reason==='SQL_UNIT_UNAUTHENTIC')throw failure(context,'GENUINE_METADATA_EXECUTION_REQUIRED');
   throw error;
  }
  if(!entered)throw failure(context,'GENUINE_METADATA_EXECUTION_REQUIRED');
  return result as T;
 }
 #validate(context:SqlExecutionContext,validate:(definition:CurrentMySQLDefinition)=>void,definition:CurrentMySQLDefinition):void {
  const result:unknown=validate(definition);
  if(result===undefined)return;
  // Native async functions are assignable to a TypeScript void callback. Keep
  // this pure synchronous protocol explicit and consume a rejected Promise.
  if(types.isPromise(result))void Promise.prototype.then.call(result,undefined,()=>{});
  throw failure(context,'SYNCHRONOUS_MAPPING_VALIDATOR_REQUIRED','MAPPING_INVALID');
 }
 async #display<T>(lease:MySQLLease,context:SqlExecutionContext,run:(version:number)=>Promise<T>,observe?:ObserveMetadata):Promise<T>{
  const before=rows(await lease.query(displayQuery));
  observe?.(before);
  if(before.length!==1)throw failure(context,'ACTUAL_DISPLAY_PROFILE_UNAVAILABLE');
  const original=before[0]!;
  const match=typeof original.version==='string'?/^8\.4\.(\d+)(?:\D|$)/.exec(original.version):null;
  if(!match||typeof original.mode!=='string')throw failure(context,'ACTUAL_DISPLAY_PROFILE_UNAVAILABLE');
  const version=80400+Number(match[1]);
  let result:T|undefined,primary:unknown,failed=false,restoredRows:Record<string,unknown>[]|undefined;
  const changed:number[]=[],cleanup:unknown[]=[];
  try{
   const canonical=['',1,1,'utf8mb4'];
   for(let index=0;index<displayVariables.length;index++){
    changed.push(index);await lease.setSession(displayVariables[index]!,canonical[index]);
   }
   const actualRows=rows(await lease.query(displayQuery));
   observe?.(actualRows);
   const actual=actualRows[0];
   if(!actual||actual.mode!==''||String(actual.quoted)!=='1'||String(actual.gipk)!=='1'||actual.results!=='utf8mb4')throw failure(context,'CANONICAL_DISPLAY_PROFILE_UNAVAILABLE');
   result=await run(version);
  }catch(error){primary=error;failed=true;}
  for(const index of changed.reverse())try{await lease.setSession(displayVariables[index]!,original[displayKeys[index]!]);}catch(error){cleanup.push(error);}
  if(changed.length)try{
   restoredRows=rows(await lease.query(displayQuery));
   const restored=restoredRows[0];
   if(restoredRows.length!==1||!restored||displayKeys.some(key=>String(restored[key])!==String(original[key])))throw failure(context,'DISPLAY_PROFILE_RESTORE_UNCONFIRMED');
  }catch(error){cleanup.push(error);}
  if(cleanup.length){
   const restore=cleanup.length===1?cleanup[0]:new AggregateError(cleanup,'MySQL metadata display restoration failed');
   const error=failed?combineCleanupFailure(primary,restore,'MySQL object validation and display restoration failed'):attachFailureContext(restore instanceof Error?restore:new Error('MySQL metadata restoration failed'),{backend:'mysql',phase:'validate',outcome:'not-started',operationId:context.operationId,...(context.transactionId===undefined?{}:{transactionId:context.transactionId})});
   throw attachFailureEvidence(error,unusableSqlConnection,true);
  }
  if(failed)throw primary;
  if(restoredRows)observe?.(restoredRows);
  return result as T;
 }
 async #current(lease:MySQLLease,context:SqlExecutionContext,database:string,table:string,version:number,observe?:ObserveMetadata):Promise<CurrentMySQLDefinition>{
  const target=quoteIdentifier(database)+'.'+quoteIdentifier(table);
  lease.assertSqlText(target);
  // The literal roundtrip tests the actual driver/server character-set pair,
  // rather than treating a client encoding label as server metadata evidence.
  for(const name of [database,table]){
   const roundtrip=rows(await lease.query('SELECT CONVERT(? USING utf8mb4) AS value',[name],oneBinding));
   observe?.(roundtrip);
   if(roundtrip.length!==1||roundtrip[0]!.value!==name)throw failure(context,'PHYSICAL_IDENTIFIER_ENCODING','MAPPING_INVALID');
  }
  // SHOW establishes a transaction-duration MDL before any application VIEW
  // can be opened. HANDLER then enforces current BASE_TABLE before expansion.
  const columns=rows(await lease.query('SHOW FULL COLUMNS FROM '+target));
  observe?.(columns);
  if(!columns.length)throw failure(context,'CURRENT_TABLE_PIN_UNAVAILABLE');
  const handler='msq_h_'+randomUUID().replaceAll('-','');
  let primary:unknown,failed=false,result:CurrentMySQLDefinition|undefined;
  try{
   await lease.openHandler(database,table,handler);
   const definition=rows(await lease.query('SHOW CREATE TABLE '+target));
   observe?.(definition);
   if(definition.length!==1)throw failure(context,'CURRENT_BASE_DEFINITION_UNAVAILABLE');
   result=currentMySQLDefinition(definition[0]!['Create Table'],version,this.#limits.maxDDLBytes);
  }catch(error){failed=true;primary=error;}
  try{await lease.closeHandler(handler);}catch(cleanup){
   throw attachFailureEvidence(failed?combineCleanupFailure(primary,cleanup,'MySQL current table validation and handler cleanup failed'):attachFailureContext(cleanup as Error,{backend:'mysql',phase:'validate',outcome:'not-started',operationId:context.operationId}),unusableSqlConnection,true);
  }
  if(failed)throw primary;return result!;
 }
 async #tuple(lease:MySQLLease,context:SqlExecutionContext,statement:string,observe?:ObserveMetadata):Promise<Tuple>{
  let actual:Record<string,unknown>[];
  try{actual=rows(await lease.query('SELECT CAST(OWNER_THREAD_ID AS CHAR) AS ownerThread,CAST(STATEMENT_ID AS CHAR) AS id,CAST(OBJECT_INSTANCE_BEGIN AS CHAR) AS instance,CAST(TIMER_PREPARE AS CHAR) AS timer,CAST(COUNT_REPREPARE AS CHAR) AS reprepare FROM performance_schema.prepared_statements_instances WHERE OWNER_THREAD_ID=PS_CURRENT_THREAD_ID() AND STATEMENT_NAME=?',[statement],oneBinding));}
  catch(error){
   const operational=operationalFailure(context,error);if(operational)throw operational;
   if([1142,1143,1146,1412].includes((error as {errno?:number})?.errno??-1))throw failure(context,'PREPARED_OBJECT_STATISTICS_UNAVAILABLE','MAPPING_STALE',error instanceof Error?error:undefined);
   if(error instanceof Error)throw databaseFailure(context,error);throw error;
  }
  observe?.(actual);
  if(actual.length!==1)throw failure(context,'PREPARED_OBJECT_STATISTICS_MISSING');
  const row=actual[0]!;
  const tuple=Object.freeze({ownerThread:decimal(row.ownerThread),id:decimal(row.id),instance:decimal(row.instance),timer:decimal(row.timer),reprepare:decimal(row.reprepare)});
  if(tuple.timer==='0'||tuple.ownerThread==='0'||tuple.id==='0'||tuple.instance==='0')throw failure(context,'PREPARED_OBJECT_STATISTICS_RESET');return tuple;
 }
 async bind(context:SqlExecutionContext,unit:SqlUnitOfWork,database:string,table:string,validate:(definition:CurrentMySQLDefinition)=>void,observe?:ObserveMetadata):Promise<MySQLObjectWitness>{
  return this.#run(context,unit,async lease=>{
   const key=JSON.stringify([database,table]);
   let statement:string|undefined;
   let entry:Entry;
   try{
    entry=await this.#display(lease,context,async version=>{
     const prior=this.#entries.get(key);
     if(prior){await this.#verifyEntry(lease,context,prior,version,observe);this.#validate(context,validate,prior.definition);return prior;}
     if(this.#entries.size>=this.#limits.maxObjects)throw failure(context,'OBJECT_WITNESS_BUDGET','RESOURCE_LIMIT');
     const definition=await this.#current(lease,context,database,table,version,observe);
     this.#validate(context,validate,definition);
     const name='msq_p_'+randomUUID().replaceAll('-','');
     statement=name;
     await lease.prepareNamed(name,'SELECT 1 FROM '+quoteIdentifier(database)+'.'+quoteIdentifier(table)+' LIMIT 0');
     await lease.executeNamed(name);
     const tuple=await this.#tuple(lease,context,name,observe);
     const after=await this.#tuple(lease,context,name,observe);
     if(!sameTuple(tuple,after))throw failure(context,'INITIAL_OBJECT_PROOF_CHANGED');
     return {database,table,statement:name,tuple,definition,generation:lease.identity.generation,stale:false};
    },observe);
   }catch(primary){
    if(statement)try{await lease.deallocateNamed(statement);}catch(cleanup){throw attachFailureEvidence(combineCleanupFailure(primary,cleanup,'MySQL witness binding and cleanup failed'),unusableSqlConnection,true);}
    throw primary;
   }
   const token=Object.freeze({kind:'connection-local-mysql-object' as const});
   this.#entries.set(key,entry);this.#proofs.set(token,entry);return token;
  });
 }
 async #verifyEntry(lease:MySQLLease,context:SqlExecutionContext,entry:Entry,version:number,observe?:ObserveMetadata):Promise<void>{
  if(entry.stale||entry.generation!==lease.identity.generation)throw failure(context,'OBJECT_GENERATION_STALE');
  try{
   const current=await this.#current(lease,context,entry.database,entry.table,version,observe);
   if(current.signature!==entry.definition.signature)throw failure(context,'CURRENT_SCHEMA_CHANGED');
   const before=await this.#tuple(lease,context,entry.statement,observe);
   if(!sameTuple(entry.tuple,before))throw failure(context,'PREPARED_OBJECT_PROOF_CHANGED');
   await lease.executeNamed(entry.statement);
   const after=await this.#tuple(lease,context,entry.statement,observe);
   if(!sameTuple(entry.tuple,after))throw failure(context,'PREPARED_OBJECT_REPREPARED');
  }catch(error){
   const operational=operationalFailure(context,error);if(operational)throw operational;
   const code=(error as {code?:string})?.code;
   if(code==='RESOURCE_LIMIT'||code==='WRITE_CONFLICT'||code==='OPERATION_CANCELLED'||code==='QUERY_TIMEOUT')throw error;
   // A transport or resource failure is not proof that the mapping changed.
   if(code!=='MAPPING_STALE'&&code!=='MAPPING_INVALID'&&!mappingNativeFailure(error)){
    if(error instanceof Error)throw databaseFailure(context,error);throw error;
   }
   entry.stale=true;
   const wrapped=failure(context,'OBJECT_GENERATION_STALE','MAPPING_STALE',error instanceof Error?error:undefined);
   if(error instanceof Error&&Object.getOwnPropertyDescriptor(error,unusableSqlConnection)?.value)throw attachFailureEvidence(wrapped,unusableSqlConnection,true);
   throw wrapped;
  }
 }
 async verify(witness:MySQLObjectWitness,context:SqlExecutionContext,unit:SqlUnitOfWork,observe?:ObserveMetadata):Promise<void>{
  const entry=this.#proofs.get(witness);if(!entry)throw failure(context,'AUTHENTIC_OBJECT_WITNESS_REQUIRED');
  await this.#run(context,unit,lease=>this.#display(lease,context,version=>this.#verifyEntry(lease,context,entry,version,observe),observe));
 }
}
