import type { CacheLike, DistributedCacheInvalidator } from '../capabilities/cache';
import type { ConnectionPoolManager } from '../capabilities/pool';
import type { HealthView } from '../../types/collection';

type ComponentStatus = 'up' | 'down' | 'unknown';

export function summarizeRuntimeHealth(
    cacheOption: unknown,
    cache: CacheLike,
    poolManager: ConnectionPoolManager | null,
    invalidator: DistributedCacheInvalidator | null,
) {
    const cacheStats = (cache as { getStats?: () => unknown }).getStats?.();
    const poolHealth = poolManager?.getHealthStatus();
    const distributedStats = invalidator?.getStats() ?? null;
    const cacheInput = cacheOption as { enabled?: boolean; distributed?: { enabled?: boolean } } | undefined;
    const cacheEnabled = cacheInput?.enabled !== false;
    const distributedEnabled = cacheInput?.distributed !== undefined && cacheInput.distributed.enabled !== false;
    const cacheProbe = cacheEnabled ? (cache as { getHealthStatus?: () => unknown }).getHealthStatus?.() : undefined;
    const cacheProbeStatus: ComponentStatus = cacheProbe === true || cacheProbe === 'up'
        ? 'up' : cacheProbe === false || cacheProbe === 'down' ? 'down' : 'unknown';
    const redisState = invalidator as unknown as { pub?: { status?: string }; sub?: { status?: string } } | null;
    const redisStatuses = [redisState?.pub?.status, redisState?.sub?.status];
    const distributedStatus: ComponentStatus = !distributedEnabled || !invalidator
        ? 'unknown' : redisStatuses.every((status) => status === 'ready') ? 'up'
            : redisStatuses.some((status) => status === 'end' || status === 'close') ? 'down' : 'unknown';
    const poolStates = Object.values(poolHealth ?? {}).map((health) => health.status);
    const poolsStatus: ComponentStatus = poolStates.length === 0 ? 'unknown'
        : poolStates.some((status) => status === 'down') ? 'down'
            : poolStates.every((status) => status === 'up') ? 'up' : 'unknown';
    return { cacheStats, poolHealth, distributedStats, cacheEnabled, distributedEnabled,
        cacheProbeStatus, distributedStatus, poolsStatus };
}

interface RuntimeHealthState extends Pick<HealthView, 'connected' | 'defaults' | 'capabilities'> {
    driverConnected: boolean;
    driverError?: string;
    poolsEnabled: boolean;
}

export function buildRuntimeHealthView(health: ReturnType<typeof summarizeRuntimeHealth>, state: RuntimeHealthState): HealthView {
    const { cacheStats, poolHealth, distributedStats, cacheEnabled, distributedEnabled, cacheProbeStatus, distributedStatus, poolsStatus } = health;
    const { connected, driverConnected, driverError, defaults, poolsEnabled, capabilities } = state;
    const driver = { connected: driverConnected, ...(driverError ? { error: driverError } : {}) };
    return {
        status: connected ? 'up' : 'down',
        connected,
        driver,
        defaults,
        cache: { enabled: cacheEnabled, stats: cacheStats, pools: poolHealth, distributed: distributedStats },
        checks: {
            driver: { status: driverConnected ? 'up' : 'down', ...driver },
            cache: { status: cacheProbeStatus, enabled: cacheEnabled, hasStats: cacheStats !== undefined },
            distributedCacheInvalidator: { status: distributedStatus, enabled: distributedEnabled, stats: distributedStats },
            pools: { status: poolsStatus, enabled: poolsEnabled, health: poolHealth },
        },
        capabilities,
    };
}
