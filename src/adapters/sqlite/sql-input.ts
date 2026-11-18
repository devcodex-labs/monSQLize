import { types } from 'node:util';
import { createError } from '../../core/errors';
import { snapshotSqlBindings, type SqlBindingLayout, type SqlBindingValue } from '../../core/query/sql-bindings';
import { prepareSqlLex, type SingleSqlLexResult } from '../../core/query/sql-lex/sql-lex';
import { reconcileSQLiteParameters } from '../../core/query/sql-lex/sqlite-parameter-evidence';
import type { SQLOptions, SQLScriptStatement } from './sql-api';

export function data(input: unknown, keys: readonly string[], label: string): Record<string, unknown> {
    if (input === null || typeof input !== 'object' || types.isProxy(input) || Array.isArray(input)
        || ![Object.prototype, null].includes(Object.getPrototypeOf(input))) throw createError('INVALID_ARGUMENT', `${label} requires a plain data object`);
    const result: Record<string, unknown> = {};
    for (const key of Reflect.ownKeys(input)) {
        const descriptor = Object.getOwnPropertyDescriptor(input, key)!;
        if (typeof key !== 'string' || !keys.includes(key) || !('value' in descriptor)) throw createError('INVALID_ARGUMENT', `${label} contains an unknown or accessor field`);
        if (descriptor.value !== undefined) Object.defineProperty(result, key, { value: descriptor.value, enumerable: true });
    }
    return result;
}
/** Validate/copy physical values before the first await, independently of SQL's
 * eventual parameter layout. Exact layout is checked again against real metadata.
 */
export function captureBindings(input: unknown): readonly SqlBindingValue[] | Readonly<Record<string, SqlBindingValue>> | undefined {
    if (input === undefined) return undefined;
    if (types.isProxy(input)) throw createError('SQL_BINDING_INVALID', 'Proxy bindings are not physical SQL values');
    if (Array.isArray(input)) return snapshotSqlBindings(input, { backend: 'sqlite', style: 'positional', slots: Array.from({ length: input.length }, () => ({ name: null, used: true })) });
    if (input === null || typeof input !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(input))) throw createError('SQL_BINDING_INVALID', 'Bindings require a dense array or full-prefix named object');
    const names = Reflect.ownKeys(input);
    if (names.some(name => typeof name !== 'string')) throw createError('SQL_BINDING_INVALID', 'Named binding keys must be strings');
    const values = snapshotSqlBindings(input, { backend: 'sqlite', style: 'named', slots: names.map(name => ({ name: name as string, used: true })) });
    const output: Record<string, SqlBindingValue> = Object.create(null);
    names.forEach((name, index) => Object.defineProperty(output, name, { value: values[index], enumerable: true })); return Object.freeze(output);
}
export function lexical(text: unknown): SingleSqlLexResult {
    if (typeof text !== 'string') throw createError('INVALID_ARGUMENT', 'SQL text must be a string');
    try { return prepareSqlLex(text, { backend: 'sqlite' }); }
    catch (cause) {
        const code=(cause as {code?:string})?.code;
        throw createError(code==='SQL_LEX_ENGINE_REQUIRED'?'SQL_POLICY_UNRESOLVED':code==='SQL_LEX_BINDING_SHAPE'?'SQL_BINDING_INVALID':'INVALID_ARGUMENT',
            'SQL requires exact single-statement/parameter evidence',undefined,cause as Error);
    }
}
export function layout(lex: SingleSqlLexResult, names: readonly (string | null)[]): SqlBindingLayout {
    reconcileSQLiteParameters(lex, names);
    const evidence = lex.statement.bindings;
    if (evidence.style === 'mixed') throw createError('SQL_BINDING_INVALID', 'Mixed parameter styles are not accepted');
    const used = new Set(evidence.usedIndices);
    return { backend: 'sqlite', style: evidence.style === 'named' ? 'named' : 'positional',
        slots: names.map((name, index) => ({ name, used: used.has(index + 1) })) };
}
export type Options = Readonly<SQLOptions & { maxTimeMS: number; cache: number; rowMode: 'object' | 'array'; integers: 'safe-number' | 'bigint'; atomic: boolean }>;
export function options(input: unknown, defaults: SQLOptions = {}, script = false): Options {
    const value = input === undefined ? {} : data(input, ['session','signal','maxTimeMS','origin','cache','invalidate','rowMode','integers', ...(script ? ['atomic'] : [])], 'SQL options');
    const out = { ...defaults, ...value } as SQLOptions & { atomic?: boolean };
    if ((out.maxTimeMS !== undefined && typeof out.maxTimeMS !== 'number') || (out.cache !== undefined && typeof out.cache !== 'number')) throw createError('INVALID_ARGUMENT', 'SQL numeric options must be numbers');
    const maxTimeMS = out.maxTimeMS ?? 2000, cache = out.cache ?? 0;
    if (!Number.isInteger(maxTimeMS) || maxTimeMS < 1 || maxTimeMS > 300000 || !Number.isFinite(cache) || cache < 0) throw createError('INVALID_ARGUMENT', 'SQL option number is out of range');
    if (out.signal !== undefined && !(out.signal instanceof AbortSignal)) throw createError('INVALID_ARGUMENT', 'SQL signal must be an AbortSignal');
    if (out.session === null || (out.session !== undefined && typeof out.session !== 'object')) throw createError('INVALID_ARGUMENT', 'SQL session must be an owned handle');
    if (out.signal?.aborted) throw createError('OPERATION_CANCELLED', 'SQL call was already cancelled');
    if (out.rowMode !== undefined && !['object','array'].includes(out.rowMode)) throw createError('INVALID_ARGUMENT', 'Invalid SQL rowMode');
    if (out.integers !== undefined && !['safe-number','bigint'].includes(out.integers)) throw createError('INVALID_ARGUMENT', 'Invalid SQL integers');
    if (out.atomic !== undefined && typeof out.atomic !== 'boolean') throw createError('INVALID_ARGUMENT', 'Script atomic must be boolean');
    if (script && cache > 0) throw createError('INVALID_ARGUMENT', 'SQL scripts cannot be cached');
    if (out.origin !== undefined) throw createError('INVALID_ARGUMENT', 'SQL origin requires the runtime signed-origin owner');
    if (out.invalidate !== undefined && out.invalidate !== false && !(Array.isArray(out.invalidate) && out.invalidate.length === 0)) {
        throw createError('SQL_POLICY_UNRESOLVED', 'Explicit invalidation requires the runtime invalidation owner');
    }
    return Object.freeze({ ...out, ...(Array.isArray(out.invalidate) ? { invalidate: Object.freeze([]) } : {}), maxTimeMS, cache, rowMode: out.rowMode ?? 'object', integers: out.integers ?? 'safe-number', atomic: out.atomic ?? false });
}
export interface CapturedStatement { readonly text: string; readonly bindings: ReturnType<typeof captureBindings> }
export function script(input: readonly SQLScriptStatement[]): readonly CapturedStatement[] {
    if (!Array.isArray(input) || types.isProxy(input) || input.length < 1 || input.length > 10000) throw createError('INVALID_ARGUMENT', 'SQL script requires 1..10000 dense records');
    const captured: CapturedStatement[] = [];
    if (Reflect.ownKeys(input).some(key => key !== 'length' && (typeof key !== 'string' || !/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= input.length))) throw createError('INVALID_ARGUMENT', 'SQL script contains an extra array property');
    for (let i=0;i<input.length;i++) {
        const slot = Object.getOwnPropertyDescriptor(input, String(i));
        if (!slot || !('value' in slot)) throw createError('INVALID_ARGUMENT', 'SQL script must be dense');
        const row = data(slot.value, ['text','bindings'], 'SQL script record');
        if (typeof row.text !== 'string') throw createError('INVALID_ARGUMENT', 'SQL script text must be a string');
        captured.push(Object.freeze({ text: row.text, bindings: captureBindings(row.bindings) }));
    }
    return Object.freeze(captured);
}
