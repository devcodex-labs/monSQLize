import { randomUUID } from 'node:crypto';
import type { ConnectionOptions } from 'mysql2';
import { createError } from '../../core/errors';
import { combineCleanupFailure } from '../../core/errors/cleanup';
import type { SqlExecutionContext } from '../../core/runtime/sql-port';
import type { MySQLNativeConnection } from '../../../types/sql-server';
import { openRawCandidate, type MySQLLease, type MySQLIdentity } from './gate-lazy';
import type { MySQLResourceOwner } from './owner';

type Candidate = ReturnType<typeof openRawCandidate>;
type Identity = Pick<MySQLIdentity, 'serverUUID' | 'database' | 'authenticatedUser' | 'connectionId'>;
const layout = { backend: 'mysql' as const, style: 'positional' as const, slots: [{ name: null, used: true }] };

interface RawReservation {
    readonly candidate: Candidate;
    readonly aliases: readonly string[];
}
const published = new WeakMap<MySQLResourceOwner, RawReservation>();

function sameScope(row: Record<string, unknown> | undefined, identity: Identity): boolean {
    return row?.serverUUID === identity.serverUUID && row.databaseName === identity.database
        && row.accountName === identity.authenticatedUser && typeof row.connectionId === 'string'
        && /^\d+$/.test(row.connectionId) && row.connectionId !== identity.connectionId && row.ownerId === identity.connectionId;
}
function grants(rows: unknown): readonly string[] | undefined {
    if (!Array.isArray(rows) || !rows.length) return undefined;
    const lines = rows.flatMap(row => Object.values(row as object));
    return lines.length === rows.length && lines.every(line => typeof line === 'string') ? lines.sort() as string[] : undefined;
}
export function reserveMySQLRaw(owner: MySQLResourceOwner, business: MySQLLease, options: ConnectionOptions,
    aliases: readonly string[], context: SqlExecutionContext) {
    const candidate = openRawCandidate({ ...options, multipleStatements: false }, context);
    const settled = (async () => {
        try { await candidate.ready; await candidate.clean(); }
        catch {
            // A connection that never completed admission cannot attest scope.
            await candidate.cancel();
            return;
        }
        try {
            const authorization = await business.controlled(context, async () => {
                const challenge = 'msq_raw_' + randomUUID();
                const [rows] = await business.query('SELECT GET_LOCK(?,0) AS acquired', [challenge], layout);
                if (Number(rows[0]?.acquired) !== 1) return false;
                try {
                    const [observed] = await candidate.connection.query(`SELECT @@server_uuid AS serverUUID,DATABASE() AS databaseName,
                        CURRENT_USER() AS accountName,CAST(CONNECTION_ID() AS CHAR) AS connectionId,
                        CAST(IS_USED_LOCK(?) AS CHAR) AS ownerId`, [challenge]);
                    const row = Array.isArray(observed) && observed.length === 1 ? observed[0] as unknown as Record<string, unknown> : undefined;
                    if (!sameScope(row, business.identity)) return false;
                    const [businessGrants] = await business.query('SHOW GRANTS');
                    const [rawGrants] = await candidate.connection.query('SHOW GRANTS');
                    const expected = grants(businessGrants), actual = grants(rawGrants);
                    return expected !== undefined && actual !== undefined && expected.length === actual.length
                        && expected.every((grant, index) => actual[index] === grant);
                } finally {
                    const [released] = await business.query('SELECT RELEASE_LOCK(?) AS released', [challenge], layout);
                    if (Number(released[0]?.released) !== 1) throw createError('CONNECTION_FAILED', 'MySQL raw peer challenge lock was not released');
                }
            });
            if (!authorization || owner.stopped) { await candidate.cancel(); return; }
            if (context.signal?.aborted || context.deadlineMs !== undefined && context.deadlineMs <= Date.now()) {
                await candidate.cancel();
                return;
            }
            candidate.finish();
            published.set(owner, { candidate, aliases });
        } catch (error) {
            try { await candidate.cancel(); }
            catch (cleanup) { throw combineCleanupFailure(error, cleanup, 'MySQL raw startup and cleanup failed'); }
            throw error;
        }
    })();
    return { settled, async close() { published.delete(owner); await candidate.cancel(); } };
}

export function rawMySQLSource(owner: MySQLResourceOwner, alias: string | undefined): MySQLNativeConnection {
    const raw = published.get(owner);
    if (owner.stopped || !raw || alias === undefined || !raw.aliases.includes(alias) || !raw.candidate.live()) {
        throw createError('INVALID_OPERATION', 'RAW_SCOPE_UNAVAILABLE', { reason: 'RAW_SCOPE_UNAVAILABLE' });
    }
    return raw.candidate.connection;
}
