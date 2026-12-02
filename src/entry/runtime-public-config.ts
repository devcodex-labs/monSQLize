/** Explicit diagnostic projections. Never traverse driver options or callbacks. */
import { types } from 'node:util';

type Fields = Readonly<Record<string, Projection>>;
type Projection = 'string' | 'number' | 'boolean'
    | { object: Fields; extraBooleans?: boolean } | { array: Projection } | { record: Projection }
    | { union: readonly Projection[] };

const object = (fields: Fields): Projection => ({ object: fields });
const array = (item: Projection): Projection => ({ array: item });
const record = (item: Projection): Projection => ({ record: item });
const optionalBoolean = (fields: Fields): Projection => ({ union: ['boolean', object(fields)] });
const strings = array('string');
const rule: Fields = { mode: 'string', raw: 'string', management: 'string', gridfs: 'string', onViolation: 'string' };
const autoConvert: Fields = {
    enabled: 'boolean', excludeFields: strings, customFieldPatterns: strings, maxDepth: 'number', logLevel: 'string',
};

const defaultsFields: Fields = {
    maxTimeMS: 'number', findLimit: 'number', findMaxLimit: 'number', findMaxSkip: 'number',
    findPageMaxLimit: 'number', slowQueryMs: 'number',
    namespace: { union: ['string', object({ scope: 'string', instanceId: 'string' })] },
    requireCursorSecret: 'boolean', cursorTypes: record('string'),
    autoConvertObjectId: { union: ['boolean', { object: autoConvert, extraBooleans: true }] },
    log: object({ slowQueryTag: object({ event: 'string', code: 'string' }) }),
    slowQueryLog: optionalBoolean({
        enabled: 'boolean',
        storage: object({ type: 'string', useBusinessConnection: 'boolean', database: 'string', collection: 'string', ttl: 'number' }),
        batch: object({ enabled: 'boolean', size: 'number', interval: 'number', maxBufferSize: 'number' }),
        filter: object({ excludeDatabases: strings, excludeCollections: strings, excludeOperations: strings, minExecutionTimeMs: 'number' }),
        advanced: object({ errorHandling: 'string', autoCreateIndexes: 'boolean' }),
    }),
    cacheAutoInvalidate: 'boolean',
    writePathPolicy: object({
        default: { union: ['string', object(rule)] },
        namespaces: record({ union: ['string', object(rule)] }),
    }),
};

const extrasFields: Fields = {
    type: 'string', databaseName: 'string',
    sync: object({
        enabled: 'boolean', collections: strings,
        targets: array(object({
            name: 'string', pool: 'string', databaseName: 'string', collections: strings,
            healthCheck: object({ enabled: 'boolean', interval: 'number', timeout: 'number', retries: 'number' }),
        })),
        resumeToken: object({ storage: 'string', strictLoad: 'boolean', strictSave: 'boolean', saveRetries: 'number', saveRetryDelayMs: 'number' }),
        idempotency: object({ enabled: 'boolean', ttl: 'number', markMode: 'string' }),
    }),
    countQueue: optionalBoolean({ enabled: 'boolean', concurrency: 'number', maxQueueSize: 'number', timeout: 'number' }),
    models: { union: ['string', object({ path: 'string', pattern: 'string', recursive: 'boolean' })] },
    autoIndex: optionalBoolean({ enabled: 'boolean', emitEvents: 'boolean' }),
};

function own(value: object, key: string): unknown {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor && 'value' in descriptor ? descriptor.value : undefined;
}

function put(output: Record<string, unknown>, key: string, value: unknown): void {
    Object.defineProperty(output, key, { value, enumerable: true, configurable: true, writable: true });
}

function project(value: unknown, schema: Projection): unknown {
    if (typeof schema === 'string') return typeof value === schema ? value : undefined;
    if ('union' in schema) {
        for (const candidate of schema.union) {
            const result = project(value, candidate);
            if (result !== undefined) return result;
        }
        return undefined;
    }
    if (value === null || typeof value !== 'object' || types.isProxy(value)) return undefined;
    if ('array' in schema) {
        if (!Array.isArray(value)) return undefined;
        const output: unknown[] = [];
        for (let index = 0; index < value.length; index++) {
            const item = project(own(value, String(index)), schema.array);
            if (item !== undefined) output.push(item);
        }
        return output;
    }
    if (Array.isArray(value)) return undefined;
    const output: Record<string, unknown> = {};
    const keys = 'object' in schema ? Object.keys(schema.object) : Object.getOwnPropertyNames(value);
    for (const key of keys) {
        const projected = project(own(value, key), 'object' in schema ? schema.object[key]! : schema.record);
        if (projected !== undefined) put(output, key, projected);
    }
    if ('object' in schema && schema.extraBooleans) {
        for (const key of Object.getOwnPropertyNames(value)) {
            const item = own(value, key);
            if (!Object.prototype.hasOwnProperty.call(schema.object, key) && typeof item === 'boolean') put(output, key, item);
        }
    }
    return output;
}

export function projectPublicDefaults(value: unknown): Record<string, unknown> {
    return project(value, object(defaultsFields)) as Record<string, unknown>;
}

export function projectPublicRuntimeExtras(value: unknown): Record<string, unknown> {
    return project(value, object(extrasFields)) as Record<string, unknown>;
}

export function projectPublicAutoConvert(value: { enabled: boolean }): Record<string, unknown> & { enabled: boolean } {
    return { ...project(value, defaultsFields.autoConvertObjectId!) as Record<string, unknown>, enabled: value.enabled };
}

/** Keep legacy direct access while excluding operational state from enumeration. */
export function hideRuntimeInternals(instance: object): void {
    const names = new Set([...Object.getOwnPropertyNames(instance),
        '_sqlRoot', '_cache', '_cacheClose', '_adapterCacheOverride', '_adapterBridge', '_logger',
        '_cacheLockManager', '_runtimeDefaults', '_modelInstances', '_schemaDslEngine',
    ]);
    for (const name of names) {
        if (name !== 'options' && !name.startsWith('_')) continue;
        const descriptor = Object.getOwnPropertyDescriptor(instance, name);
        Object.defineProperty(instance, name, descriptor ? { ...descriptor, enumerable: false }
            : { value: undefined, writable: true, configurable: true, enumerable: false });
    }
}
