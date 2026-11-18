import * as events from 'node:events';

/** Observe real cancellation even when another listener stops event propagation. */
export function observeSqlCancellation(signal: AbortSignal | undefined, cancel: () => void): () => void {
    if (!signal) return () => {};
    if (typeof events.addAbortListener === 'function' && typeof Symbol.dispose === 'symbol') {
        const subscription = events.addAbortListener(signal, cancel);
        return () => subscription[Symbol.dispose]();
    }
    // Node18 before addAbortListener cannot provide an unpreventable event hook.
    const poll = setInterval(() => { if (signal.aborted) cancel(); }, 5);
    poll.unref();
    return () => clearInterval(poll);
}
