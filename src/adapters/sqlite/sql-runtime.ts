import { randomUUID } from 'node:crypto';
import { createError } from '../../core/errors';
import { attachFailureContext, combineCleanupFailure, copyFailureContext } from '../../core/errors/cleanup';
import { observeSqlCancellation, scheduleSqlDeadline } from '../../core/runtime/cancellation';
import type { DatabaseErrorContext, MonSQLizeError } from '../../../types/base';
import type { SqlExecutionContext, SqlDriverResult, SqlSourcePort, SqlUnitOfWork } from '../../core/runtime/sql-port';
import { SqlSessionOwner } from '../../core/runtime/sql-session';
import { snapshotSqlBindings } from '../../core/query/sql-bindings';
import { withSQLiteUnit } from './operation';
import { formatSQLiteSqlResult, validateSQLiteSqlColumns, type SQLiteSqlFormatInput, type SQLiteSqlResult } from './sql-result';
import { SQLiteSqlPlanOwner, sharesStaleDependency, type SQLiteSqlPlan } from './sql-plan';
import { captureBindings, layout, lexical, options, script, type CapturedStatement, type Options } from './sql-input';
import type { SQLBindings, SQLOptions, SQLScriptResult, SQLScriptStatement, ManagedStatement, SQLValue } from './sql-api';

type BaseContext = Pick<SqlExecutionContext, 'runtimeId' | 'scopeGeneration' | 'policyFingerprint' | 'projectionFingerprint'> & { readonly readOnly?: boolean };
class IteratorExit extends Error {}
function stamp(error: unknown, context: SqlExecutionContext, phase: DatabaseErrorContext['phase'], outcome: DatabaseErrorContext['outcome']): Error {
    const failure = error instanceof Error ? error : createError('DATABASE_ERROR', 'SQL operation failed');
    const previous = (failure as MonSQLizeError).context;
    return attachFailureContext(failure, { ...previous, backend: 'sqlite', phase, outcome, operationId: context.operationId,
        ...(context.transactionId === undefined ? {} : { transactionId: context.transactionId }) });
}
function format(result: SqlDriverResult, settings: Options): SQLiteSqlResult {
    const rows = result.rows.map(row => row.map(value => {
        if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint' || Buffer.isBuffer(value)) return value;
        throw createError('VALUE_DECODE_FAILED', 'SQLite physical result contains an unexpected value');
    }));
    if (result.lastInsertId !== null && typeof result.lastInsertId !== 'bigint') throw createError('VALUE_DECODE_FAILED', 'SQLite returned an invalid rowid');
    const actual: SQLiteSqlFormatInput = { columns: result.columns.map(column => column.name), rows, changes: result.changes, lastInsertRowid: result.lastInsertId };
    return formatSQLiteSqlResult(actual, settings);
}
interface ScopeControl { readonly context: SqlExecutionContext; readonly controller: AbortController; stop(): void }
type ConsumeResult = (result: SQLiteSqlResult, plan: SQLiteSqlPlan, context: SqlExecutionContext) => Promise<void>;
const preparedRuntimes = new WeakMap<SqlSourcePort, Set<SQLiteManagedSql>>();

/** Internal adapter module. Entry's DbAccessor/Transaction/cache bridges are
 * separate integration obligations; no native or Mongo object is impersonated.
 */
export class SQLiteManagedSql {
    readonly #statements = new Set<SQLiteManagedStatement>(); #closed = false;
    readonly #work = new Set<Promise<unknown>>(); readonly #controls = new Set<AbortController>();
    constructor(readonly source: SqlSourcePort, readonly base: BaseContext, readonly policy: SQLiteSqlPlanOwner,
        readonly sessions: SqlSessionOwner, readonly defaults: SQLOptions = {}, readonly limits = { maxRows: 10000, maxBytes: 16*1024*1024 }, readonly onExecuted?: (context: SqlExecutionContext, plan: SQLiteSqlPlan) => void) {
        const runtimes = preparedRuntimes.get(source) ?? new Set<SQLiteManagedSql>();
        runtimes.add(this);
        preparedRuntimes.set(source, runtimes);
    }
    private track<T>(promise:Promise<T>):Promise<T>{this.#work.add(promise);void promise.then(()=>this.#work.delete(promise),()=>this.#work.delete(promise));return promise;}
    validation(error: unknown): Error {
        if(error instanceof AggregateError||(error as MonSQLizeError)?.context?.outcome==='unknown')return error as Error;
        const previous=(error as MonSQLizeError)?.context;
        return attachFailureContext(error instanceof Error?error:createError('INVALID_ARGUMENT','Invalid SQL input'),{...previous,backend:'sqlite',phase:previous?.phase==='queue'?'queue':'validate',outcome:'not-started',operationId:previous?.operationId??randomUUID()});
    }
    private scope(settings: Options): ScopeControl {
        if (this.#closed) throw createError('CONNECTION_CLOSED', 'SQL runtime is closed');
        if (settings.session && !this.sessions.isActive(settings.session)) throw createError('STATEMENT_STALE', 'SQL session is no longer active');
        const controller = new AbortController();
        const stop = observeSqlCancellation(settings.signal, () => controller.abort(settings.signal?.reason));
        this.#controls.add(controller);let live=true;
        if (settings.signal?.aborted) controller.abort(settings.signal.reason);
        return { controller, stop:()=>{if(live){live=false;stop();this.#controls.delete(controller);}}, context: Object.freeze({ ...this.base, source: this.source.source, leaseId: this.source.leaseId,
            operationId: randomUUID(), policyFingerprint: `${this.base.policyFingerprint}:${this.policy.epoch}`, signal: controller.signal,
            deadlineMs: Date.now()+settings.maxTimeMS }) };
    }
    private async protected<T>(settings: Options, control: ScopeControl, action: (unit: SqlUnitOfWork, context: SqlExecutionContext) => Promise<T>): Promise<T> {
        if (!settings.session) return withSQLiteUnit(this.source, control.context, unit => action(unit, control.context));
        return this.sessions.run(settings.session, control.context, (unit, context) => this.savepoint(unit, context, action), settings.signal);
    }
    private async savepoint<T>(unit:SqlUnitOfWork,context:SqlExecutionContext,action:(unit:SqlUnitOfWork,context:SqlExecutionContext)=>Promise<T>):Promise<T>{
            const savepoint = `"__msq_sql_${randomUUID().replace(/-/g,'')}"`;
            const cleanup = { ...context, signal: undefined, deadlineMs: undefined };
            await unit.execute(context, { text: `SAVEPOINT ${savepoint}`, bindings: [] });
            try {
                const result = await action(unit, context);
                await unit.execute(context, { text: `RELEASE ${savepoint}`, bindings: [] }); return result;
            } catch (error) {
                if (unit.transactionState === 'idle') throw stamp(error, context, 'execute', 'rolled-back');
                try {
                    await unit.execute(cleanup, { text: `ROLLBACK TO ${savepoint}`, bindings: [] });
                    await unit.execute(cleanup, { text: `RELEASE ${savepoint}`, bindings: [] });
                } catch (failure) { throw combineCleanupFailure(error, failure, 'SQL operation and savepoint cleanup failed'); }
                const previous = (error as MonSQLizeError)?.context;
                throw stamp(error, context, previous?.phase ?? 'execute', previous?.outcome === 'not-started' ? 'not-started' : 'rolled-back');
            }
    }
    private async perform(unit: SqlUnitOfWork, context: SqlExecutionContext, item: CapturedStatement, settings: Options, previous?: SQLiteSqlPlan,
        consume?: ConsumeResult): Promise<{ result: SQLiteSqlResult; plan: SQLiteSqlPlan }> {
        let dispatched = false;
        try {
            const plan = await this.policy.compile(unit, context, item.text, settings, previous);
            if (previous) {
                this.policy.compare(previous, plan);
                validateSQLiteSqlColumns(plan.compilation.columns.map(column => column.name), settings.rowMode);
            }
            const bindings = snapshotSqlBindings(item.bindings, layout(plan.lex, plan.compilation.parameters.map(parameter => parameter.name)));
            this.policy.consume(plan, unit, context); dispatched = true;
            const physical = await unit.execute(context, { text: item.text, bindings, limits: this.limits });
            this.onExecuted?.(context, plan);
            const result = format(physical, settings);
            await consume?.(result, plan, context); return { result, plan };
        } catch (error) {
            if (previous && error instanceof Error && (error as MonSQLizeError).code === 'MAPPING_STALE') {
                for (const runtime of preparedRuntimes.get(this.source) ?? []) {
                    for (const statement of runtime.#statements) statement.invalidateDependencies(previous, error);
                }
            }
            const original = (error as MonSQLizeError)?.context;
            throw stamp(error, context, dispatched ? original?.phase ?? 'execute' : 'validate', dispatched ? original?.outcome ?? 'unknown' : 'not-started');
        }
    }
    sql(text: string, bindings?: SQLBindings, input?: SQLOptions): Promise<SQLiteSqlResult>;
    sql(items: readonly SQLScriptStatement[], input?: SQLOptions & { readonly atomic?: boolean }): Promise<SQLScriptResult>;
    sql(first: string | readonly SQLScriptStatement[], second?: SQLBindings | (SQLOptions & { readonly atomic?: boolean }), third?: SQLOptions): Promise<SQLiteSqlResult | SQLScriptResult> {
        try {
            if (typeof first !== 'string') return this.track(this.script(script(first), options(second, this.defaults, true)));
            lexical(first);
            return this.executeCaptured({ text: first, bindings: captureBindings(second) }, options(third, this.defaults)).then(value => value.result);
        } catch (error) { return Promise.reject(this.validation(error)); }
    }
    private async script(items: readonly CapturedStatement[], settings: Options): Promise<SQLScriptResult> {
        const results: SQLiteSqlResult[] = []; let index = 0;
        if (!settings.atomic) {
            const control=this.scope(settings);
            let sessionAdmitted = false;
            let current: SQLiteSqlResult | undefined;
            try {
                if(settings.session)await this.sessions.run(settings.session,control.context,async(unit,context)=>{
                    sessionAdmitted = true;
                    for(;index<items.length;index++)results.push((await this.savepoint(unit,context,(actual,transaction)=>this.perform(actual,transaction,items[index],settings))).result);
                }, settings.signal);
                else for (; index < items.length; index++) {
                    current = undefined;
                    const capture: ConsumeResult = async result => { current = result; };
                    results.push((await this.executeCaptured(items[index], settings, undefined, capture, undefined, control)).result);
                }
            }
            catch (error) {
                const failure = error as MonSQLizeError;
                const original = failure.context;
                const transaction = settings.session;
                const state = sessionAdmitted && transaction ? this.sessions.transactionState(transaction) : undefined;
                const outcome = state === 'unknown' ? 'unknown' : original?.outcome ?? 'not-started';
                const statementCommitted = outcome === 'committed';
                const transactionRolledBack = outcome === 'rolled-back' && state === 'idle';
                if (statementCommitted && current) results.push(current);
                const settled = outcome === 'unknown' || transactionRolledBack
                    || statementCommitted && results.length === items.length;
                const scriptOutcome = settled || results.length === 0 ? outcome : 'partial';
                const context = { ...original, backend: 'sqlite', phase: original?.phase ?? 'execute',
                    outcome: scriptOutcome,
                    statementIndex: index, partialResult: Object.freeze(transactionRolledBack ? [] : [...results]),
                    ...(transaction === undefined ? {} : { transactionId: transaction.id }) } satisfies DatabaseErrorContext;
                // Keep the statement receipt when later statements never ran.
                if (statementCommitted && scriptOutcome === 'partial') throw copyFailureContext(failure, context);
                throw attachFailureContext(failure, context);
            }
            finally{control.stop();}
        } else {
            const control = this.scope(settings);
            let sessionAdmitted = false;
            try {
                await this.protected(settings,control,async (unit,context) => {
                    sessionAdmitted = settings.session !== undefined;
                    await this.policy.atomicPreflight(unit,context,items,settings);
                    for (;index<items.length;index++) results.push((await this.perform(unit,context,items[index],settings)).result);
                });
            } catch (error) {
                const failure = error as MonSQLizeError;
                const original = failure.context;
                const transaction = settings.session;
                const state = sessionAdmitted && transaction ? this.sessions.transactionState(transaction) : undefined;
                const outcome = state === 'unknown' ? 'unknown' : original?.outcome ?? 'rolled-back';
                const failedIndex = original?.statementIndex ?? (index < items.length ? index : undefined);
                throw attachFailureContext(failure, { ...original, backend: 'sqlite', phase: original?.phase ?? 'validate', outcome,
                    ...(failedIndex === undefined ? {} : { statementIndex: failedIndex }),
                    partialResult: Object.freeze(outcome === 'committed' ? [...results] : []),
                    ...(transaction === undefined ? {} : { transactionId: transaction.id }) });
            }
            finally { control.stop(); }
        }
        return { results:Object.freeze(results),outcome:settings.session?'pending':'committed' };
    }
    prepare(text:string,input?:SQLOptions):Promise<ManagedStatement>{return this.track(this.prepareInternal(text,input));}
    private async prepareInternal(text: string, input?: SQLOptions): Promise<ManagedStatement> {
        let control:ScopeControl|undefined;
        try {
            lexical(text);const settings=options(input,this.defaults);control=this.scope(settings);
            const plan = await this.protected(settings,control,(unit,context) => this.policy.compile(unit,context,text,settings,true));
            if(this.#closed)throw createError('CONNECTION_CLOSED','SQL prepare settled after runtime close');
            const statement = new SQLiteManagedStatement(this,text,settings,plan); this.#statements.add(statement); return statement;
        } catch(error){throw this.validation(error);}
        finally { control?.stop(); }
    }
    executeCaptured(item: CapturedStatement, settings: Options, previous?: SQLiteSqlPlan,
        consume?: ConsumeResult, external?: AbortController, shared?:ScopeControl): Promise<{ result: SQLiteSqlResult; plan: SQLiteSqlPlan }> {
        let control: ScopeControl;
        try { control = shared??this.scope(settings); } catch (error) { return Promise.reject(this.validation(error)); }
        const statementSignal = external?.signal;
        const cancelStatement = () => control.controller.abort(statementSignal?.reason);
        // This signal is owned by the statement; no caller can intercept its event.
        statementSignal?.addEventListener('abort', cancelStatement, { once: true });
        if (statementSignal?.aborted) cancelStatement();
        return this.track(this.protected(settings,control,(unit,context) => this.perform(unit,context,item,settings,previous,consume)).finally(() => {
            statementSignal?.removeEventListener('abort', cancelStatement);
            if (!shared) control.stop();
        }));
    }
    forget(statement: SQLiteManagedStatement): void { this.#statements.delete(statement); }
    async close(): Promise<void> {
        this.#closed = true;
        preparedRuntimes.get(this.source)?.delete(this);
        for(const controller of this.#controls)controller.abort();
        const settled = await Promise.allSettled([...this.#statements].map(statement => statement.finalize()));
        await Promise.allSettled([...this.#work]);
        const failures=settled.filter((item):item is PromiseRejectedResult=>item.status==='rejected').map(item=>item.reason);
        if(failures.length) throw new AggregateError(failures,'SQL statements did not close');
    }
}

class SQLiteManagedStatement implements ManagedStatement {
    #closed=false; #busy=false; #active?:Promise<unknown>; #controller?:AbortController; #return?:()=>Promise<void>; #finalizing?:Promise<void>;
    #mappingStale = false;
    readonly #runtime: SQLiteManagedSql; readonly #text: string; readonly #defaults: Options; #plan: SQLiteSqlPlan;
    constructor(runtime:SQLiteManagedSql,text:string,defaults:Options,plan:SQLiteSqlPlan){
        this.#runtime=runtime;this.#text=text;this.#defaults=defaults;this.#plan=plan;
    }
    get closed():boolean{return this.#closed || this.#mappingStale;}
    invalidateDependencies(plan: SQLiteSqlPlan, error: Error): void {
        if (sharesStaleDependency(this.#plan, plan, error)) this.#mappingStale = true;
    }
    #begin(input:SQLOptions|undefined):Options{
        if(this.#closed)throw createError('STATEMENT_CLOSED','SQL statement is finalized');
        if(this.#mappingStale)throw createError('MAPPING_STALE','Prepared SQL dependency was invalidated');
        if(this.#busy)throw createError('STATEMENT_BUSY','SQL statement already has a consumer');
        const value=options(input,this.#defaults);
        if(value.session!==this.#defaults.session)throw createError('TRANSACTION_SCOPE_MISMATCH','Prepared SQL cannot change its session');
        if(value.session&&!this.#runtime.sessions.isActive(value.session))throw createError('STATEMENT_STALE','Prepared SQL session has ended');
        this.#busy=true;this.#controller=new AbortController();return value;
    }
    #settled():void{this.#busy=false;this.#active=undefined;this.#controller=undefined;this.#return=undefined;}
    execute(bindings?:SQLBindings,input?:SQLOptions):Promise<SQLiteSqlResult>{
        try{const settings=this.#begin(input);let captured:ReturnType<typeof captureBindings>;
            try{captured=captureBindings(bindings);}catch(error){this.#settled();throw error;}
            const operation=this.#runtime.executeCaptured({text:this.#text,bindings:captured},settings,this.#plan,undefined,this.#controller)
                .then(value=>{this.#plan=value.plan;return value.result;}).finally(()=>this.#settled());
            this.#active=operation;return operation;
        }catch(error){return Promise.reject(this.#runtime.validation(error));}
    }
    iterate(bindings?:SQLBindings,input?:SQLOptions):AsyncIterable<Record<string,SQLValue>|readonly SQLValue[]>{
        let settings: Options;
        try { settings = this.#begin(input); }
        catch (error) { throw this.#runtime.validation(error); }
        const controller=this.#controller!;let captured:ReturnType<typeof captureBindings>;
        try{captured=captureBindings(bindings);}catch(error){this.#settled();throw this.#runtime.validation(error);}
        let started=false,ended=false,index=0,finish!:(complete:boolean)=>void,ready!:(result:SQLiteSqlResult)=>void,fail!:(error:unknown)=>void;
        let interrupted = false;
        let checkInterruption: (() => void) | undefined;
        let rejectConsumption!: (error: Error) => void;
        let releaseWrite=settings.session&&!this.#plan.compilation.readonly?this.#runtime.sessions.reserveWriteIterator(settings.session):()=>{};
        const readyPromise=new Promise<SQLiteSqlResult>((resolve,reject)=>{ready=resolve;fail=reject;});void readyPromise.catch(()=>{});
        const finishPromise = new Promise<boolean>((resolve, reject) => { finish = resolve; rejectConsumption = reject; });
        const interrupt = (code: 'OPERATION_CANCELLED' | 'QUERY_TIMEOUT', message: string) => {
            if (ended || interrupted) return;
            interrupted = true;
            rejectConsumption(createError(code, message));
        };
        let operation: Promise<unknown> | undefined;
        let closing: Promise<void> | undefined;
        const start=()=>{
            if(started)return;started=true;
            operation=this.#runtime.executeCaptured({text:this.#text,bindings:captured},settings,this.#plan,async(result,plan,context)=>{
                this.#plan=plan;if(plan.compilation.readonly){releaseWrite();releaseWrite=()=>{};}
                // The SQL operation still owns its transaction while rows await consumption.
                const cancel = () => interrupt('OPERATION_CANCELLED', 'SQL iteration cancelled');
                const expire = () => interrupt('QUERY_TIMEOUT', 'SQL iteration deadline expired');
                const stopCancellation = observeSqlCancellation(context.signal, cancel);
                const stopDeadline = scheduleSqlDeadline(context.deadlineMs, expire);
                checkInterruption = () => {
                    if (settings.signal?.aborted || context.signal?.aborted) cancel();
                    if (context.deadlineMs !== undefined && context.deadlineMs <= Date.now()) expire();
                };
                try {
                    checkInterruption();
                    ready(result);
                    if (!await finishPromise) throw new IteratorExit('SQL iteration ended before exhaustion');
                } finally { checkInterruption = undefined; stopCancellation(); stopDeadline(); }
            }, controller).catch(error => { fail(error); throw error; }).finally(() => { releaseWrite(); this.#settled(); });
            this.#active=operation;void operation.catch(()=>{});
        };
        const close = async () => {
            if (closing) return closing;
            if (ended) { await operation; return; }
            checkInterruption?.();
            ended = true;
            if (!started) { releaseWrite(); this.#settled(); return; }

            const intentional = !interrupted && !settings.signal?.aborted;
            finish(false);
            controller.abort();
            closing = operation!.then(() => {}, (error: unknown) => {
                const failure = error as MonSQLizeError;
                if (error instanceof IteratorExit || intentional && failure?.code === 'OPERATION_CANCELLED'
                    && failure.context?.outcome !== 'unknown') return;
                throw error;
            });
            await closing;
        };
        const done = async () => {
            await (closing ?? operation);
            return { done: true as const, value: undefined };
        };
        this.#return=close;
        const iterator:AsyncIterator<Record<string,SQLValue>|readonly SQLValue[]> & AsyncIterable<Record<string,SQLValue>|readonly SQLValue[]>={
            [Symbol.asyncIterator](){return this;},
            next: async () => {
                if (ended) return done();
                if (!started && settings.signal?.aborted) {
                    await close();
                    throw this.#runtime.validation(createError('OPERATION_CANCELLED', 'SQL iteration was already cancelled'));
                }
                start();
                const result = await readyPromise;
                checkInterruption?.();
                if (interrupted) await operation;
                if (ended) return done();
                if (index < result.rows.length) return { done: false, value: result.rows[index++] };
                ended = true;
                finish(true);
                return done();
            },
            return:async()=>{await close();return{done:true,value:undefined};},
            throw:async(error:unknown)=>{await close();throw error;}
        };return iterator;
    }
    finalize():Promise<void>{
        if(this.#finalizing)return this.#finalizing;
        this.#closed=true;
        const close=this.#return,active=this.#active;
        if (!close) this.#controller?.abort();
        this.#finalizing=(async()=>{try{if(close)await close();else await active;}catch(error){
            if(error instanceof AggregateError||(error as MonSQLizeError)?.context?.outcome==='unknown')throw error;
        }finally{this.#runtime.forget(this);}})();return this.#finalizing;
    }
}
