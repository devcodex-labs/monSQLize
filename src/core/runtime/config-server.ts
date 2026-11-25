import path from 'node:path';
import { isIP } from 'node:net';
import { configBoolean, configEnum, configInteger, configName, configRecord, invalidConfig } from './config-values';
import { normalizeDatabaseBudgets } from './config-budgets';
import { normalizeSqlMapping } from './config-mapping';
import type { ServerTLSOptions, ServerValueKind } from '../../../types/sql-server';

export interface ServerEndpointProfile {
    defaultPort: number;
    socketPort: boolean;
    physicalName?(value:unknown,field:string,kind:'database'|'user'|'schema'):string;
}

interface NormalizedEndpoint {
    host?: string;
    socketPath?: string;
    port?: number;
    database: string;
    user: string;
    password?: string;
    tls?: ServerTLSOptions;
}

function tlsOptions(value: unknown, field: string): ServerTLSOptions {
    const input = configRecord(value === undefined ? { mode: 'verify-full' } : value, field, ['mode', 'ca', 'cert', 'key']);
    const mode = configEnum(input.mode, `${field}.mode`, ['verify-full', 'disable']);
    if ((input.cert === undefined) !== (input.key === undefined)) invalidConfig(field, 'TLS_CERT_KEY_PAIR_REQUIRED');
    const result: ServerTLSOptions = { mode };
    for (const name of ['ca', 'cert', 'key'] as const) {
        if (input[name] !== undefined) {
            if (mode === 'disable') invalidConfig(`${field}.${name}`, 'TLS_DISABLED_CERTIFICATE_FORBIDDEN');
            result[name] = configName(input[name], `${field}.${name}`);
        }
    }
    return result;
}

/** Shared endpoint shape, with explicit transport differences supplied by its adapter. */
export function normalizeServerEndpoint(value: unknown, field: string, profile: ServerEndpointProfile): NormalizedEndpoint {
    const input = configRecord(value, field, ['host', 'socketPath', 'port', 'database', 'user', 'password', 'tls']);
    if ((input.host === undefined) === (input.socketPath === undefined)) invalidConfig(field, 'TRANSPORT_BRANCH_REQUIRED');
    const result: NormalizedEndpoint = {
        database: profile.physicalName?profile.physicalName(input.database,`${field}.database`,'database'):configName(input.database, `${field}.database`),
        user: profile.physicalName?profile.physicalName(input.user,`${field}.user`,'user'):configName(input.user, `${field}.user`),
    };
    if (input.password !== undefined) {
        if (typeof input.password !== 'string' || input.password.includes('\0')) invalidConfig(`${field}.password`, 'PASSWORD_STRING_REQUIRED');
        result.password = input.password;
    }
    if (input.host !== undefined) {
        const host = configName(input.host, `${field}.host`);
        if (!isIP(host) && /[\s/:?#@]/.test(host)) invalidConfig(`${field}.host`, 'HOST_NAME_OR_IP_REQUIRED');
        result.host = host;
        result.port = configInteger(input.port, `${field}.port`, profile.defaultPort, 1, 65535);
        result.tls = tlsOptions(input.tls, `${field}.tls`);
    } else {
        const socketPath = configName(input.socketPath, `${field}.socketPath`);
        if (!path.isAbsolute(socketPath)) invalidConfig(`${field}.socketPath`, 'ABSOLUTE_SOCKET_PATH_REQUIRED');
        if (input.tls !== undefined) invalidConfig(`${field}.tls`, 'SOCKET_TLS_FORBIDDEN');
        if (!profile.socketPort && input.port !== undefined) invalidConfig(`${field}.port`, 'SOCKET_PORT_FORBIDDEN');
        result.socketPath = socketPath;
        if (profile.socketPort) result.port = configInteger(input.port, `${field}.port`, profile.defaultPort, 1, 65535);
    }
    return result;
}

function serverSource(value: unknown, field: string, profile: ServerEndpointProfile) {
    const input = configRecord(value, field, ['endpoint', 'connection', 'ownership']);
    if ((input.endpoint === undefined) === (input.connection === undefined)) invalidConfig(field, 'SOURCE_BRANCH_REQUIRED');
    if (input.endpoint !== undefined) {
        if (input.ownership !== undefined) invalidConfig(`${field}.ownership`, 'INJECTION_ONLY_FIELD');
        return { endpoint: normalizeServerEndpoint(input.endpoint, `${field}.endpoint`, profile) };
    }
    if (input.connection === null || typeof input.connection !== 'object') invalidConfig(`${field}.connection`, 'NATIVE_CONNECTION_REQUIRED');
    return { connection: input.connection,
        ownership: configEnum(input.ownership, `${field}.ownership`, ['borrowed', 'owned'], 'borrowed') };
}

const serverKinds: readonly ServerValueKind[] = ['string', 'number', 'bigint', 'boolean', 'date', 'objectId',
    'binary', 'json', 'decimal-string', 'date-string', 'local-datetime-string'];

export interface ServerConfigProfile<Capture> extends ServerEndpointProfile {
    schemaDefault?: string;
    capture(value: unknown, field: string): Capture;
}

/** Pure configuration snapshot. Drivers and physical source verification remain inside each adapter. */
export function normalizeServerConfig<Capture>(value: unknown, database: string | undefined, profile: ServerConfigProfile<Capture>) {
    if (database !== undefined) configName(database, 'database');
    const allowed = ['source', 'databases', 'readonly', 'connectTimeoutMS', 'maxConnections', 'mappings',
        'allowDropDatabase', 'execution', 'maintenance', 'capture'];
    if (profile.schemaDefault !== undefined) allowed.push('schema');
    const input = configRecord(value, 'config', allowed);
    const source = serverSource(input.source, 'config.source', profile);
    const defaultDatabase = database ?? source.endpoint?.database;
    const databases: Record<string, { source: ReturnType<typeof serverSource>; schema?: string; capture: Capture }> = Object.create(null);
    for (const [name, value] of Object.entries(configRecord(input.databases === undefined ? {} : input.databases, 'config.databases'))) {
        configName(name, 'config.databases');
        if (name === defaultDatabase) invalidConfig('config.databases', 'DEFAULT_DATABASE_REDEFINED');
        const field = `config.databases.${name}`;
        const fields = profile.schemaDefault === undefined ? ['source', 'capture'] : ['source', 'schema', 'capture'];
        const declaration = configRecord(value, field, fields);
        databases[name] = {
            source: serverSource(declaration.source, `${field}.source`, profile),
            ...(profile.schemaDefault === undefined ? {} : { schema: profile.physicalName?profile.physicalName(declaration.schema===undefined?profile.schemaDefault:declaration.schema,`${field}.schema`,'schema'):configName(declaration.schema === undefined ? profile.schemaDefault : declaration.schema, `${field}.schema`, { identifier: true }) }),
            capture: profile.capture(declaration.capture, `${field}.capture`),
        };
    }
    const mappings = Object.create(null) as Record<string, ReturnType<typeof normalizeSqlMapping<ServerValueKind>>>;
    for (const [key, value] of Object.entries(configRecord(input.mappings === undefined ? {} : input.mappings, 'config.mappings'))) {
        let names: unknown;
        try { names = JSON.parse(key); } catch { invalidConfig('config.mappings', 'CANONICAL_MAPPING_KEY_REQUIRED'); }
        if (!Array.isArray(names) || names.length !== 2 || names.some(name => typeof name !== 'string' || !name.length || name.includes('\0')) || !names[1].trim() || JSON.stringify(names) !== key) {
            invalidConfig('config.mappings', 'CANONICAL_MAPPING_KEY_REQUIRED');
        }
        if(!names[0].trim()){
            const inferred=database===undefined&&(source.connection!==undefined||names[0]===source.endpoint?.database);
            if(!inferred||!profile.physicalName)invalidConfig('config.mappings','CANONICAL_MAPPING_KEY_REQUIRED');
            profile.physicalName(names[0],'config.mappings','database');
        }
        mappings[key] = normalizeSqlMapping(value, `config.mappings.${key}`, serverKinds, { requireKeyCodecs: true, allowWritable: true });
    }
    const injected = source.connection !== undefined;
    const maxConnections = configInteger(input.maxConnections, 'config.maxConnections', injected ? 1 : 10, 1, 1000);
    if (injected && maxConnections !== 1) invalidConfig('config.maxConnections', 'INJECTED_CONNECTION_LIMIT');
    return {
        source, databases, mappings,
        ...(profile.schemaDefault === undefined ? {} : { schema: profile.physicalName?profile.physicalName(input.schema===undefined?profile.schemaDefault:input.schema,'config.schema','schema'):configName(input.schema === undefined ? profile.schemaDefault : input.schema, 'config.schema', { identifier: true }) }),
        readonly: configBoolean(input.readonly, 'config.readonly', false),
        connectTimeoutMS: configInteger(input.connectTimeoutMS, 'config.connectTimeoutMS', 10000, 1, 300000),
        maxConnections,
        allowDropDatabase: configBoolean(input.allowDropDatabase, 'config.allowDropDatabase', false),
        capture: profile.capture(input.capture, 'config.capture'),
        ...normalizeDatabaseBudgets(input, 'config'),
    };
}
