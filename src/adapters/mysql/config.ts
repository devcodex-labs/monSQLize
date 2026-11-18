import type { MySQLCaptureOptions, MySQLConnectConfig, MySQLEndpoint } from '../../../types/sql-server';
import { normalizeCaptureBuffer, normalizeCaptureCollections } from '../../core/runtime/config-budgets';
import { normalizeServerConfig, normalizeServerEndpoint } from '../../core/runtime/config-server';
import { configEnum, configInteger, configRecord, invalidConfig, validateConfiguration } from '../../core/runtime/config-values';

const endpointProfile = { defaultPort: 3306, socketPort: false };

function capture(value: unknown, field: string): MySQLCaptureOptions {
    const input = configRecord(value === undefined ? {} : value, field,
        ['mode', 'pollIntervalMS', 'maxLagMS', 'retentionMS', 'maxBytes', 'source', 'serverId', 'position', 'collections']);
    const buffer = normalizeCaptureBuffer(input, field, 'off');
    const enabled = buffer.mode !== 'off';
    if (enabled && input.source === undefined) invalidConfig(`${field}.source`, 'CAPTURE_SOURCE_REQUIRED');
    if (enabled && input.serverId === undefined) invalidConfig(`${field}.serverId`, 'SERVER_ID_REQUIRED');
    const result: MySQLCaptureOptions = {
        ...buffer, position: configEnum(input.position, `${field}.position`, ['file', 'gtid'], 'file'),
    };
    if (input.source !== undefined) {
        result.source = normalizeServerEndpoint(input.source, `${field}.source`, endpointProfile) as MySQLEndpoint;
    }
    if (input.serverId !== undefined) {
        result.serverId = configInteger(input.serverId, `${field}.serverId`, 1, 1, 4294967295);
    }
    const collections = normalizeCaptureCollections(input.collections, `${field}.collections`, enabled);
    if (collections !== undefined) result.collections = collections;
    return result;
}

export function normalizeMySQLConfig(value: unknown, database?: string): MySQLConnectConfig {
    // Shape is proved here; native connection identity and physical metadata are checked on connect.
    return validateConfiguration('mysql', () => normalizeServerConfig(value, database, { ...endpointProfile, capture })) as unknown as MySQLConnectConfig;
}
