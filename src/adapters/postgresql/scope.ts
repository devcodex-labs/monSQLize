import { createError } from '../../core/errors';
import type { SqlExecutionContext, SqlSourcePort } from '../../core/runtime/sql-port';

export interface RuntimeScope {
    readonly runtimeId: string;
    readonly scopeGeneration: number;
}

const sourceScopes = new WeakMap<SqlSourcePort, RuntimeScope>();

/** Internal composition only: bind the actual source minted by the resource owner. */
export function bindSourceRuntime(source: SqlSourcePort, runtime: RuntimeScope): void {
    if (sourceScopes.has(source)) throw createError('INVALID_OPERATION', 'PostgreSQL source runtime is already bound');
    sourceScopes.set(source, runtime);
}

export function contextForSource(source: SqlSourcePort, operationId: string): SqlExecutionContext {
    const runtime = sourceScopes.get(source);
    if (!runtime) throw createError('INVALID_OPERATION', 'PostgreSQL source is not owned by this runtime graph');
    return Object.freeze({
        source: source.source, runtimeId: runtime.runtimeId, leaseId: source.leaseId,
        scopeGeneration: runtime.scopeGeneration, policyFingerprint: 'sealed-pg-document-v1',
        projectionFingerprint: 'logical-v1', operationId,
    });
}
