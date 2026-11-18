import type { DatabaseCaptureBufferOptions, DatabaseExecutionLimits, DatabaseMaintenanceOptions, SqlTableMapping } from './sql-common';

export interface ServerTLSOptions {
    mode: 'verify-full' | 'disable';
    ca?: string;
    cert?: string;
    key?: string;
}

interface EndpointCredentials {
    database: string;
    user: string;
    password?: string;
}

export type PostgreSQLEndpoint = EndpointCredentials & (
    | { host: string; port?: number; tls?: ServerTLSOptions; socketPath?: never }
    | { socketPath: string; port?: number; host?: never; tls?: never }
);

export type MySQLEndpoint = EndpointCredentials & (
    | { host: string; port?: number; tls?: ServerTLSOptions; socketPath?: never }
    | { socketPath: string; port?: never; host?: never; tls?: never }
);

/** Portable type surface; actual native identity and exclusive handoff are verified on connect. */
export interface PostgreSQLNativeConnection {
    query(...args: any[]): unknown;
    end(...args: any[]): unknown;
}

export interface MySQLNativeConnection {
    query(...args: any[]): unknown;
    execute(...args: any[]): unknown;
    end(...args: any[]): unknown;
}

export type ServerSource<Endpoint, Connection> =
    | { endpoint: Endpoint; connection?: never; ownership?: never }
    | { connection: Connection; ownership?: 'borrowed' | 'owned'; endpoint?: never };

export type PostgreSQLSource = ServerSource<PostgreSQLEndpoint, PostgreSQLNativeConnection>;
export type MySQLSource = ServerSource<MySQLEndpoint, MySQLNativeConnection>;

export type ServerValueKind = 'string' | 'number' | 'bigint' | 'boolean' | 'date' | 'objectId'
    | 'binary' | 'json' | 'decimal-string' | 'date-string' | 'local-datetime-string';

export interface ServerTableMapping extends SqlTableMapping<ServerValueKind> {
    key: { columns: string[]; kind: 'scalar' | 'compound'; codecs: ServerValueKind[] };
    writable?: boolean;
}

export type ServerMapping = { mode: 'document'; table?: string } | ServerTableMapping;

interface ServerCaptureOptions<Endpoint> extends DatabaseCaptureBufferOptions {
    source?: Endpoint;
    collections?: string[];
}

export interface PostgreSQLCaptureOptions extends ServerCaptureOptions<PostgreSQLEndpoint> {
    publication?: string;
    slot?: string;
    slotOwnership?: 'borrowed' | 'owned';
}

export interface MySQLCaptureOptions extends ServerCaptureOptions<MySQLEndpoint> {
    serverId?: number;
    position?: 'file' | 'gtid';
}

export interface ServerConnectConfig<Source, Capture, Registration> {
    source: Source;
    databases?: Record<string, Registration>;
    readonly?: boolean;
    connectTimeoutMS?: number;
    maxConnections?: number;
    mappings?: Record<string, ServerMapping>;
    allowDropDatabase?: boolean;
    execution?: DatabaseExecutionLimits;
    maintenance?: DatabaseMaintenanceOptions;
    capture?: Capture;
}

export interface PostgreSQLDatabaseConfig {
    source: PostgreSQLSource;
    schema?: string;
    capture?: PostgreSQLCaptureOptions;
}

export interface MySQLDatabaseConfig {
    source: MySQLSource;
    capture?: MySQLCaptureOptions;
}

export interface PostgreSQLConnectConfig extends ServerConnectConfig<PostgreSQLSource, PostgreSQLCaptureOptions, PostgreSQLDatabaseConfig> {
    schema?: string;
}

export type MySQLConnectConfig = ServerConnectConfig<MySQLSource, MySQLCaptureOptions, MySQLDatabaseConfig>;
