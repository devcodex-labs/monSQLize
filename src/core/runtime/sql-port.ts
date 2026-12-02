import type { ExecutionContext, SourceBinding } from './ports';

export interface SqlExecutionContext extends ExecutionContext {
    readonly leaseId: string;
    /** Transaction work deadline, consumed before the terminal command is dispatched. */
    readonly commitDeadlineMs?: number;
}

/** Adapter attestation that this physical connection cannot safely serve another unit. */
export const unusableSqlConnection = Symbol('unusable-sql-connection');
export const settledSqlTransaction = Symbol('settled-sql-transaction');

export interface SqlDriverResult {
    readonly columns: readonly { readonly name: string; readonly nativeType?: string | number }[];
    readonly rows: readonly (readonly unknown[])[];
    readonly changes: bigint;
    readonly lastInsertId: unknown;
    readonly transactionState?: 'idle' | 'active' | 'unknown';
}

export interface SqlExecution {
    readonly text: string;
    readonly bindings: readonly unknown[];
    readonly limits?: { readonly maxRows?: number; readonly maxBytes?: number };
}

/** Adapter observations from actual preparation, carried through the same exclusive unit as execution. */
export interface SqlCompilation {
    readonly backend: 'sqlite' | 'postgresql' | 'mysql';
    readonly columns: readonly { readonly name: string; readonly nativeType?: string | number }[];
    readonly parameters: readonly { readonly name: string | null; readonly nativeType?: string | number }[];
    /** Direct engine readonly classification alone does not authorize a statement. */
    readonly readonly: boolean;
    readonly schemaVersion: string | bigint;
    readonly actions: readonly {
        readonly action: number | string;
        readonly object: string | null;
        readonly member: string | null;
        readonly namespace: string | null;
        readonly origin: string | null;
    }[];
}

/** A real, exclusive connection for one managed operation or transaction. */
export interface SqlUnitOfWork {
    readonly source: SourceBinding;
    readonly transactionState: 'idle' | 'active' | 'unknown';
    inspect(context: SqlExecutionContext, text: string): Promise<SqlCompilation>;
    execute(context: SqlExecutionContext, statement: SqlExecution): Promise<SqlDriverResult>;
    begin(context: SqlExecutionContext): Promise<void>;
    commit(context: SqlExecutionContext): Promise<void>;
    rollback(context: SqlExecutionContext): Promise<void>;
    release(cleanupContext?: SqlExecutionContext): Promise<void>;
}

export interface SqlSourcePort {
    readonly source: SourceBinding;
    readonly leaseId: string;
    acquire(context: SqlExecutionContext): Promise<SqlUnitOfWork>;
    /** Returns only an independently authenticated and pre-reserved native resource. */
    raw(scope?: string): unknown;
    close(): Promise<void>;
}

/** Adapter-owned physical operations. None of these ports exposes a driver connection. */
export interface SqlPhysicalOperations {
    inspect?(context: SqlExecutionContext, text: string): Promise<SqlCompilation>;
    execute(context: SqlExecutionContext, statement: SqlExecution): Promise<SqlDriverResult>;
    begin(context: SqlExecutionContext): Promise<void>;
    commit(context: SqlExecutionContext): Promise<void>;
    rollback(context: SqlExecutionContext): Promise<void>;
    dispose(disposition: 'clean' | 'quarantine'): Promise<void>;
}
