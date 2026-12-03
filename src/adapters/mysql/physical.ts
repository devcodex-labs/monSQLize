import type {SourceBinding} from '../../core/runtime/ports';
import {SqlSource} from '../../core/runtime/sql-source';
import {sqlServerTransactionProfile} from '../../core/runtime/sql-server-transaction-options';
import {settledSqlTransaction,unusableSqlConnection,type SqlExecution,type SqlExecutionContext,type SqlDriverResult,type SqlPhysicalOperations} from '../../core/runtime/sql-port';
import {createError} from '../../core/errors';
import {attachFailureContext,attachFailureEvidence,combineCleanupFailure} from '../../core/errors/cleanup';
import {snapshotSqlBindings,type SqlBindingValue,type SqlBindingLayout} from '../../core/query/sql-bindings';
import {MySQLResourceOwner} from './owner';
import type {MySQLLease} from './gate-lazy';
import {templateData,type CompiledTemplate} from './compiler';
import {consumeCanonicalBinding,type CanonicalSourceReceipt} from './catalog';
import {isMySQLControlFailure} from './execution-control';
import {isMySQLCleanupContext} from './operation-context';
import {withMySQLCleanupSettlement} from './cleanup-settlement';
import {attestMySQLDeadlock,captureMySQLOperation,captureMySQLBusinessDispatch,currentMySQLCleanup,observeMySQLSettlement,stampMySQLPreDispatch} from './operation-evidence';
import type {MySQLOperationToken} from '../../types/internal/mysql-operation';

interface Receipt {readonly owner:MySQLResourceOwner;readonly scope:SqlSource;readonly context:Readonly<SqlExecutionContext>;readonly bindings:readonly SqlBindingValue[];readonly layout:SqlBindingLayout;readonly text:string;readonly readonly:boolean;readonly business:boolean;readonly returnsGeneratedKey?:boolean;}
const receipts=new WeakMap<SqlExecution,Receipt>();
interface MetadataProgram {readonly owner:MySQLResourceOwner;readonly scope:SqlSource;readonly context:SqlExecutionContext;readonly run:(lease:MySQLLease)=>Promise<void>;readonly businessText?:string}
const metadataPrograms=new WeakMap<SqlExecution,MetadataProgram>();
const attached=new WeakMap<MySQLResourceOwner,{source:SourceBinding;runtimeId:string;scope:SqlSource}>();
export function assertMySQLSource(owner:MySQLResourceOwner,source:object):void {
 if(attached.get(owner)?.scope!==source)throw createError('TRANSACTION_SCOPE_MISMATCH','MySQL metadata source does not belong to this owner');
}
const literalLayout:SqlBindingLayout=Object.freeze({backend:'mysql',style:'positional',slots:Object.freeze([{name:null,used:true}])});

/** Private adapter program, executed only by the same genuine core unit. The
 * closure and driver lease never become properties of its execution receipt. */
export function metadataExecution(owner:MySQLResourceOwner,context:SqlExecutionContext,run:(lease:MySQLLease)=>Promise<void>):SqlExecution {
 return programExecution(owner,context,run);
}
/** A sealed internal business program identifies its exact text command. Its
 * validation and post-status probes cannot count as business dispatch. */
export function businessExecution(owner:MySQLResourceOwner,context:SqlExecutionContext,text:string,run:(lease:MySQLLease)=>Promise<void>):SqlExecution {
 if(typeof text!=='string'||!text.length)throw unresolved(context);
 return programExecution(owner,context,run,text);
}
function programExecution(owner:MySQLResourceOwner,context:SqlExecutionContext,run:(lease:MySQLLease)=>Promise<void>,businessText?:string):SqlExecution {
 const binding=attached.get(owner);if(!binding)throw unresolved(context);binding.scope.assertScope(context);
 const statement=Object.freeze({text:'',bindings:Object.freeze([])});
 metadataPrograms.set(statement,{owner,scope:binding.scope,context,run,businessText});return statement;
}

/** Unproved inputs never dispatch; the complete producer remains same-batch work. */
function unresolved(context?:SqlExecutionContext):Error {
 const error=createError('SQL_POLICY_UNRESOLVED','MySQL SQL resource proof is unavailable',{reason:'GENERAL_SQL_RESOURCE_PROOF'});
 error.context={backend:'mysql',phase:'validate',outcome:'not-started',...(context?.operationId===undefined?{}:{operationId:context.operationId}),...(context?.transactionId===undefined?{}:{transactionId:context.transactionId})};
 return context?stampMySQLPreDispatch(context,error):error;
}
/** A finite internal compiler, not a new public SQL plan interface. */
export function literalExecution(owner:MySQLResourceOwner,context:SqlExecutionContext,value:unknown):SqlExecution {
 const binding=attached.get(owner);if(!binding)throw unresolved(context);binding.scope.assertScope(context);
 const privateBindings=snapshotSqlBindings([value],literalLayout);
 const publicBindings=snapshotSqlBindings(privateBindings,literalLayout);
 const statement=Object.freeze({text:'SELECT ? AS value',bindings:publicBindings});
 receipts.set(statement,{owner,scope:binding.scope,context:Object.freeze({...context}),bindings:privateBindings,layout:literalLayout,text:statement.text,readonly:true,business:true});return statement;
}
/** Sealed producer for registered document/catalog programs, never arbitrary SQL. */
export function templateExecution(owner:MySQLResourceOwner,context:SqlExecutionContext,template:CompiledTemplate):SqlExecution {
 const binding=attached.get(owner);if(!binding)throw unresolved(context);binding.scope.assertScope(context);
 const compiled=templateData(template);
 const privateBindings=snapshotSqlBindings(compiled.values,compiled.layout);
 const statement=Object.freeze({text:compiled.text,bindings:snapshotSqlBindings(privateBindings,compiled.layout)});
 receipts.set(statement,{owner,scope:binding.scope,context:Object.freeze({...context}),bindings:privateBindings,layout:compiled.layout,text:compiled.text,readonly:compiled.readonly,business:compiled.business,returnsGeneratedKey:compiled.returnsGeneratedKey});
 return statement;
}
function sameBindings(left:readonly SqlBindingValue[],right:readonly SqlBindingValue[]):boolean {
 return left.length===right.length&&left.every((value,index)=>{
  const other=right[index];if(value instanceof Uint8Array&&other instanceof Uint8Array)return value.length===other.length&&value.every((byte,i)=>byte===other[i]);
  return Object.is(value,other);
 });
}
function preflight(context:SqlExecutionContext,phase:'execute'|'commit'='execute',state:'idle'|'active'|'unknown'='idle'):void {
 const failure=context.signal?.aborted?createError('OPERATION_CANCELLED','MySQL admission was cancelled'):
  context.deadlineMs!==undefined&&context.deadlineMs<=Date.now()?createError('QUERY_TIMEOUT','MySQL admission deadline expired'):undefined;
 if(!failure)return;
 failure.context={backend:'mysql',phase,outcome:'not-started',operationId:context.operationId,...(context.transactionId===undefined?{}:{transactionId:context.transactionId})};
 if(state==='unknown')Object.defineProperty(failure,unusableSqlConnection,{value:true});
 else Object.defineProperty(failure,settledSqlTransaction,{value:state});
 throw stampMySQLPreDispatch(context,failure);
}

export function mysqlPhysical(owner:MySQLResourceOwner):SqlPhysicalOperations {
 let state:'idle'|'active'|'unknown'='idle';
 let tail:Promise<unknown>=Promise.resolve();
 function serial<T>(run:()=>Promise<T>):Promise<T>{const pending=tail.then(run);tail=pending.catch(()=>{});return pending;}
 async function actualState():Promise<'idle'|'active'> {
  const [header]=await (await owner.resource(true)).query('DO 0');
  const status=header?.serverStatus;
  if(typeof status!=='number'||!(status&2))throw new Error('MySQL actual transaction status unavailable');
  state=status&1?'active':'idle';return state;
 }
 async function failure(error:unknown,context:SqlExecutionContext,phase:'execute'|'commit',beforeDispatch=false,token?:MySQLOperationToken){
  let controlProof;
  try{controlProof=(await owner.resource(true)).controlFailure(error,context);}catch{/* Closed owners cannot grant new control authority. */}
  if(controlProof){
   const failed=attachFailureContext(error as Error,{backend:'mysql',phase:controlProof.terminal?'post':phase,outcome:controlProof.outcome,operationId:context.operationId,...(context.transactionId===undefined?{}:{transactionId:context.transactionId})});
   if(controlProof.terminal)observeMySQLSettlement(token,controlProof.terminal,failed);
   if(controlProof.unusable){state=controlProof.terminal?'idle':'unknown';const unusable=attachFailureEvidence(failed,unusableSqlConnection,true);
    const closing=owner.close('quarantine');
    if(isMySQLCleanupContext(context)&&context.deadlineMs!==undefined&&context.deadlineMs<=Date.now())return withMySQLCleanupSettlement(unusable,closing);
    try{await closing;}catch(cleanup){return combineCleanupFailure(unusable,cleanup,'MySQL execution and isolation failed');}return unusable;}
   if(controlProof.outcome==='not-started'&&!controlProof.terminal)stampMySQLPreDispatch(context,failed);
   return attachFailureEvidence(failed,settledSqlTransaction,state);
  }
  const native=error as {code?:string;errno?:number};
  const code=native?.code==='ER_LOCK_DEADLOCK'||native?.code==='ER_LOCK_WAIT_TIMEOUT'?'WRITE_CONFLICT':native?.code==='ER_DUP_ENTRY'?'DUPLICATE_KEY':'DATABASE_ERROR';
  const cause=error instanceof Error?error:Object.defineProperty(new Error('MySQL driver threw a non-Error'),'cause',{value:error,configurable:true,writable:true});
  const wrapped=createError(code,'MySQL physical operation failed',undefined,cause);
  wrapped.context={backend:'mysql',phase,outcome:beforeDispatch?'not-started':'unknown',operationId:context.operationId,
   ...(context.transactionId===undefined?{}:{transactionId:context.transactionId}),...(native?.errno===undefined?{}:{nativeCode:native.errno})};
  try{const lease=await owner.resource(true);const actual=await lease.controlled(context,actualState);Object.defineProperty(wrapped,settledSqlTransaction,{value:actual});if(native.errno===1213&&actual==='idle'){wrapped.context={...wrapped.context!,outcome:'rolled-back'};attestMySQLDeadlock(wrapped,context.transactionId);observeMySQLSettlement(token,'rolled-back',wrapped);}}
  catch{state='unknown';Object.defineProperty(wrapped,unusableSqlConnection,{value:true});}
  return wrapped;
 }
 const physical:SqlPhysicalOperations={
  execute(context,statement){return serial(async()=>{
   const token=captureMySQLOperation(owner);
   preflight(context,'execute',state);
   const program=metadataPrograms.get(statement);
   if(program){
    const binding=attached.get(owner);
    if(program.owner!==owner||program.context!==context||binding?.scope!==program.scope)throw unresolved(context);
    program.scope.assertScope(context);
    if(state!=='active')throw createError('INVALID_OPERATION','MySQL metadata requires a confirmed managed transaction');
    // Metadata result limits remain separate from business result budgets.
    if(statement.limits!==undefined)throw unresolved(context);
    try{
     const lease=await owner.resource();
     await lease.controlled(context,async()=>{await program.run(lease);if(await actualState()!=='active')throw new Error('MySQL metadata program changed the managed transaction');},undefined,program.businessText===undefined?undefined:{kind:'Query',text:program.businessText,started:captureMySQLBusinessDispatch(owner)});
     return{columns:[],rows:[],changes:0n,lastInsertId:null,transactionState:state};
    }catch(error){
     if(isMySQLControlFailure(error))throw await failure(error,context,'execute',false,token);
     const descriptor=error instanceof Error?Object.getOwnPropertyDescriptor(error,'context'):undefined;
     const scoped=descriptor&&'value'in descriptor?descriptor.value as {backend?:unknown;operationId?:unknown}|undefined:undefined;
     if(error instanceof Error&&scoped?.backend==='mysql'&&scoped.operationId===context.operationId){
      let reported:Error;
      try{const lease=await owner.resource(true);const actual=await lease.controlled(context,actualState);reported=attachFailureEvidence(error,settledSqlTransaction,actual);}
      catch{state='unknown';reported=attachFailureEvidence(error,unusableSqlConnection,true);}
      throw reported;
     }
     throw await failure(error,context,'execute',false,token);
    }
   }
   const proof=receipts.get(statement);
   if(!proof||proof.owner!==owner)throw unresolved(context);
   const binding=attached.get(owner);
   if(!binding||binding.scope!==proof.scope)throw unresolved(context);binding.scope.assertScope(context);
   if(context.source!==proof.context.source||context.runtimeId!==proof.context.runtimeId||context.leaseId!==proof.context.leaseId
    ||context.scopeGeneration!==proof.context.scopeGeneration||context.policyFingerprint!==proof.context.policyFingerprint
    ||context.projectionFingerprint!==proof.context.projectionFingerprint||context.operationId!==proof.context.operationId
    ||context.transactionId!==proof.context.transactionId||context.readOnly!==proof.context.readOnly||context.origin!==proof.context.origin)throw unresolved(context);
   if(statement.text!==proof.text||!sameBindings(snapshotSqlBindings(statement.bindings,proof.layout),proof.bindings))throw unresolved(context);
   if(context.readOnly&&!proof.readonly)throw unresolved(context);
   // Bounded business result retention remains a separate producer obligation.
   if(statement.limits!==undefined)throw unresolved(context);
   try{
    const lease=await owner.resource();
    return await lease.controlled(context,async()=>{
    const [rows,fields]=await lease.execute(statement.text,proof.bindings,proof.layout);
    let resultRows:readonly(readonly unknown[])[],columns:SqlDriverResult['columns'],changes=0n;
    let lastInsertId:bigint|null=null;
    if(Array.isArray(fields)){
     if(!Array.isArray(rows))throw new Error('Actual MySQL result set is malformed');
     columns=fields.map(field=>({name:field.name,nativeType:field.columnType}));
     resultRows=rows.map(row=>fields.map(field=>Object.getOwnPropertyDescriptor(row,field.name)?.value));
    }else{
     const affected=rows?.affectedRows;
     if(typeof affected==='number'&&Number.isSafeInteger(affected)&&affected>=0)changes=BigInt(affected);
     else if(typeof affected==='string'&&/^\d+$/.test(affected))changes=BigInt(affected);
     else throw new Error('Actual MySQL affected row count is unavailable');
     if(proof.returnsGeneratedKey){
      const id=rows?.insertId;
      if(typeof id==='number'&&Number.isSafeInteger(id)&&id>0)lastInsertId=BigInt(id);
      else if(typeof id==='string'&&/^[1-9]\d{0,18}$/.test(id))lastInsertId=BigInt(id);
     }
     columns=[];resultRows=[];
    }
    await actualState();
    return {columns,rows:resultRows,changes,lastInsertId,transactionState:state} satisfies SqlDriverResult;
    },undefined,proof.business?{kind:'Execute',started:captureMySQLBusinessDispatch(owner)}:undefined);
   }catch(error){throw await failure(error,context,'execute',false,token);}
  });},
  begin(context){return serial(async()=>{
   const token=captureMySQLOperation(owner);
   preflight(context,'execute',state);
   const profile=sqlServerTransactionProfile('mysql',context,false);
   const isolation=profile&&({ 'read-committed':'READ COMMITTED', 'repeatable-read':'REPEATABLE READ', serializable:'SERIALIZABLE' } as const)[profile.isolation];
   let settingsPending=false;
   let verificationFailure: { cause: unknown } | undefined;
   try{
    const lease=await owner.resource();
    await lease.controlled(context,async()=>{
     if(isolation){
      // A failed start can leave the next-transaction setting armed.
      settingsPending=true;
      await lease.query('SET TRANSACTION ISOLATION LEVEL '+isolation);
     }
     await lease.query(context.readOnly?'START TRANSACTION READ ONLY':profile?'START TRANSACTION READ WRITE':'START TRANSACTION');
     if(await actualState()!=='active')throw new Error('MySQL BEGIN did not establish a transaction');
     settingsPending=false;
     if(!profile)return;
     try{
      const [rows]=await lease.query("SELECT ISOLATION_LEVEL AS isolation, ACCESS_MODE AS mode FROM performance_schema.events_transactions_current WHERE THREAD_ID=PS_CURRENT_THREAD_ID() AND STATE='ACTIVE'");
      if(rows.length!==1||rows[0].isolation!==isolation||rows[0].mode!==(profile.readOnly?'READ ONLY':'READ WRITE')){
       throw new Error('MySQL active transaction settings differ');
      }
     }catch(error){
      try{
       await lease.query('ROLLBACK');
       if(await actualState()!=='idle')throw new Error('MySQL profile rollback did not establish idle');
      }catch(cleanup){throw combineCleanupFailure(error,cleanup,'MySQL profile verification and rollback failed');}
      verificationFailure={cause:error};
     }
    });
   }catch(error){
    const result=await failure(error,context,'execute',false,token);
    if(!settingsPending&&state==='idle')throw result;
    state='unknown';
    throw withMySQLCleanupSettlement(attachFailureEvidence(result,unusableSqlConnection,true),owner.close('quarantine'));
   }
   if(verificationFailure){
    const result=createError('SQL_POLICY_UNRESOLVED','MySQL transaction settings were unverified',undefined,verificationFailure.cause as Error);
    throw attachFailureContext(result,{backend:'mysql',phase:'execute',outcome:'rolled-back',operationId:context.operationId,transactionId:context.transactionId});
   }
  });},
  commit(context){return serial(async()=>{const token=captureMySQLOperation(owner);preflight(context,'commit',state);try{const lease=await owner.resource();await lease.controlled(context,async()=>{await lease.query('COMMIT');if(await actualState()!=='idle')throw new Error('MySQL COMMIT did not establish idle');},'commit');observeMySQLSettlement(token,'committed');}
   catch(error){throw await failure(error,context,'commit',false,token);}});},
  rollback(context){return serial(async()=>{const token=captureMySQLOperation(owner),cleanup=currentMySQLCleanup(owner,context);if(state==='idle')return;
    if(cleanup.deadlineMs!==undefined&&cleanup.deadlineMs<=Date.now()){
     state='unknown';const closing=owner.close('quarantine');
     const error=createError('QUERY_TIMEOUT','MySQL cleanup allowance is exhausted');error.context={backend:'mysql',phase:'execute',outcome:'unknown',operationId:context.operationId,...(context.transactionId===undefined?{}:{transactionId:context.transactionId})};
     throw withMySQLCleanupSettlement(attachFailureEvidence(error,unusableSqlConnection,true),closing);
    }
    try{const lease=await owner.resource(true);await lease.controlled(cleanup,async()=>{await lease.query('ROLLBACK');if(await actualState()!=='idle')throw new Error('MySQL rollback did not establish idle');});observeMySQLSettlement(token,'rolled-back');}
   catch(error){throw await failure(error,cleanup,'execute',false,token);}});},
  dispose:disposition=>disposition==='quarantine'?owner.close(disposition):serial(()=>owner.close(disposition)),
 };
 return physical;
}
export function attachMySQLSource(owner:MySQLResourceOwner,source:SourceBinding,runtimeId:string):SqlSource {
 const prior=attached.get(owner);
  if(prior){if(prior.runtimeId!==runtimeId||prior.source.physicalSourceId!==source.physicalSourceId||prior.source.namespace!==source.namespace
  ||prior.source.generation!==source.generation||prior.source.codecVersion!==source.codecVersion||prior.source.proof!==source.proof)throw unresolved();return prior.scope;}
 const scope=new SqlSource(source,runtimeId,mysqlPhysical(owner),()=>{throw createError('INVALID_OPERATION','RAW_SCOPE_UNAVAILABLE',{reason:'RAW_SCOPE_UNAVAILABLE'});});
 attached.set(owner,{source:scope.source,runtimeId,scope});return scope;
}
export async function attachCanonicalMySQLSource(owner:MySQLResourceOwner,receipt:CanonicalSourceReceipt,runtimeId:string):Promise<SqlSource> {
 return attachMySQLSource(owner,await consumeCanonicalBinding(owner,receipt),runtimeId);
}
