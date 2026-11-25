import { observeSqlCancellation } from '../../core/runtime/cancellation';
import { types } from 'node:util';
import { reserveCore } from './gate-core';
import { codeOf, failure, property } from './errors';
import {forwardPostgreSQLReadyFailure,forwardPostgreSQLReadyResult} from './ready-receipt';
import type { BudgetEvidence, NativeConnection, PgDriver, PgResult, PostgreSQLGate, QueryControl, QueryOutput, ResultLimits } from './driver-protocol';

const commandTags = new WeakMap<PgResult, string>();
/** Read only: only the actual pinned Query's CommandComplete path issues tags. */
export function postgreSQLCommandTag(result: PgResult): string | undefined { return commandTags.get(result); }

export function snapshotLimits(input: unknown): ResultLimits | undefined {
    if (input === undefined) return undefined;
    if (!input || typeof input !== 'object' || Array.isArray(input) || types.isProxy(input)
        || ![null, Object.prototype].includes(Object.getPrototypeOf(input))) throw failure('INVALID_RESULT_BUDGET', 'INVALID_ARGUMENT');
    const checked: { maxRows?: number; maxBytes?: number } = {};
    for (const key of Reflect.ownKeys(input)) {
        if (key !== 'maxRows' && key !== 'maxBytes') throw failure('INVALID_RESULT_BUDGET', 'INVALID_ARGUMENT');
        const descriptor = Object.getOwnPropertyDescriptor(input, key);
        if (!descriptor || !('value' in descriptor)) throw failure('INVALID_RESULT_BUDGET', 'INVALID_ARGUMENT');
        const value: unknown = descriptor.value;
        if (value === undefined) continue;
        if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw failure('INVALID_RESULT_BUDGET', 'INVALID_ARGUMENT');
        checked[key] = value;
    }
    return Object.freeze(checked);
}
interface BudgetState {
    readonly limits?: ResultLimits; readonly stop: AbortController;
    retainedRows: number; retainedBytes: number; dataRowsSeen: number; discardedDataRows: number; largestParsedRowBytes: number;
    failure?: { readonly code: string; readonly reason: string }; lastCommand: string | null; nativeErrorCode: string | null; settlementEvidence?: string;
}

export function reserveClient(driver: PgDriver, client: unknown): PostgreSQLGate {
    // Synchronous Query-construction metadata only, never an authorization flag across an await.
    let constructing: BudgetState | undefined; let lastEvidence: BudgetEvidence | undefined;
    class RetainedBudgetQuery extends driver.Query {
        readonly budget: BudgetState | undefined;
        constructor(config: ConstructorParameters<PgDriver['Query']>[0], callback: ConstructorParameters<PgDriver['Query']>[1]) {
            super(config, callback); this.budget = constructing;
            if (!this.budget) return;
            this.on('row', (row: unknown[], result: PgResult) => {
                const state = this.budget;
                if (!state) return;
                try {
                    let bytes = 0;
                    for (const cell of row) {
                        if (cell === null) bytes++;
                        else if (typeof cell === 'string') bytes += Buffer.byteLength(cell);
                        else if (Buffer.isBuffer(cell)) bytes += cell.byteLength;
                        else throw new Error('Unexpected physical cell');
                    }
                    state.largestParsedRowBytes = Math.max(state.largestParsedRowBytes, bytes);
                    const rows = state.limits?.maxRows !== undefined && state.retainedRows >= state.limits.maxRows;
                    const size = state.limits?.maxBytes !== undefined && bytes > state.limits.maxBytes - state.retainedBytes;
                    if (rows || size) { state.failure = { code: 'RESOURCE_LIMIT', reason: rows ? 'MAX_ROWS' : 'MAX_BYTES' }; state.stop.abort(); return; }
                    state.retainedRows++; state.retainedBytes += bytes; result.rows.push(row);
                } catch { state.failure ??= { code: 'VALUE_DECODE_FAILED', reason: 'UNEXPECTED_PHYSICAL_ROW' }; state.stop.abort(); }
            });
        }
        handleRowDescription(message: unknown): void { super.handleRowDescription(message); if (this.budget) this._accumulateRows = false; }
        handleDataRow(message: unknown): void {
            if (this.budget) { this.budget.dataRowsSeen++; if (this.budget.failure) { this.budget.discardedDataRows++; return; } }
            super.handleDataRow(message);
        }
        handleCommandComplete(message: unknown, connection: NativeConnection): void {
            super.handleCommandComplete(message, connection);
            const text: unknown = message && typeof message === 'object' ? Object.getOwnPropertyDescriptor(message, 'text')?.value : undefined;
            if (typeof text === 'string') commandTags.set(this._result, text);
            if (this.budget) this.budget.lastCommand = this._result.command;
        }
        handleError(error: unknown, connection: NativeConnection): void { if (this.budget) this.budget.nativeErrorCode = codeOf(error) ?? null; super.handleError(error, connection); }
    }
    const gate = reserveCore({ ...driver, Query: RetainedBudgetQuery }, client);
    return Object.freeze({ ...gate, budgetEvidence: () => lastEvidence,
        async query(text: string, bindings: readonly unknown[] = [], control: QueryControl = {}): Promise<QueryOutput> {
            const limits = snapshotLimits(control.limits);
            const state: BudgetState = { limits, stop: new AbortController(), retainedRows: 0, retainedBytes: 0, dataRowsSeen: 0,
                discardedDataRows: 0, largestParsedRowBytes: 0, lastCommand: null, nativeErrorCode: null };
            const stopObserving = control.signal ? observeSqlCancellation(control.signal, () => state.stop.abort()) : undefined;
            if (control.signal?.aborted) state.stop.abort();
            const budgetFailure = (): Error => {
                const error = failure(state.failure?.reason ?? 'INVALID_RESULT_BUDGET', state.failure?.code ?? 'RESOURCE_LIMIT');
                error.details = Object.freeze({ reason: state.failure?.reason, retainedRows: state.retainedRows, retainedBytes: state.retainedBytes,
                    settlement: gate.status() ?? 'UNPROVEN', settlementEvidence: state.settlementEvidence, lastCommand: state.lastCommand, nativeErrorCode: state.nativeErrorCode });
                return error;
            };
            try {
                let pending: Promise<QueryOutput>; constructing = state;
                try { pending = gate.query(text, bindings, { ...control, signal: state.stop.signal }); } finally { constructing = undefined; }
                const output = await pending; state.settlementEvidence = 'READY_RESPONSE'; if (state.failure) {const error=budgetFailure();forwardPostgreSQLReadyResult(gate.client,text,output,error);throw error;} return output;
            } catch (error) {
                const details = property(error, 'details');
                const evidence = property(details, 'evidence');
                state.settlementEvidence ??= typeof evidence === 'string' ? evidence : 'DRIVER_ERROR';
                if (state.failure) {const wrapped=budgetFailure();forwardPostgreSQLReadyFailure(gate.client,text,error,wrapped);throw wrapped;} throw error;
            } finally {
                stopObserving?.();
                lastEvidence = Object.freeze({ limits, retainedRows: state.retainedRows, retainedBytes: state.retainedBytes,
                    dataRowsSeen: state.dataRowsSeen, discardedDataRows: state.discardedDataRows, largestParsedRowBytes: state.largestParsedRowBytes,
                    exceeded: state.failure?.reason ?? null, automaticQueryAccumulation: false, actualTransactionStatus: gate.status(),
                    lastCommand: state.lastCommand, nativeErrorCode: state.nativeErrorCode, settlementEvidence: state.settlementEvidence });
            }
        },
    });
}
