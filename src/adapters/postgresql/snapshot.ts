import { createHash } from 'node:crypto';
import { failure } from './errors';
import type { PostgreSQLGate, QueryControl, QueryOutput, PgResult } from './driver-protocol';

export interface SessionSnapshot {
    readonly database: string; readonly effectiveUser: string; readonly sessionUser: string; readonly backendPid: string;
    readonly databaseOid: string; readonly schema: string; readonly schemaOid: string; readonly settingsHash: string;
}
export function singleResult(output: QueryOutput): PgResult { if (Array.isArray(output)) throw failure('MULTI_RESULT_REQUIRES_SQL_OWNER'); return output; }
export const snapshotSql = `SELECT pg_catalog.current_database()::pg_catalog.text,current_user::pg_catalog.text,session_user::pg_catalog.text,
 pg_catalog.pg_backend_pid()::pg_catalog.text,
 (SELECT oid::pg_catalog.text FROM pg_catalog.pg_database WHERE datname OPERATOR(pg_catalog.=) pg_catalog.current_database()),
 (SELECT oid::pg_catalog.text FROM pg_catalog.pg_namespace WHERE nspname OPERATOR(pg_catalog.=) $1),
 pg_catalog.has_schema_privilege($1,'USAGE')::pg_catalog.text,
 (SELECT pg_catalog.count(*)::pg_catalog.text FROM pg_catalog.pg_prepared_statements),
 (SELECT pg_catalog.count(*)::pg_catalog.text FROM pg_catalog.pg_cursors WHERE name OPERATOR(pg_catalog.<>) ''),
 (SELECT pg_catalog.count(*)::pg_catalog.text FROM (
   SELECT oid FROM pg_catalog.pg_class WHERE relnamespace OPERATOR(pg_catalog.=) pg_catalog.pg_my_temp_schema()
   UNION ALL SELECT oid FROM pg_catalog.pg_proc WHERE pronamespace OPERATOR(pg_catalog.=) pg_catalog.pg_my_temp_schema()
   UNION ALL SELECT oid FROM pg_catalog.pg_type WHERE typnamespace OPERATOR(pg_catalog.=) pg_catalog.pg_my_temp_schema()) AS temporary_objects),
 (SELECT pg_catalog.count(*)::pg_catalog.text FROM pg_catalog.pg_locks
   WHERE pid OPERATOR(pg_catalog.=) pg_catalog.pg_backend_pid() AND locktype OPERATOR(pg_catalog.=) 'advisory'),
 (SELECT pg_catalog.count(*)::pg_catalog.text FROM pg_catalog.pg_listening_channels()),
 (SELECT pg_catalog.count(*)::pg_catalog.text FROM pg_catalog.pg_settings WHERE source OPERATOR(pg_catalog.=) 'session'),
 (SELECT pg_catalog.json_agg(pg_catalog.json_build_array(name,setting,reset_val,source) ORDER BY name)::pg_catalog.text FROM pg_catalog.pg_settings)`;

export async function readSessionSnapshot(gate: PostgreSQLGate, schema: string, control: QueryControl = {}): Promise<SessionSnapshot> {
    if (!schema || schema.includes('\0')) throw failure('SCHEMA_NOT_NORMALIZED');
    const result = singleResult(await gate.query(snapshotSql, [schema], control));
    const row = result.rows[0];
    if (result.rows.length !== 1 || !row || row.length !== 14 || row[6] !== 'true'
        || row.slice(7, 13).some(value => value !== '0') || typeof row[13] !== 'string' || gate.status() !== 'I') throw failure('VISIBLE_NATIVE_SESSION_UNCLEAN');
    const [database, effectiveUser, sessionUser, backendPid, databaseOid, schemaOid] = row;
    if (typeof database !== 'string' || typeof effectiveUser !== 'string' || typeof sessionUser !== 'string'
        || typeof backendPid !== 'string' || typeof databaseOid !== 'string' || typeof schemaOid !== 'string') throw failure('VISIBLE_NATIVE_IDENTITY_MALFORMED');
    return Object.freeze({ database, effectiveUser, sessionUser, backendPid, databaseOid, schema, schemaOid,
        settingsHash: createHash('sha256').update(row[13]).digest('hex') });
}
export function sameSessionSnapshot(left: SessionSnapshot, right: SessionSnapshot): boolean { return JSON.stringify(left) === JSON.stringify(right); }
