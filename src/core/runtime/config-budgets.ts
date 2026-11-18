import { configArray, configEnum, configInteger, configName, configRecord, invalidConfig } from './config-values';

export function normalizeCaptureCollections(value: unknown, field: string, required: boolean): string[] | undefined {
    if (value === undefined) {
        if (required) invalidConfig(field, 'CAPTURE_COLLECTIONS_REQUIRED');
        return undefined;
    }
    const collections = configArray(value, field).map((name, index) => configName(name, `${field}[${index}]`));
    if ((required && collections.length === 0) || new Set(collections).size !== collections.length) {
        invalidConfig(field, 'NONEMPTY_UNIQUE_COLLECTIONS_REQUIRED');
    }
    return collections;
}

export function normalizeCaptureBuffer(input: Record<string, unknown>, field: string, defaultMode: 'off' | 'on-demand' | 'persistent') {
    const pollIntervalMS = configInteger(input.pollIntervalMS, `${field}.pollIntervalMS`, 100, 10, 60000);
    return {
        mode: configEnum(input.mode, `${field}.mode`, ['off', 'on-demand', 'persistent'], defaultMode),
        pollIntervalMS,
        maxLagMS: configInteger(input.maxLagMS, `${field}.maxLagMS`, 2000, pollIntervalMS, 3600000),
        retentionMS: configInteger(input.retentionMS, `${field}.retentionMS`, 604800000, 1, Number.MAX_SAFE_INTEGER),
        maxBytes: configInteger(input.maxBytes, `${field}.maxBytes`, 1073741824, 1048576, Number.MAX_VALUE, { safe: false }),
    };
}

export function normalizeDatabaseBudgets(input: Record<string, unknown>, field: string) {
    const maintenance = configRecord(input.maintenance === undefined ? {} : input.maintenance,
        `${field}.maintenance`, ['intervalMS', 'maxRowsPerTick', 'maxLagMS']);
    const execution = configRecord(input.execution === undefined ? {} : input.execution,
        `${field}.execution`, ['maxRows', 'maxBytes', 'spillBytes']);
    return {
        maintenance: {
            intervalMS: configInteger(maintenance.intervalMS, `${field}.maintenance.intervalMS`, 1000, 10, 3600000),
            maxRowsPerTick: configInteger(maintenance.maxRowsPerTick, `${field}.maintenance.maxRowsPerTick`, 1000, 1, 100000),
            maxLagMS: configInteger(maintenance.maxLagMS, `${field}.maintenance.maxLagMS`, 10000, 10, 3600000),
        },
        execution: {
            maxRows: configInteger(execution.maxRows, `${field}.execution.maxRows`, 100000, 1, Number.MAX_SAFE_INTEGER),
            maxBytes: configInteger(execution.maxBytes, `${field}.execution.maxBytes`, 67108864, 1, Number.MAX_SAFE_INTEGER),
            spillBytes: configInteger(execution.spillBytes, `${field}.execution.spillBytes`, 1073741824, 1, Number.MAX_SAFE_INTEGER),
        },
    };
}
