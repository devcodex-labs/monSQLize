import {types} from 'node:util';
import {createError} from '../../core/errors';
import {claimLogicalAliases, type LogicalAlias} from '../../core/runtime/logical-alias';
import {quoteIdentifier} from './compiler';

export interface MySQLCatalogObject {
    readonly generation: string;
    readonly physicalName: string;
    readonly codecVersion: 1;
    readonly aliases: readonly LogicalAlias[];
}
export interface MySQLCatalogManifest {
    readonly format: 1;
    readonly generation: string;
    readonly serverUUID: string;
    readonly database: string;
    readonly objects: readonly MySQLCatalogObject[];
}
export interface MySQLManifestLimits { readonly maxBytes: number; readonly maxRows: number; }
export interface MySQLManifestScope { readonly serverUUID: string; readonly database: string; }
const authentic = new WeakMap<MySQLCatalogManifest, {readonly rows: number; readonly encodedBytes: number}>();
const uuid = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value);
const utf8 = new TextDecoder('utf-8', {fatal: true});
function malformed(message: string): never { throw createError('MAPPING_STALE', message); }
function record(value: unknown, fields: readonly string[]): Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value) || types.isProxy(value)) return malformed('MySQL catalog manifest record is malformed');
    const keys = Reflect.ownKeys(value);
    if (keys.length !== fields.length || fields.some(field => !keys.includes(field))) return malformed('MySQL catalog manifest fields changed');
    const result: Record<string, unknown> = Object.create(null);
    for (const field of fields) {
        const descriptor = Object.getOwnPropertyDescriptor(value, field);
        if (!descriptor || !('value' in descriptor)) return malformed('MySQL catalog manifest data fields are required');
        result[field] = descriptor.value;
    }
    return result;
}
function limits(value: MySQLManifestLimits): void {
    if (!Number.isSafeInteger(value.maxBytes) || value.maxBytes < 1 || !Number.isSafeInteger(value.maxRows) || value.maxRows < 1) {
        throw createError('INVALID_ARGUMENT', 'MySQL catalog manifest limits must be positive exact integers');
    }
}
function physicalName(value: string): void {
    try { quoteIdentifier(value); }
    catch (cause) { throw createError('MAPPING_STALE', 'MySQL catalog physical identifier is malformed', undefined, cause as Error); }
}
function stringBytes(value: string): number {
    let bytes = 2;
    for (let index = 0; index < value.length; index++) {
        const code = value.charCodeAt(index);
        if (code === 34 || code === 92 || code === 8 || code === 9 || code === 10 || code === 12 || code === 13) bytes += 2;
        else if (code < 32) bytes += 6;
        else if (code < 128) bytes++;
        else if (code < 2048) bytes += 2;
        else if (code >= 0xd800 && code <= 0xdbff) {
            const low = value.charCodeAt(index + 1);
            if (low >= 0xdc00 && low <= 0xdfff) { bytes += 4; index++; } else bytes += 6;
        } else bytes += code >= 0xdc00 && code <= 0xdfff ? 6 : 3;
    }
    return bytes;
}
/** Only the detached fixed-format tree reaches this counter. It computes
 * canonical UTF-8 size without allocating an over-budget JSON string/buffer. */
function encodedBytes(value: unknown): number {
    if (typeof value === 'string') return stringBytes(value);
    if (value === 1) return 1;
    if (Array.isArray(value)) return 2 + Math.max(0, value.length - 1) + value.reduce((sum, item) => sum + encodedBytes(item), 0);
    if (value && typeof value === 'object') {
        const entries = Object.entries(value);
        return 2 + Math.max(0, entries.length - 1) + entries.reduce((sum, [key, item]) => sum + stringBytes(key) + 1 + encodedBytes(item), 0);
    }
    throw createError('INVALID_OPERATION', 'MySQL catalog manifest has an unsupported internal value');
}

/** The fixed PK=1 row is the complete metadata authority. Counters and business
 * data are separate; no InnoDB table id or durable deployment proof is invented. */
function validate(value: unknown, scope: MySQLManifestScope, allowance: MySQLManifestLimits): MySQLCatalogManifest {
    const root = record(value, ['format', 'generation', 'serverUUID', 'database', 'objects']);
    if (root.format !== 1 || !uuid(root.generation) || root.serverUUID !== scope.serverUUID || root.database !== scope.database
        || !uuid(root.serverUUID) || typeof root.database !== 'string') return malformed('MySQL catalog registration identity changed');
    physicalName(root.database);
    if (!Array.isArray(root.objects) || types.isProxy(root.objects)) return malformed('MySQL catalog object directory is malformed');
    let rows = 1;
    const reserve = (count: number) => {
        if (count > allowance.maxRows - rows) throw createError('RESOURCE_LIMIT', 'MySQL catalog manifest exceeds its metadata row allowance', {resource: 'metadata'});
        rows += count;
    };
    reserve(root.objects.length);
    const names = new Set<string>(), generations = new Set<string>(), aliases = new Set<string>(), objects: MySQLCatalogObject[] = [];
    for (const raw of root.objects) {
        const entry = record(raw, ['generation', 'physicalName', 'codecVersion', 'aliases']);
        if (!uuid(entry.generation) || typeof entry.physicalName !== 'string' || entry.codecVersion !== 1) return malformed('MySQL catalog object registration is malformed');
        physicalName(entry.physicalName);
        if (names.has(entry.physicalName) || generations.has(entry.generation)) return malformed('MySQL catalog object registration is ambiguous');
        names.add(entry.physicalName); generations.add(entry.generation);
        if (!Array.isArray(entry.aliases) || types.isProxy(entry.aliases) || !entry.aliases.length) return malformed('MySQL catalog aliases are malformed');
        reserve(entry.aliases.length); claimLogicalAliases(entry.aliases, aliases);
        const copied = entry.aliases.map(alias => Object.freeze({context: alias.context as string, database: alias.database as string, collection: alias.collection as string}));
        objects.push(Object.freeze({generation: entry.generation, physicalName: entry.physicalName, codecVersion: 1, aliases: Object.freeze(copied)}));
    }
    const manifest: MySQLCatalogManifest = Object.freeze({format: 1, generation: root.generation, serverUUID: root.serverUUID, database: root.database, objects: Object.freeze(objects)});
    const size = encodedBytes(manifest);
    if (size > allowance.maxBytes) throw createError('RESOURCE_LIMIT', 'MySQL catalog manifest exceeds its metadata byte allowance', {resource: 'metadata'});
    authentic.set(manifest, {rows, encodedBytes: size}); return manifest;
}

/** The caller must charge native wire work before fetching this bounded row.
 * JSON.parse defines value semantics; original whitespace, key ordering, escapes
 * and raw bytes are not preserved for an optimistic CAS or source fingerprint. */
export function decodeMySQLCatalogManifest(bytes: unknown, scope: MySQLManifestScope, allowance: MySQLManifestLimits): MySQLCatalogManifest {
    limits(allowance);
    if (!(bytes instanceof Uint8Array) || types.isProxy(bytes)) return malformed('MySQL catalog manifest must be binary UTF-8');
    if (bytes.byteLength > allowance.maxBytes) throw createError('RESOURCE_LIMIT', 'MySQL catalog manifest exceeds its metadata byte allowance', {resource: 'metadata'});
    let value: unknown;
    try { value = JSON.parse(utf8.decode(bytes)); }
    catch (cause) { throw createError('MAPPING_STALE', 'MySQL catalog manifest has invalid UTF-8 or JSON', undefined, cause as Error); }
    return validate(value, scope, allowance);
}

export function appendMySQLCatalogAlias(manifest: MySQLCatalogManifest, object: MySQLCatalogObject,
    alias: LogicalAlias, allowance: MySQLManifestLimits): MySQLCatalogManifest {
    limits(allowance);
    if (!authentic.has(manifest) || !manifest.objects.includes(object)) {
        throw createError('INVALID_OPERATION', 'MySQL alias registration requires the current catalog object');
    }
    return validate({ ...manifest, objects: manifest.objects.map(entry => entry === object
        ? { ...entry, aliases: [...entry.aliases, alias] } : entry) }, manifest, allowance);
}

/** Only the detached, validated manifest can be serialized for persistence. */
export function encodeMySQLCatalogManifest(value: MySQLCatalogManifest, allowance: MySQLManifestLimits): Uint8Array {
    limits(allowance);
    const proof = authentic.get(value);
    if (!proof) throw createError('INVALID_OPERATION', 'MySQL catalog manifest has no validated format');
    if (proof.rows > allowance.maxRows) throw createError('RESOURCE_LIMIT', 'MySQL catalog manifest exceeds its metadata row allowance', {resource: 'metadata'});
    if (proof.encodedBytes > allowance.maxBytes) throw createError('RESOURCE_LIMIT', 'MySQL catalog manifest exceeds its metadata byte allowance', {resource: 'metadata'});
    const bytes = Buffer.from(JSON.stringify(value), 'utf8');
    if (bytes.byteLength !== proof.encodedBytes) throw createError('INVALID_OPERATION', 'MySQL catalog canonical encoding changed');
    return bytes;
}
