import { randomUUID } from 'node:crypto';
import { types } from 'node:util';
import { createError } from '../../core/errors';
import { attachFailureContext, combineCleanupFailure } from '../../core/errors/cleanup';
import type { SqlDriverResult } from '../../core/runtime/sql-port';
import type { SqlSource } from '../../core/runtime/sql-source';
import type { PostgreSQLGate, QueryControl } from './driver-protocol';
import { codeOf, property } from './errors';
import { openPlan, type SealedPlan } from './compiler';
import { executePostgreSQLGuard } from './metadata-guard';
import { singleResult, type SessionSnapshot } from './snapshot';
import { PostgreSQLMetadataBudget } from './metadata-budget';
import {consumePostgreSQLReadyReceipt,consumePostgreSQLReadyFailure} from './ready-receipt';

const allowed = new Set(['objects','meta','function-meta','source-read','source-probe']);
function normalize(error: unknown): Error {
    const native = codeOf(error), message = property(error,'message');
    if (error instanceof Error && ['CONNECTION_CLOSED','CONNECTION_FAILED','INVALID_OPERATION','MAPPING_INVALID','MAPPING_STALE','EXTENSION_UNAVAILABLE','SQL_POLICY_UNRESOLVED'].includes(native ?? '')) return error;
    const permission = message === 'PG_METADATA_GUARD_PERMISSION_UNAVAILABLE', version = message === 'PG_METADATA_GUARD_VERSION_MISMATCH';
    const code = permission || version ? 'EXTENSION_UNAVAILABLE' : native === 'MSQ01' ? 'MAPPING_STALE' : native === 'MSQ02' ? 'SQL_POLICY_UNRESOLVED'
        : native === '54000' ? 'RESOURCE_LIMIT' : native === '40001' || native === '40P01' ? 'WRITE_CONFLICT'
        : ['QUERY_TIMEOUT','OPERATION_CANCELLED','RESOURCE_LIMIT'].includes(native ?? '') ? native! : 'DATABASE_ERROR';
    const result = createError(code,'PostgreSQL source authentication failed',permission || version ? {reason:message} : property(error,'details') as Record<string,unknown> | undefined);
    Object.defineProperty(result,'cause',{value:error});
    return result;
}

/** A pre-attachment authentication span, never a second business Unit owner.
 * The reserved gate remains exclusive through the synchronous OS/attach step. */
export class PostgreSQLAuthenticationSpan {
    #busy = false; #publishing = false; #stopped = false;
    #controller: AbortController | undefined; #pending: Promise<SqlSource> | undefined;
    constructor(private readonly gate: PostgreSQLGate, private readonly baseline: SessionSnapshot, private readonly control: QueryControl,
        private readonly available: () => boolean, private readonly invalidate: () => void, private readonly attached: () => SqlSource | undefined,
        private readonly sharedBudget?:PostgreSQLMetadataBudget) {}
    get busy(): boolean { return this.#busy; }
    get publishing(): boolean { return this.#publishing; }
    stop(): Promise<void> {
        this.#stopped = true; this.#controller?.abort();
        // Authentication never awaits stop/close, so this cannot form a cycle.
        return this.#pending?.then(() => {}, () => {}) ?? Promise.resolve();
    }
    run<T>(action: (probe: (plan: SealedPlan) => Promise<SqlDriverResult>) => Promise<T>, publish: (value: T) => SqlSource): Promise<SqlSource> {
        if (this.#busy || this.#stopped || !this.available()) return Promise.reject(createError('INVALID_OPERATION','PostgreSQL authentication resource is unavailable'));
        this.gate.assertHeld();
        if (this.gate.status() !== 'I') return Promise.reject(createError('CONNECTION_FAILED','PostgreSQL authentication requires an idle reserved session',{reason:'NATIVE_SESSION_UNCLEAN'}));
        this.#busy = true;
        const controller = new AbortController(); this.#controller = controller;
        const abort = (): void => controller.abort(); this.control.signal?.addEventListener('abort',abort,{once:true});
        if (this.control.signal?.aborted) controller.abort();
        const control = {...this.control,signal:controller.signal};
        const operationId = randomUUID();
        const budget=this.sharedBudget??new PostgreSQLMetadataBudget();
        const live = (): void => {
            this.gate.assertHeld();
            budget.current();
            if (this.#stopped || !this.available()) throw createError('CONNECTION_CLOSED','PostgreSQL authentication owner is closing');
            if (controller.signal.aborted) throw createError('OPERATION_CANCELLED','PostgreSQL authentication was cancelled');
            if (control.deadlineMs !== undefined && Date.now() >= control.deadlineMs) throw createError('QUERY_TIMEOUT','PostgreSQL authentication deadline expired');
        };
        const pending = (async (): Promise<SqlSource> => {
            let commitAttempted = false, committed = false, rolledBack = false;
            try {
                live();
                const began = singleResult(await this.gate.query('BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY',[],control));
                if (began.command !== 'BEGIN' || consumePostgreSQLReadyReceipt(this.gate.client,'BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY',began) !== 'T' || this.gate.status() !== 'T') throw createError('DATABASE_ERROR','PostgreSQL authentication BEGIN was not confirmed');
                const value = await action(async plan => {
                    live();const checked = openPlan(plan);
                    if (!allowed.has(plan.kind) || !checked.connectionRead || !checked.guard) throw createError('INVALID_OPERATION','PostgreSQL authentication probe is not in its fixed native allowlist');
                    return executePostgreSQLGuard(this.gate,this.baseline,checked.guard,control,budget);
                });
                live();commitAttempted = true;
                const ended = singleResult(await this.gate.query('COMMIT',[],control));
                const ready=consumePostgreSQLReadyReceipt(this.gate.client,'COMMIT',ended);
                if (ended.command !== 'COMMIT' || ready !== 'I') {
                    rolledBack = ended.command === 'ROLLBACK' && ready === 'I';
                    throw createError('DATABASE_ERROR','PostgreSQL authentication COMMIT was not confirmed');
                }
                committed = true;live();this.#publishing = true;
                const source = publish(value);
                if (types.isPromise(source)) {
                    this.invalidate();void Promise.prototype.then.call(source,undefined,()=>{});
                    const error=createError('INVALID_OPERATION','PostgreSQL authentication publication must be synchronous');
                    Object.defineProperty(error,'cause',{value:source});throw error;
                }
                if (!source || source !== this.attached()) { this.invalidate();throw createError('INVALID_OPERATION','PostgreSQL authentication published no source attached to this resource'); }
                return source;
            } catch (primary) {
                const ready=commitAttempted?consumePostgreSQLReadyFailure(this.gate.client,'COMMIT',primary):undefined;
                if(ready?.state==='I'){committed=ready.command==='COMMIT';rolledBack=ready.command==='ROLLBACK'||['40001','40P01'].includes(ready.nativeCode??'');}
                let error = normalize(primary);
                if (this.gate.status() === 'T' || this.gate.status() === 'E') {
                    try {
                        const cleanup = singleResult(await this.gate.query('ROLLBACK',[],{deadlineMs:Date.now()+1500}));
                        rolledBack=cleanup.command==='ROLLBACK'&&consumePostgreSQLReadyReceipt(this.gate.client,'ROLLBACK',cleanup)==='I';
                        if (!rolledBack || this.gate.status() !== 'I') throw createError('DATABASE_ERROR','PostgreSQL authentication cleanup was not confirmed');
                    } catch (cleanup) {const ready=consumePostgreSQLReadyFailure(this.gate.client,'ROLLBACK',cleanup);rolledBack ||= ready?.state==='I'&&ready.command==='ROLLBACK';error = combineCleanupFailure(error,cleanup,'PostgreSQL authentication and cleanup failed'); }
                }
                const idle = this.gate.status() === 'I';
                const rejection = ['CONNECTION_FAILED','MAPPING_INVALID','MAPPING_STALE','EXTENSION_UNAVAILABLE','SQL_POLICY_UNRESOLVED','INVALID_OPERATION'].includes(codeOf(error) ?? '');
                const native = property(primary,'nativeCode') ?? codeOf(primary);
                // An unconfirmed COMMIT is never turned into admission success.
                const unknown = !committed&&!rolledBack&&(!idle||commitAttempted),post=committed||rolledBack&&!idle;
                if (unknown||!idle) this.invalidate();
                if(post){this.#stopped=true;const details=property(error,'details');error=createError(codeOf(error)??'DATABASE_ERROR','PostgreSQL authentication read-only transaction settled without source admission',{
                    ...(details&&typeof details==='object'&&!Array.isArray(details)?details:{}),authenticationTransaction:'read-only',sourceAdmission:'not-admitted'},error);}
                throw attachFailureContext(error,{backend:'postgresql',phase:post?'post':commitAttempted && !committed ? 'commit' : unknown || !rejection ? 'execute' : 'validate',
                    outcome:committed?'committed':unknown?'unknown':post?'rolled-back':rejection?'not-started':rolledBack?'rolled-back':'not-started',operationId,
                    ...(typeof native === 'string' && /^[0-9A-Z]{5}$/.test(native)?{nativeCode:native}:{})});
            } finally {
                this.#publishing = false; this.#busy = false; this.#controller = undefined;
                this.control.signal?.removeEventListener('abort',abort);
                if(!this.sharedBudget)budget.close();
            }
        })();
        this.#pending = pending;return pending;
    }
}
