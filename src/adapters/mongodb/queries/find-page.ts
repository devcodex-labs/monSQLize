/** findPage execution layer: pagination, totals calculation, and meta tracking. */

import { runManagedOperation } from '../../../capabilities/transaction';
import { streamCursor } from './managed-cursor';
import { withCacheReads } from '../../../core/cache-coordination';
import { canCacheBsonResult, hasStableBsonFields } from './bson-read-options';
import { cacheNamespace } from '../../../core/cache-scope';
import { Collection, Document } from 'mongodb';

import { createError, ErrorCodes } from '../../../core/errors';
import type {
    CursorValueNormalizationOptions,
    CursorValueType,
    QueryCacheLike,
    RuntimeDefaults,
    SortShape,
} from '../../../types/internal/query';
import type {
    FindPageOptions,
    FindPageResult,
    MetaInfo,
    MetaOptions,
    TotalsInfo,
    TotalsOptions,
} from '../../../../types/collection';
import {
    buildAggregateDriverOptions,
    buildCursorFilter,
    buildEffectiveProjection,
    decodeCursor,
    encodeCursor,
    getSortValues,
    hasSessionOption,
    isCollectionCacheBarrierActive,
    normalizeFindProjectionOptions,
    normalizeSortShape,
    reverseSort,
    resolveProjectionOption,
    snapshotFindPageOptions,
} from './query-helpers';
import {
    DEFAULT_FIND_PAGE_LIMIT,
    readNearestBookmark,
} from './find-page-cache-helpers';
import { computeTotals } from './find-page-totals';
import { buildFindPageCacheKey } from './query-cache-keys';
import { resolveCursorStrategy } from './cursor-strategy';

// ── Internal utilities ────────────────────────────────────────────────────────

function normalizePositiveInteger(value: number | undefined, fallback: number, field: string): number {
    if (value === undefined || value === null) {
        return fallback;
    }
    if (!Number.isInteger(value) || value <= 0) {
        throw createError(ErrorCodes.INVALID_PAGINATION, `${field} must be a positive integer.`);
    }
    return value;
}

const DEFAULT_FIND_MAX_SKIP = 50000;

function normalizeNonNegativeInteger(value: unknown, field: string): number {
    if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
        throw createError(ErrorCodes.INVALID_PAGINATION, `${field} must be a non-negative integer.`);
    }
    return value;
}

function resolveFindMaxSkip(defaults: RuntimeDefaults): number {
    return typeof defaults.findMaxSkip === 'number'
        && Number.isFinite(defaults.findMaxSkip)
        && Number.isInteger(defaults.findMaxSkip)
        && defaults.findMaxSkip >= 0
        ? defaults.findMaxSkip
        : DEFAULT_FIND_MAX_SKIP;
}

function mergeFilters(base: Document, extra?: Document): Document {
    if (!extra || Object.keys(extra).length === 0) {
        return base;
    }
    if (!base || Object.keys(base).length === 0) {
        return extra;
    }
    return { $and: [base, extra] };
}

function cloneFindPageResult<TSchema extends Document>(result: FindPageResult<TSchema>): FindPageResult<TSchema> {
    return {
        ...result,
        items: Array.isArray(result.items) ? [...result.items] : result.items,
        pageInfo: result.pageInfo && typeof result.pageInfo === 'object'
            ? { ...(result.pageInfo as unknown as Record<string, unknown>) } as unknown as FindPageResult<TSchema>['pageInfo']
            : result.pageInfo,
        totals: result.totals && typeof result.totals === 'object'
            ? { ...(result.totals as unknown as Record<string, unknown>) } as unknown as FindPageResult<TSchema>['totals']
            : result.totals,
        meta: result.meta && typeof result.meta === 'object'
            ? {
                ...result.meta,
                ns: { ...result.meta.ns },
                steps: result.meta.steps ? [...result.meta.steps] : undefined,
            }
            : result.meta,
    };
}

// ── Core findPage execution ───────────────────────────────────────────────────

/** Rejects find-only projection syntax before the aggregation/cache branches. */
function assertPipelineProjectionSupported(projection: Record<string, unknown>): void {
    for (const [field, value] of Object.entries(projection)) {
        const record = value !== null && typeof value === 'object' && !Array.isArray(value)
            && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
            ? value as Record<string, unknown> : undefined;
        if (field.split('.').includes('$') || (record
            && (Object.prototype.hasOwnProperty.call(record, '$slice')
                || Object.prototype.hasOwnProperty.call(record, '$elemMatch')))) {
            throw createError(ErrorCodes.INVALID_OPERATION, 'findPage with pipeline does not support find-only $slice, $elemMatch, or positional projections. Use aggregate with an aggregation projection instead.');
        }
        // Aggregation expressions (especially $literal) are not nested projection specs.
        if (record && !Object.keys(record).some((key) => key.startsWith('$'))) {
            assertPipelineProjectionSupported(record);
        }
    }
}

/**
 * Core findPage execution function (called by findPageDocuments).
 * Not exported; internal to this module.
 */
export async function executeFindPage<TSchema extends Document = Document>(
    collection: Collection<TSchema>,
    options: FindPageOptions<TSchema> = {},
    defaults: RuntimeDefaults = {},
    queryCache?: QueryCacheLike | null,
): Promise<FindPageResult<TSchema>> {
    options = snapshotFindPageOptions(options, collection.bsonOptions);
    const capturedNativeOptions = options.options as Record<string, unknown>;
    if (typeof (capturedNativeOptions as Record<string, unknown>).out === 'string') {
        throw createError(ErrorCodes.INVALID_OPERATION, 'findPage does not support write aggregation options. Use aggregate instead.');
    }
    // Read-only pagination must check the same captured structure used by every branch.
    if (options.pipeline !== undefined) {
        const pipeline = options.pipeline;
        if (pipeline.some((stage) => stage !== null && typeof stage === 'object'
            && (Object.prototype.hasOwnProperty.call(stage, '$out')
                || Object.prototype.hasOwnProperty.call(stage, '$merge')))) {
            throw createError(ErrorCodes.INVALID_OPERATION, 'findPage does not support write aggregation stages. Use aggregate instead.');
        }
        options = { ...options, pipeline };
    }
    const metaEnabled = options.meta === true || (typeof options.meta === 'object' && options.meta !== null);
    const metaOptions = (options.meta && typeof options.meta === 'object' ? options.meta : {}) as MetaOptions;
    const metaLevel = options.meta === true ? 'op' : (metaOptions.level ?? 'op');
    const metaStartTs = Date.now();
    const metaSteps: NonNullable<MetaInfo['steps']> = [];
    const ext = options as Record<string, unknown>;
    const strategy = resolveCursorStrategy(ext, defaults);
    const page = normalizePositiveInteger(options.page, 1, 'page');
    const rawLimit = normalizePositiveInteger(options.limit, DEFAULT_FIND_PAGE_LIMIT, 'limit');
    const limit = defaults.findPageMaxLimit !== undefined && rawLimit > defaults.findPageMaxLimit
        ? defaults.findPageMaxLimit
        : rawLimit;
    const sort = normalizeSortShape(options.sort);
    const baseQuery = (options.query ?? {}) as Document;
    const cursorSecret = defaults.cursorSecret;
    if (defaults.requireCursorSecret && !cursorSecret) {
        throw createError(
            ErrorCodes.INVALID_CONFIG,
            'findPage requires cursorSecret because requireCursorSecret is enabled.',
        );
    }
    const rawCursorTypes = ext.cursorTypes;
    const optionCursorTypes = rawCursorTypes && typeof rawCursorTypes === 'object' && !Array.isArray(rawCursorTypes)
        ? rawCursorTypes as Record<string, CursorValueType>
        : undefined;
    const cursorValueOptions: CursorValueNormalizationOptions = {
        cursorTypes: {
            ...(defaults.cursorTypes ?? {}),
            ...(optionCursorTypes ?? {}),
        },
        cursorValueNormalizer: typeof ext.cursorValueNormalizer === 'function'
            ? ext.cursorValueNormalizer as (field: string, value: unknown) => unknown
            : defaults.cursorValueNormalizer,
    };
    const dbName = (collection as Collection<TSchema> & { dbName?: string; namespace?: { db?: string; }; }).dbName
        ?? (collection as Collection<TSchema> & { namespace?: { db?: string; }; }).namespace?.db
        ?? '';
    const collectionName = collection.collectionName ?? '';

    const pushMetaStep = (
        name: string,
        durationMs: number,
        phase: NonNullable<MetaInfo['steps']>[number]['phase'],
        index?: number,
    ): void => {
        if (metaEnabled && metaLevel === 'sub') {
            metaSteps.push({ name, phase, durationMs, ...(index !== undefined ? { index } : {}) });
        }
    };

    const driverOpts = normalizeFindProjectionOptions(options.options as Record<string, unknown>);
    const effectiveMaxTimeMS = (ext.maxTimeMS as number | undefined) ?? defaults.maxTimeMS;
    if (effectiveMaxTimeMS !== undefined) driverOpts.maxTimeMS = effectiveMaxTimeMS;
    for (const key of ['hint', 'collation', 'batchSize', 'comment', 'session', 'readConcern', 'readPreference', 'allowDiskUse', 'let']) {
        if (ext[key] !== undefined) driverOpts[key] = ext[key];
    }
    const projection = resolveProjectionOption(ext) ?? driverOpts.projection;
    if (projection !== undefined) {
        driverOpts.projection = buildEffectiveProjection(projection, sort);
        if (options.pipeline?.length) {
            assertPipelineProjectionSupported(driverOpts.projection as Record<string, unknown>);
        }
    }

    const cursor = options.after || options.before;
    const direction = options.after ? 'after' : options.before ? 'before' : 'after';
    const totals = options.totals as TotalsOptions | undefined;
    const useTotals = totals && totals.mode !== 'none';
    const jumpOpts = ext.jump as { step: number; maxHops: number } | undefined;
    const offsetJumpOpts = ext.offsetJump as { enable?: boolean; maxSkip?: number } | undefined;
    let offsetJumpSkipCount = 0;
    let useOffsetJump = false;
    if (offsetJumpOpts?.enable === true) {
        const offsetJumpGlobalMaxSkip = resolveFindMaxSkip(defaults);
        let offsetJumpMaxSkip = offsetJumpGlobalMaxSkip;
        if (offsetJumpOpts.maxSkip !== undefined) {
            offsetJumpMaxSkip = normalizeNonNegativeInteger(offsetJumpOpts.maxSkip, 'offsetJump.maxSkip');
            if (offsetJumpMaxSkip > offsetJumpGlobalMaxSkip) {
                throw createError(
                    ErrorCodes.INVALID_PAGINATION,
                    `offsetJump.maxSkip exceeds findMaxSkip (${offsetJumpGlobalMaxSkip}).`,
                );
            }
        }
        offsetJumpSkipCount = page > 1 ? (page - 1) * limit : 0;
        if (!Number.isSafeInteger(offsetJumpSkipCount)) {
            throw createError(ErrorCodes.INVALID_PAGINATION, 'offsetJump skip count exceeds the safe integer range.');
        }
        useOffsetJump = !cursor && offsetJumpSkipCount <= offsetJumpMaxSkip;
    }
    // ── Validation ────────────────────────────────────────────────────────────
    if ((options.after || options.before) && Number.isInteger(options.page)) {
        throw createError(ErrorCodes.VALIDATION_ERROR, 'page cannot be used with after/before cursor.');
    }

    // ── Stream conflict check ─────────────────────────────────────────────────
    if (options.stream === true) {
        if (options.explain !== undefined && options.explain !== false) {
            throw createError(ErrorCodes.STREAM_NO_EXPLAIN, 'stream and explain cannot be used together.');
        }
        if (page > 1) {
            throw createError(ErrorCodes.STREAM_NO_JUMP, 'page jump cannot be used in stream mode.');
        }
        if (options.totals !== undefined) {
            throw createError(ErrorCodes.STREAM_NO_TOTALS, 'totals cannot be computed in stream mode.');
        }
    }

    const cacheTTL = typeof ext.cache === 'number' && ext.cache > 0 ? ext.cache : 0;
    const canUseCache = queryCache && strategy.cacheable && options.stream !== true
        && !hasSessionOption(driverOpts) && (options.explain === undefined || options.explain === false);
    const usePageCache = canUseCache && cacheTTL > 0 && canCacheBsonResult(driverOpts);
    const useBookmarks = canUseCache && page > 2 && !useOffsetJump && hasStableBsonFields(driverOpts) && queryCache.keys;
    let findPageCacheHit = false;

    const finishResult = (result: FindPageResult<TSchema>): FindPageResult<TSchema> => {
        if (!metaEnabled) {
            return result;
        }

        const metaEndTs = Date.now();
        if (metaLevel === 'sub' && metaSteps.length > 0) {
            const stepTotal = metaSteps.reduce((sum, step) => sum + step.durationMs, 0);
            const delta = (metaEndTs - metaStartTs) - stepTotal;
            if (delta > 0) {
                metaSteps.push({ name: 'finalizeResult', phase: 'fetch', durationMs: delta });
            } else if (delta < 0) {
                const lastStep = metaSteps[metaSteps.length - 1];
                lastStep.durationMs = Math.max(0, lastStep.durationMs + delta);
            }
        }
        result.meta = {
            op: 'findPage',
            ns: {
                iid: defaults.namespace?.instanceId ?? 'default',
                type: 'mongodb',
                db: dbName,
                coll: collectionName,
            },
            db: dbName,
            collection: collectionName,
            timestamp: metaStartTs,
            startTs: metaStartTs,
            endTs: metaEndTs,
            durationMs: metaEndTs - metaStartTs,
            ...(typeof effectiveMaxTimeMS === 'number' ? { maxTimeMS: effectiveMaxTimeMS } : {}),
            cacheHit: findPageCacheHit,
            ...(findPageCacheHit ? { fromCache: true } : {}),
            ...(pageResultCache ? { cacheTtl: cacheTTL, keyHash: pageResultCache.keyHash } : {}),
            page,
            after: Boolean(options.after),
            before: Boolean(options.before),
            hops: cursor ? 1 : Math.max(0, page - (bookmarkResume?.page ?? 1)),
            ...(jumpOpts ? { step: jumpOpts.step } : {}),
            ...(metaLevel === 'sub' ? { steps: metaSteps } : {}),
        };

        return result;
    };

    const buildPageQuery = (token?: string, traversal: 'after' | 'before' = 'after') => {
        const cursorFilter = token
            ? buildCursorFilter(sort, decodeCursor(token, cursorSecret), traversal, cursorValueOptions)
            : undefined;
        return {
            queryFilter: mergeFilters(baseQuery, cursorFilter),
            effectiveSort: traversal === 'before' ? reverseSort(sort) : sort,
        };
    };
    const inputPage = buildPageQuery(cursor, direction);
    const assertMaxHops = (requestedHops: number) => {
        if (jumpOpts && page > 1 && requestedHops > jumpOpts.maxHops) {
            throw createError(ErrorCodes.JUMP_TOO_FAR, 'Page jump exceeds maxHops limit.', [
                { page, maxHops: jumpOpts.maxHops, requestedHops },
            ]);
        }
    };
    // Even the nearest possible bookmark leaves one hop.
    assertMaxHops(useBookmarks ? 1 : page - 1);
    const dirty = (usePageCache || useBookmarks) && await isCollectionCacheBarrierActive(queryCache, collection, defaults);
    const bookmarkResume = useBookmarks && !dirty
        ? await readNearestBookmark(queryCache, cacheNamespace(`${dbName}:${collectionName}`, defaults), {
            ...ext,
            query: baseQuery,
            sort,
            limit,
            pipeline: options.pipeline,
            cursorTypes: strategy.cursorTypes,
            cursorValueNormalizerVersion: strategy.cursorValueNormalizerVersion,
        }, page)
        : null;
    assertMaxHops(page - (bookmarkResume?.page ?? 1));
    const pageResultCache = usePageCache && !dirty ? buildFindPageCacheKey(collection, defaults, options) : null;

    const pageCursor = (queryFilter: Document, effectiveSort: SortShape, skip = 0) => {
        const streaming = options.stream === true;
        const fetchLimit = streaming ? limit : limit + 1;
        if (!options.pipeline?.length) {
            return collection.find(queryFilter as Parameters<Collection<TSchema>['find']>[0], {
                ...driverOpts, sort: effectiveSort, limit: fetchLimit, ...(skip ? { skip } : {}),
            } as Parameters<Collection<TSchema>['find']>[1]);
        }
        const stages: Document[] = [{ $match: queryFilter }, { $sort: effectiveSort }];
        if (skip) stages.push({ $skip: skip });
        stages.push({ $limit: fetchLimit }, ...options.pipeline);
        const { projection, ...aggregateOptions } = driverOpts;
        if (projection && Object.keys(projection).length) stages.push({ $project: projection });
        if (streaming) stages.push({ $limit: limit });
        return collection.aggregate<TSchema>(stages, buildAggregateDriverOptions<TSchema>(aggregateOptions));
    };

    /** Fetches one page of results; callers must reverse the array for the 'before' direction. */
    const fetchItems = async (
        queryFilter: Document,
        effectiveSort: SortShape,
        extra: { skip?: number } = {},
    ): Promise<{ items: TSchema[]; hasMore: boolean }> => {
        const rows = await runManagedOperation(driverOpts,
            () => pageCursor(queryFilter, effectiveSort, extra.skip).toArray() as Promise<TSchema[]>);
        const hasMore = rows.length > limit;
        return { items: hasMore ? rows.slice(0, limit) : rows, hasMore };
    };

    const timedFetchItems = async (
        name: string,
        phase: NonNullable<MetaInfo['steps']>[number]['phase'],
        queryFilter: Document,
        effectiveSort: SortShape,
        extra: { skip?: number } = {},
        index?: number,
    ): Promise<{ items: TSchema[]; hasMore: boolean }> => {
        const stepStartTs = Date.now();
        const result = await fetchItems(queryFilter, effectiveSort, extra);
        pushMetaStep(name, Date.now() - stepStartTs, phase, index);
        return result;
    };

    const timedComputeTotals = async (): Promise<TotalsInfo> => {
        const stepStartTs = Date.now();
        const result = await computeTotals(collection, baseQuery, limit, totals!, defaults, queryCache, driverOpts);
        pushMetaStep('computeTotals', Date.now() - stepStartTs, 'totals');
        return result;
    };

    /** Builds the pageInfo block from a result set. */
    const buildPageInfo = (
        items: TSchema[],
        hasMore: boolean,
        extra: { hasPrev?: boolean; currentPage?: number } = {},
    ) => {
        const first = items[0] ?? null;
        const last = items[items.length - 1] ?? null;
        const enc = (item: TSchema | null) =>
            item
                ? encodeCursor(getSortValues(item, sort), cursorSecret)
                : null;
        return {
            hasNext: hasMore,
            hasPrev: extra.hasPrev ?? false,
            startCursor: enc(first),
            endCursor: enc(last),
            ...(extra.currentPage !== undefined ? { currentPage: extra.currentPage } : {}),
        };
    };

    const writePageResultCache = async (result: FindPageResult<TSchema>): Promise<void> => {
        if (!pageResultCache || !queryCache) {
            return;
        }
        const cacheValue = cloneFindPageResult(result);
        delete cacheValue.meta;
        if (totals?.mode === 'async') {
            delete cacheValue.totals;
        }
        await Promise.resolve(queryCache.set(pageResultCache.key, cacheValue, cacheTTL));
    };

    const finishAndCache = async (result: FindPageResult<TSchema>): Promise<FindPageResult<TSchema>> => {
        await writePageResultCache(result);
        return finishResult(result);
    };

    if (pageResultCache && queryCache) {
        const cached = await Promise.resolve(queryCache.get(pageResultCache.key)) as FindPageResult<TSchema> | undefined;
        if (cached !== undefined) {
            findPageCacheHit = true;
            const result = cloneFindPageResult(cached);
            if (useTotals && (totals.mode === 'async' || result.totals === undefined)) {
                result.totals = await timedComputeTotals();
            }
            return finishResult(result);
        }
    }

    // ── Stream mode: return a Node.js Readable directly ──────────────────────
    if (options.stream === true) {
        const { queryFilter, effectiveSort } = inputPage;
        return streamCursor(pageCursor(queryFilter, effectiveSort), driverOpts, Boolean(options.pipeline?.length)) as unknown as FindPageResult<TSchema>;
    }

    // ── Explain mode: return the raw MongoDB explain document ────────────────
    if (options.explain !== undefined && options.explain !== false) {
        const verbosity = typeof options.explain === 'string' ? options.explain : 'queryPlanner';
        return runManagedOperation(driverOpts, () => collection
            .find(inputPage.queryFilter as Parameters<Collection<TSchema>['find']>[0], {
                ...driverOpts,
                ...(useOffsetJump && page > 1 ? { skip: offsetJumpSkipCount } : {}),
                sort: inputPage.effectiveSort,
                limit,
            } as Parameters<Collection<TSchema>['find']>[1])
            .explain(verbosity) as unknown as Promise<FindPageResult<TSchema>>);
    }

    // ── offsetJump mode: skip-based pagination ────────────────────────────────
    if (useOffsetJump) {
        const { queryFilter, effectiveSort } = inputPage;
        const { items, hasMore } = await timedFetchItems('offsetFetch', 'offset', queryFilter as Document, effectiveSort, { skip: offsetJumpSkipCount });
        const result: FindPageResult<TSchema> = {
            items,
            pageInfo: buildPageInfo(items, hasMore, { hasPrev: page > 1, currentPage: page }),
        };
        if (useTotals) {
            result.totals = await timedComputeTotals();
        }
        return finishAndCache(result);
    }

    // ── After/Before cursor mode ──────────────────────────────────────────────
    if (cursor) {
        const { queryFilter, effectiveSort } = inputPage;
        const { items: rawItems, hasMore } = await timedFetchItems('cursorFetch', 'fetch', queryFilter as Document, effectiveSort);
        const items = direction === 'before' ? [...rawItems].reverse() : rawItems;
        const first = items[0] ?? null;
        const last = items[items.length - 1] ?? null;
        const enc = (item: TSchema | null) =>
            item ? encodeCursor(getSortValues(item, sort), cursorSecret) : null;
        const result: FindPageResult<TSchema> = {
            items,
            pageInfo: {
                hasNext: direction === 'before' ? Boolean(options.before) : hasMore,
                hasPrev: direction === 'before' ? hasMore : Boolean(options.after),
                startCursor: enc(first),
                endCursor: enc(last),
            },
        };
        if (useTotals) {
            result.totals = await timedComputeTotals();
        }
        return finishAndCache(result);
    }

    // ── Page navigation: cursor stepping ─────────────────────────────────────
    let currentPage = 1;
    let items: TSchema[];
    let hasMore: boolean;

    if (bookmarkResume) {
        const { queryFilter: qb, effectiveSort: esb } = buildPageQuery(bookmarkResume.endCursor, 'after');
        const next = await timedFetchItems(`bookmark-${bookmarkResume.page}`, 'hop', qb as Document, esb, {}, bookmarkResume.page + 1);
        items = next.items;
        hasMore = next.hasMore;
        currentPage = bookmarkResume.page + 1;
    } else {
        const { queryFilter: q0, effectiveSort: es0 } = inputPage;
        const first = await timedFetchItems('initialFetch', page > 1 ? 'hop' : 'fetch', q0 as Document, es0, {}, 1);
        items = first.items;
        hasMore = first.hasMore;
    }

    if (page === currentPage) {
        const result: FindPageResult<TSchema> = {
            items,
            pageInfo: buildPageInfo(items, hasMore, { hasPrev: currentPage > 1, currentPage }),
        };
        if (useTotals) {
            result.totals = await timedComputeTotals();
        }
        return finishAndCache(result);
    }

    for (let cp = currentPage + 1; cp <= page; cp++) {
        const lastItem = items[items.length - 1];
        if (!lastItem) {
            const result: FindPageResult<TSchema> = {
                items,
                pageInfo: buildPageInfo(items, false, { hasPrev: currentPage > 1, currentPage }),
            };
            if (useTotals) {
                result.totals = await timedComputeTotals();
            }
            return finishAndCache(result);
        }
        const endCursor = encodeCursor(getSortValues(lastItem, sort), cursorSecret);
        const { queryFilter: qN, effectiveSort: esN } = buildPageQuery(endCursor, 'after');
        const next = await timedFetchItems(`hop-${cp}`, 'hop', qN as Document, esN, {}, cp);
        items = next.items;
        hasMore = next.hasMore;
        currentPage = cp;
    }

    const result: FindPageResult<TSchema> = {
        items,
        pageInfo: buildPageInfo(items, hasMore, { hasPrev: page > 1, currentPage: page }),
    };
    if (useTotals) {
        result.totals = await timedComputeTotals();
    }
    return finishAndCache(result);
}

// ── Public API ────────────────────────────────────────────────────────────────

export function findPageDocuments<TSchema extends Document = Document>(
    collection: Collection<TSchema>, options: FindPageOptions<TSchema> = {},
    defaults: RuntimeDefaults = {}, queryCache?: QueryCacheLike | null,
): Promise<FindPageResult<TSchema>> {
    return queryCache
        ? withCacheReads(queryCache, cache => executeFindPage(collection, options, defaults, cache))
        : executeFindPage(collection, options, defaults, queryCache);
}
