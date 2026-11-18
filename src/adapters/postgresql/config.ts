import type { PostgreSQLCaptureOptions, PostgreSQLConnectConfig, PostgreSQLEndpoint } from '../../../types/sql-server';
import { normalizeCaptureBuffer, normalizeCaptureCollections } from '../../core/runtime/config-budgets';
import { normalizeServerConfig, normalizeServerEndpoint } from '../../core/runtime/config-server';
import { configEnum, configName, configRecord, invalidConfig, validateConfiguration } from '../../core/runtime/config-values';

const endpointProfile = { defaultPort: 5432, socketPort: true };

function capture(value: unknown, field: string): PostgreSQLCaptureOptions {
    const input = configRecord(value === undefined ? {} : value, field,
        ['mode', 'pollIntervalMS', 'maxLagMS', 'retentionMS', 'maxBytes', 'source', 'publication', 'slot', 'slotOwnership', 'collections']);
    const buffer = normalizeCaptureBuffer(input, field, 'off');
    const enabled = buffer.mode !== 'off';
    if (enabled && input.source === undefined) invalidConfig(`${field}.source`, 'CAPTURE_SOURCE_REQUIRED');
    if (enabled && input.publication === undefined) invalidConfig(`${field}.publication`, 'PUBLICATION_REQUIRED');
    if (enabled && input.slot === undefined) invalidConfig(`${field}.slot`, 'SLOT_REQUIRED');
    const result: PostgreSQLCaptureOptions = {
        ...buffer,
        slotOwnership: configEnum(input.slotOwnership, `${field}.slotOwnership`, ['borrowed', 'owned'], 'borrowed'),
    };
    if (input.source !== undefined) {
        result.source = normalizeServerEndpoint(input.source, `${field}.source`, endpointProfile) as PostgreSQLEndpoint;
    }
    if (input.publication !== undefined) result.publication = configName(input.publication, `${field}.publication`, { identifier: true });
    if (input.slot !== undefined) result.slot = configName(input.slot, `${field}.slot`, { identifier: true });
    const collections = normalizeCaptureCollections(input.collections, `${field}.collections`, enabled);
    if (collections !== undefined) result.collections = collections;
    return result;
}

export function normalizePostgreSQLConfig(value: unknown, database?: string): PostgreSQLConnectConfig {
    // Shape is proved here; native connection identity and physical metadata are checked on connect.
    return validateConfiguration('postgresql', () => normalizeServerConfig(value, database, {
        ...endpointProfile, schemaDefault: 'public', capture,
    })) as unknown as PostgreSQLConnectConfig;
}
