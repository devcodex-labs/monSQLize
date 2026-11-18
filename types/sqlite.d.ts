import type { SQLiteNativeConnection } from './sqlite-native';
import type { DatabaseCaptureBufferOptions, DatabaseExecutionLimits, DatabaseMaintenanceOptions, SqlTableMapping } from './sql-common';

export type SQLiteSource =
    | { filename: string; memory?: never; connection?: never; ownership?: never }
    | { memory: true | { name: string }; filename?: never; connection?: never; ownership?: never }
    | { connection: SQLiteNativeConnection; ownership?: 'borrowed' | 'owned'; filename?: never; memory?: never };

export type SQLiteValueKind = 'string' | 'number' | 'bigint' | 'boolean' | 'date' | 'objectId' | 'binary' | 'json';

export type SQLiteTableMapping = SqlTableMapping<SQLiteValueKind>;

export type SQLiteMapping = { mode: 'document'; table?: string } | SQLiteTableMapping;

export type SQLiteCaptureOptions = DatabaseCaptureBufferOptions;

/** SQLite configuration uses the same root methods as the other backends. */
export interface SQLiteConnectConfig {
    source: SQLiteSource;
    readonly?: boolean;
    create?: boolean;
    busyTimeoutMS?: number;
    journalMode?: 'wal' | 'delete';
    synchronous?: 'full' | 'normal';
    foreignKeys?: boolean;
    databases?: Record<string, SQLiteSource>;
    mappings?: Record<string, SQLiteMapping>;
    extensions?: Array<{ id: string; path: string; sha256: string }>;
    maintenance?: DatabaseMaintenanceOptions;
    capture?: SQLiteCaptureOptions;
    allowDropDatabase?: boolean;
    execution?: DatabaseExecutionLimits;
}
