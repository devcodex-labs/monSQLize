import { addAbortListener } from 'node:events';
import { Readable } from 'node:stream';
import type { AbstractCursor } from 'mongodb';
import { managedTransaction } from '../../../capabilities/transaction';

export function streamCursor(
    cursor: Pick<AbstractCursor<unknown>, 'close' | 'next' | 'stream' | typeof Symbol.asyncIterator>,
    options: Record<string, unknown>,
    serialClose = false,
): NodeJS.ReadableStream {
    const transaction = managedTransaction(options);
    if (!transaction && !serialClose) return cursor.stream();

    // Track each pull. A paused stream can own a cursor without holding the transaction open.
    let closing: Promise<void> | undefined;
    const close = () => closing ??= cursor.close();
    const read = async function* () {
        transaction!.assertAcceptingWrites();
        const untrack = transaction!.trackCursor(async () => {
            stream.destroy();
            await close();
        });
        try {
            for (;;) {
                const item = await transaction!.runOperation(() => cursor.next());
                if (item === null || stream.destroyed) return;
                yield item;
            }
        } finally {
            try { await close(); }
            finally { untrack(); }
        }
    };
    // Serial iteration prevents an early destroy from racing the driver's pending getMore.
    const stream = Readable.from(transaction ? read() : cursor);
    const signal = options.signal as AbortSignal | undefined;
    if (signal) {
        const listener = addAbortListener(signal, () => stream.destroy(signal.reason));
        stream.once('close', () => listener[Symbol.dispose]());
    }
    return stream;
}
