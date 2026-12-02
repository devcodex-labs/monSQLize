import { attachFailureContext, combineCleanupFailure } from '../../core/errors/cleanup';
import { randomUUID } from 'node:crypto';
import { createError } from '../../core/errors';
import type { DatabaseErrorContext, MonSQLizeError } from '../../../types/base';
import type { SqlExecutionContext, SqlSourcePort, SqlUnitOfWork } from '../../core/runtime/sql-port';
import { borrowSqlSessionUnit } from '../../core/runtime/sql-session';
import type { Resource } from './resources';
import { compilePgTemplate } from './compiler';
import { beginPostgreSQLOperationEvidence, hasPostgreSQLBusinessDispatch, isPostgreSQLPreDispatchRejection } from './operation-evidence';
import { beginPostgreSQLMetadataOperation,currentPostgreSQLMetadataBudget } from './metadata-budget';
const controls=new WeakMap<SqlSourcePort,Resource>();
const cleanupContexts=new WeakSet<SqlExecutionContext>();
export function isPostgreSQLCleanupContext(context:SqlExecutionContext):boolean{return cleanupContexts.has(context);}
const journals=new WeakMap<SqlUnitOfWork,Array<()=>void>>();
export function bindPostgreSQLOperationControl(source:SqlSourcePort,resource:Resource):void{if(controls.has(source))throw createError('INVALID_OPERATION','PostgreSQL operation control is already bound');controls.set(source,resource);}
export function onPostgreSQLOperationRollback(unit:SqlUnitOfWork,rollback:()=>void):void{journals.get(unit)?.push(rollback);}
async function inSession<T>(source:SqlSourcePort,unit:SqlUnitOfWork,context:SqlExecutionContext,action:(unit:SqlUnitOfWork)=>Promise<T>):Promise<T>{
    const resource=controls.get(source);if(!resource)throw createError('INVALID_OPERATION','PostgreSQL session operation has no actual resource control');
    const name='__msq_operation_'+randomUUID().replace(/-/g,'');const state=()=>unit.transactionState;
    const execute=(kind:'operation-savepoint'|'operation-release'|'operation-rollback',ctx:SqlExecutionContext)=>unit.execute(ctx,resource.execution(compilePgTemplate(kind,{schema:source.source.namespace,table:name}),ctx));
    await execute('operation-savepoint',context);if(state()!=='active')throw createError('DATABASE_ERROR','PostgreSQL savepoint did not retain the actual transaction');const previous=journals.get(unit);const journal:Array<()=>void>=[];journals.set(unit,journal);
    try{const result=await action(unit);currentPostgreSQLMetadataBudget(resource,context.operationId)?.current();await execute('operation-release',context);if(previous)for(const rollback of journal)previous.push(rollback);return result;}
    catch(error){const cleanup=Object.freeze({...context,signal:undefined,deadlineMs:Date.now()+1500});cleanupContexts.add(cleanup);let confirmed=false;if(state()!=='idle'){try{await execute('operation-rollback',cleanup);if(state()!=='active')throw createError('DATABASE_ERROR','PostgreSQL savepoint rollback has no confirmed active transaction');confirmed=true;for(const rollback of [...journal].reverse())rollback();await execute('operation-release',cleanup);}catch(failure){let combined=combineCleanupFailure(error,failure,'PostgreSQL primitive and session savepoint cleanup failed');try{await unit.rollback(cleanup);}catch(rollback){combined=combineCleanupFailure(combined,rollback,'PostgreSQL full transaction recovery after savepoint uncertainty failed');}throw attachFailureContext(combined,{backend:'postgresql',phase:'execute',outcome:state()==='idle'?'rolled-back':'unknown',operationId:context.operationId,transactionId:context.transactionId});}}if(error instanceof Error){const old=(error as MonSQLizeError).context;throw attachFailureContext(error,{...old,backend:'postgresql',phase:isPostgreSQLPreDispatchRejection(context,error)?'validate':old?.phase==='validate'&&hasPostgreSQLBusinessDispatch(context)?'execute':old?.phase??'execute',outcome:state()==='unknown'?'unknown':isPostgreSQLPreDispatchRejection(context,error)&&(confirmed||state()==='idle')?'not-started':confirmed?'rolled-back':old?.outcome??'unknown',operationId:context.operationId,transactionId:context.transactionId});}throw error;}
    finally{if(previous)journals.set(unit,previous);else journals.delete(unit);}
}
export async function withPostgreSQLUnit<T>(source: SqlSourcePort, context: SqlExecutionContext, action: (unit: SqlUnitOfWork) => Promise<T>): Promise<T> {
    const resource=controls.get(source);if(!resource)throw createError('INVALID_OPERATION','PostgreSQL operation has no actual resource control');
    const end=beginPostgreSQLMetadataOperation(resource,context.operationId);
    try{return await executeUnit(source,context,async unit=>{const result=await action(unit);currentPostgreSQLMetadataBudget(resource,context.operationId)?.current();return result;});}
    finally{end();}
}
async function executeUnit<T>(source:SqlSourcePort,context:SqlExecutionContext,action:(unit:SqlUnitOfWork)=>Promise<T>):Promise<T>{
    const borrowed = borrowSqlSessionUnit(source,context);
    if (borrowed) { const end=beginPostgreSQLOperationEvidence(context,borrowed);try{return await inSession(source,borrowed,context,action);}finally{end();} }
    const unit = await source.acquire(context);const end=beginPostgreSQLOperationEvidence(context,unit);
    try{return await standalone(unit,context,action);}finally{end();}
}
async function standalone<T>(unit:SqlUnitOfWork,context:SqlExecutionContext,action:(unit:SqlUnitOfWork)=>Promise<T>):Promise<T>{
    let began = false; let committed = false; let committing = false; let result!: T; let failure: { error: unknown } | undefined;
    try { await unit.begin(context); began = true; result = await action(unit); committing = true; await unit.commit(context); committed = true; }
    catch (error) { failure = { error }; }
    const original = failure?.error instanceof Error ? Object.getOwnPropertyDescriptor(failure.error, 'context')?.value as DatabaseErrorContext | undefined : undefined;
    committed ||= committing && original?.outcome === 'committed' && unit.transactionState === 'idle';
    try { await unit.release(); } catch (cleanup) { failure = { error: failure ? combineCleanupFailure(failure.error, cleanup, 'PostgreSQL operation and cleanup failed') : cleanup }; }
    if (failure) {
        if (failure.error instanceof Error) {
            const rejected = isPostgreSQLPreDispatchRejection(context,failure.error);
            const outcome = committed ? 'committed' : unit.transactionState === 'idle' ? rejected ? 'not-started' : began ? 'rolled-back' : 'not-started' : 'unknown';
            throw attachFailureContext(failure.error as MonSQLizeError, { ...original, backend: 'postgresql', phase: committed ? 'post' : rejected ? 'validate' : original?.phase === 'validate' && hasPostgreSQLBusinessDispatch(context) ? 'execute' : original?.phase ?? 'execute', outcome, operationId: context.operationId,
                ...(context.transactionId === undefined ? {} : { transactionId: context.transactionId }) });
        }
        throw failure.error;
    }
    return result;
}
