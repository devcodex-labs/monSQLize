import type { CacheInvalidationIntent, TransactionInfo, TransactionOptions } from '../../../types/transaction';
import type { SqlSessionHandle } from './sql-session';

/** Backend-neutral public lifecycle. The private SqlSessionOwner remains the
 * sole transaction state machine; adapters supply only physical operations.
 */
export interface SqlPublicTransaction {
    readonly id: string;
    readonly session: SqlSessionHandle;
    readonly state: 'pending' | 'active' | 'committed' | 'aborted';
    readonly outcome: 'pending' | 'active' | 'committed' | 'aborted' | 'unknown';
    start(): Promise<void>;
    commit(): Promise<void>;
    abort(): Promise<void>;
    end(): Promise<void>;
    recordInvalidation(pattern: string): Promise<void>;
    recordCacheInvalidation(intent: CacheInvalidationIntent): Promise<void>;
    recordWriteOperation(): void;
    getDuration(): number;
    getInfo(): TransactionInfo;
    getStats(): {
        id: string;
        state: SqlPublicTransaction['state'];
        duration: number;
        hasWriteOperation: boolean;
        operationCount: number;
        lockedKeysCount: number;
    };
}

/** Concrete backends validate their supported option domain before acquire. */
export interface SqlTransactionOptions extends Omit<TransactionOptions, 'readConcern' | 'readPreference' | 'causalConsistency' | 'writeConcern'> {
    readonly readOnly?: boolean;
    readonly isolationLevel?: 'read-committed' | 'repeatable-read' | 'serializable';
}
