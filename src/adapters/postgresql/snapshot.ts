import { createHash } from 'node:crypto';
import { failure } from './errors';
import type { PostgreSQLGate, QueryControl, QueryOutput, PgResult } from './driver-protocol';
import {PostgreSQLMetadataBudget,queryPostgreSQLMetadata} from './metadata-budget';

export interface SessionSnapshot {
    readonly database: string; readonly effectiveUser: string; readonly sessionUser: string; readonly backendPid: string;
    readonly databaseOid: string; readonly schema: string; readonly schemaOid: string; readonly roleOid: string; readonly settingsHash: string;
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
 (SELECT oid::pg_catalog.text FROM pg_catalog.pg_roles WHERE rolname OPERATOR(pg_catalog.=) current_user)`;

export async function readSessionSnapshot(gate: PostgreSQLGate, schema: string, control: QueryControl = {},budget=new PostgreSQLMetadataBudget()): Promise<SessionSnapshot> {
    if (!schema || schema.includes('\0')) throw failure('SCHEMA_NOT_NORMALIZED');
    const result = await queryPostgreSQLMetadata(gate,snapshotSql,[schema],control,budget);
    const row = result.rows[0];
    if (result.rows.length !== 1 || !row || row.length !== 14 || row[6] !== 'true'
        || row.slice(7, 13).some(value => value !== '0') || gate.status() !== 'I') throw failure('VISIBLE_NATIVE_SESSION_UNCLEAN');
    const [database, effectiveUser, sessionUser, backendPid, databaseOid, schemaOid] = row;
    const roleOid = row[13];
    if (typeof database !== 'string' || typeof effectiveUser !== 'string' || typeof sessionUser !== 'string'
        || typeof backendPid !== 'string' || typeof databaseOid !== 'string' || typeof schemaOid !== 'string' || typeof roleOid !== 'string') throw failure('VISIBLE_NATIVE_IDENTITY_MALFORMED');
    const settings=await queryPostgreSQLMetadata(gate,'SELECT name,setting,reset_val,source FROM pg_catalog.pg_settings ORDER BY name',[],control,budget);
    const hash=createHash('sha256');for(const setting of settings.rows){if(setting.length!==4||setting.some(value=>value!==null&&typeof value!=='string'))throw failure('VISIBLE_NATIVE_IDENTITY_MALFORMED');hash.update(JSON.stringify(setting));hash.update('\n');}
    if(gate.status()!=='I')throw failure('VISIBLE_NATIVE_SESSION_UNCLEAN');
    return Object.freeze({ database, effectiveUser, sessionUser, backendPid, databaseOid, schema, schemaOid, roleOid, settingsHash:hash.digest('hex') });
}
export function sameSessionSnapshot(left: SessionSnapshot, right: SessionSnapshot): boolean { return JSON.stringify(left) === JSON.stringify(right); }
