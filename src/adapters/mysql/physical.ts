import type {SourceBinding} from '../../core/runtime/ports';
import {SqlSource} from '../../core/runtime/sql-source';
import {settledSqlTransaction,unusableSqlConnection,type SqlExecution,type SqlExecutionContext,type SqlDriverResult,type SqlPhysicalOperations} from '../../core/runtime/sql-port';
import {createError} from '../../core/errors';
import {snapshotSqlBindings,type SqlBindingValue,type SqlBindingLayout} from '../../core/query/sql-bindings';
import {MySQLResourceOwner} from './owner';
import {templateData,type CompiledTemplate} from './compiler';
import {consumeCanonicalBinding,type CanonicalSourceReceipt} from './catalog';

interface Receipt {readonly owner:MySQLResourceOwner;readonly scope:SqlSource;readonly context:Readonly<SqlExecutionContext>;readonly bindings:readonly SqlBindingValue[];readonly layout:SqlBindingLayout;readonly text:string;readonly readonly:boolean;}
const receipts=new WeakMap<SqlExecution,Receipt>();
const attached=new WeakMap<MySQLResourceOwner,{source:SourceBinding;runtimeId:string;scope:SqlSource}>();
const literalLayout:SqlBindingLayout=Object.freeze({backend:'mysql',style:'positional',slots:Object.freeze([{name:null,used:true}])});

/** Unproved inputs never dispatch; the complete producer remains same-batch work. */
function unresolved(context?:SqlExecutionContext):Error {
 const error=createError('SQL_POLICY_UNRESOLVED','MySQL SQL resource proof is unavailable',{reason:'GENERAL_SQL_RESOURCE_PROOF'});
 error.context={backend:'mysql',phase:'validate',outcome:'not-started',...(context?.operationId===undefined?{}:{operationId:context.operationId}),...(context?.transactionId===undefined?{}:{transactionId:context.transactionId})};
 return error;
}
/** A finite internal compiler, not a new public SQL plan interface. */
export function literalExecution(owner:MySQLResourceOwner,context:SqlExecutionContext,value:unknown):SqlExecution {
 const binding=attached.get(owner);if(!binding)throw unresolved(context);binding.scope.assertScope(context);
 const privateBindings=snapshotSqlBindings([value],literalLayout);
 const publicBindings=snapshotSqlBindings(privateBindings,literalLayout);
 const statement=Object.freeze({text:'SELECT ? AS value',bindings:publicBindings});
 receipts.set(statement,{owner,scope:binding.scope,context:Object.freeze({...context}),bindings:privateBindings,layout:literalLayout,text:statement.text,readonly:true});return statement;
}
/** Sealed producer for registered document/catalog programs, never arbitrary SQL. */
export function templateExecution(owner:MySQLResourceOwner,context:SqlExecutionContext,template:CompiledTemplate):SqlExecution {
 const binding=attached.get(owner);if(!binding)throw unresolved(context);binding.scope.assertScope(context);
 const compiled=templateData(template);
 const privateBindings=snapshotSqlBindings(compiled.values,compiled.layout);
 const statement=Object.freeze({text:compiled.text,bindings:snapshotSqlBindings(privateBindings,compiled.layout)});
 receipts.set(statement,{owner,scope:binding.scope,context:Object.freeze({...context}),bindings:privateBindings,layout:compiled.layout,text:compiled.text,readonly:compiled.readonly});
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
 throw failure;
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
 async function failure(error:unknown,context:SqlExecutionContext,phase:'execute'|'commit',beforeDispatch=false){
  const native=error as {code?:string;errno?:number};
  const code=native?.code==='ER_LOCK_DEADLOCK'||native?.code==='ER_LOCK_WAIT_TIMEOUT'?'WRITE_CONFLICT':native?.code==='ER_DUP_ENTRY'?'DUPLICATE_KEY':'DATABASE_ERROR';
  const cause=error instanceof Error?error:Object.defineProperty(new Error('MySQL driver threw a non-Error'),'cause',{value:error,configurable:true,writable:true});
  const wrapped=createError(code,'MySQL physical operation failed',undefined,cause);
  wrapped.context={backend:'mysql',phase,outcome:beforeDispatch?'not-started':'unknown',operationId:context.operationId,
   ...(context.transactionId===undefined?{}:{transactionId:context.transactionId}),...(native?.errno===undefined?{}:{nativeCode:native.errno})};
  try{const actual=await actualState();Object.defineProperty(wrapped,settledSqlTransaction,{value:actual});}
  catch{state='unknown';Object.defineProperty(wrapped,unusableSqlConnection,{value:true});}
  return wrapped;
 }
 const physical:SqlPhysicalOperations={
  execute(context,statement){return serial(async()=>{
   preflight(context,'execute',state);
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
   // Full budgets and interruptible arbitrary inputs remain current-batch work.
   if(statement.limits!==undefined||context.signal!==undefined||context.deadlineMs!==undefined)throw unresolved(context);
   try{
    const [rows,fields]=await (await owner.resource()).execute(statement.text,proof.bindings,proof.layout);
    let resultRows:readonly(readonly unknown[])[],columns:SqlDriverResult['columns'],changes=0n;
    if(Array.isArray(fields)){
     if(!Array.isArray(rows))throw new Error('Actual MySQL result set is malformed');
     columns=fields.map(field=>({name:field.name,nativeType:field.columnType}));
     resultRows=rows.map(row=>fields.map(field=>Object.getOwnPropertyDescriptor(row,field.name)?.value));
    }else{
     const affected=rows?.affectedRows;
     if(typeof affected==='number'&&Number.isSafeInteger(affected)&&affected>=0)changes=BigInt(affected);
     else if(typeof affected==='string'&&/^\d+$/.test(affected))changes=BigInt(affected);
     else throw new Error('Actual MySQL affected row count is unavailable');
     columns=[];resultRows=[];
    }
    await actualState();
    return {columns,rows:resultRows,changes,lastInsertId:null,transactionState:state} satisfies SqlDriverResult;
   }catch(error){throw await failure(error,context,'execute');}
  });},
  begin(context){return serial(async()=>{preflight(context,'execute',state);try{await (await owner.resource()).query(context.readOnly?'START TRANSACTION READ ONLY':'START TRANSACTION');if(await actualState()!=='active')throw new Error('MySQL BEGIN did not establish a transaction');}
   catch(error){throw await failure(error,context,'execute');}});},
  commit(context){return serial(async()=>{preflight(context,'commit',state);try{await (await owner.resource()).query('COMMIT');if(await actualState()!=='idle')throw new Error('MySQL COMMIT did not establish idle');}
   catch(error){throw await failure(error,context,'commit');}});},
  rollback(context){return serial(async()=>{try{if(state==='idle')return;await (await owner.resource(true)).query('ROLLBACK');if(await actualState()!=='idle')throw new Error('MySQL rollback did not establish idle');}
   catch(error){throw await failure(error,context,'execute');}});},
  dispose:disposition=>serial(()=>owner.close(disposition)),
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
