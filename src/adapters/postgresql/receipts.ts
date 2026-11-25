import type { SourceBinding } from '../../core/runtime/ports';
import type { SqlExecution, SqlExecutionContext } from '../../core/runtime/sql-port';
import type { SqlSource } from '../../core/runtime/sql-source';
import { createError } from '../../core/errors';
import { snapshotLimits } from './driver-gate';
import { openPlan, type SealedPlan } from './compiler';
import type { PostgreSQLGuardExecution, PostgreSQLGuardOperation } from '../../types/internal/postgresql-guard';

export type InternalRead = 'one' | 'rows-three' | 'pause' | 'large-rows' | 'backend';
const sql = new Map<InternalRead, string>([
    ['one', 'SELECT 1::pg_catalog.int4 AS value'],
    ['rows-three', 'SELECT x::pg_catalog.text AS value FROM pg_catalog.generate_series(1,3) AS x'],
    ['pause', 'SELECT pg_catalog.pg_sleep(2)'],
    ['large-rows', "SELECT pg_catalog.repeat('中',10000) FROM pg_catalog.generate_series(1,10000)"],
    ['backend', 'SELECT pg_catalog.pg_backend_pid()::pg_catalog.text AS pid'],
]);
interface Receipt {
    readonly scope: object; readonly source: SourceBinding; readonly contextSource: SourceBinding; readonly context: SqlExecutionContext;
    readonly sourceValues: readonly unknown[]; readonly runtimeId: string; readonly leaseId: string; readonly scopeGeneration: number;
    readonly policyFingerprint: string; readonly projectionFingerprint: string; readonly operationId: string; readonly transactionId?: string;
    readonly readOnly?: boolean; readonly signal?: AbortSignal; readonly deadlineMs?: number;
    readonly text: string; readonly bindings: readonly unknown[]; readonly privateBindings: readonly unknown[]; consumed: boolean;
    readonly guard?: PostgreSQLGuardOperation; readonly ddlGuard?: boolean; readonly businessDispatch?: boolean; readonly cleanupControl?:boolean;
}
const receipts = new WeakMap<SqlExecution, Receipt>();
const sourceValues = (source: SourceBinding): readonly unknown[] => [source.physicalSourceId, source.generation, source.namespace, source.proof, source.codecVersion];
function sameSource(left: SourceBinding, expected: readonly unknown[]): boolean { return sourceValues(left).every((value, index) => value === expected[index]); }

/** Internal finite bridge only. There is deliberately no issuer for arbitrary SQL or caller flags. */
export class ExecutionScope {
    readonly #scope = {};
    #source: SqlSource | undefined; #runtimeId: string | undefined; #generation: number | undefined;
    #issuing = true; #live = true;
    constructor(private readonly ownerOpen: () => boolean, private readonly readonlySource = false) {}
    bind(source: SqlSource, runtimeId: string, scopeGeneration: number): void {
        if (this.#source || !this.#live) throw createError('INVALID_OPERATION', 'PostgreSQL execution scope is already bound');
        this.#source = source; this.#runtimeId = runtimeId; this.#generation = scopeGeneration;
    }
    stopIssuing(): void { this.#issuing = false; }
    revoke(): void { this.#issuing = false; this.#live = false; }
    issue(kind: InternalRead | SealedPlan, context: SqlExecutionContext, limits?: SqlExecution['limits']): SqlExecution {
        const source = this.#source; const plan = typeof kind === 'string' ? undefined : openPlan(kind); const text = typeof kind === 'string' ? sql.get(kind) : plan?.text;
        if (!this.#issuing || !this.#live || !this.ownerOpen() || !source) throw createError('CONNECTION_CLOSED', 'PostgreSQL execution scope is closing');
        if (text === undefined || text.length === 0 && !plan?.guard) throw createError('INVALID_OPERATION', 'No finite PostgreSQL internal plan exists for this request', { reason: 'SQL_PROOF_UNAVAILABLE' });
        if ((this.readonlySource || context.readOnly) && plan?.readOnly === false) throw createError('INVALID_OPERATION', 'PostgreSQL template is not allowed on a read only source', { reason: 'READ_ONLY_SOURCE' });
        if (context.source !== source.source || context.runtimeId !== this.#runtimeId || context.leaseId !== source.leaseId || context.scopeGeneration !== this.#generation
            || !sameSource(context.source, sourceValues(source.source))) throw createError('TRANSACTION_SCOPE_MISMATCH', 'PostgreSQL receipt context belongs to another scope');
        const checkedLimits = snapshotLimits(limits); const privateBindings = Object.freeze((plan?.bindings ?? []).map(value => value instanceof Uint8Array ? Buffer.from(value) : value));
        const bindings: readonly unknown[] = Object.freeze(privateBindings.map(value => value instanceof Uint8Array ? Buffer.from(value) : value));
        const statement: SqlExecution = Object.freeze({ text, bindings, ...(checkedLimits === undefined ? {} : { limits: checkedLimits }) });
        receipts.set(statement, { scope: this.#scope, source: source.source, contextSource: context.source, context,
            sourceValues: sourceValues(source.source), runtimeId: context.runtimeId, leaseId: context.leaseId, scopeGeneration: context.scopeGeneration,
            policyFingerprint: context.policyFingerprint, projectionFingerprint: context.projectionFingerprint, operationId: context.operationId,
            transactionId: context.transactionId, readOnly: context.readOnly, signal: context.signal, deadlineMs: context.deadlineMs,
            text, bindings, privateBindings, consumed: false, guard: plan?.guard, ddlGuard: plan?.ddlGuard, businessDispatch: plan?.businessDispatch, cleanupControl:plan?.cleanupControl });
        return statement;
    }
    consume(statement: SqlExecution, context: SqlExecutionContext): PostgreSQLGuardExecution {
        const receipt = receipts.get(statement); const source = this.#source;
        if (!this.#live || !receipt || receipt.consumed || receipt.scope !== this.#scope || !source || receipt.source !== source.source
            || receipt.context !== context || receipt.contextSource !== context.source || !sameSource(context.source, receipt.sourceValues)
            || context.runtimeId !== receipt.runtimeId || context.leaseId !== receipt.leaseId || context.scopeGeneration !== receipt.scopeGeneration
            || context.policyFingerprint !== receipt.policyFingerprint || context.projectionFingerprint !== receipt.projectionFingerprint
            || context.operationId !== receipt.operationId || context.transactionId !== receipt.transactionId || context.readOnly !== receipt.readOnly
            || context.signal !== receipt.signal || context.deadlineMs !== receipt.deadlineMs || statement.text !== receipt.text || statement.bindings !== receipt.bindings
            || statement.bindings.some((value, index) => value instanceof Uint8Array && !Buffer.from(value).equals(receipt.privateBindings[index] as Uint8Array))) {
            throw createError('INVALID_OPERATION', 'PostgreSQL execution has no current private plan receipt', { reason: 'SQL_PROOF_UNAVAILABLE' });
        }
        receipt.consumed = true;
        return { text: receipt.text, bindings: receipt.privateBindings, limits: statement.limits, guard: receipt.guard, ddlGuard: receipt.ddlGuard, businessDispatch: receipt.businessDispatch, cleanupControl:receipt.cleanupControl };
    }
}
