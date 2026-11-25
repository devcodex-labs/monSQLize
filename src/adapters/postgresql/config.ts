import type { PostgreSQLCaptureOptions, PostgreSQLConnectConfig, PostgreSQLEndpoint } from '../../../types/sql-server';
import { normalizeCaptureBuffer, normalizeCaptureCollections } from '../../core/runtime/config-budgets';
import { normalizeServerConfig, normalizeServerEndpoint, type ServerEndpointProfile } from '../../core/runtime/config-server';
import { configEnum, configName, configRecord, invalidConfig, validateConfiguration } from '../../core/runtime/config-values';
import { isPostgreSQLPhysicalName } from './physical-name';

function normalizePhysicalName(value:unknown,field:string,reserved=false):string{
    const name=configName(value,field,{allowWhitespace:true,identifier:reserved});
    if(!isPostgreSQLPhysicalName(name))invalidConfig(field,'EXACT_POSTGRESQL_NAME_REQUIRED');
    return name;
}
export const postgreSQLEndpointProfile=Object.freeze({
    defaultPort:5432,socketPort:true,
    physicalName:(value:unknown,field:string,kind:'database'|'user'|'schema')=>normalizePhysicalName(value,field,kind==='schema'),
}) satisfies ServerEndpointProfile;
const endpointProfile=postgreSQLEndpointProfile;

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
    if (input.publication !== undefined) result.publication = normalizePhysicalName(input.publication, `${field}.publication`,true);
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
