import { types } from 'node:util';
import { createError } from '../errors';

/** Persistent logical scope; adapters keep their own physical representation. */
export interface LogicalAlias {
    readonly context: string;
    readonly database: string;
    readonly collection: string;
}

export function validateLogicalAlias(value: unknown, implicitDatabase?:string): asserts value is LogicalAlias {
    if (value === null || typeof value !== 'object' || types.isProxy(value) || Array.isArray(value)) {
        throw createError('MAPPING_STALE', 'Logical object alias is malformed');
    }
    const fields = ['context', 'database', 'collection'];
    if (Reflect.ownKeys(value).length !== fields.length) throw createError('MAPPING_STALE', 'Logical object alias fields changed');
    for (const field of fields) {
        const descriptor = Object.getOwnPropertyDescriptor(value, field);
        const part: unknown = descriptor && 'value' in descriptor ? descriptor.value : undefined;
        if (typeof part !== 'string' || !part.length || part.includes('\0') || field !== 'context' && !part.trim() && !(field==='database'&&part===implicitDatabase)) {
            throw createError('MAPPING_STALE', 'Logical object alias identity is invalid');
        }
    }
}

export function logicalAliasKey(value: LogicalAlias): string {
    return JSON.stringify([value.context, value.database, value.collection]);
}

/** A whole catalog must not assign one logical scope more than once. */
export function claimLogicalAliases(aliases: readonly LogicalAlias[], seen: Set<string>,implicitDatabase?:string): void {
    for (const alias of aliases) {
        validateLogicalAlias(alias,implicitDatabase);
        const key = logicalAliasKey(alias);
        if (seen.has(key)) throw createError('MAPPING_STALE', 'Logical object alias has duplicate ownership');
        seen.add(key);
    }
}
