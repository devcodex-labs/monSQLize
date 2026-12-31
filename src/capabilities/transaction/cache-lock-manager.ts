import type { LoggerLike } from '../../core/logger';

/**
 * Manages in-process cache locks to guard critical sections.
 * @since v1.3.0
 */
export class CacheLockManager {
    private readonly locks = new Map<string, Map<string, number>>();
    private readonly maxDuration: number;
    private readonly cleanupTimer: NodeJS.Timeout;
    private _totalLocksAdded = 0;

    constructor(options: { logger?: LoggerLike | null; maxDuration?: number; cleanupInterval?: number; } = {}) {
        this.maxDuration = options.maxDuration ?? 300000;
        this.cleanupTimer = setInterval(() => {
            this.cleanupExpiredLocks();
        }, options.cleanupInterval ?? 10000);
        this.cleanupTimer.unref?.();
    }

    /**
     * Add a cache lock.
     * @since v1.4.0
     */
    addLock(key: string, owner: { id?: unknown; } | string): void {
        const ownerId = getOwnerId(owner);
        let owners = this.locks.get(key);
        if (!owners) this.locks.set(key, owners = new Map());
        owners.set(ownerId, Date.now() + this.maxDuration);
        this._totalLocksAdded += 1;
    }

    /**
     * Check whether a cache key is locked.
     * @since v1.4.0
     */
    isLocked(key: string): boolean {
        this.cleanupExpiredLocks();
        if (this.locks.has(key)) {
            return true;
        }
        for (const pattern of this.locks.keys()) {
            if (!pattern.includes('*')) {
                continue;
            }
            const regex = new RegExp(`^${escapeRegExp(pattern).replace(/\\\*/g, '.*')}$`);
            if (regex.test(key)) {
                return true;
            }
        }
        return false;
    }

    /**
     * Release all cache locks held by the given owner.
     * @since v1.4.0
     */
    releaseLocks(owner: { id?: unknown; } | string): void {
        const ownerId = getOwnerId(owner);
        for (const [key, owners] of this.locks) {
            owners.delete(ownerId);
            if (!owners.size) this.locks.delete(key);
        }
    }

    /**
     * Get cache lock statistics.
     * @since v1.4.0
     */
    getStats(): { totalLocks: number; activeLocks: number; maxDuration: number; } {
        this.cleanupExpiredLocks();
        return {
            totalLocks: this._totalLocksAdded,
            activeLocks: this.locks.size,
            maxDuration: this.maxDuration,
        };
    }

    /**
     * Clear all cache locks.
     * @since v1.4.0
     */
    clear(): void {
        this.locks.clear();
    }

    /**
     * Stop the cache lock manager.
     * @since v1.4.0
     */
    stop(): void {
        clearInterval(this.cleanupTimer);
    }

    private cleanupExpiredLocks(): void {
        const now = Date.now();
        for (const [key, owners] of this.locks) {
            for (const [owner, expiry] of owners) {
                if (expiry <= now) owners.delete(owner);
            }
            if (!owners.size) this.locks.delete(key);
        }
    }
}

function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function getOwnerId(owner: { id?: unknown } | string): string {
    return typeof owner === 'string' ? owner : String(owner.id ?? 'unknown');
}
