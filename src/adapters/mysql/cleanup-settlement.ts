import {createError} from '../../core/errors';
import {combineCleanupFailure} from '../../core/errors/cleanup';

interface CleanupSettlement extends Error {
    readonly status: 'pending' | 'settled' | 'failed';
    readonly cause?: unknown;
}
const receipts = new WeakMap<Promise<void>, CleanupSettlement>();

/** A bounded operation can return without hiding its owner's longer disposal.
 * Only settlement and failure are observable; no driver or promise is exposed. */
export function mySQLCleanupSettlement(task: Promise<void>): CleanupSettlement {
    const prior = receipts.get(task); if (prior) return prior;
    const record: {status: CleanupSettlement['status']; failure?: unknown} = {status: 'pending'};
    const receipt = createError('DATABASE_ERROR', 'MySQL resource cleanup settlement') as unknown as CleanupSettlement;
    Object.defineProperties(receipt, {
        status: {get: () => record.status, enumerable: true},
        cause: {get: () => record.failure},
    });
    Object.freeze(receipt); receipts.set(task, receipt);
    void task.then(() => { record.status = 'settled'; }, error => { record.failure = error; record.status = 'failed'; });
    return receipt;
}

export function withMySQLCleanupSettlement(primary: unknown, task: Promise<void>): AggregateError {
    return combineCleanupFailure(primary, mySQLCleanupSettlement(task), 'MySQL operation failed; resource cleanup settlement is observable');
}
