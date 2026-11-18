import { SqlLexError, profileSnapshot, scanTokens } from './scanner';
import { locateBoundaries } from './boundaries';
import type { ActualDialectProfile, SqlLexResult, SingleSqlLexResult } from './sql-lex-types';
export { SqlLexError } from './scanner';
export type * from './sql-lex-types';

/** Evidence only: callers must still parse/prepare the exact original text. */
export function lexSql(text: string, actualProfile: ActualDialectProfile): SqlLexResult {
  const profile = profileSnapshot(actualProfile), scanned = scanTokens(text, profile);
  return Object.freeze({ text, backend: profile.backend, profile, offsetUnit: 'utf16-code-unit',
    tokens: scanned.tokens, executableComments: scanned.executableComments, issues: scanned.issues,
    boundaries: locateBoundaries(text, scanned, profile), engineMetadataRequired: true,
    astRequired: true, dispatchAllowedByThisResult: false });
}

/** Single-statement lexical entrance; never permission or syntax approval. */
export function prepareSqlLex(text: string, actualProfile: ActualDialectProfile): SingleSqlLexResult {
  const lex = lexSql(text, actualProfile);
  if (lex.boundaries.status !== 'lexical') throw new SqlLexError('SQL_LEX_ENGINE_REQUIRED', lex.boundaries.reasons.join(','));
  if (lex.boundaries.statements.length !== 1 || lex.boundaries.emptySegments.length) {
    throw new SqlLexError('SQL_LEX_STATEMENT_COUNT', !lex.boundaries.statements.length ? 'NONEMPTY_SINGLE_STATEMENT_REQUIRED' : 'EXACTLY_ONE_STATEMENT_REQUIRED');
  }
  const statement = lex.boundaries.statements[0];
  if (statement.bindings.issues.length) throw new SqlLexError('SQL_LEX_BINDING_SHAPE', statement.bindings.issues.join(','));
  return Object.freeze({ lex, statement });
}

/** Structured script locations; bindings are deliberately outside this function. */
export function lexSqlScript(items: readonly { readonly text: string }[], actualProfile: ActualDialectProfile) {
  if (!Array.isArray(items) || items.length < 1 || items.length > 10000) throw new SqlLexError('SQL_LEX_SCRIPT_SHAPE', 'SCRIPT_RECORD_ARRAY_REQUIRED');
  const profile = profileSnapshot(actualProfile), results: Array<SingleSqlLexResult & { readonly statementIndex: number }> = [];
  for (let index = 0; index < items.length; index++) {
    if (!Object.prototype.hasOwnProperty.call(items, index) || !items[index] || typeof items[index] !== 'object' || typeof items[index].text !== 'string') {
      const error = new SqlLexError('SQL_LEX_SCRIPT_SHAPE', 'DENSE_TEXT_RECORDS_REQUIRED'); error.statementIndex = index; throw error;
    }
    try { results.push(Object.freeze({ statementIndex: index, ...prepareSqlLex(items[index].text, profile) })); }
    catch (error) { if (error instanceof SqlLexError) error.statementIndex = index; throw error; }
  }
  return Object.freeze({ statements: Object.freeze(results), profile,
    profileMustBeRecheckedBeforeEachDispatch: true, dispatchAllowedByThisResult: false });
}
