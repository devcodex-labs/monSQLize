import path from 'node:path';
import type { SQLiteConnectConfig, SQLiteMapping, SQLiteSource, SQLiteValueKind } from '../../../types/sqlite';
import type { SQLiteNativeConnection } from '../../../types/sqlite-native';
import { configArray, configBoolean, configEnum, configInteger, configName, configRecord, invalidConfig, validateConfiguration } from '../../core/runtime/config-values';
import { normalizeSqlMapping } from '../../core/runtime/config-mapping';
import { normalizeCaptureBuffer, normalizeDatabaseBudgets } from '../../core/runtime/config-budgets';

const kinds: readonly SQLiteValueKind[] = ['string', 'number', 'bigint', 'boolean', 'date', 'objectId', 'binary', 'json'];
const sourceFields = ['filename', 'memory', 'connection', 'ownership'];

function source(value: unknown, field: string): SQLiteSource {
    const input = configRecord(value, field, sourceFields);
    const branches = ['filename', 'memory', 'connection'].filter(key => input[key] !== undefined);
    if (branches.length !== 1) invalidConfig(field, 'SOURCE_BRANCH_REQUIRED');
    if (input.connection !== undefined) {
        if (input.connection === null || typeof input.connection !== 'object') invalidConfig(`${field}.connection`, 'NATIVE_CONNECTION_REQUIRED');
        return { connection: input.connection as SQLiteNativeConnection,
            ownership: configEnum(input.ownership, `${field}.ownership`, ['borrowed', 'owned'], 'borrowed') };
    }
    if (input.ownership !== undefined) invalidConfig(`${field}.ownership`, 'INJECTION_ONLY_FIELD');
    if (input.filename !== undefined) {
        const filename = configName(input.filename, `${field}.filename`, { allowWhitespace: true });
        if (filename.startsWith('file:') || filename === ':memory:') invalidConfig(`${field}.filename`, 'FILE_PATH_REQUIRED');
        return { filename: path.resolve(filename) };
    }
    if (input.memory === true) return { memory: true };
    const memory = configRecord(input.memory, `${field}.memory`, ['name']);
    return { memory: { name: configName(memory.name, `${field}.memory.name`, { allowWhitespace: true }) } };
}

/** Construction-time snapshot. File, catalog, extension and native identity checks run on connect. */
function snapshotConfig(value: unknown, database: string): SQLiteConnectConfig {
    configName(database, 'database');
    const input = configRecord(value, 'config', ['source', 'readonly', 'create', 'busyTimeoutMS', 'journalMode',
        'synchronous', 'foreignKeys', 'databases', 'mappings', 'extensions', 'maintenance', 'capture', 'allowDropDatabase', 'execution']);
    const selectedSource = source(input.source, 'config.source');
    const readonly = configBoolean(input.readonly, 'config.readonly', false);
    const create = configBoolean(input.create, 'config.create', !readonly);
    if (readonly && create) invalidConfig('config.create', 'READONLY_CREATE_CONFLICT');
    const databases: Record<string, SQLiteSource> = Object.create(null);
    for (const [name, value] of Object.entries(configRecord(input.databases === undefined ? {} : input.databases, 'config.databases'))) {
        configName(name, 'config.databases');
        if (name === database) invalidConfig('config.databases', 'DEFAULT_DATABASE_REDEFINED');
        databases[name] = source(value, `config.databases.${name}`);
    }
    if (input.journalMode !== undefined && [selectedSource, ...Object.values(databases)].some(value => 'memory' in value)) {
        invalidConfig('config.journalMode', 'MEMORY_JOURNAL_FIXED');
    }
    const mappings: Record<string, SQLiteMapping> = Object.create(null);
    for (const [key, value] of Object.entries(configRecord(input.mappings === undefined ? {} : input.mappings, 'config.mappings'))) {
        let names: unknown;
        try { names = JSON.parse(key); } catch { invalidConfig('config.mappings', 'CANONICAL_MAPPING_KEY_REQUIRED'); }
        if (!Array.isArray(names) || names.length !== 2 || names.some(name => typeof name !== 'string' || !name.trim() || name.includes('\0')) || JSON.stringify(names) !== key) {
            invalidConfig('config.mappings', 'CANONICAL_MAPPING_KEY_REQUIRED');
        }
        if (names[0] !== database && !Object.prototype.hasOwnProperty.call(databases, names[0])) invalidConfig('config.mappings', 'DATABASE_NOT_REGISTERED');
        mappings[key] = normalizeSqlMapping(value, `config.mappings.${key}`, kinds, { allowWhitespaceIdentifiers: true });
    }
    const extensions = configArray(input.extensions === undefined ? [] : input.extensions, 'config.extensions').map((value, index) => {
        const field = `config.extensions[${index}]`;
        const extension = configRecord(value, field, ['id', 'path', 'sha256']);
        const filename = configName(extension.path, `${field}.path`);
        if (!path.isAbsolute(filename)) invalidConfig(`${field}.path`, 'ABSOLUTE_PATH_REQUIRED');
        if (typeof extension.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(extension.sha256)) invalidConfig(`${field}.sha256`, 'SHA256_REQUIRED');
        return { id: configName(extension.id, `${field}.id`), path: filename, sha256: extension.sha256 };
    });
    if (new Set(extensions.map(extension => extension.id)).size !== extensions.length) invalidConfig('config.extensions', 'DUPLICATE_EXTENSION_ID');
    const capture = configRecord(input.capture === undefined ? {} : input.capture, 'config.capture', ['mode', 'pollIntervalMS', 'maxLagMS', 'retentionMS', 'maxBytes']);
    return {
        source: selectedSource, readonly, create, databases, mappings, extensions,
        busyTimeoutMS: configInteger(input.busyTimeoutMS, 'config.busyTimeoutMS', 5000, 0, 300000),
        ...(input.journalMode === undefined && 'memory' in selectedSource ? {} : {
            journalMode: configEnum(input.journalMode, 'config.journalMode', ['wal', 'delete'], 'wal'),
        }),
        synchronous: configEnum(input.synchronous, 'config.synchronous', ['full', 'normal'], 'full'),
        foreignKeys: configBoolean(input.foreignKeys, 'config.foreignKeys', true),
        allowDropDatabase: configBoolean(input.allowDropDatabase, 'config.allowDropDatabase', false),
        capture: normalizeCaptureBuffer(capture, 'config.capture', 'on-demand'),
        ...normalizeDatabaseBudgets(input, 'config'),
    };
}

export function normalizeSQLiteConfig(value: unknown, database: string): SQLiteConnectConfig {
    return validateConfiguration('sqlite', () => snapshotConfig(value, database));
}
