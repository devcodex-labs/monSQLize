import {AsyncLocalStorage} from 'node:async_hooks';
import {createError} from '../../core/errors';
import {attachFailureContext,combineCleanupFailure,copyFailureContext} from '../../core/errors/cleanup';
import type {DatabaseErrorContext} from '../../../types/base';
import type {SqlExecutionContext, SqlSourcePort, SqlUnitOfWork} from '../../core/runtime/sql-port';
import {assertSqlUnit,bindSqlUnitCleanupContext} from '../../core/runtime/sql-source';
import type {MySQLResourceOwner} from './owner';
import type {MySQLOperationFrame, MySQLOperationToken} from '../../types/internal/mysql-operation';
import {mysqlCleanupContext} from './operation-context';

interface Root { dispatch: number; cleanup?: SqlExecutionContext; live: boolean; }
interface State {
    readonly frame: MySQLOperationFrame; readonly parent?: State; readonly root: Root;
    readonly entry: number; children: Promise<unknown>; live: boolean; accepting: boolean;
    businessDispatched?: boolean;
}
interface Settlement { terminal?: 'committed' | 'rolled-back'; failure?: unknown; }
const current = new AsyncLocalStorage<State>();
const states = new WeakMap<MySQLOperationFrame, State>();
const active = new WeakMap<SqlUnitOfWork, Set<State>>();
const tails = new WeakMap<SqlUnitOfWork, Promise<unknown>>();
const settlements = new WeakMap<SqlUnitOfWork, Settlement>();
const tokens = new WeakMap<MySQLOperationToken, {readonly state: State; readonly settlement: Settlement}>();
const rejected = new WeakMap<Error, {readonly state: State; readonly context: SqlExecutionContext; readonly dispatch: number}>();
const reports = new WeakMap<Error, MySQLOperationFrame>();
const deadlocks = new WeakMap<Error, string>();

export function attestMySQLDeadlock(error: Error, transactionId: string | undefined): void {
    if (transactionId !== undefined) deadlocks.set(error, transactionId);
}

export function isRetryableMySQLDeadlock(error: unknown, transactionId: string): boolean {
    return deadlocks.get(error as Error) === transactionId;
}
function stateFor(frame: MySQLOperationFrame): State {
    const state = states.get(frame);
    if (!state?.live) throw createError('INVALID_OPERATION', 'MySQL operation frame is not authentic and live');
    return state;
}
export function assertMySQLOperationEntry(owner: MySQLResourceOwner): void {
    const state = current.getStore();
    if (state?.frame.owner === owner && (!state.live || !state.accepting)) throw createError('INVALID_OPERATION', 'MySQL operation is no longer accepting child work');
}
export function currentMySQLUnit(owner: MySQLResourceOwner, source: SqlSourcePort, context: SqlExecutionContext): SqlUnitOfWork | undefined {
    assertMySQLOperationEntry(owner);
    const state = current.getStore();
    if (!state || state.frame.owner !== owner || state.frame.source !== source) return undefined;
    const expected = state.frame.context;
    if (context.source !== expected.source || context.runtimeId !== expected.runtimeId || context.leaseId !== expected.leaseId
        || context.scopeGeneration !== expected.scopeGeneration || context.transactionId !== expected.transactionId
        || expected.readOnly === true && context.readOnly !== true) throw createError('TRANSACTION_SCOPE_MISMATCH', 'MySQL nested operation belongs to another active scope');
    return state.frame.unit;
}
export function mergeMySQLRollback(frame: MySQLOperationFrame): void {
    const state = stateFor(frame);
    if (state.parent) state.parent.frame.journal.push(...frame.journal.splice(0));
}
export function registerMySQLRollback(unit: SqlUnitOfWork, rollback: () => void): void {
    const state = current.getStore();
    if (!state?.live || !state.accepting || state.frame.unit !== unit) throw createError('INVALID_OPERATION', 'MySQL local rollback has no active operation frame');
    state.frame.journal.push(rollback);
}
export function contextualizeMySQLFailure(frame: MySQLOperationFrame, error: Error, context: DatabaseErrorContext): Error {
    const state = stateFor(frame), previous = reports.get(error);
    const result = previous && previous !== frame ? copyFailureContext(error, context) : attachFailureContext(error, context);
    attestMySQLDeadlock(result, deadlocks.get(error));
    const proof = rejected.get(error);
    if (proof?.state.root === state.root && state.root.live) rejected.set(result, proof);
    reports.set(result, frame); return result;
}
export function combineMySQLOperationFailure(frame: MySQLOperationFrame, primary: unknown, cleanup: unknown, message: string): AggregateError {
    const state = stateFor(frame), combined = combineCleanupFailure(primary, cleanup, message);
    const proof = primary instanceof Error ? rejected.get(primary) : undefined;
    if (proof?.state.root === state.root && state.root.live) rejected.set(combined, proof);
    return combined;
}

/** Siblings queue on their actual parent; real nested work owns its own child
 * queue, so an operation can await descendants without waiting on itself. */
export function runMySQLOperation<T>(owner: MySQLResourceOwner, source: SqlSourcePort, unit: SqlUnitOfWork, context: SqlExecutionContext,
    action: (frame: MySQLOperationFrame) => Promise<T>): Promise<T> {
    try { assertSqlUnit(source, unit); } catch (error) { return Promise.reject(error); }
    const candidate = current.getStore();
    if (candidate?.frame.owner === owner && (!candidate.live || !candidate.accepting)) return Promise.reject(createError('INVALID_OPERATION', 'MySQL operation is no longer accepting child work'));
    const parent = candidate?.live && candidate.frame.unit === unit && candidate.frame.owner === owner ? candidate : undefined;
    const before = parent?.children ?? tails.get(unit) ?? Promise.resolve();
    const pending = before.then(async () => {
        if (parent && !parent.live) throw createError('INVALID_OPERATION', 'MySQL parent operation has already settled');
        const root = parent?.root ?? {dispatch: 0, live: true};
        const frame: MySQLOperationFrame = Object.freeze({owner, source, unit, context, journal: []});
        const state: State = {frame, parent, root, entry: root.dispatch, children: Promise.resolve(), live: true, accepting: true};
        states.set(frame, state);
        let group = active.get(unit); if (!group) { group = new Set(); active.set(unit, group); } group.add(state);
        if (!settlements.has(unit)) settlements.set(unit, {});
        let unbindCleanup: (() => void) | undefined;
        try {
            if (!parent) unbindCleanup = bindSqlUnitCleanupContext(source, unit, () => root.cleanup ??= mysqlCleanupContext(context));
            return await current.run(state, () => action(frame));
        }
        finally {
            state.accepting = false; await state.children; state.live = false; group.delete(state);
            if (!group.size) active.delete(unit); if (!parent) root.live = false;
            unbindCleanup?.();
        }
    });
    const observed = pending.then(() => {}, () => {});
    if (parent) parent.children = observed; else tails.set(unit, observed);
    return pending;
}
export async function waitMySQLOperationChildren(frame: MySQLOperationFrame): Promise<void> {
    const state = stateFor(frame); state.accepting = false; await state.children;
}

/** Capture before dispatch. Later native callbacks never look up a replacement
 * unit by owner name, connection string, generation number, or current frame. */
export function captureMySQLOperation(owner: MySQLResourceOwner): MySQLOperationToken | undefined {
    const state = current.getStore();
    if (!state?.live || state.frame.owner !== owner) return undefined;
    const settlement = settlements.get(state.frame.unit)!;
    const token: MySQLOperationToken = Object.freeze({kind: 'mysql-operation-dispatch'});
    tokens.set(token, {state, settlement}); return token;
}
export function observeMySQLSettlement(token: MySQLOperationToken | undefined, terminal: 'committed' | 'rolled-back', failure?: unknown): void {
    const record = token && tokens.get(token);
    if (!record || !record.state.live || settlements.get(record.state.frame.unit) !== record.settlement) return;
    if (!record.settlement.terminal) record.settlement.terminal = terminal;
    if (failure !== undefined && record.settlement.failure === undefined) record.settlement.failure = failure;
}
export function mySQLSettlement(frame: MySQLOperationFrame): Readonly<Settlement> {
    const state = stateFor(frame); return Object.freeze({...settlements.get(state.frame.unit)});
}
export function rememberMySQLRecoveryFailure(frame: MySQLOperationFrame, failure: unknown): void {
    const state = stateFor(frame), record = settlements.get(state.frame.unit); if (record) record.failure = failure;
}
export function cleanupMySQLOperation(frame: MySQLOperationFrame): SqlExecutionContext {
    const state = stateFor(frame); return state.root.cleanup ??= mysqlCleanupContext(state.frame.context);
}
export function currentMySQLCleanup(owner: MySQLResourceOwner, context: SqlExecutionContext): SqlExecutionContext {
    const state = current.getStore();
    return state?.live && state.frame.owner === owner ? cleanupMySQLOperation(state.frame) : mysqlCleanupContext(context);
}

/** Called at the actual business command start, after its queue checks. */
export function captureMySQLBusinessDispatch(owner: MySQLResourceOwner): () => void {
    const state = current.getStore();
    return () => {
        if (state?.live && state.root.live && state.frame.owner === owner) {
            state.root.dispatch++;
            state.businessDispatched = true;
        }
    };
}
export function hasMySQLBusinessDispatch(context: SqlExecutionContext): boolean {
    const state = current.getStore();
    return !!state?.live && state.frame.context === context && state.businessDispatched === true;
}
export function stampMySQLPreDispatch(context: SqlExecutionContext, error: Error): Error {
    const state = current.getStore();
    if (state?.live) rejected.set(error, {state, context, dispatch: state.root.dispatch});
    return error;
}
export function isMySQLPreDispatchRejection(frame: MySQLOperationFrame, error: unknown): boolean {
    const state = stateFor(frame), proof = error instanceof Error ? rejected.get(error) : undefined;
    if (!state.root.live || !proof || proof.state.root !== state.root
        || proof.context !== proof.state.frame.context || proof.dispatch !== state.root.dispatch || state.entry !== state.root.dispatch) return false;
    for (let ancestor: State | undefined = proof.state; ancestor; ancestor = ancestor.parent) if (ancestor === state) return true;
    return false;
}

/** Run local restoration only at an operation boundary, never in a driver
 * callback. A complete transaction rollback affects every enclosing frame. */
export function drainMySQLRollback(frame: MySQLOperationFrame): unknown[] {
    const currentState = stateFor(frame), unit = currentState.frame.unit, failures: unknown[] = [];
    if (settlements.get(unit)?.terminal !== 'rolled-back') return failures;
    for (const state of [...(active.get(unit) ?? [])].reverse()) {
        state.accepting = false; failures.push(...restoreMySQLJournal(state.frame.journal));
    }
    return failures;
}

export function restoreMySQLJournal(journal: Array<() => void>): unknown[] {
    const failures: unknown[] = [];
    while (journal.length) {
        const rollback = journal.pop()!;
        try {
            const result: unknown = rollback();
            if (result !== null && (typeof result === 'object' || typeof result === 'function') && typeof (result as {then?: unknown}).then === 'function') {
                void Promise.resolve(result).catch(() => {});
                throw createError('INVALID_OPERATION', 'MySQL local restoration must complete synchronously');
            }
        } catch (error) { failures.push(error); }
    }
    return failures;
}
