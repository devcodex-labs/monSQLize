import { randomUUID } from 'node:crypto';
import { SqlSource } from '../../core/runtime/sql-source';
import { createError } from '../../core/errors';
import { attachFailureContext, combineCleanupFailure } from '../../core/errors/cleanup';
import { observeWindowsLocalPeer, type WindowsLocalInstallationApproval, type WindowsLocalPeerReceipt, type WindowsServerPaths } from '../../core/platform/windows-local-peer';
import { settledSqlTransaction, unusableSqlConnection, type SqlCompilation, type SqlExecution, type SqlExecutionContext, type SqlPhysicalOperations, type SqlSourcePort } from '../../core/runtime/sql-port';
import { reserveClient } from './driver-gate';
import { loadPinnedDriver } from './pg-loader';
import { codeOf, failure, property } from './errors';
import type { NativeClient, PgDriver, PostgreSQLGate } from './driver-protocol';
import type { SourceBinding } from '../../core/runtime/ports';
import { ExecutionScope, type InternalRead } from './receipts';
import { compilePgTemplate, openPlan, quoteIdentifier, type SealedPlan } from './compiler';
import { readSessionSnapshot, sameSessionSnapshot, singleResult, type SessionSnapshot } from './snapshot';
import { authenticateInstalledSource, consumeSourceAttachment, type LocalInstallation, type SourceAttachmentReceipt } from './catalog';
import { bindSourceRuntime, type RuntimeScope } from './scope';
import { postgreSQLBegin, postgreSQLTransactionExpectation } from './transaction-profile';
import { bindPostgreSQLOperationControl,isPostgreSQLCleanupContext } from './operation';
import { executePostgreSQLGuard } from './metadata-guard';
import { observePostgreSQLBusinessDispatch } from './operation-evidence';
import { PostgreSQLAuthenticationSpan } from './authentication';
import { PostgreSQLMetadataBudget,bindPostgreSQLMetadataBudget,releasePostgreSQLMetadataBudget,currentPostgreSQLMetadataBudget,queryPostgreSQLMetadata } from './metadata-budget';
import {consumePostgreSQLReadyReceipt,consumePostgreSQLReadyFailure} from './ready-receipt';
export { contextForSource, type RuntimeScope } from './scope';

// Genuine compile observations are intentionally unavailable until the PG producer exists.
export type PendingPostgreSQLCompilation = SqlCompilation;
export interface IsolationNotice { readonly reason: 'NATIVE_SESSION_UNCLEAN'; ownerClose(): Promise<void> }
export interface Options { readonly schema?: string; readonly readonly?: boolean; readonly connectTimeoutMS: number; readonly signal?: AbortSignal; readonly deadlineMs?: number; readonly admissionBudget?: PostgreSQLMetadataBudget }
export interface Endpoint { readonly host: string; readonly port?: number; readonly database: string; readonly user: string; readonly password?: string; readonly tls?: { readonly mode: 'disable' | 'verify-full'; readonly ca?: string; readonly cert?: string; readonly key?: string } }
export interface NativeOptions extends Options { readonly connection: unknown; readonly ownership?: 'owned' | 'borrowed'; readonly tlsRequired?: boolean; readonly onIsolation: (notice: IsolationNotice) => void; readonly deferOwnership?: boolean }
export interface Resource {
    readonly info: SessionSnapshot & { readonly ownership: 'owned' | 'borrowed'; readonly readonly: boolean; readonly sourceBinding: 'catalog-required' };
    attach(receipt: SourceAttachmentReceipt): SqlSource;
    execution(kind: InternalRead | SealedPlan, context: SqlExecutionContext, limits?: SqlExecution['limits']): SqlExecution;
    connectionProbe(plan: SealedPlan): Promise<import('../../core/runtime/sql-port').SqlDriverResult>;
    authenticate<T>(action: (probe: (plan: SealedPlan) => Promise<import('../../core/runtime/sql-port').SqlDriverResult>) => Promise<T>, publish: (value: T) => SqlSource): Promise<SqlSource>;
    observeLocalPeer(approval: WindowsLocalInstallationApproval, paths: WindowsServerPaths): WindowsLocalPeerReceipt;
    close(): Promise<void>;
}
interface OwnedRecord { readonly id: string; readonly driver: PgDriver; readonly client: NativeClient; gate?: PostgreSQLGate; published: boolean; state: string; closing?: Promise<void>; lastError?: unknown }
interface EndpointRecord {
    readonly owned: OwnedRecord;
    binding?: SourceBinding;
    raw?: () => NativeClient;
}
interface Opening { readonly done: Promise<void>; finish(): void }
const retryableFailures=new WeakSet<Error>();
export function isRetryablePostgreSQLFailure(error:unknown):boolean{return error instanceof Error&&retryableFailures.has(error);}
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
function rawUnavailable(): Error {
    return createError('INVALID_OPERATION', 'PostgreSQL raw scope is not reserved or has ended', { reason: 'RAW_SCOPE_UNAVAILABLE' });
}

/** Explicit runtime owner. Endpoint responsibility is registered before the first await. */
export class PostgreSQLResourceOwner {
    readonly #deferred = new WeakMap<Resource,{assert():void;commit():void}>();
    readonly #endpoints = new WeakMap<Resource, EndpointRecord>();
    readonly #owned = new Map<string, OwnedRecord>(); readonly #borrowed = new Map<string, IsolationNotice>();
    readonly #resources = new Set<Resource>(); readonly #opening = new Set<Opening>();
    #accepting = true; #closing: Promise<void> | undefined;
    private readonly runtime: RuntimeScope;
    constructor(private readonly hooks: OwnerHooks = {}, runtime: RuntimeScope = { runtimeId: randomUUID(), scopeGeneration: 1 },private metadataBudget?:PostgreSQLMetadataBudget) {
        if (typeof runtime.runtimeId !== 'string' || !runtime.runtimeId || !Number.isSafeInteger(runtime.scopeGeneration) || runtime.scopeGeneration < 0) throw createError('INVALID_ARGUMENT', 'PostgreSQL runtime scope is invalid');
        this.runtime = Object.freeze({ runtimeId: runtime.runtimeId, scopeGeneration: runtime.scopeGeneration });
    }
    private assertOpen(): void { if (!this.#accepting) throw closed(); }
    finishMetadataAdmission():void{
        this.assertOpen();const budget=this.metadataBudget;if(!budget)return;budget.current();
        for(const resource of this.#resources)releasePostgreSQLMetadataBudget(resource,budget);
        budget.close();this.metadataBudget=undefined;
    }
    assertMetadataAdmission():void{this.metadataBudget?.current();}
    /** Entry admission consumes actual resource records, never plain flags. */
    commitNativeOwnership(resources:readonly Resource[]):void {
        this.assertOpen();const records=resources.map(resource=>{const record=this.#deferred.get(resource);if(!record)throw createError('INVALID_OPERATION','PostgreSQL native ownership has no pending resource receipt');return{resource,record};});
        for(const {record}of records)record.assert();
        for(const {resource,record}of records){record.commit();this.#deferred.delete(resource);}
    }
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
        this.metadataBudget?.close();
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
            const deadlineMs = options.deadlineMs ?? Date.now() + options.connectTimeoutMS; timer = setTimeout(() => client.connection.stream.destroy(), Math.max(1,deadlineMs-Date.now()));
            await (this.hooks.connect ?? (value => value.connect()))(client); owned.state = 'connected'; this.assertOpen();
            const gate = (this.hooks.gateFactory ?? reserveClient)(driver, client); owned.gate = gate;
            if ((endpoint.tls?.mode ?? 'verify-full') === 'verify-full' && (client.connection.stream.encrypted !== true || client.connection.stream.authorized !== true)) throw failure('TLS_NOT_AUTHENTICATED');
            const baseline = await readSessionSnapshot(gate, options.schema ?? 'public', { signal: options.signal, deadlineMs },options.admissionBudget??this.metadataBudget);
            await this.hooks.afterProbe?.(); this.assertOpen();
            if (Date.now() >= deadlineMs) throw failure('CONNECT_DEADLINE_EXPIRED');
            if (baseline.database !== endpoint.database || baseline.sessionUser !== endpoint.user || baseline.effectiveUser !== endpoint.user) throw failure('ENDPOINT_IDENTITY_MISMATCH');
            owned.state = 'accepted';
            const resource = this.resource(gate, baseline, {...options,deadlineMs}, 'owned', owned);
            this.#endpoints.set(resource, { owned });
            return resource;
        } catch (cause) {
            const primary = ['CONNECTION_CLOSED','POSTGRESQL_DRIVER_UNAVAILABLE','RESOURCE_LIMIT'].includes(codeOf(cause) ?? '') ? cause : createError('CONNECTION_FAILED', 'PostgreSQL endpoint connection or probe failed', { reason: 'NATIVE_SESSION_UNCLEAN', evidence: 'ENDPOINT_CONNECT_OR_PROBE_FAILED', ...(owned ? { localOwnerId: owned.id } : {}) });
            if (primary !== cause) Object.defineProperty(primary, 'cause', { value: cause });
            if (owned) { try { await this.cleanup(owned); } catch (cleanup) { throw combineCleanupFailure(primary, cleanup, 'PostgreSQL initialization and cleanup failed'); } }
            throw primary;
        } finally { clearTimeout(timer); opening.finish(); }
    }
    async reserveEndpointRaw(business: Resource, endpoint: Endpoint, options: Options, installation: LocalInstallation): Promise<boolean> {
        this.assertOpen();
        const businessRecord = this.#endpoints.get(business);
        if (!businessRecord?.owned.gate || businessRecord.binding?.proof !== 'verified'
            || businessRecord.raw || business.info.readonly || options.readonly) throw rawUnavailable();
        const control = { signal: options.signal, deadlineMs: options.deadlineMs ?? Date.now() + options.connectTimeoutMS };
        // Successful probes charge the startup budget. A failed optional probe only invalidates its own span.
        const admissionBudget = new PostgreSQLMetadataBudget({}, this.metadataBudget);
        let reserved: Resource | undefined;
        try {
            reserved = await this.connectEndpoint(endpoint, {...options,...control,admissionBudget});
            const authenticated = await authenticateInstalledSource(reserved, installation);
            this.assertOpen();
            const owned = this.#endpoints.get(reserved)!.owned;
            const gate = owned.gate!;
            const { client } = owned;
            const { backendPid, ...identity } = reserved.info;
            const { backendPid: businessPid, ...businessIdentity } = business.info;
            if (backendPid === businessPid || JSON.stringify(identity) !== JSON.stringify(businessIdentity)
                || JSON.stringify(authenticated.source) !== JSON.stringify(businessRecord.binding)) throw rawUnavailable();
            await queryPostgreSQLMetadata(gate, "SELECT pg_catalog.set_config('search_path', $1, false)", [quoteIdentifier(reserved.info.schema)], control, admissionBudget);
            const selected = await queryPostgreSQLMetadata(gate, 'SELECT pg_catalog.current_schema()', [], control, admissionBudget);
            this.assertOpen();
            if (selected.rows.length !== 1 || selected.rows[0]?.[0] !== reserved.info.schema
                || businessRecord.owned.gate.status() !== 'I' || gate.status() !== 'I') throw rawUnavailable();
            gate.assertHeld();
            const stream = client.connection.stream;
            gate.release();
            owned.gate = undefined;
            this.#endpoints.delete(reserved);
            businessRecord.raw = () => {
                if (businessRecord.owned.gate?.status() == null || client.connection.stream !== stream || stream.destroyed
                    || client._ending || client._ended || !client._queryable) throw rawUnavailable();
                return client;
            };
            return true;
        } catch (primary) {
            try { await reserved?.close(); }
            catch (cleanup) { throw combineCleanupFailure(primary, cleanup, 'PostgreSQL raw reservation and cleanup failed'); }
            const rejected = ['CONNECTION_FAILED','MAPPING_INVALID','MAPPING_STALE','EXTENSION_UNAVAILABLE','SQL_POLICY_UNRESOLVED','DATABASE_ERROR','INVALID_OPERATION','WRITE_CONFLICT'];
            if (!(primary instanceof AggregateError) && rejected.includes(codeOf(primary) ?? '')
                && this.#accepting && !control.signal?.aborted && Date.now() < control.deadlineMs
                && businessRecord.owned.gate?.status() === 'I') return false;
            throw primary;
        } finally { admissionBudget.close(); }
    }
    async acceptNative(options: NativeOptions): Promise<Resource> {
        const opening = this.opening(); let gate: PostgreSQLGate | undefined;
        const deadlineMs = options.deadlineMs ?? Date.now() + options.connectTimeoutMS;
        try {
            if (typeof options.onIsolation !== 'function') throw failure('OWNER_ISOLATION_NOTIFICATION_REQUIRED');
            const driver = (this.hooks.loadDriver ?? loadPinnedDriver)(); gate = (this.hooks.gateFactory ?? reserveClient)(driver, options.connection);
            if (!gate.pristine) throw failure('NATIVE_HISTORY_UNPROVEN');
            const baseline = await readSessionSnapshot(gate, options.schema ?? 'public', { signal: options.signal, deadlineMs },this.metadataBudget);
            await this.hooks.afterProbe?.(); this.assertOpen();
            if (baseline.database !== gate.client.database || baseline.effectiveUser !== gate.client.user || baseline.sessionUser !== gate.client.user) throw failure('NATIVE_EFFECTIVE_IDENTITY_CHANGED');
            if (options.tlsRequired && (gate.client.connection.stream.encrypted !== true || gate.client.connection.stream.authorized !== true)) throw failure('TLS_NOT_AUTHENTICATED');
            const deferred=options.ownership==='owned'&&options.deferOwnership===true;
            const ownership = deferred?'borrowed':options.ownership ?? 'borrowed'; const owned = ownership === 'owned' ? this.register(driver, gate.client, gate) : undefined;
            return this.resource(gate, baseline, {...options,deadlineMs}, ownership, owned, options.onIsolation,deferred?driver:undefined);
        } catch (primary) {
            if (gate) { if (gate.status() === null) { const isolated = this.isolate(gate); try { options.onIsolation(isolated.notice); } catch (notification) { throw combineCleanupFailure(primary, notification, 'PostgreSQL admission and isolation notification failed'); } } else gate.release(); }
            throw primary;
        } finally { opening.finish(); }
    }
    private resource(gate: PostgreSQLGate, baseline: SessionSnapshot, options: Options, ownership: 'owned' | 'borrowed', owned?: OwnedRecord, onIsolation: (notice: IsolationNotice) => void = () => {}, deferredDriver?:PgDriver): Resource {
        let ownerRecord=owned;let actualOwnership=ownership;
        let closing: Promise<void> | undefined; let closedResource = false; let isolated = false; let noticeId: string | undefined; let source: SqlSource | undefined;
        let closingRequested = false, authenticationUnproven = false, closeRequest: Promise<void> | undefined;
        const readonly = options.readonly ?? false; const scope = new ExecutionScope(() => this.#accepting, readonly);
        const authentication = new PostgreSQLAuthenticationSpan(gate,baseline,{signal:options.signal,deadlineMs:options.deadlineMs ?? Date.now()+options.connectTimeoutMS},
            () => this.#accepting && !source && !closedResource && !closing && !closingRequested && !isolated,
            () => { isolated=true;authenticationUnproven=true;scope.revoke(); },() => source,options.admissionBudget??this.metadataBudget);
        const dispose = (disposition: 'clean' | 'quarantine' = 'clean'): Promise<void> => {
            scope.stopIssuing(); if (closedResource) return Promise.resolve(); if (closing) return closing;
            const operation = (async () => {
                if (ownerRecord) { try { await this.cleanup(ownerRecord); closedResource = true; scope.revoke(); this.#resources.delete(resource); return; } catch (error) { isolated = true; throw error; } }
                try {
                    if (authenticationUnproven || disposition !== 'clean' || gate.status() !== 'I' || !sameSessionSnapshot(await readSessionSnapshot(gate, baseline.schema, { deadlineMs: Date.now() + options.connectTimeoutMS }), baseline)) throw failure('NATIVE_RETURN_NOT_PROVEN');
                    gate.release(); closedResource = true; isolated = false; scope.revoke(); this.#resources.delete(resource); if (noticeId) this.#borrowed.delete(noticeId);
                } catch (primary) {
                    isolated = true;
                    if (!noticeId) { const isolation = this.isolate(gate, () => { closedResource = true; scope.revoke(); this.#resources.delete(resource); }); noticeId = isolation.id;
                        try { onIsolation(isolation.notice); } catch (notification) { throw combineCleanupFailure(primary, notification, 'PostgreSQL return and isolation notification failed'); } }
                    throw primary;
                }
            })(); closing = operation; void operation.catch(() => { if (closing === operation) closing = undefined; }); return operation;
        };
        const mapped = (error: unknown, context: SqlExecutionContext, phase: 'execute' | 'commit' | 'post', outcome: 'unknown' | 'not-started' | 'rolled-back' | 'committed' = 'unknown'): Error => {
            const native = codeOf(error), message = property(error, 'message');
            const guardPermission = message === 'PG_METADATA_GUARD_PERMISSION_UNAVAILABLE';
            const guardVersion = message === 'PG_METADATA_GUARD_VERSION_MISMATCH';
            const publicCode = guardPermission || guardVersion || native === 'EXTENSION_UNAVAILABLE' ? 'EXTENSION_UNAVAILABLE' : native === 'MSQ01' ? 'MAPPING_STALE' : native === 'MSQ02' ? 'SQL_POLICY_UNRESOLVED' : native === '23505' ? 'DUPLICATE_KEY' : native === '40001' || native === '40P01' ? 'WRITE_CONFLICT' : native === '54000' ? 'RESOURCE_LIMIT' : native === 'OPERATION_CANCELLED' || native === 'QUERY_TIMEOUT' || native === 'RESOURCE_LIMIT' || native === 'INVALID_OPERATION' ? native : 'DATABASE_ERROR';
            const details = guardPermission || guardVersion ? { reason: message } : property(error, 'details') as Record<string, unknown> | undefined;
            const result = createError(publicCode, 'PostgreSQL operation failed', details);
            if((native==='40001'||native==='40P01')&&gate.status()!==null)retryableFailures.add(result);
            Object.defineProperty(result, 'cause', { value: error });
            const nativeCode = property(error, 'nativeCode') ?? native;
            Object.defineProperty(result, 'context', { value: { backend: 'postgresql', phase, outcome: property(error, 'beforeDispatch') ? 'not-started' : outcome, operationId: context.operationId,
                ...(context.transactionId === undefined ? {} : { transactionId: context.transactionId }), ...(typeof nativeCode === 'string' && /^[0-9A-Z]{5}$/.test(nativeCode) ? { nativeCode } : {}) }, writable:true, configurable:true });
            const state = gate.status(); Object.defineProperty(result, state === null ? unusableSqlConnection : settledSqlTransaction, { value: state === 'I' ? 'idle' : state === 'T' || state === 'E' ? 'active' : true }); return result;
        };
        const control = async (context: SqlExecutionContext, text: string): Promise<void> => {
            let terminal:'committed'|'rolled-back'|undefined;
            try {
                // Cleanup survives caller cancellation but must not wait forever.
                const result = singleResult(await gate.query(text, [], text === 'ROLLBACK' ? { deadlineMs:isPostgreSQLCleanupContext(context)?context.deadlineMs:Date.now()+1500 } : context));
                const ready=consumePostgreSQLReadyReceipt(gate.client,text,result);
                if(ready==='I'&&(text==='COMMIT'||text==='ROLLBACK'))terminal=result.command==='COMMIT'?'committed':result.command==='ROLLBACK'?'rolled-back':undefined;
                if(terminal&&gate.status()===null){isolated=true;scope.revoke();void resource.close().catch(()=>{});throw failure('CONNECTION_ENDED_AFTER_CONFIRMED_SETTLEMENT');}
                if (ready !== (text.startsWith('BEGIN') ? 'T' : 'I') || gate.status() !== ready || (text === 'COMMIT' && result.command !== 'COMMIT')) {
                    const error = failure('TRANSACTION_OUTCOME_NOT_PROVEN'); Object.defineProperty(error, 'confirmedRollback', { value: text === 'COMMIT' && result.command === 'ROLLBACK' && ready === 'I' }); throw error;
                }
            } catch (error) {
                const ready=consumePostgreSQLReadyFailure(gate.client,text,error);
                if(ready?.state==='I'){
                    if(text==='COMMIT'&&ready.command==='COMMIT')terminal='committed';
                    else if((text==='COMMIT'||text==='ROLLBACK')&&(ready.command==='ROLLBACK'||text==='COMMIT'&&['40001','40P01'].includes(ready.nativeCode??'')))terminal='rolled-back';
                }
                if(terminal&&gate.status()===null){isolated=true;scope.revoke();void resource.close().catch(()=>{});}
                if(terminal&&gate.status()===null)throw mapped(error,context,'post',terminal);
                // A server-reported serialization/deadlock failure of COMMIT,
                // followed by the same reserved connection's ReadyForQuery I,
                // confirms full rollback. Lost acknowledgements remain unknown.
                const rollbackConfirmed=terminal==='rolled-back'||property(error,'confirmedRollback')||text==='COMMIT'&&gate.status()==='I'&&!property(error,'beforeDispatch')&&['40001','40P01'].includes(codeOf(error)??'');
                throw mapped(error, context, terminal==='committed'?'post':text === 'COMMIT' ? 'commit' : 'execute', terminal==='committed'?'committed':rollbackConfirmed ? 'rolled-back' : text.startsWith('BEGIN') && gate.status() === 'I' ? 'not-started' : 'unknown');
            }
        };
        const physical: SqlPhysicalOperations = {
            execute: async (context, statement) => {
                const authorized = scope.consume(statement, context);
                try {
                    const budget=currentPostgreSQLMetadataBudget(resource,context.operationId);
                    if(!(authorized.cleanupControl&&isPostgreSQLCleanupContext(context)))budget?.current();
                    const control = { ...context, limits: authorized.limits };
                    if (authorized.guard) return await executePostgreSQLGuard(gate, baseline, authorized.guard, control,budget);
                    if (authorized.ddlGuard) await executePostgreSQLGuard(gate, baseline, { opcode: 'ddl_guard', schema: baseline.schema, table: null, key: null, access: 'write' }, control,budget);
                    const output = await gate.query(authorized.text, authorized.bindings, control).catch(error => { if (authorized.businessDispatch && !property(error,'beforeDispatch')) observePostgreSQLBusinessDispatch(context); throw error; });
                    if (authorized.businessDispatch) observePostgreSQLBusinessDispatch(context);
                    const result = singleResult(output);
                    const command=authorized.text.startsWith('SAVEPOINT ')?'SAVEPOINT':authorized.text.startsWith('RELEASE SAVEPOINT ')?'RELEASE':authorized.text.startsWith('ROLLBACK TO SAVEPOINT ')?'ROLLBACK':undefined;
                    if(command&&(result.command!==command||gate.status()!=='T'))throw failure('SAVEPOINT_SETTLEMENT_NOT_PROVEN');
                    return { columns: result.fields.map(field => ({ name: field.name, nativeType: field.dataTypeID })), rows: result.rows, changes: 0n, lastInsertId: null,
                        transactionState: gate.status() === 'I' ? 'idle' : gate.status() === 'T' || gate.status() === 'E' ? 'active' : 'unknown' };
                } catch (error) { throw mapped(error, context, 'execute'); }
            },
            begin: async context => {
                const expectation=postgreSQLTransactionExpectation(context,readonly);
                await control(context,postgreSQLBegin(context,readonly));
                if(!expectation)return;
                try {
                    const plan=openPlan(compilePgTemplate('transaction-settings',{schema:baseline.schema}));
                    const result=singleResult(await gate.query(plan.text,[],context)),row=result.rows[0];
                    if(result.rows.length!==1||row?.length!==2||row[0]!==expectation.isolation.replaceAll('-',' ')||row[1]!== (expectation.readOnly?'on':'off')||gate.status()!=='T')throw failure('TRANSACTION_SETTINGS_NOT_PROVEN');
                } catch(primary) {
                    // BEGIN already succeeded. A settings-query not-started flag
                    // cannot establish the outcome of the enclosing transaction.
                    const mappedError=mapped(primary,context,'execute');
                    const error=attachFailureContext(mappedError,{...(mappedError as import('../../../types/base').MonSQLizeError).context!,outcome:'unknown'});
                    try{await control({...context,signal:undefined,deadlineMs:undefined},'ROLLBACK');}
                    catch(cleanup){throw combineCleanupFailure(error,cleanup,'PostgreSQL transaction admission and rollback failed');}
                    throw attachFailureContext(error,{...(error as import('../../../types/base').MonSQLizeError).context!,outcome:'rolled-back'});
                }
            }, commit: context => {
                try{currentPostgreSQLMetadataBudget(resource,context.operationId)?.current();}
                catch(error){if(error instanceof Error)throw attachFailureContext(error,{backend:'postgresql',phase:'commit',outcome:gate.status()==='T'||gate.status()==='E'?'not-started':'unknown',operationId:context.operationId,transactionId:context.transactionId});throw error;}
                return control(context, 'COMMIT');
            },
            rollback: context => gate.status() === 'I' ? Promise.resolve() : control(context, 'ROLLBACK'), dispose,
        };
        const resource: Resource = Object.freeze({ info: Object.freeze({ ...baseline, get ownership(){return actualOwnership;}, readonly, sourceBinding: 'catalog-required' as const }),
            execution: (kind: InternalRead | SealedPlan, context: SqlExecutionContext, limits?: SqlExecution['limits']) => scope.issue(kind, context, limits),
            connectionProbe: async (plan: SealedPlan) => {
                if (source || closedResource || closing || closingRequested || authentication.busy || isolated || !this.#accepting) throw closed();
                const checked = openPlan(plan); if (!checked.connectionRead) throw createError('INVALID_OPERATION', 'Only a sealed connection authentication probe is allowed');
                if (checked.guard && !['objects','function-meta'].includes(plan.kind)) throw createError('INVALID_OPERATION','Protected PostgreSQL authentication reads require the reserved authentication span');
                const result = await queryPostgreSQLMetadata(gate,checked.text,checked.bindings,{signal:options.signal,deadlineMs:options.deadlineMs??Date.now()+options.connectTimeoutMS},this.metadataBudget??new PostgreSQLMetadataBudget());
                return { columns: result.fields.map(field => ({ name: field.name, nativeType: field.dataTypeID })), rows: result.rows, changes: 0n, lastInsertId: null };
            },
            authenticate: <T>(action: (probe: (plan: SealedPlan) => Promise<import('../../core/runtime/sql-port').SqlDriverResult>) => Promise<T>, publish: (value: T) => SqlSource) => authentication.run(action,publish),
            observeLocalPeer: (approval: WindowsLocalInstallationApproval, paths: WindowsServerPaths): WindowsLocalPeerReceipt => {
                if (source || closedResource || closing || closingRequested || authentication.busy && !authentication.publishing || isolated || !this.#accepting) throw closed();
                gate.assertHeld();
                if (gate.status() !== 'I') throw failure('LOCAL_PEER_SESSION_NOT_IDLE');
                const receipt=observeWindowsLocalPeer(gate.client.connection.stream, approval, {...paths,deadlineMs:options.deadlineMs===undefined?paths.deadlineMs:paths.deadlineMs===undefined?options.deadlineMs:Math.min(options.deadlineMs,paths.deadlineMs)});
                if(options.signal?.aborted)throw createError('OPERATION_CANCELLED','PostgreSQL source authentication was cancelled');
                if(options.deadlineMs!==undefined&&Date.now()>=options.deadlineMs)throw createError('QUERY_TIMEOUT','PostgreSQL source authentication deadline expired');
                return receipt;
            },
            attach: (receipt: SourceAttachmentReceipt): SqlSource => {
                if (source || closedResource || closing || closingRequested || authentication.busy && !authentication.publishing || isolated || !this.#accepting) throw closed();
                const binding = consumeSourceAttachment(receipt, resource); const { runtimeId, scopeGeneration } = this.runtime;
                if (binding.namespace !== baseline.schema) throw createError('INVALID_OPERATION', 'PostgreSQL catalog binding belongs to another namespace');
                const endpoint = this.#endpoints.get(resource);
                if (endpoint) endpoint.binding = binding;
                source = new SqlSource(binding, runtimeId, physical, () => {
                    if (readonly) throw createError('INVALID_OPERATION', 'PostgreSQL raw role has no verified read-only permissions', { reason: 'READ_ONLY_SOURCE' });
                    const raw = this.#endpoints.get(resource)?.raw;
                    if (!raw || !this.#accepting) throw rawUnavailable();
                    return raw();
                });
                scope.bind(source, runtimeId, scopeGeneration); bindSourceRuntime(source, this.runtime); bindPostgreSQLOperationControl(source,resource); return source;
            },
            close: (): Promise<void> => {
                if(closeRequest)return closeRequest;closingRequested=true;scope.stopIssuing();
                const stopped=authentication.stop();const operation=source?source.close():stopped.then(()=>source?source.close():dispose(authenticationUnproven?'quarantine':'clean'));
                closeRequest=operation;void operation.catch(()=>{if(closeRequest===operation)closeRequest=undefined;});return operation;
            },
        }); if (owned) owned.published = true; this.#resources.add(resource);if(this.metadataBudget)bindPostgreSQLMetadataBudget(resource,this.metadataBudget);
        if(deferredDriver){const assert=()=>{this.assertOpen();if(closedResource||closing||isolated||ownerRecord)throw closed();gate.assertHeld();if(gate.status()!=='I')throw failure('NATIVE_HANDOFF_NOT_IDLE');};this.#deferred.set(resource,{assert,commit:()=>{assert();ownerRecord=this.register(deferredDriver,gate.client,gate);ownerRecord.published=true;actualOwnership='owned';}});}
        return resource;
    }
}
