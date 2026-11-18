import { SqlLexError } from './scanner';
import type { SingleSqlLexResult } from './sql-lex-types';

/** Names/count cross-check only. The caller owns exact-text, unit, schema and AST provenance. */
export function reconcileSQLiteParameters(result: SingleSqlLexResult, actualNames: readonly (string | null)[]) {
    if (result.lex.backend !== 'sqlite') throw new SqlLexError('SQL_LEX_PROFILE_MISMATCH', 'SQLITE_METADATA_REQUIRES_SQLITE_LEXICAL_PROFILE');
    const plan = result.statement.bindings;
    if (actualNames.length !== plan.maxIndex) throw new SqlLexError('SQL_PARAMETER_METADATA_MISMATCH', 'SQLITE_PARAMETER_COUNT_DIFFERS');
    const names = new Map<number, string | null>();
    for (const occurrence of plan.occurrences) {
        const name = occurrence.name ?? (occurrence.raw.length > 1 && occurrence.raw[0] === '?' ? occurrence.raw : null);
        // An anonymous slot can acquire its first explicit ?NNN spelling later.
        // Existing engine names are retained when another spelling aliases that index.
        if (!names.has(occurrence.index) || names.get(occurrence.index) === null) names.set(occurrence.index, name);
    }
    const expectedNames = actualNames.map((actual, offset) => {
        const expected = names.get(offset + 1) ?? null;
        if (actual !== expected) throw new SqlLexError('SQL_PARAMETER_METADATA_MISMATCH', `SQLITE_PARAMETER_NAME_DIFFERS_AT_${offset + 1}`);
        return expected;
    });
    return Object.freeze({ scope: 'parameter-names-and-count-only' as const, metadataMatches: true as const,
        parameterNames: Object.freeze(expectedNames), usedIndices: plan.usedIndices,
        unusedIndexRanges: plan.unusedIndexRanges, astRequired: true as const, dispatchAllowedByThisResult: false as const });
}
