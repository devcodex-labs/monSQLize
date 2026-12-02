import { types } from 'node:util';
import { observeSqlCancellation, scheduleSqlDeadline } from '../../core/runtime/cancellation';
import { sendCancel, type CancelDelivery } from './cancel';
import { codeOf, failure } from './errors';
import type { NativeClient, NativeConnection, NativeQuery, PgDriver, PostgreSQLGate, QueryControl, QueryOutput, TransactionStatus } from './driver-protocol';
import {issuePostgreSQLReadyReceipt,issuePostgreSQLReadyFailure} from './ready-receipt';

const locks = new WeakMap<object, boolean>();
type GateCore = Omit<PostgreSQLGate, 'budgetEvidence'>;
function ownData(object: object, key: string): unknown {
    const descriptor = Object.getOwnPropertyDescriptor(object, key);
    if (!descriptor || !('value' in descriptor)) throw failure('DRIVER_STATE_NOT_DATA');
    return descriptor.value as unknown;
}

export function reserveCore(driver: PgDriver, input: unknown): GateCore {
    if (!input || typeof input !== 'object' || types.isProxy(input) || Object.getPrototypeOf(input) !== driver.Client.prototype) throw failure('UNAUTHENTICATED_NATIVE_CLIENT');
    if (locks.has(input)) throw failure('NATIVE_LEASE_BUSY');
    const client = input as NativeClient;
    const rawConnection = ownData(client, 'connection'); const rawQueue = ownData(client, '_queryQueue'); const rawSent = ownData(client, '_sentQueryQueue');
    if (!rawConnection || typeof rawConnection !== 'object' || types.isProxy(rawConnection) || Object.getPrototypeOf(rawConnection) !== driver.Connection.prototype
        || !Array.isArray(rawQueue) || types.isProxy(rawQueue) || !Array.isArray(rawSent) || types.isProxy(rawSent)
        || Object.getPrototypeOf(rawQueue) !== Array.prototype || Object.getOwnPropertyDescriptor(rawQueue, 'push')
        || client.query !== driver.Client.prototype.query || client.end !== driver.Client.prototype.end
        || client.getTransactionStatus !== driver.Client.prototype.getTransactionStatus) throw failure('DRIVER_SHAPE_CHANGED');
    const connection = rawConnection as NativeConnection; const queue = rawQueue as NativeQuery[]; const sent = rawSent as NativeQuery[];
    // Private driver fields are read only after actual pinned constructor authentication.
    const parameters = ownData(client, 'connectionParameters');
    if (parameters !== client.connectionParameters) throw failure('DRIVER_SHAPE_CHANGED');
    if (client.connectionParameters.query_timeout) throw failure('DRIVER_EARLY_TIMEOUT_UNSUPPORTED');
    if (client.connectionParameters.options) throw failure('STARTUP_OPTIONS_HISTORY_UNPROVEN');
    const originals: [object, string, PropertyDescriptor | undefined][] = [];
    const allowed = new WeakSet<object>();
    const originalQuery = driver.Client.prototype.query; const originalEnd = driver.Client.prototype.end;
    let endPermit = false; let ending = client._ending; let released = false; let failed = false;
    const denied = (): never => { throw failure('NATIVE_LEASE_BUSY', 'INVALID_OPERATION'); };
    const replace = (object: object, key: string, descriptor: PropertyDescriptor): void => {
        const original = Object.getOwnPropertyDescriptor(object, key);
        if (original && !original.configurable) throw failure('NATIVE_GATE_NOT_INSTALLABLE');
        originals.push([object, key, original]); Object.defineProperty(object, key, { configurable: true, ...descriptor });
    };
    const restore = (): void => {
        if (released) return;
        released = true;
        for (const [object, key, descriptor] of originals.reverse()) {
            if (descriptor) Object.defineProperty(object, key, object === client && key === '_ending' && 'value' in descriptor ? { ...descriptor, value: ending } : descriptor); else Reflect.deleteProperty(object, key);
        }
        locks.delete(client);
    };
    try {
        locks.set(client, true);
        replace(queue, 'push', { value: (...queries: NativeQuery[]): number => {
            if (queries.some(query => !allowed.has(query))) denied();
            return Array.prototype.push.apply(queue, queries) as number;
        }, writable: false });
        replace(client, '_queryQueue', { value: queue, writable: false, enumerable: true });
        for (const name of ['query', 'end', 'connect', '_connect', 'cancel', 'setTypeParser']) replace(client, name, { value: denied, writable: false });
        replace(client, '_ending', { enumerable: true, get: () => ending, set: (value: boolean) => { if (!endPermit) denied(); ending = value; } });
        replace(connection, 'end', { value: (...args: unknown[]): unknown => { if (!endPermit) denied(); return driver.Connection.prototype.end.apply(connection, args); }, writable: false });
        replace(connection, 'connect', { value: denied, writable: false });
        if (client._types) replace(client._types, 'setTypeParser', { value: denied, writable: false });
        if (ownData(client, '_connected') !== true || ownData(client, '_connecting') || ownData(client, '_ended') || ending
            || ownData(client, '_queryable') !== true || ownData(client, 'pipeline') !== false || ownData(client, '_activeQuery') != null
            || queue.length || sent.length || driver.Client.prototype.getTransactionStatus.call(client) !== 'I') throw failure('NATIVE_NOT_CONNECTED_IDLE');
    } catch (error) { restore(); throw error; }
    const pristine = !Object.prototype.hasOwnProperty.call(client, 'hasExecuted');
    const status = (): TransactionStatus => {
        // pg may retain the last ReadyForQuery state after a fatal backend or
        // socket close. A cached T/E is not a live settlement observation.
        if (failed || !client._queryable || client._ended || ending || connection.stream.destroyed) {failed=true;return null;}
        const state = driver.Client.prototype.getTransactionStatus.call(client);
        return state === 'I' || state === 'T' || state === 'E' ? state : null;
    };
    const assertHeld = (): void => {
        if (released || !locks.has(client) || client._queryQueue !== queue || client.connection !== connection || client._ending || failed) throw failure('NATIVE_GATE_LOST');
        if (!client._queryable || client._ended || connection.stream.destroyed) { failed = true; throw failure('NATIVE_GATE_LOST'); }
    };
    const query = async (text: string, bindings: readonly unknown[] = [], control: QueryControl = {}): Promise<QueryOutput> => {
        assertHeld();
        if (control.signal?.aborted || Date.now() >= Math.min(control.deadlineMs ?? Infinity, control.commitDeadlineMs ?? Infinity)) {
            const error = failure('QUERY_NOT_DISPATCHED', control.signal?.aborted ? 'OPERATION_CANCELLED' : 'QUERY_TIMEOUT'); error.beforeDispatch = true; throw error;
        }
        if (client._activeQuery || queue.length || sent.length) throw failure('NATIVE_INTERNAL_CONCURRENCY');
        const values = bindings.map(value => {
            if (value === null || typeof value === 'string' || typeof value === 'bigint' || typeof value === 'boolean') return value;
            if (typeof value === 'number' && Number.isFinite(value)) return value;
            if (Buffer.isBuffer(value) || value instanceof Uint8Array) return Buffer.from(value);
            throw failure('BINDING_REQUIRES_CODEC', 'VALUE_ENCODE_FAILED');
        });
        return new Promise<QueryOutput>((resolve, reject) => {
            let outcome: QueryOutput | undefined; let callbackError: unknown; let active: NativeQuery | undefined;
            let settled = false; let readySeen = false; let stopReason: string | undefined;
            let wireState:TransactionStatus|undefined;
            let cancellation: Promise<CancelDelivery> | undefined;
            let stopDeadline: (() => void) | undefined; let settlementTimer: ReturnType<typeof setTimeout> | undefined;
            let stopObserving: (() => void) | undefined;
            const cleanup = (): void => {
                stopDeadline?.(); clearTimeout(settlementTimer); stopObserving?.();
                connection.removeListener('readyForQuery', ready); connection.removeListener('end', ended); client.removeListener('error', errored);
                if (active) allowed.delete(active);
            };
            const settle = (error: unknown, output?: QueryOutput): void => {
                if (settled) return;
                if(error&&readySeen&&wireState!==undefined)issuePostgreSQLReadyFailure(client,text,error,wireState,outcome&&!Array.isArray(outcome)?outcome.command:null,codeOf(callbackError));
                settled = true; cleanup();
                if (error) reject(error); else if (output) resolve(output); else reject(failure('RESULT_WITHOUT_SETTLEMENT'));
            };
            const stop = (code: string): void => {
                if (settled || readySeen || stopReason) return;
                stopReason = code;
                cancellation = sendCancel(client, () => !readySeen && !settled && client._activeQuery === active, control.cancelTimeoutMS ?? 500);
                settlementTimer = setTimeout(() => { if (!settled) { failed = true; settle(failure('CANCEL_SETTLEMENT_UNPROVEN', code)); } }, control.settlementGraceMS ?? 1500);
            };
            const abort = (): void => stop('OPERATION_CANCELLED');
            const ready = (): void => {
                readySeen = true;
                const observed=driver.Client.prototype.getTransactionStatus.call(client);wireState=observed==='I'||observed==='T'||observed==='E'?observed:null;
                void (async () => {
                    const delivery = cancellation ? await cancellation : undefined;
                    if (delivery?.sent && codeOf(callbackError) !== '57014') { failed = true; settle(failure('LATE_CANCEL_REQUIRES_ISOLATION', stopReason)); return; }
                    if (callbackError) {
                        if (stopReason && codeOf(callbackError) === '57014') { const error = failure('SERVER_CONFIRMED_QUERY_CANCELLED', stopReason); error.nativeCode = '57014'; settle(error); }
                        else settle(callbackError);
                    } else if (!outcome) { failed = true; settle(failure('RESULT_WITHOUT_SETTLEMENT')); } else {
                        issuePostgreSQLReadyReceipt(client,text,outcome,wireState??null);
                        settle(undefined, outcome);
                    }
                })().catch(() => { failed = true; settle(failure('CANCEL_SETTLEMENT_UNPROVEN', stopReason)); });
            };
            const ended = (): void => { failed = true; settle(failure('CONNECTION_ENDED')); };
            const errored = (): void => { failed = true; settle(failure('CONNECTION_ERROR')); };
            active = new driver.Query({ text, values, rowMode: 'array', types: { getTypeParser: () => value => value } },
                (error, result) => { callbackError = error; outcome = result; });
            allowed.add(active); connection.on('readyForQuery', ready); connection.on('end', ended); client.on('error', errored);
            if (control.commitDeadlineMs !== undefined && Date.now() >= control.commitDeadlineMs) {
                const error = failure('QUERY_NOT_DISPATCHED', 'QUERY_TIMEOUT'); error.beforeDispatch = true; settle(error); return;
            }
            try { originalQuery.call(client, active); } catch (error) { failed = true; settle(error); }
            if (!settled && control.signal) stopObserving = observeSqlCancellation(control.signal, abort);
            if (!settled) stopDeadline = scheduleSqlDeadline(control.deadlineMs, () => stop('QUERY_TIMEOUT'));
            if (control.signal?.aborted) abort();
        });
    };
    return Object.freeze({ client, pristine, status, query, assertHeld, release: restore,
        async end(): Promise<void> { let pending: Promise<void>; endPermit = true; try { pending = originalEnd.call(client); } finally { endPermit = false; } await pending; restore(); } });
}
