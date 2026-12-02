import { createError } from '../errors';
import { attachFailureContext, combineCleanupFailure } from '../errors/cleanup';
import { scheduleSqlDeadline } from './cancellation';
import type { MonSQLizeError } from '../../../types/base';
import type { CacheInvalidationIntent, TransactionInfo, TransactionStats } from '../../../types/transaction';
import type { SqlExecutionContext, SqlSourcePort } from './sql-port';
import { SqlSessionOwner, type SqlSessionHandle } from './sql-session';
import type { SqlPublicTransaction } from './sql-public-transaction';

export type SqlPublicBackend='sqlite'|'postgresql'|'mysql';
export interface SqlPublicTransactionSettings {
    readonly timeout:number;readonly enableRetry:boolean;readonly maxRetries:number;readonly retryDelay:number;readonly retryBackoff:number;
}
export interface SqlPublicTransactionsHooks<Options,Tx extends SqlPublicTransactionFacade> {
    readonly backend:SqlPublicBackend;
    normalize(input?:Options):{readonly options:Options;readonly settings:SqlPublicTransactionSettings};
    resolve(options:Options):{readonly source:SqlSourcePort;readonly context:SqlExecutionContext};
    createTransaction(source:SqlSourcePort,context:SqlExecutionContext,timeout:number,settled:(transaction:Tx)=>void):Tx;
    /** Classification alone cannot bypass confirmed whole-transaction rollback. */
    readonly isRetryable?:(error:unknown,transactionId:string)=>boolean;
    readonly assertAdmission?:()=>void;
    readonly maxStatsSamples?:number;
}

// This holds only admission callbacks, never another source/lease authority.
// An already-issued pending public handle must not bypass manager.stopAdmission.
const startAdmissions=new WeakMap<SqlPublicTransactionFacade,()=>void>();
const settling = 'SQL transaction is settling';

/** Backend-neutral thin public facade. Actual source/lease/lifecycle authority
 * remains the same injected SqlSessionOwner; this module opens no connection.
 * Adapter option validation and private BEGIN receipts remain adapter-owned.
 */
export class SqlPublicTransactionFacade implements SqlPublicTransaction {
    readonly session: SqlSessionHandle;
    readonly id: string;
    readonly pendingInvalidations = new Set<string>();
    readonly #owner: SqlSessionOwner;
    readonly #timeout: number;
    readonly #settled: (transaction: SqlPublicTransactionFacade) => void;
    #startedAt?: number; #finishedAt?: number; #cancelDeadline?: () => void;
    #start?: Promise<void>; #commit?: Promise<void>; #abort?: Promise<void>; #end?: Promise<void>;
    #writes = 0; #outcome: 'pending'|'active'|'committed'|'aborted'|'unknown' = 'pending';
    #timeoutError?: Error;
    constructor(readonly backend: SqlPublicBackend, owner: SqlSessionOwner, source: SqlSourcePort, context: SqlExecutionContext,
        timeout: number, settled: (transaction: SqlPublicTransactionFacade) => void) {
        this.#owner = owner; this.#timeout = timeout; this.#settled = settled;
        this.session = owner.create(source, context); this.id = this.session.id;
        // Stable public bindings must not expose or replace the private lifecycle authority.
        for (const key of ['id', 'session', 'backend', 'pendingInvalidations']) {
            Object.defineProperty(this, key, { writable: false, configurable: false });
        }
    }
    get state(): 'pending'|'active'|'committed'|'aborted' {
        if (this.#outcome === 'committed' || this.#outcome === 'aborted') return this.#outcome;
        return this.#startedAt === undefined ? 'pending' : 'active';
    }
    get outcome(): 'pending'|'active'|'committed'|'aborted'|'unknown' { return this.#outcome; }
    get expired(): boolean { return this.#timeoutError !== undefined; }
    #stopTimer(): void { this.#cancelDeadline?.(); this.#cancelDeadline = undefined; }
    #finish(): void { this.#stopTimer(); this.#finishedAt ??= Date.now(); this.#settled(this); }
    start(): Promise<void> {
        if (this.#start && this.#outcome === 'pending' && !this.#abort && !this.#end) return this.#start;
        if (this.#start || this.#outcome !== 'pending' || this.#abort || this.#end) {
            return Promise.reject(createError('INVALID_OPERATION',`${this.backend} transaction cannot start in its current state`));
        }
        try { startAdmissions.get(this)?.(); } catch(error) { return Promise.reject(error); }
        this.#startedAt = Date.now();
        const deadlineMs = this.#timeout ? this.#startedAt + this.#timeout : undefined;
        this.#start = this.#owner.start(this.session, { deadlineMs }).then(() => {
            this.#outcome = 'active';
            this.#cancelDeadline = scheduleSqlDeadline(deadlineMs, () => {
                this.#timeoutError = createError('QUERY_TIMEOUT','Transaction work deadline expired');
                void this.abort().catch(() => {});
            }, true);
        }, error => { this.#outcome = this.#owner.transactionState(this.session) === 'idle' ? 'aborted' : 'unknown'; this.#finish(); throw error; });
        return this.#start;
    }
    commit(): Promise<void> {
        if (this.#commit) return this.#commit;
        if(this.#timeout&&this.#startedAt!==undefined&&Date.now()>=this.#startedAt+this.#timeout&&!this.#timeoutError)this.#timeoutError=createError('QUERY_TIMEOUT','Transaction work deadline expired');
        if(this.#timeoutError){const error=this.#timeoutError;return this.abort().then(()=>{throw error;});}
        if (this.#abort || this.#end) return Promise.reject(createError('INVALID_OPERATION', settling));
        if (this.#outcome !== 'active') return Promise.reject(createError('INVALID_OPERATION',`${this.backend} transaction is not active`));
        // The core refuses a live write iterator without closing admission.
        // Preserve the work timer on that recoverable refusal.
        const operation = this.#owner.commit(this.session);
        if (this.session.state === 'active') return operation;
        this.#stopTimer();
        this.#commit = operation.then(() => { this.#outcome = 'committed'; this.#finish(); }, error => {
            const outcome = (error as MonSQLizeError)?.context?.outcome;
            this.#outcome = outcome === 'committed' ? 'committed' : outcome === 'unknown' || error instanceof AggregateError ? 'unknown'
                : this.#owner.transactionState(this.session) === 'idle' ? 'aborted' : 'unknown';
            this.#finish();
            if(this.#outcome==='unknown'){
                const failure=createError('COMMIT_OUTCOME_UNKNOWN',`${this.backend} commit outcome is unknown`,undefined,error);
                throw attachFailureContext(failure,{...(error as MonSQLizeError)?.context,backend:this.backend,phase:'commit',outcome:'unknown',transactionId:this.id});
            }
            if(this.#outcome==='aborted')throw attachFailureContext(error as Error,{...(error as MonSQLizeError)?.context,backend:this.backend,phase:'commit',outcome:'rolled-back',transactionId:this.id});
            throw error;
        }); return this.#commit;
    }
    abort(): Promise<void> {
        if (this.#abort) return this.#abort;
        if (this.#outcome === 'aborted') return Promise.resolve();
        if (this.#commit || this.#end) return Promise.reject(createError('INVALID_OPERATION', settling));
        this.#stopTimer();
        this.#abort = this.#owner.abort(this.session).then(() => {
            if (this.#outcome !== 'committed' && this.#outcome !== 'unknown') this.#outcome = 'aborted'; this.#finish();
        }, error => { this.#outcome = 'unknown'; this.#finish(); throw error; }); return this.#abort;
    }
    end(): Promise<void> {
        if (this.#end) return this.#end;
        this.#stopTimer();
        this.#end = this.#owner.end(this.session).then(() => {
            if (this.#outcome === 'pending' || this.#outcome === 'active') this.#outcome = 'aborted'; this.#finish();
        }, error => {
            if (this.#outcome === 'pending' || this.#outcome === 'active') {
                this.#outcome = this.#owner.transactionState(this.session) === 'idle' ? 'aborted' : 'unknown';
            }
            this.#finish();
            throw error;
        }); return this.#end;
    }
    assertAcceptingWrites(): void {
        if (this.#commit || this.#end) throw createError('INVALID_OPERATION', settling);
        if(this.#timeout&&this.#startedAt!==undefined&&Date.now()>=this.#startedAt+this.#timeout&&!this.#timeoutError){this.#timeoutError=createError('QUERY_TIMEOUT','Transaction work deadline expired');void this.abort().catch(()=>{});}
        if (this.#timeoutError) throw this.#timeoutError;
        if (!this.#owner.isActive(this.session)) throw createError('INVALID_OPERATION',`${this.backend} transaction has stopped accepting operations`);
    }
    async recordInvalidation(pattern: string): Promise<void> { await this.recordCacheInvalidation({ type:'pattern', value:pattern }); }
    async recordCacheInvalidation(intent: CacheInvalidationIntent): Promise<void> {
        if (!intent || !['pattern','key'].includes(intent.type) || typeof intent.value !== 'string') throw createError('INVALID_ARGUMENT','Invalid cache invalidation intent');
        if (!intent.value) return;
        throw createError('SQL_POLICY_UNRESOLVED',`Public ${this.backend} cache invalidation bridge needs the actual root cache owner`);
    }
    recordWriteOperation(): void { this.#writes++; }
    hasWriteOperation(): boolean { return this.#writes > 0; }
    getDuration(): number { return this.#startedAt === undefined ? 0 : (this.#finishedAt ?? Date.now()) - this.#startedAt; }
    getInfo(): TransactionInfo { return { id:this.id, status:this.state === 'active' ? 'started' : this.state, duration:this.getDuration(), sessionId:this.session.id }; }
    getStats(): { id:string; state:SqlPublicTransactionFacade['state']; duration:number; hasWriteOperation:boolean; operationCount:number; lockedKeysCount:number } {
        return { id:this.id, state:this.state, duration:this.getDuration(), hasWriteOperation:this.hasWriteOperation(), operationCount:this.#writes, lockedKeysCount:0 };
    }
}


export class SqlPublicTransactions<Options, Tx extends SqlPublicTransactionFacade> {
    readonly #sessions = new WeakMap<object, Tx>();
    readonly #transactions = new Map<string, Tx>();
    #total = 0; #success = 0; #failed = 0; #read = 0; #write = 0; readonly #samples: number[] = []; readonly #counted = new WeakSet<object>();
    #stopping=false; readonly #work=new Set<Promise<unknown>>();
    readonly #owner: SqlSessionOwner;
    readonly #hooks: SqlPublicTransactionsHooks<Options,Tx>;
    constructor(owner: SqlSessionOwner, hooks: SqlPublicTransactionsHooks<Options,Tx>) { this.#owner = owner; this.#hooks = hooks; }
    get backend():SqlPublicBackend{return this.#hooks.backend;}
    private admission():void{
        if(this.#stopping)throw createError('CONNECTION_CLOSED',`${this.backend} public transaction admission is closed`);
        this.#hooks.assertAdmission?.();
    }
    stopAdmission():void{this.#stopping=true;}
    /** Caller stops admission first; business failures remain on their original promises. */
    async whenSettled():Promise<void>{await Promise.allSettled([...this.#work]);}
    async startSession(input?:Options): Promise<Tx> {
        this.admission();
        const { options, settings } = this.#hooks.normalize(input);
        return this.createSession(options, settings.timeout);
    }
    private createSession(options: Options, timeout: number): Tx {
        this.admission();
        const { source, context } = this.#hooks.resolve(options);
        this.admission();
        const transaction=this.#hooks.createTransaction(source,context,timeout,tx=>this.finished(tx));
        startAdmissions.set(transaction,()=>this.admission());
        this.#sessions.set(transaction.session,transaction);this.#transactions.set(transaction.id,transaction);this.#total++;return transaction;
    }
    private finished(transaction: Tx): void {
        if (this.#counted.has(transaction)) return;
        if (transaction.outcome === 'pending' || transaction.outcome === 'active') return;
        this.#counted.add(transaction); this.#transactions.delete(transaction.id);
        if (transaction.outcome === 'committed') this.#success++; else this.#failed++;
        if (transaction.hasWriteOperation()) this.#write++; else this.#read++;
        this.#samples.push(transaction.getDuration());const max=this.#hooks.maxStatsSamples??1000;if(this.#samples.length>max)this.#samples.shift();
    }
    transaction(session: unknown): Tx {
        const transaction = session && typeof session === 'object' ? this.#sessions.get(session) : undefined;
        if (!transaction) throw createError('TRANSACTION_SCOPE_MISMATCH',`Session belongs to another runtime or is not a managed ${this.backend} session`);
        transaction.assertAcceptingWrites(); return transaction;
    }
    executed(context: SqlExecutionContext, write: boolean): void {
        if (!write || context.transactionId === undefined) return;
        this.#transactions.get(context.transactionId)?.recordWriteOperation();
    }
    withTransaction<T>(callback:(transaction:Tx)=>Promise<T>,input?:Options):Promise<T>{
        try{
            this.admission();const work=this.runTransaction(callback,input);this.#work.add(work);
            void work.then(()=>this.#work.delete(work),()=>this.#work.delete(work));return work;
        }catch(error){return Promise.reject(error);}
    }
    private async runTransaction<T>(callback:(transaction:Tx)=>Promise<T>,input?:Options):Promise<T>{
        if (typeof callback !== 'function') throw createError('INVALID_ARGUMENT','Transaction callback must be a function');
        const { options, settings } = this.#hooks.normalize(input);
        for(let attempt=0;;attempt++) {
            const transaction=this.createSession(options,settings.timeout);let failure:unknown;let retry=false;let result:T|undefined;let completed=false;
            try { await transaction.start();result=await callback(transaction);await transaction.commit();completed=true; }
            catch(error) {
                failure=error;
                if(transaction.outcome==='pending'||transaction.outcome==='active') {
                    try {await transaction.abort();}catch(cleanup){failure=combineCleanupFailure(error,cleanup,`${this.backend} callback and abort failed`);}
                }
                retry=settings.enableRetry&&attempt<settings.maxRetries&&(this.#hooks.isRetryable?.(error,transaction.id)??((error as MonSQLizeError)?.code==='WRITE_CONFLICT'))
                    &&transaction.outcome==='aborted'&&this.#owner.transactionState(transaction.session)==='idle';
            }
            finally {
                try {await transaction.end();}catch(cleanup){failure=failure?combineCleanupFailure(failure,cleanup,`${this.backend} transaction and end failed`):cleanup;retry=false;}
            }
            if(completed&&failure===undefined)return result as T;
            if(!retry)throw failure;
            await new Promise<void>(resolve=>setTimeout(resolve,Math.min(2147483647,settings.retryDelay*Math.pow(settings.retryBackoff,attempt))));
        }
    }
    getStats(): TransactionStats {
        const samples=[...this.#samples].sort((a,b)=>a-b),settled=this.#success+this.#failed;
        const percentile=(p:number)=>samples.length?samples[Math.max(0,Math.ceil(samples.length*p)-1)]:0;
        return {totalTransactions:this.#total,successfulTransactions:this.#success,failedTransactions:this.#failed,readOnlyTransactions:this.#read,writeTransactions:this.#write,
            activeTransactions:this.#transactions.size,averageDuration:samples.length?samples.reduce((a,b)=>a+b,0)/samples.length:0,p95Duration:percentile(.95),p99Duration:percentile(.99),
            successRate:`${settled?(this.#success/settled*100).toFixed(2):'0.00'}%`,readOnlyRatio:`${settled?(this.#read/settled*100).toFixed(2):'0.00'}%`,sampleCount:samples.length};
    }
    async endAll():Promise<void>{
        const outcomes=await Promise.allSettled([...this.#transactions.values()].map(transaction=>transaction.end()));
        const failures=outcomes.filter((item):item is PromiseRejectedResult=>item.status==='rejected').map(item=>item.reason);
        if(failures.length)throw new AggregateError(failures,`${this.backend} public transactions did not end`);
    }
    closeBeforeSources(closeSources: () => Promise<void>): Promise<void> {
        this.stopAdmission();
        return this.#owner.closeBeforeSources(async () => {
            const [settled, closed] = await Promise.allSettled([this.endAll(), closeSources()]);
            if (settled.status === 'rejected' && closed.status === 'rejected') {
                throw combineCleanupFailure(settled.reason, closed.reason, `${this.backend} session and source cleanup failed`);
            }
            if (settled.status === 'rejected') throw settled.reason;
            if (closed.status === 'rejected') throw closed.reason;
        });
    }
}
