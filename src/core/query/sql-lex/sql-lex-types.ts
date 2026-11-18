export type ActualDialectProfile =
  | { readonly backend: 'sqlite' }
  | { readonly backend: 'postgresql'; readonly majorVersion: 18; readonly clientEncoding: 'UTF8';
      readonly standardConformingStrings: boolean; readonly backslashQuote: 'on' | 'off' | 'safe_encoding' }
  | { readonly backend: 'mysql'; readonly serverVersion: number; readonly characterSet: 'utf8mb4';
      /** Effective current ANSI_QUOTES bit, not a guessed mode default or alias. */
      readonly ansiQuotes: boolean;
      /** Effective current NO_BACKSLASH_ESCAPES bit. */
      readonly noBackslashEscapes: boolean };

/** Zero-based, half-open JavaScript string offsets; never UTF-8 byte offsets. */
export interface SourceRange { readonly start: number; readonly end: number }
export type TokenKind = 'word' | 'number' | 'string' | 'quoted-identifier' | 'dollar-string'
  | 'bit-string' | 'hex-string' | 'parameter' | 'user-variable' | 'system-variable'
  | 'semicolon' | 'punctuation' | 'operator' | 'whitespace' | 'comment' | 'hint-comment'
  | 'executable-comment-open' | 'executable-comment-close';
export interface SqlToken {
  readonly kind: TokenKind; readonly range: SourceRange; readonly raw: string;
  readonly channel: 'code' | 'trivia'; readonly parameterStyle?: 'named' | 'numbered' | 'anonymous';
  readonly numberText?: string; readonly name?: string; readonly executable?: false;
  readonly version?: number; readonly executableCommentStart?: number;
}
export interface LexicalIssue {
  readonly code: string; readonly severity: 'warning' | 'engine-required'; readonly range: SourceRange;
}
export interface ParameterOccurrence {
  readonly range: SourceRange; readonly raw: string; readonly index: number;
  readonly ordinal: number; readonly name?: string;
}
/** Candidate numbering only; intentionally cannot be used as an authenticated SqlBindingLayout. */
export interface ParameterEvidence {
  readonly status: 'lexical-candidate'; readonly engineMetadataRequired: true;
  readonly style: 'none' | 'named' | 'positional' | 'mixed'; readonly maxIndex: number;
  readonly occurrences: readonly ParameterOccurrence[]; readonly usedIndices: readonly number[];
  /** Inclusive numbered intervals; omitted slots are not allocated into large arrays. */
  readonly unusedIndexRanges: readonly { readonly startIndex: number; readonly endIndex: number }[];
  readonly namedKeys: readonly string[]; readonly unusedBindingsMustBeNull: boolean;
  readonly issues: readonly string[];
}
export interface StatementLocation {
  readonly index: number;
  /** Includes preceding trivia and the actual terminator, when present. */
  readonly range: SourceRange;
  /** First through last significant code token, excluding the outer terminator. */
  readonly bodyRange: SourceRange; readonly terminator: SourceRange | null;
  readonly tokenStart: number; readonly tokenEnd: number; readonly bindings: ParameterEvidence;
}
export interface SqlLexResult {
  readonly text: string; readonly backend: ActualDialectProfile['backend']; readonly profile: ActualDialectProfile;
  readonly offsetUnit: 'utf16-code-unit'; readonly tokens: readonly SqlToken[];
  readonly issues: readonly LexicalIssue[];
  readonly executableComments: readonly { readonly range: SourceRange; readonly bodyRange: SourceRange;
    readonly active: boolean; readonly version: number | null }[];
  readonly boundaries: {
    readonly status: 'lexical' | 'requires-parser'; readonly reasons: readonly string[];
    /** Empty on requires-parser. No speculative ranges are returned as statements. */
    readonly statements: readonly StatementLocation[]; readonly emptySegments: readonly SourceRange[];
    readonly tailRange: SourceRange | null;
  };
  readonly engineMetadataRequired: true; readonly astRequired: true; readonly dispatchAllowedByThisResult: false;
}
export interface SingleSqlLexResult { readonly lex: SqlLexResult; readonly statement: StatementLocation }
