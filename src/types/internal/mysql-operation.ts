import type {SqlExecutionContext, SqlSourcePort, SqlUnitOfWork} from '../../core/runtime/sql-port';
import type {MySQLResourceOwner} from '../../adapters/mysql/owner';

/** Adapter-private frame; its authority is held separately in WeakMaps. */
export interface MySQLOperationFrame {
    readonly owner: MySQLResourceOwner;
    readonly source: SqlSourcePort;
    readonly unit: SqlUnitOfWork;
    readonly context: SqlExecutionContext;
    readonly journal: Array<() => void>;
}
export interface MySQLOperationToken { readonly kind: 'mysql-operation-dispatch'; }
export interface MySQLBusinessDispatch {
    readonly kind: 'Query' | 'Execute';
    readonly text?: string;
    readonly started: () => void;
}
export interface MySQLControlFailureFacts {
    readonly code: string;
    readonly outcome: 'committed' | 'rolled-back' | 'unknown' | 'not-started';
    readonly terminal?: 'committed' | 'rolled-back';
    readonly unusable: boolean;
}
