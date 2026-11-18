import { createError } from '../errors';

export type ColumnState = 'present' | 'missing' | 'undefined';

/** Positions belong to the physical descriptor, independently of logical projections. */
export interface RowPresence {
    readonly version: 1;
    readonly missing: string;
    readonly undefined: string;
}

export function validateRowPresence(version: unknown, missing: unknown, undefinedBits: unknown, width: number): RowPresence {
    if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) {
        throw createError('MAPPING_STALE', 'Row presence version is malformed');
    }
    if (version !== 1) throw createError('CODEC_VERSION_UNSUPPORTED', 'Row presence version is unsupported');
    if (!Number.isSafeInteger(width) || width < 0 || typeof missing !== 'string' || typeof undefinedBits !== 'string'
        || missing.length !== width || undefinedBits.length !== width || /[^01]/.test(missing) || /[^01]/.test(undefinedBits)) {
        throw createError('MAPPING_STALE', 'Row presence bitmaps do not match the physical descriptor');
    }
    for (let ordinal = 0; ordinal < width; ordinal++) {
        if (missing[ordinal] === '1' && undefinedBits[ordinal] === '1') {
            throw createError('MAPPING_STALE', 'Row presence states overlap');
        }
    }
    return Object.freeze({ version: 1, missing, undefined: undefinedBits });
}

export function createRowPresence(states: readonly ColumnState[]): RowPresence {
    let missing = '';
    let undefinedBits = '';
    for (const state of states) {
        if (state !== 'present' && state !== 'missing' && state !== 'undefined') {
            throw createError('MAPPING_STALE', 'Row presence contains an unknown state');
        }
        missing += state === 'missing' ? '1' : '0';
        undefinedBits += state === 'undefined' ? '1' : '0';
    }
    return Object.freeze({ version: 1, missing, undefined: undefinedBits });
}

export function columnState(presence: RowPresence, ordinal: number): ColumnState {
    if (!Number.isSafeInteger(ordinal) || ordinal < 0 || ordinal >= presence.missing.length) {
        throw createError('MAPPING_STALE', 'Column ordinal is outside its presence descriptor');
    }
    if (presence.missing[ordinal] === '1') return 'missing';
    return presence.undefined[ordinal] === '1' ? 'undefined' : 'present';
}
