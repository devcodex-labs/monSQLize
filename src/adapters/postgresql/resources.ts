import { randomUUID } from 'node:crypto';
import { SqlSource } from '../../core/runtime/sql-source';
import { createError } from '../../core/errors';
import { combineCleanupFailure } from '../../core/errors/cleanup';
import { observeWindowsLocalPeer, type WindowsLocalInstallationApproval, type WindowsLocalPeerReceipt, type WindowsServerPaths } from '../../core/platform/windows-local-peer';
import { settledSqlTransaction, unusableSqlConnection, type SqlCompilation, type SqlExecution, type SqlExecutionContext, type SqlPhysicalOperations, type SqlSourcePort } from '../../core/runtime/sql-port';
import { reserveClient } from './driver-gate';
import { loadPinnedDriver } from './pg-loader';
import { codeOf, failure, property } from './errors';
import type { NativeClient, PgDriver, PostgreSQLGate } from './driver-protocol';
import { ExecutionScope, type InternalRead } from './receipts';
import { openPlan, type SealedPlan } from './compiler';
import { readSessionSnapshot, sameSessionSnapshot, singleResult, type SessionSnapshot } from './snapshot';
import { consumeSourceAttachment, type SourceAttachmentReceipt } from './catalog';
import { bindSourceRuntime, type RuntimeScope } from './scope';
export { contextForSource, type RuntimeScope } from './scope';

// Genuine compile observations are intentionally unavailable until the PG producer exists.
export type PendingPostgreSQLCompilation = SqlCompilation;
export interface IsolationNotice { readonly reason: 'NATIVE_SESSION_UNCLEAN'; ownerClose(): Promise<void> }
export interface Options { readonly schema?: string; readonly readonly?: boolean; readonly connectTimeoutMS: number; readonly signal?: AbortSignal }
export interface Endpoint { readonly host: string; readonly port?: number; readonly database: string; readonly user: string; readonly password?: string; readonly tls?: { readonly mode: 'disable' | 'verify-full'; readonly ca?: string; readonly cert?: string; readonly key?: string } }
export interface NativeOptions extends Options { readonly connection: unknown; readonly ownership?: 'owned' | 'borrowed'; readonly tlsRequired?: boolean; readonly onIsolation: (notice: IsolationNotice) => void }
export interface Resource {
    readonly info: SessionSnapshot & { readonly ownership: 'owned' | 'borrowed'; readonly readonly: boolean; readonly sourceBinding: 'catalog-required' };
    attach(receipt: SourceAttachmentReceipt): SqlSource;
    execution(kind: InternalRead | SealedPlan, context: SqlExecutionContext, limits?: SqlExecution['limits']): SqlExecution;
    connectionProbe(plan: SealedPlan): Promise<import('../../core/runtime/sql-port').SqlDriverResult>;
    observeLocalPeer(approval: WindowsLocalInstallationApproval, paths: WindowsServerPaths): WindowsLocalPeerReceipt;
    close(): Promise<void>;
}
interface OwnedRecord { readonly id: string; readonly driver: PgDriver; readonly client: NativeClient; gate?: PostgreSQLGate; published: boolean; state: string; closing?: Promise<void>; lastError?: unknown }
interface Opening { readonly done: Promise<void>; finish(): void }
export interface OwnerHooks {
    readonly loadDriver?: () => PgDriver;
    readonly gateFactory?: (driver: PgDriver, client: unknown) => PostgreSQLGate;
    readonly connect?: (client: NativeClient) => Promise<unknown>;
    readonly afterProbe?: () => Promise<void>;
    readonly endNative?: (driver: PgDriver, client: NativeClient) => Promise<void>;
}
function config(endpoint: Endpoint, timeout: number): Readonly<Record<string, unknown>> {
    const tls = endpoint.tls ?? { mode: 'verify-full' as const };
    return { host: endpoint.host, port: endpoint.port ?? 5432, database: endpoint.database, user: endpoint.user,
        ...(endpoint.password === undefined ? {} : { password: endpoint.password }),
        ssl: tls.mode === 'disable' ? false : { rejectUnauthorized: true, ca: tls.ca, cert: tls.cert, key: tls.key }, connectionTimeoutMillis: timeout, pipeline: false };
}
function closed(): Error { return createError('CONNECTION_CLOSED', 'PostgreSQL resource owner is closing'); }

/** Explicit runtime owner. Endpoint responsibility is registered before the first await. */
export class PostgreSQLResourceOwner {
    readonly #owned = new Map<string, OwnedRecord>(); readonly #borrowed = new Map<string, IsolationNotice>();
    readonly #resources = new Set<Resource>(); readonly #opening = new Set<Opening>();
    #accepting = true; #closing: Promise<void> | undefined;
    private readonly runtime: RuntimeScope;
    constructor(private readonly hooks: OwnerHooks = {}, runtime: RuntimeScope = { runtimeId: randomUUID(), scopeGeneration: 1 }) {
        if (typeof runtime.runtimeId !== 'string' || !runtime.runtimeId || !Number.isSafeInteger(runtime.scopeGeneration) || runtime.scopeGeneration < 0) throw createError('INVALID_ARGUMENT', 'PostgreSQL runtime scope is invalid');
        this.runtime = Object.freeze({ runtimeId: runtime.runtimeId, scopeGeneration: runtime.scopeGeneration });
    }
    private assertOpen(): void { if (!this.#accepting) throw closed(); }
    private opening(): Opening {
        this.assertOpen(); let finish!: () => void; const done = new Promise<void>(resolve => { finish = resolve; });
        const opening = { done, finish: () => { this.#opening.delete(opening); finish(); } }; this.#opening.add(opening); return opening;
    }
    private register(driver: PgDriver, client: NativeClient, gate?: PostgreSQLGate): OwnedRecord {
        const record: OwnedRecord = { id: `local-owner:${randomUUID()}`, driver, client, published: false, state: gate ? 'accepted' : 'created', ...(gate ? { gate } : {}) };
        this.#owned.set(record.id, record); return record;
    }
    pendingOwnedCleanup(): readonly { readonly localOwnerId: string; readonly state: string; readonly errorCode?: string }[] {
        return [...this.#owned.values()].filter(record => record.state === 'cleanup-pending').map(record => ({ localOwnerId: record.id, state: record.state, errorCode: codeOf(record.lastError) }));
    }
    isolatedBorrowed(): readonly { readonly localOwnerId: string; readonly capability: IsolationNotice }[] { return [...this.#borrowed].map(([localOwnerId, capability]) => ({ localOwnerId, capability })); }
    async retryOwnedCleanup(id: string): Promise<void> { const record = this.#owned.get(id); if (record) await this.cleanup(record); }
    private cleanup(record: OwnedRecord): Promise<void> {
        if (record.closing) return record.closing;
        const operation = (async () => {
            record.state = 'closing';
            try { if (record.gate) await record.gate.end(); else await (this.hooks.endNative ?? ((driver, client) => driver.Client.prototype.end.call(client)))(record.driver, record.client); this.#owned.delete(record.id); }
            catch (error) { record.state = 'cleanup-pending'; record.lastError = error; throw error; }
        })();
        record.closing = operation; void operation.finally(() => { if (record.closing === operation) record.closing = undefined; }).catch(() => {}); return operation;
    }
    private isolate(gate: PostgreSQLGate, ended: () => void = () => {}): { readonly id: string; readonly notice: IsolationNotice } {
        const id = `local-owner:${randomUUID()}`; let ending: Promise<void> | undefined;
        const notice: IsolationNotice = Object.freeze({ reason: 'NATIVE_SESSION_UNCLEAN' as const, ownerClose: (): Promise<void> => {
            if (ending) return ending;
            if (this.#borrowed.get(id) !== notice) return Promise.reject(createError('INVALID_OPERATION', 'PostgreSQL owner capability expired'));
            const operation = Promise.resolve().then(() => gate.end()).then(() => { this.#borrowed.delete(id); ended(); }); ending = operation;
            void operation.catch(() => { if (ending === operation) ending = undefined; }); return operation;
        } }); this.#borrowed.set(id, notice); return { id, notice };
    }
    close(): Promise<void> {
        if (this.#closing) return this.#closing;
        this.#accepting = false;
        // Stop each published SqlSource synchronously before waiting on late opens.
        const closing = [...this.#resources].map(resource => resource.close());
        const operation = (async () => {
            const results = await Promise.allSettled([...closing, ...[...this.#opening].map(opening => opening.done)]);
            const errors = results.flatMap(result => result.status === 'rejected' ? [result.reason as unknown] : []);
            for (const record of [...this.#owned.values()].filter(record => !record.published)) { try { await this.cleanup(record); } catch (error) { errors.push(error); } }
            if (this.#borrowed.size) errors.push(createError('CONNECTION_FAILED', 'Borrowed PostgreSQL sessions still require explicit owner recovery', { reason: 'NATIVE_SESSION_UNCLEAN', localOwnerIds: [...this.#borrowed.keys()] }));
            if (errors.length === 1) throw errors[0]; if (errors.length) throw new AggregateError(errors, 'PostgreSQL owner cleanup failed');
        })(); this.#closing = operation; void operation.catch(() => { if (this.#closing === operation) this.#closing = undefined; }); return operation;
    }
    async connectEndpoint(endpoint: Endpoint, options: Options): Promise<Resource> {
        const opening = this.opening(); let owned: OwnedRecord | undefined; let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            const driver = (this.hooks.loadDriver ?? loadPinnedDriver)(); const client = new driver.Client(config(endpoint, options.connectTimeoutMS));
            owned = this.register(driver, client); client.on('error', () => {});
            const deadlineMs = Date.now() + options.connectTimeoutMS; timer = setTimeout(() => client.connection.stream.destroy(), options.connectTimeoutMS);
            await (this.hooks.connect ?? (value => value.connect()))(client); owned.state = 'connected'; this.assertOpen();
            const gate = (this.hooks.gateFactory ?? reserveClient)(driver, client); owned.gate = gate;
            if ((endpoint.tls?.mode ?? 'verify-full') === 'verify-full' && (client.connection.stream.encrypted !== true || client.connection.stream.authorized !== true)) throw failure('TLS_NOT_AUTHENTICATED');
            const baseline = await readSessionSnapshot(gate, options.schema ?? 'public', { signal: options.signal, deadlineMs });
            await this.hooks.afterProbe?.(); this.assertOpen();
            if (Date.now() >= deadlineMs) throw failure('CONNECT_DEADLINE_EXPIRED');
            if (baseline.database !== endpoint.database || baseline.sessionUser !== endpoint.user || baseline.effectiveUser !== endpoint.user) throw failure('ENDPOINT_IDENTITY_MISMATCH');
            owned.state = 'accepted'; return this.resource(gate, baseline, options, 'owned', owned);
        } catch (cause) {
            const primary = ['CONNECTION_CLOSED','POSTGRESQL_DRIVER_UNAVAILABLE'].includes(codeOf(cause) ?? '') ? cause : createError('CONNECTION_FAILED', 'PostgreSQL endpoint connection or probe failed', { reason: 'NATIVE_SESSION_UNCLEAN', evidence: 'ENDPOINT_CONNECT_OR_PROBE_FAILED', ...(owned ? { localOwnerId: owned.id } : {}) });
            if (primary !== cause) Object.defineProperty(primary, 'cause', { value: cause });
            if (owned) { try { await this.cleanup(owned); } catch (cleanup) { throw combineCleanupFailure(primary, cleanup, 'PostgreSQL initialization and cleanup failed'); } }
            throw primary;
        } finally { clearTimeout(timer); opening.finish(); }
    }
    async acceptNative(options: NativeOptions): Promise<Resource> {
        const opening = this.opening(); let gate: PostgreSQLGate | undefined;
        try {
            if (typeof options.onIsolation !== 'function') throw failure('OWNER_ISOLATION_NOTIFICATION_REQUIRED');
            const driver = (this.hooks.loadDriver ?? loadPinnedDriver)(); gate = (this.hooks.gateFactory ?? reserveClient)(driver, options.connection);
            if (!gate.pristine) throw failure('NATIVE_HISTORY_UNPROVEN');
            const baseline = await readSessionSnapshot(gate, options.schema ?? 'public', { signal: options.signal, deadlineMs: Date.now() + options.connectTimeoutMS });
            await this.hooks.afterProbe?.(); this.assertOpen();
            if (baseline.database !== gate.client.database || baseline.effectiveUser !== gate.client.user || baseline.sessionUser !== gate.client.user) throw failure('NATIVE_EFFECTIVE_IDENTITY_CHANGED');
            if (options.tlsRequired && (gate.client.connection.stream.encrypted !== true || gate.client.connection.stream.authorized !== true)) throw failure('TLS_NOT_AUTHENTICATED');
            const ownership = options.ownership ?? 'borrowed'; const owned = ownership === 'owned' ? this.register(driver, gate.client, gate) : undefined;
            return this.resource(gate, baseline, options, ownership, owned, options.onIsolation);
        } catch (primary) {
            if (gate) { if (gate.status() === null) { const isolated = this.isolate(gate); try { options.onIsolation(isolated.notice); } catch (notification) { throw combineCleanupFailure(primary, notification, 'PostgreSQL admission and isolation notification failed'); } } else gate.release(); }
            throw primary;
        } finally { opening.finish(); }
    }
    private resource(gate: PostgreSQLGate, baseline: SessionSnapshot, options: Options, ownership: 'owned' | 'borrowed', owned?: OwnedRecord, onIsolation: (notice: IsolationNotice) => void = () => {}): Resource {
        let closing: Promise<void> | undefined; let closedResource = false; let isolated = false; let noticeId: string | undefined; let source: SqlSource | undefined;
        const readonly = options.readonly ?? false; const scope = new ExecutionScope(() => this.#accepting, readonly);
        const dispose = (disposition: 'clean' | 'quarantine' = 'clean'): Promise<void> => {
            scope.stopIssuing(); if (closedResource) return Promise.resolve(); if (closing) return closing;
            const operation = (async () => {
                if (owned) { try { await this.cleanup(owned); closedResource = true; scope.revoke(); this.#resources.delete(resource); return; } catch (error) { isolated = true; throw error; } }
                try {
                    if (disposition !== 'clean' || gate.status() !== 'I' || !sameSessionSnapshot(await readSessionSnapshot(gate, baseline.schema, { deadlineMs: Date.now() + options.connectTimeoutMS }), baseline)) throw failure('NATIVE_RETURN_NOT_PROVEN');
                    gate.release(); closedResource = true; isolated = false; scope.revoke(); this.#resources.delete(resource); if (noticeId) this.#borrowed.delete(noticeId);
                } catch (primary) {
                    isolated = true;
                    if (!noticeId) { const isolation = this.isolate(gate, () => { closedResource = true; scope.revoke(); this.#resources.delete(resource); }); noticeId = isolation.id;
                        try { onIsolation(isolation.notice); } catch (notification) { throw combineCleanupFailure(primary, notification, 'PostgreSQL return and isolation notification failed'); } }
                    throw primary;
                }
            })(); closing = operation; void operation.catch(() => { if (closing === operation) closing = undefined; }); return operation;
        };
        const mapped = (error: unknown, context: SqlExecutionContext, phase: 'execute' | 'commit', outcome: 'unknown' | 'not-started' | 'rolled-back' = 'unknown'): Error => {
            const native = codeOf(error); const publicCode = native === '23505' ? 'DUPLICATE_KEY' : native === 'OPERATION_CANCELLED' || native === 'QUERY_TIMEOUT' || native === 'RESOURCE_LIMIT' ? native : native === '57014' ? 'OPERATION_CANCELLED' : 'DATABASE_ERROR';
            const result = createError(publicCode, 'PostgreSQL operation failed', native === 'RESOURCE_LIMIT' ? property(error, 'details') as Record<string, unknown> : undefined);
            Object.defineProperty(result, 'cause', { value: error });
            const nativeCode = property(error, 'nativeCode') ?? native;
            Object.defineProperty(result, 'context', { value: { backend: 'postgresql', phase, outcome: property(error, 'beforeDispatch') ? 'not-started' : outcome, operationId: context.operationId,
                ...(context.transactionId === undefined ? {} : { transactionId: context.transactionId }), ...(typeof nativeCode === 'string' && /^[0-9A-Z]{5}$/.test(nativeCode) ? { nativeCode } : {}) } });
            const state = gate.status(); Object.defineProperty(result, state === null ? unusableSqlConnection : settledSqlTransaction, { value: state === 'I' ? 'idle' : state === 'T' || state === 'E' ? 'active' : true }); return result;
        };
        const control = async (context: SqlExecutionContext, text: string): Promise<void> => {
            try {
                const result = singleResult(await gate.query(text, [], text === 'ROLLBACK' ? {} : context));
                if (gate.status() !== (text.startsWith('BEGIN') ? 'T' : 'I') || (text === 'COMMIT' && result.command !== 'COMMIT')) {
                    const error = failure('TRANSACTION_OUTCOME_NOT_PROVEN'); Object.defineProperty(error, 'confirmedRollback', { value: text === 'COMMIT' && result.command === 'ROLLBACK' && gate.status() === 'I' }); throw error;
                }
            } catch (error) { throw mapped(error, context, text === 'COMMIT' ? 'commit' : 'execute', property(error, 'confirmedRollback') ? 'rolled-back' : text.startsWith('BEGIN') && gate.status() === 'I' ? 'not-started' : 'unknown'); }
        };
        const physical: SqlPhysicalOperations = {
            execute: async (context, statement) => {
                const authorized = scope.consume(statement, context);
                try { const result = singleResult(await gate.query(authorized.text, authorized.bindings, { ...context, limits: authorized.limits }));
                    return { columns: result.fields.map(field => ({ name: field.name, nativeType: field.dataTypeID })), rows: result.rows, changes: 0n, lastInsertId: null,
                        transactionState: gate.status() === 'I' ? 'idle' : gate.status() === 'T' || gate.status() === 'E' ? 'active' : 'unknown' };
                } catch (error) { throw mapped(error, context, 'execute'); }
            },
            begin: context => control(context, readonly || context.readOnly ? 'BEGIN READ ONLY' : 'BEGIN'), commit: context => control(context, 'COMMIT'),
            rollback: context => gate.status() === 'I' ? Promise.resolve() : control(context, 'ROLLBACK'), dispose,
        };
        const resource: Resource = Object.freeze({ info: Object.freeze({ ...baseline, ownership, readonly, sourceBinding: 'catalog-required' as const }),
            execution: (kind: InternalRead | SealedPlan, context: SqlExecutionContext, limits?: SqlExecution['limits']) => scope.issue(kind, context, limits),
            connectionProbe: async (plan: SealedPlan) => {
                if (source || closedResource || closing || isolated || !this.#accepting) throw closed();
                const checked = openPlan(plan); if (!checked.connectionRead) throw createError('INVALID_OPERATION', 'Only a sealed connection authentication probe is allowed');
                const result = singleResult(await gate.query(checked.text, checked.bindings, { deadlineMs: Date.now() + options.connectTimeoutMS }));
                return { columns: result.fields.map(field => ({ name: field.name, nativeType: field.dataTypeID })), rows: result.rows, changes: 0n, lastInsertId: null };
            },
            observeLocalPeer: (approval: WindowsLocalInstallationApproval, paths: WindowsServerPaths): WindowsLocalPeerReceipt => {
                if (source || closedResource || closing || isolated || !this.#accepting) throw closed();
                gate.assertHeld();
                if (gate.status() !== 'I') throw failure('LOCAL_PEER_SESSION_NOT_IDLE');
                return observeWindowsLocalPeer(gate.client.connection.stream, approval, paths);
            },
            attach: (receipt: SourceAttachmentReceipt): SqlSource => {
                if (source || closedResource || closing || isolated || !this.#accepting) throw closed();
                const binding = consumeSourceAttachment(receipt, resource); const { runtimeId, scopeGeneration } = this.runtime;
                if (binding.namespace !== baseline.schema) throw createError('INVALID_OPERATION', 'PostgreSQL catalog binding belongs to another namespace');
                source = new SqlSource(binding, runtimeId, physical, () => { throw createError('INVALID_OPERATION', 'PostgreSQL raw scope is not reserved', { reason: 'RAW_SCOPE_UNAVAILABLE' }); });
                scope.bind(source, runtimeId, scopeGeneration); bindSourceRuntime(source, this.runtime); return source;
            },
            close: (): Promise<void> => { scope.stopIssuing(); return source ? source.close() : dispose(); },
        }); if (owned) owned.published = true; this.#resources.add(resource); return resource;
    }
}
