import type { EventEmitter } from 'node:events';
import type { Socket } from 'node:net';
import type { SecureContextOptions } from 'node:tls';
import type { SqlExecution, SqlExecutionContext } from '../../core/runtime/sql-port';

export type ResultLimits = NonNullable<SqlExecution['limits']>;
export interface QueryControl extends Pick<SqlExecutionContext, 'signal' | 'deadlineMs' | 'commitDeadlineMs'> {
    readonly limits?: ResultLimits;
    readonly cancelTimeoutMS?: number;
    readonly settlementGraceMS?: number;
}
export type TransactionStatus = 'I' | 'T' | 'E' | null;
export interface PgField { readonly name: string; readonly dataTypeID: number }
export interface PgResult { rows: unknown[][]; readonly fields: readonly PgField[]; readonly command: string | null; readonly rowCount: number | null }
export type QueryOutput = PgResult | PgResult[];
export interface NativeConnection extends EventEmitter {
    stream: Socket & { readonly encrypted?: boolean; readonly authorized?: boolean };
    end(...args: unknown[]): unknown;
    connect(...args: unknown[]): unknown;
}
export interface NativeQuery extends EventEmitter {
    _result: PgResult;
    _accumulateRows: boolean;
    handleRowDescription(message: unknown): void;
    handleDataRow(message: unknown): void;
    handleCommandComplete(message: unknown, connection: NativeConnection): void;
    handleError(error: unknown, connection: NativeConnection): void;
}
export interface QueryConfig {
    readonly text: string;
    readonly values: readonly unknown[];
    readonly rowMode: 'array';
    readonly types: { getTypeParser(): (value: unknown) => unknown };
}
export interface QueryConstructor { new(config: QueryConfig, callback: (error: unknown, result?: QueryOutput) => void): NativeQuery }
export interface NativeClient extends EventEmitter {
    readonly user: string; readonly database: string; readonly host: string;
    readonly processID: number | null; readonly secretKey: unknown;
    readonly ssl: boolean | { readonly ca?: SecureContextOptions['ca']; readonly cert?: SecureContextOptions['cert']; readonly key?: SecureContextOptions['key'] };
    readonly connectionParameters: { readonly query_timeout?: number; readonly options?: string };
    readonly connection: NativeConnection;
    readonly _queryQueue: NativeQuery[]; readonly _sentQueryQueue: NativeQuery[];
    readonly _activeQuery: NativeQuery | null | undefined;
    readonly _connected: boolean; readonly _connecting: boolean; readonly _ended: boolean; readonly _ending: boolean; readonly _queryable: boolean;
    readonly pipeline: boolean;
    readonly _types?: { setTypeParser(...args: unknown[]): unknown };
    connect(): Promise<unknown>;
    query(config: unknown, ...args: unknown[]): unknown;
    end(): Promise<void>;
    getTransactionStatus(): string | null;
}
export interface ClientConstructor { new(config: Readonly<Record<string, unknown>>): NativeClient; readonly prototype: NativeClient }
export interface ConnectionConstructor { readonly prototype: NativeConnection }
export interface PgDriver {
    readonly version: '8.23.1';
    readonly Client: ClientConstructor;
    readonly Query: QueryConstructor;
    readonly Connection: ConnectionConstructor;
}
export interface BudgetEvidence {
    readonly limits?: ResultLimits; readonly retainedRows: number; readonly retainedBytes: number;
    readonly dataRowsSeen: number; readonly discardedDataRows: number; readonly largestParsedRowBytes: number;
    readonly exceeded: string | null; readonly automaticQueryAccumulation: false;
    readonly actualTransactionStatus: TransactionStatus; readonly lastCommand: string | null;
    readonly nativeErrorCode: string | null; readonly settlementEvidence?: string;
}
export interface PostgreSQLGate {
    readonly client: NativeClient; readonly pristine: boolean;
    status(): TransactionStatus;
    query(text: string, bindings?: readonly unknown[], control?: QueryControl): Promise<QueryOutput>;
    assertHeld(): void;
    release(): void;
    end(): Promise<void>;
    budgetEvidence(): BudgetEvidence | undefined;
}
export interface GateError extends Error { code?: string; details?: Readonly<Record<string, unknown>>; beforeDispatch?: boolean; nativeCode?: string }
