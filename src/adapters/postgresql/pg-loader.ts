import type { ClientConstructor, ConnectionConstructor, PgDriver, QueryConstructor } from './driver-protocol';
import { createRequire } from 'node:module';
import { createError } from '../../core/errors';

declare const MONSQLIZE_IMPORT_META_URL: string | undefined;
const pgRequire = createRequire(typeof MONSQLIZE_IMPORT_META_URL === 'string' ? MONSQLIZE_IMPORT_META_URL : __filename);

function record(value: unknown): Record<string, unknown> {
    if (!value || typeof value !== 'object') throw new TypeError('Invalid pinned PostgreSQL module');
    return value as Record<string, unknown>;
}
/** pg remains a normal packaged external dependency, never a path to this adapter's own source. */
export function loadPinnedDriver(): PgDriver {
    try {
    const pg: unknown = pgRequire('pg');
    const metadata: unknown = pgRequire('pg/package.json');
    const connection: unknown = pgRequire('pg/lib/connection.js');
    const module = record(pg);
    if (record(metadata).version !== '8.23.1' || typeof module.Client !== 'function' || typeof module.Query !== 'function'
        || typeof connection !== 'function') throw new Error('Pinned pg8.23.1 driver is unavailable');
    // Source/license digests are checked and recorded by build.cjs; no self-file read at runtime.
    return Object.freeze({ version: '8.23.1' as const, Client: module.Client as unknown as ClientConstructor,
        Query: module.Query as unknown as QueryConstructor, Connection: connection as unknown as ConnectionConstructor });
    } catch (cause) {
        throw createError('POSTGRESQL_DRIVER_UNAVAILABLE', 'The optional PostgreSQL driver pg8.23.1 is unavailable', { reason: 'OPTIONAL_DRIVER_UNAVAILABLE' }, cause instanceof Error ? cause : undefined);
    }
}
