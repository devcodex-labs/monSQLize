import assert from 'node:assert/strict';
import { test } from 'node:test';
import { columnState, createRowPresence, validateRowPresence } from '../../../src/core/runtime/row-presence';

test('SQL presence uses complete physical ordinals across machine word boundaries', () => {
    const missing = new Set([1, 32, 64]);
    const undefinedBits = new Set([2, 31, 63]);
    const states = Array.from({ length: 65 }, (_, ordinal) => missing.has(ordinal) ? 'missing' : undefinedBits.has(ordinal) ? 'undefined' : 'present');
    const presence = createRowPresence(states);
    assert.equal(presence.missing, `01${'0'.repeat(30)}1${'0'.repeat(31)}1`);
    assert.equal(presence.undefined, `001${'0'.repeat(28)}1${'0'.repeat(31)}10`);
    assert.equal(Object.isFrozen(presence), true);
    for (let ordinal = 0; ordinal < 65; ordinal++) assert.equal(columnState(presence, ordinal), states[ordinal]);
});

test('SQL presence rejects corruption and distinguishes future formats', () => {
    for (const [version, missing, undefinedBits, width] of [
        [0, '0', '0', 1], ['1', '0', '0', 1], [1, '1', '1', 1], [1, 'x', '0', 1],
        [1, '00', '0', 1], [1, '0', '00', 1], [1, '0', '0', -1],
    ]) assert.throws(() => validateRowPresence(version, missing, undefinedBits, width as number), { code: 'MAPPING_STALE' });
    assert.throws(() => validateRowPresence(2, null, null, 65), { code: 'CODEC_VERSION_UNSUPPORTED' });
    assert.throws(() => columnState(createRowPresence(['present']), 1), { code: 'MAPPING_STALE' });
});
