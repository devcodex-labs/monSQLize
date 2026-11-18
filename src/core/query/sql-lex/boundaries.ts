import { SqlLexError, range, type ScannedSql } from './scanner';
import type { ActualDialectProfile, SqlToken, ParameterEvidence, ParameterOccurrence, StatementLocation, SourceRange, SqlLexResult } from './sql-lex-types';

// SQLite's documented completeness algorithm, not a CREATE TRIGGER AST.
const sqliteTransitions = [
  [1, 0, 2, 3, 4, 2, 2, 2], [1, 1, 2, 3, 4, 2, 2, 2],
  [1, 2, 2, 2, 2, 2, 2, 2], [1, 3, 3, 2, 4, 2, 2, 2],
  [1, 4, 2, 2, 2, 4, 5, 2], [6, 5, 5, 5, 5, 5, 5, 5],
  [6, 6, 5, 5, 5, 5, 5, 7], [1, 7, 5, 5, 5, 5, 5, 5],
];
const sqliteWords = new Map([['EXPLAIN', 3], ['CREATE', 4], ['TEMP', 5], ['TEMPORARY', 5], ['TRIGGER', 6], ['END', 7]]);
const word = (token?: SqlToken): string | null => token?.kind === 'word' ? token.raw.toUpperCase() : null;

function parserReasons(tokens: readonly SqlToken[], profile: ActualDialectProfile): string[] {
  const code = tokens.filter(token => token.channel === 'code');
  const reasons = new Set<string>();
  for (let i = 0; i < code.length; i++) {
    if (profile.backend === 'postgresql' && word(code[i]) === 'BEGIN' && word(code[i + 1]) === 'ATOMIC') reasons.add('PG_BEGIN_ATOMIC_REQUIRES_PARSER');
    if (profile.backend === 'mysql' && code[i].kind === 'semicolon' && code[i].executableCommentStart !== undefined) reasons.add('MYSQL_EXECUTABLE_COMMENT_TERMINATOR_REQUIRES_PARSER');
  }
  if (profile.backend === 'mysql') {
    const objects = new Set(['TABLE', 'DATABASE', 'SCHEMA', 'INDEX', 'VIEW', 'TABLESPACE', 'SERVER', 'USER', 'ROLE', 'RESOURCE', 'SPATIAL', 'LOGFILE', 'EVENT', 'FUNCTION', 'PROCEDURE', 'TRIGGER']);
    let start = 0;
    while (start < code.length) {
      let end = start; while (end < code.length && code[end].kind !== 'semicolon') end++;
      if (word(code[start]) === 'DELIMITER') reasons.add('MYSQL_CLIENT_DELIMITER_IS_NOT_SERVER_SQL');
      if (word(code[start]) === 'CREATE') {
        for (let i = start + 1; i < end; i++) {
          const name = word(code[i]);
          if (objects.has(name ?? '')) {
            if (['EVENT', 'FUNCTION', 'PROCEDURE', 'TRIGGER'].includes(name ?? '')) reasons.add('MYSQL_STORED_PROGRAM_REQUIRES_PARSER');
            break;
          }
        }
      }
      start = end + 1;
    }
  }
  return [...reasons];
}

export function bindingEvidence(tokens: readonly SqlToken[], backend: ActualDialectProfile['backend']): ParameterEvidence {
  const occurrences: ParameterOccurrence[] = [], used = new Set<number>(), names = new Map<string, number>();
  const styles = new Set<'named' | 'positional'>(); let maxIndex = 0;
  for (const token of tokens) {
    if (token.kind !== 'parameter') continue;
    let index;
    if (token.parameterStyle === 'named') {
      styles.add('named');
      if (!names.has(token.name!)) names.set(token.name!, ++maxIndex);
      index = names.get(token.name!)!;
    } else {
      styles.add('positional');
      index = token.parameterStyle === 'anonymous' ? maxIndex + 1 : Number(token.numberText);
      if (!Number.isSafeInteger(index) || index < 1 || index > 2147483647) {
        throw new SqlLexError('SQL_LEX_BINDING_SHAPE', 'PARAMETER_INDEX_OUT_OF_SCANNER_RANGE', token.range.start);
      }
      maxIndex = Math.max(maxIndex, index);
    }
    used.add(index);
    occurrences.push(Object.freeze({ range: token.range, raw: token.raw, index,
      ordinal: occurrences.length + 1, ...(token.name === undefined ? {} : { name: token.name }) }));
  }
  const usedIndices = [...used].sort((a, b) => a - b), unusedIndexRanges: Array<{ readonly startIndex: number; readonly endIndex: number }> = [];
  let previous = 0;
  for (const index of usedIndices) {
    if (index > previous + 1) unusedIndexRanges.push(Object.freeze({ startIndex: previous + 1, endIndex: index - 1 }));
    previous = index;
  }
  const issues: string[] = [];
  if (backend === 'sqlite' && styles.size > 1) issues.push('SQLITE_MIXED_BINDING_STYLES');
  if (backend === 'postgresql' && unusedIndexRanges.length) issues.push('PG_NON_DENSE_PARAMETER_NUMBERING');
  return Object.freeze({ status: 'lexical-candidate', engineMetadataRequired: true,
    style: !styles.size ? 'none' : styles.size > 1 ? 'mixed' : [...styles][0], maxIndex,
    occurrences: Object.freeze(occurrences), usedIndices: Object.freeze(usedIndices),
    unusedIndexRanges: Object.freeze(unusedIndexRanges), namedKeys: Object.freeze([...names.keys()]),
    unusedBindingsMustBeNull: backend === 'sqlite', issues: Object.freeze(issues) });
}

export function locateBoundaries(text: string, scanned: ScannedSql, profile: ActualDialectProfile): SqlLexResult['boundaries'] {
  const tokens = scanned.tokens, reasons = parserReasons(tokens, profile);
  for (const issue of scanned.issues) if (issue.severity === 'engine-required') reasons.push(issue.code);
  const statements: StatementLocation[] = [], emptySegments: SourceRange[] = [];
  let state = 0, depth = 0, tokenStart = 0, start = 0; let significantStart: number | null = null, significantEnd: number | null = null;
  function complete(end: number, tokenEnd: number, terminator: SourceRange | null): void {
    if (significantStart === null) emptySegments.push(range(start, end));
    else statements.push(Object.freeze({ index: statements.length, range: range(start, end),
      bodyRange: range(significantStart, significantEnd!), terminator,
      tokenStart, tokenEnd, bindings: bindingEvidence(tokens.slice(tokenStart, tokenEnd), profile.backend) }));
    start = end; tokenStart = tokenEnd; significantStart = null; significantEnd = null; state = 0;
  }
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]; if (token.channel !== 'code') continue;
    if (token.raw === '(') depth++;
    if (token.raw === ')') depth--;
    if (profile.backend === 'sqlite') {
      const category = token.kind === 'semicolon' ? 0 : sqliteWords.get(word(token) ?? '') ?? 2;
      state = sqliteTransitions[state][category];
    }
    const terminates = token.kind === 'semicolon' && depth === 0 && (profile.backend !== 'sqlite' || state === 1);
    if (terminates) complete(token.range.end, i + 1, token.range);
    else {
      if (significantStart === null) significantStart = token.range.start;
      significantEnd = token.range.end;
    }
  }
  if (profile.backend === 'sqlite' && (state === 5 || state === 6)) reasons.push('SQLITE_TRIGGER_COMPLETENESS_REQUIRES_ENGINE');
  if (depth !== 0) reasons.push('UNBALANCED_PARENTHESES_REQUIRES_PARSER');
  if (significantStart !== null) complete(text.length, tokens.length, null);
  const tailRange = range(start, text.length);
  // Never publish speculative statement slices for grammar-dependent boundaries.
  return Object.freeze({ status: reasons.length ? 'requires-parser' : 'lexical',
    reasons: Object.freeze([...new Set(reasons)]), statements: Object.freeze(reasons.length ? [] : statements),
    emptySegments: Object.freeze(reasons.length ? [] : emptySegments), tailRange: reasons.length ? null : tailRange });
}
