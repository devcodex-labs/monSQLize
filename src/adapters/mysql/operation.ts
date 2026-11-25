import {randomUUID} from 'node:crypto';
import {createError} from '../../core/errors';
import {attachFailureEvidence} from '../../core/errors/cleanup';
import type {DatabaseErrorContext} from '../../../types/base';
import type {SqlExecutionContext, SqlSourcePort, SqlUnitOfWork} from '../../core/runtime/sql-port';
import {borrowSqlSessionUnit} from '../../core/runtime/sql-session';
import {beforeSqlUnitReturn,executeSqlUnit,invalidateSqlUnit} from '../../core/runtime/sql-source';
import {unusableSqlConnection} from '../../core/runtime/sql-port';
import {assertMySQLSource, metadataExecution} from './physical';
import {assertMySQLOperationEntry,captureMySQLOperation,cleanupMySQLOperation,combineMySQLOperationFailure,contextualizeMySQLFailure,currentMySQLUnit,drainMySQLRollback,isMySQLPreDispatchRejection,
    mergeMySQLRollback,mySQLSettlement,observeMySQLSettlement,registerMySQLRollback,rememberMySQLRecoveryFailure,restoreMySQLJournal,runMySQLOperation,waitMySQLOperationChildren} from './operation-evidence';
import type {MySQLOperationFrame} from '../../types/internal/mysql-operation';
import type {MySQLResourceOwner} from './owner';
import {mySQLCleanupSettlement} from './cleanup-settlement';

export function onMySQLOperationRollback(unit: SqlUnitOfWork, rollback: () => void): void { registerMySQLRollback(unit,rollback); }
function original(error: unknown): DatabaseErrorContext | undefined {
    return error instanceof Error ? Object.getOwnPropertyDescriptor(error, 'context')?.value as DatabaseErrorContext | undefined : undefined;
}
function restore(journal: Array<() => void>): void {
    const failures = restoreMySQLJournal(journal);
    if (failures.length) throw new AggregateError(failures, 'MySQL local rollback restoration failed');
}
function annotate(frame: MySQLOperationFrame, error: unknown, rolledBack: boolean, notStarted = false, committing = false, ownTransaction = false): unknown {
    if (!(error instanceof Error)) return error;
    const prior = original(error), fact = mySQLSettlement(frame), context = frame.context;
    const rejected = isMySQLPreDispatchRejection(frame,error), state = frame.unit.transactionState;
    const result = contextualizeMySQLFailure(frame,error,{...prior,backend:'mysql',
        phase:fact.terminal==='committed'?'post':rejected||notStarted?'validate':committing?'commit':'execute',
        outcome:fact.terminal==='committed'?'committed':state==='unknown'?'unknown':ownTransaction&&rejected&&fact.terminal==='rolled-back'?'not-started':fact.terminal??(rejected&&rolledBack||notStarted?'not-started':rolledBack?'rolled-back':'unknown'),
        operationId:context.operationId,...(context.transactionId===undefined?{}:{transactionId:context.transactionId})});
    return state==='unknown'?attachFailureEvidence(result,unusableSqlConnection,true):result;
}
function terminalFailure(frame: MySQLOperationFrame): unknown {
    const fact = mySQLSettlement(frame);
    return fact.failure??createError('INVALID_OPERATION','MySQL transaction ended before its enclosing operation completed');
}
function drain(frame: MySQLOperationFrame, primary: unknown): unknown {
    const failures=drainMySQLRollback(frame);
    return failures.length?quarantine(frame,combineMySQLOperationFailure(frame,primary,new AggregateError(failures,'MySQL enclosing local restoration failed'),'MySQL transaction rollback and local restoration failed')):primary;
}
function quarantine(frame: MySQLOperationFrame, primary: unknown): Error {
    invalidateSqlUnit(frame.source,frame.unit);
    return attachFailureEvidence(combineMySQLOperationFailure(frame,primary,mySQLCleanupSettlement(frame.owner.close('quarantine')),
        'MySQL operation failed; resource cleanup settlement is observable'),unusableSqlConnection,true);
}
async function inSession<T>(frame: MySQLOperationFrame, action: (unit: SqlUnitOfWork) => Promise<T>): Promise<T> {
    const {owner,source,unit,context}=frame;
    const name = 'msq_operation_' + randomUUID().replaceAll('-', '');
    const execute = (text: string, control: SqlExecutionContext) => executeSqlUnit(source, unit, control,
        metadataExecution(owner, control, async lease => { await lease.query(text); }));
    let opened=false;
    try {
        if(mySQLSettlement(frame).terminal||unit.transactionState!=='active')throw terminalFailure(frame);
        await execute('SAVEPOINT ' + name, context);opened=true;
        const result = await action(unit);await waitMySQLOperationChildren(frame);
        if(mySQLSettlement(frame).terminal||unit.transactionState!=='active')throw terminalFailure(frame);
        await execute('RELEASE SAVEPOINT ' + name, context);mergeMySQLRollback(frame);return result;
    } catch (primary) {
        await waitMySQLOperationChildren(frame);
        let failure = primary, rolledBack = false, recoveryFailed = false, restorationFailed = false;
        const state = () => unit.transactionState;
        if(mySQLSettlement(frame).terminal){
            failure=drain(frame,failure);const reported=annotate(frame,failure,false);rememberMySQLRecoveryFailure(frame,reported);throw reported;
        }
        if(!opened&&state()==='active'&&(isMySQLPreDispatchRejection(frame,primary)||original(primary)===undefined))throw annotate(frame,primary,false,true);
        const cleanup=cleanupMySQLOperation(frame);
        if (state() === 'active') {
            try {
                await execute('ROLLBACK TO SAVEPOINT ' + name, cleanup);
                if (state() !== 'active') throw createError('DATABASE_ERROR', 'MySQL savepoint rollback has no confirmed active transaction');
                rolledBack = true;
                try { restore(frame.journal); } catch (error) { restorationFailed = true; throw error; }
                await execute('RELEASE SAVEPOINT ' + name, cleanup);
            } catch (recovery) {
                failure = combineMySQLOperationFailure(frame,failure, recovery, 'MySQL operation and savepoint recovery failed');
                rememberMySQLRecoveryFailure(frame,failure);
                try { await unit.rollback(cleanup); }
                catch (rollback) { recoveryFailed=true;failure = combineMySQLOperationFailure(frame,failure, rollback, 'MySQL full rollback after savepoint uncertainty failed'); }
            }
        }
        if(mySQLSettlement(frame).terminal==='rolled-back')failure=drain(frame,failure);
        if(restorationFailed||recoveryFailed||mySQLSettlement(frame).terminal!=='rolled-back'&&(!rolledBack||state()!=='active'))failure=quarantine(frame,failure);
        const reported=annotate(frame,failure,rolledBack);
        if(mySQLSettlement(frame).terminal||state()==='unknown')rememberMySQLRecoveryFailure(frame,reported);throw reported;
    }
}

/** Use the authenticated session unit when present. A transaction id string
 * never authorizes reacquiring or replacing the session's real connection. */
export async function withMySQLUnit<T>(owner: MySQLResourceOwner, source: SqlSourcePort, context: SqlExecutionContext, action: (unit: SqlUnitOfWork) => Promise<T>): Promise<T> {
    assertMySQLSource(owner, source);assertMySQLOperationEntry(owner);
    const borrowed = borrowSqlSessionUnit(source, context)??currentMySQLUnit(owner,source,context);
    if (borrowed) return runMySQLOperation(owner,source,borrowed,context,frame=>inSession(frame,action));
    const unit = await source.acquire(context);let entered=false;
    try{return await runMySQLOperation(owner,source,unit,context,async frame=>{entered=true;return standalone(frame,action);});}
    finally{if(!entered)await unit.release();}
}
async function standalone<T>(frame:MySQLOperationFrame,action:(unit:SqlUnitOfWork)=>Promise<T>):Promise<T>{
    const {unit,context}=frame;
    let began = false, committing = false, committed = false, result!: T, failure: {error: unknown} | undefined;
    const returnToken=captureMySQLOperation(frame.owner);
    beforeSqlUnitReturn(frame.source,unit,evidence=>{
        if(evidence.rollback==='confirmed')observeMySQLSettlement(returnToken,'rolled-back');
        if(mySQLSettlement(frame).terminal==='rolled-back'){
            failure={error:drain(frame,failure?.error??terminalFailure(frame))};
        }else if(!committed&&(began||unit.transactionState==='unknown')){
            failure={error:quarantine(frame,failure?.error??terminalFailure(frame))};
        }
    });
    try { await unit.begin(context); began = true; result = await action(unit);await waitMySQLOperationChildren(frame);if(mySQLSettlement(frame).terminal||unit.transactionState!=='active')throw terminalFailure(frame);committing = true; await unit.commit(context); committed = true; }
    catch (error) { failure = {error:failure&&failure.error!==error?combineMySQLOperationFailure(frame,failure.error,error,'MySQL operation failed after transaction release'):error}; }
    await waitMySQLOperationChildren(frame);
    committed ||= mySQLSettlement(frame).terminal==='committed';
    try { await unit.release(); }
    catch (cleanup) { failure = {error: failure ? combineMySQLOperationFailure(frame,failure.error, cleanup, 'MySQL operation and cleanup failed') : cleanup}; }
    if(failure){
        const rejectedBeforeBegin=!began&&(isMySQLPreDispatchRejection(frame,failure.error)||original(failure.error)===undefined);
        const reported=annotate(frame,failure.error,false,rejectedBeforeBegin,committing,true);
        if(mySQLSettlement(frame).terminal||unit.transactionState==='unknown')rememberMySQLRecoveryFailure(frame,reported);throw reported;
    }
    return result;
}
