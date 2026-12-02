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

export function scheduleSqlDeadline(deadline: number | undefined, expire: () => void, unref = false): () => void {
    if (deadline === undefined) return () => {};
    let timer: ReturnType<typeof setTimeout>;
    function schedule(remaining: number): void {
        timer = setTimeout(() => {
            const delay = deadline! - Date.now();
            if (delay > 0) schedule(delay);
            else expire();
        }, Math.max(1, Math.min(2147483647, remaining)));
        if (unref) timer.unref();
    }
    schedule(deadline - Date.now());
    return () => clearTimeout(timer);
}
