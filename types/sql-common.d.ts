export interface SqlColumnMapping<ValueKind extends string> {
    column: string;
    type: ValueKind;
    nullable?: boolean;
    generated?: boolean;
}

export interface SqlTableMapping<ValueKind extends string> {
    mode: 'table';
    table: string;
    key: { columns: string[]; kind: 'scalar' | 'compound'; codecs?: ValueKind[] };
    fields?: Record<string, SqlColumnMapping<ValueKind>>;
    extra?: { column: string };
    ddl?: { drop?: boolean; rename?: boolean; alter?: boolean };
}

export type SqlMapping<ValueKind extends string> =
    | { mode: 'document'; table?: string }
    | SqlTableMapping<ValueKind>;

export interface DatabaseExecutionLimits {
    maxRows?: number;
    maxBytes?: number;
    spillBytes?: number;
}

export interface DatabaseMaintenanceOptions {
    intervalMS?: number;
    maxRowsPerTick?: number;
    maxLagMS?: number;
}

export interface DatabaseCaptureBufferOptions {
    mode?: 'on-demand' | 'persistent' | 'off';
    pollIntervalMS?: number;
    maxLagMS?: number;
    retentionMS?: number;
    maxBytes?: number;
}
