import assert from 'node:assert/strict';
import { test } from 'node:test';
import { attachFailureContext, combineCleanupFailure } from '../../../src/core/errors/cleanup';

test('cleanup aggregation preserves primary metadata, identity and both causes', () => {
    const context = { backend: 'sqlite', phase: 'post', outcome: 'committed', nativeCode: 1555 };
    const primary = Object.assign(new Error('primary'), { code: 'DUPLICATE_KEY', details: [{ field: '_id' }], context, statementIndex: 2 });
    const cleanup = new Error('cleanup');
    const combined = combineCleanupFailure(primary, cleanup, 'combined');
    assert.ok(combined instanceof AggregateError); assert.deepEqual(combined.errors, [primary, cleanup]);
    for (const key of ['code', 'details', 'context', 'statementIndex']) assert.equal(Reflect.get(combined, key), Reflect.get(primary, key));
    assert.equal(Reflect.get(combined, 'cause'), primary); assert.equal(Object.getOwnPropertyDescriptor(combined, 'cause')?.enumerable, false);
});

test('cleanup aggregation does not invoke getters and preserves primitive thrown values', () => {
    let reads = 0; const primary = new Error('primary'); Object.defineProperty(primary, 'code', { get() { reads++; return 'unexpected'; } });
    const combined = combineCleanupFailure(primary, undefined, 'combined');
    assert.equal(reads, 0); assert.equal(Reflect.get(combined, 'code'), undefined);
    assert.deepEqual(combined.errors, [primary, undefined]);
    const primitive = combineCleanupFailure(null, false, 'primitive'); assert.deepEqual(primitive.errors, [null, false]);
    assert.equal(Reflect.get(primitive, 'cause'), null);
});

test('error context annotation preserves frozen metadata and avoids an existing context accessor', () => {
    const context = { backend: 'sqlite' as const, phase: 'execute' as const, outcome: 'rolled-back' as const };
    const original = Object.freeze(Object.assign(new Error('frozen'), { code: 'CUSTOM_ERROR', statementIndex: 2 }));
    const wrapped = attachFailureContext(original, context);
    assert.equal(Reflect.get(wrapped, 'cause'), original); assert.equal(Reflect.get(wrapped, 'code'), 'CUSTOM_ERROR');
    assert.equal(Reflect.get(wrapped, 'statementIndex'), 2); assert.equal(Reflect.get(wrapped, 'context'), context);
    const accessor = new Error('accessor'); let reads = 0;
    Object.defineProperty(accessor, 'context', { get() { reads++; throw new Error('unexpected accessor'); } });
    assert.equal(Reflect.get(attachFailureContext(accessor, context), 'cause'), accessor); assert.equal(reads, 0);
    const mutable = Object.assign(new Error('managed'), { context });
    assert.equal(attachFailureContext(mutable, context), mutable);
});
