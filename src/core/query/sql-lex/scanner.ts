import type { ActualDialectProfile, SourceRange, SqlToken, TokenKind, LexicalIssue, SqlLexResult } from './sql-lex-types';
export interface ScannedSql { tokens: readonly SqlToken[]; issues: readonly LexicalIssue[]; executableComments: SqlLexResult['executableComments'] }
export function findInvalidSurrogate(text: string): number {
    for (let i = 0; i < text.length; i++) {
        const unit = text.charCodeAt(i);
        if (unit >= 0xd800 && unit <= 0xdbff) { const next = text.charCodeAt(i + 1); if (!(next >= 0xdc00 && next <= 0xdfff)) return i; i++; }
        else if (unit >= 0xdc00 && unit <= 0xdfff) return i;
    }
    return -1;
}

export class SqlLexError extends Error {
  readonly code: string; readonly reason: string; readonly offset?: number; statementIndex?: number;
  constructor(code: string, reason: string, offset?: number) {
    super(`${reason}${offset === undefined ? '' : ` at UTF-16 offset ${offset}`}`);
    this.name = 'SqlLexError'; this.code = code; this.reason = reason;
    if (offset !== undefined) this.offset = offset;
  }
}
const fail = (reason: string, offset?: number): never => { throw new SqlLexError('SQL_LEX_INVALID', reason, offset); };
const digit = (c: string | undefined): boolean => c !== undefined && c >= '0' && c <= '9';
const space = (c: string | undefined): boolean => c !== undefined && ' \t\n\r\f\v'.includes(c);
const alpha = (c: string | undefined): boolean => c !== undefined && (/[A-Za-z_]/.test(c) || c.charCodeAt(0) >= 128);
const id = (c: string | undefined): boolean => alpha(c) || digit(c) || c === '$';
export const range = (start: number, end: number): SourceRange => Object.freeze({ start, end });

export function profileSnapshot(input: ActualDialectProfile): ActualDialectProfile {
  if (!input || !['sqlite', 'postgresql', 'mysql'].includes(input.backend)) fail('DIALECT_PROFILE_REQUIRED');
  if (input.backend === 'sqlite') return Object.freeze({ backend: 'sqlite' });
  if (input.backend === 'postgresql') {
    if (input.majorVersion !== 18 || input.clientEncoding !== 'UTF8'
        || typeof input.standardConformingStrings !== 'boolean'
        || !['on', 'off', 'safe_encoding'].includes(input.backslashQuote)) fail('ACTUAL_PG18_UTF8_PROFILE_REQUIRED');
    return Object.freeze({ backend: 'postgresql', majorVersion: 18, clientEncoding: 'UTF8',
      standardConformingStrings: input.standardConformingStrings, backslashQuote: input.backslashQuote });
  }
  if (!Number.isInteger(input.serverVersion) || input.serverVersion < 80400 || input.serverVersion > 80499
      || input.characterSet !== 'utf8mb4' || typeof input.ansiQuotes !== 'boolean'
      || typeof input.noBackslashEscapes !== 'boolean') fail('ACTUAL_MYSQL84_UTF8MB4_PROFILE_REQUIRED');
  return Object.freeze({ backend: 'mysql', serverVersion: input.serverVersion, characterSet: 'utf8mb4',
    ansiQuotes: input.ansiQuotes, noBackslashEscapes: input.noBackslashEscapes });
}

export function scanTokens(text: string, profile: ActualDialectProfile): ScannedSql {
  if (typeof text !== 'string') fail('TEXT_STRING_REQUIRED');
  const nul = text.indexOf('\0'); if (nul !== -1) fail('NUL_IN_SQL_TEXT', nul);
  const invalidSurrogate = findInvalidSurrogate(text); if (invalidSurrogate >= 0) fail('ILL_FORMED_UNICODE_TEXT', invalidSurrogate);
  const backend = profile.backend, pg = profile.backend === 'postgresql' ? profile : undefined, mysql = profile.backend === 'mysql' ? profile : undefined;
  const tokens: SqlToken[] = [], issues: LexicalIssue[] = [], executableComments: Array<SqlLexResult['executableComments'][number]> = [];
  let i = 0; let activeExec: { start: number; bodyStart: number; version: number | null } | null = null;
  const emit = (kind: TokenKind, start: number, end: number, channel: 'code' | 'trivia' = 'code', extra: Partial<SqlToken> = {}): SqlToken => {
    const token = Object.freeze({ kind, range: range(start, end), raw: text.slice(start, end), channel,
      ...(activeExec ? { executableCommentStart: activeExec.start } : {}), ...extra });
    tokens.push(token); return token;
  };
  const issue = (code: string, start: number, end: number, severity: LexicalIssue['severity'] = 'engine-required') => issues.push(Object.freeze({ code, severity, range: range(start, end) }));

  function lineEnd(start: number): number {
    let end = start;
    while (end < text.length && text[end] !== '\n' && !(backend === 'postgresql' && text[end] === '\r')) end++;
    return end;
  }
  function blockEnd(start: number): number {
    let at = start + 2, depth = 1;
    while (at < text.length) {
      if (text.startsWith('*/', at)) { at += 2; if (--depth === 0) return at; continue; }
      if (text.startsWith('/*', at)) {
        if (backend === 'postgresql') { depth++; at += 2; continue; }
        if (backend === 'mysql') issue('MYSQL_NESTED_COMMENT_REQUIRES_ENGINE', at, at + 2);
      }
      at++;
    }
    if (backend === 'sqlite') return at; // Pinned SQLite consumes nonempty block-comment tails to EOF.
    return fail('UNTERMINATED_BLOCK_COMMENT', start);
  }
  function continuation(after: number): number {
    let at = after, newline = false;
    for (;;) {
      if (space(text[at])) { if (text[at] === '\r' || text[at] === '\n') newline = true; at++; continue; }
      if (text.startsWith('--', at)) { at = lineEnd(at + 2); continue; }
      break;
    }
    return newline && text[at] === "'" ? at : -1;
  }
  function quoted(quoteAt: number, delimiter: string, escapes: boolean, continuePg = false): number {
    let at = quoteAt + 1;
    while (at < text.length) {
      if (escapes && text[at] === '\\') {
        if (backend === 'postgresql' && text[at + 1] === "'" && pg!.backslashQuote === 'off') fail('BACKSLASH_QUOTE_DISABLED', at);
        at += 2; continue;
      }
      if (text[at] === delimiter) {
        if (text[at + 1] === delimiter) { at += 2; continue; }
        at++;
        if (continuePg) { const next = continuation(at); if (next !== -1) { at = next + 1; continue; } }
        return at;
      }
      at++;
    }
    return fail('UNTERMINATED_QUOTE', quoteAt);
  }
  function numberEnd(start: number): number {
    let at = start;
    if (text[at] === '0' && /[xXbBoO]/.test(text[at + 1] || ' ')
        && (backend === 'postgresql' || /[xX]/.test(text[at + 1]) || (backend === 'mysql' && /[bB]/.test(text[at + 1])))) {
      const base = text[at + 1].toLowerCase(); at += 2;
      const chars = base === 'x' ? /[0-9a-fA-F_]/ : base === 'b' ? /[01_]/ : /[0-7_]/;
      while (at < text.length && chars.test(text[at])) at++;
      return at;
    }
    while (digit(text[at]) || text[at] === '_') at++;
    if (text[at] === '.' && !(backend === 'postgresql' && text[at + 1] === '.')) {
      at++; while (digit(text[at]) || text[at] === '_') at++;
    }
    if (text[at] === 'e' || text[at] === 'E') {
      let exponent = at + 1; if (text[exponent] === '+' || text[exponent] === '-') exponent++;
      if (digit(text[exponent])) { at = exponent + 1; while (digit(text[at]) || text[at] === '_') at++; }
    }
    return at;
  }

  while (i < text.length) {
    const start = i, c = text[i];
    if (activeExec && text.startsWith('*/', i)) {
      emit('executable-comment-close', i, i + 2, 'trivia'); i += 2;
      executableComments.push(Object.freeze({ range: range(activeExec.start, i), bodyRange: range(activeExec.bodyStart, i - 2), active: true, version: activeExec.version }));
      activeExec = null; continue;
    }
    if (backend === 'sqlite' && c === '\ufeff') { i++; emit('whitespace', start, i, 'trivia'); continue; }
    if (backend === 'sqlite' && c === '\v') { issue('SQLITE_VERTICAL_TAB_REQUIRES_ENGINE', start, start + 1); i++; emit('operator', start, i); continue; }
    const tokenSpace = (value: string | undefined) => space(value) && !(backend === 'sqlite' && value === '\v');
    if (tokenSpace(c)) { while (tokenSpace(text[++i])) {} emit('whitespace', start, i, 'trivia'); continue; }
    if ((c === '-' && text[i + 1] === '-' && (backend !== 'mysql' || (text[i + 2] !== undefined && (text.charCodeAt(i + 2) <= 32 || text.charCodeAt(i + 2) === 127))))
        || (backend === 'mysql' && c === '#')) {
      i = lineEnd(i + (c === '#' ? 1 : 2)); emit('comment', start, i, 'trivia'); continue;
    }
    if (text.startsWith('/*', i) && !(backend === 'sqlite' && i + 2 === text.length)) {
      if (backend === 'mysql' && text[i + 2] === '!' && !activeExec) {
        let bodyStart = i + 3, version = null;
        if (Array.from({ length: 5 }, (_, n) => text[bodyStart + n]).every(digit)) {
          const six = digit(text[bodyStart + 5]) && space(text[bodyStart + 6]);
          const count = six ? 6 : 5; version = Number(text.slice(bodyStart, bodyStart + count)); bodyStart += count;
          if (!space(text[bodyStart]) && !text.startsWith('*/', bodyStart)) issue('MYSQL_VERSION_SEPARATOR_WARNING', start, bodyStart, 'warning');
        }
        const active = version === null || version <= mysql!.serverVersion;
        if (active) {
          emit('executable-comment-open', start, bodyStart, 'trivia');
          activeExec = { start, bodyStart, version }; i = bodyStart;
        } else {
          i = blockEnd(start); emit('comment', start, i, 'trivia', { executable: false, version: version ?? undefined });
          executableComments.push(Object.freeze({ range: range(start, i), bodyRange: range(bodyStart, i - 2), active: false, version }));
        }
        continue;
      }
      if (activeExec) issue('MYSQL_NESTED_COMMENT_REQUIRES_ENGINE', start, start + 2);
      i = blockEnd(start); emit(backend === 'mysql' && text[start + 2] === '+' ? 'hint-comment' : 'comment', start, i, 'trivia'); continue;
    }

    if (backend === 'postgresql') {
      if ((c === 'U' || c === 'u') && text[i + 1] === '&' && ['"', "'"].includes(text[i + 2])) {
        const delimiter = text[i + 2];
        if (delimiter === "'" && !pg!.standardConformingStrings) fail('UNICODE_STRING_REQUIRES_STANDARD_STRINGS', i);
        i = quoted(i + 2, delimiter, false, delimiter === "'"); emit(delimiter === '"' ? 'quoted-identifier' : 'string', start, i); continue;
      }
      if (/[eEbBxXnN]/.test(c) && text[i + 1] === "'") {
        const kind = /[bB]/.test(c) ? 'bit-string' : /[xX]/.test(c) ? 'hex-string' : 'string';
        const escapes = /[eE]/.test(c) || (/[nN]/.test(c) && !pg!.standardConformingStrings);
        i = quoted(i + 1, "'", escapes, true); emit(kind, start, i); continue;
      }
      if (c === '$') {
        if (digit(text[i + 1])) {
          i++; while (digit(text[i])) i++;
          if (alpha(text[i]) || text[i] === '$') fail('TRAILING_PARAMETER_JUNK', i);
          emit('parameter', start, i, 'code', { parameterStyle: 'numbered', numberText: text.slice(start + 1, i) }); continue;
        }
        let tagEnd = i + 1;
        if (alpha(text[tagEnd])) { tagEnd++; while (alpha(text[tagEnd]) || digit(text[tagEnd])) tagEnd++; }
        if (text[tagEnd] === '$') {
          const delimiter = text.slice(start, tagEnd + 1), end = text.indexOf(delimiter, tagEnd + 1);
          if (end === -1) fail('UNTERMINATED_DOLLAR_QUOTE', start);
          i = end + delimiter.length; emit('dollar-string', start, i); continue;
        }
      }
    }
    if (backend === 'sqlite' && (c === ':' || c === '@' || c === '$')) {
      let at = i + 1, count = 0;
      for (; at < text.length; at++) {
        if (id(text[at])) { count++; continue; }
        if (text.startsWith('::', at)) { at++; continue; }
        if (text[at] === '(' && count) {
          at++; while (at < text.length && !space(text[at]) && text[at] !== ')') at++;
          if (text[at] !== ')') fail('INVALID_SQLITE_PARAMETER_SUFFIX', start);
          at++; break;
        }
        break;
      }
      if (!count) fail('INVALID_SQLITE_PARAMETER_NAME', start);
      i = at; emit('parameter', start, i, 'code', { parameterStyle: 'named', name: text.slice(start, i) }); continue;
    }
    if (backend === 'mysql' && c === '@') {
      i++; const system = text[i] === '@'; if (system) i++;
      if (["'", '"', '`'].includes(text[i])) {
        const delimiter = text[i], isIdentifier = delimiter === '`' || (delimiter === '"' && mysql!.ansiQuotes);
        i = quoted(i, delimiter, !isIdentifier && !mysql!.noBackslashEscapes);
      } else while (id(text[i]) || text[i] === '.') i++;
      emit(system ? 'system-variable' : 'user-variable', start, i); continue;
    }
    if (c === '?' && backend !== 'postgresql') {
      i++;
      if (backend === 'sqlite') {
        while (digit(text[i])) i++;
        emit('parameter', start, i, 'code', { parameterStyle: i === start + 1 ? 'anonymous' : 'numbered', ...(i === start + 1 ? {} : { numberText: text.slice(start + 1, i) }) });
      } else if (!id(text[i])) emit('parameter', start, i, 'code', { parameterStyle: 'anonymous' });
      else emit('operator', start, i);
      continue;
    }
    if (c === "'" || c === '"' || (backend !== 'postgresql' && c === '`')) {
      const isIdentifier = c !== "'" && (backend !== 'mysql' || c === '`' || mysql!.ansiQuotes);
      const escapes = !isIdentifier && (backend === 'mysql' ? !mysql!.noBackslashEscapes : backend === 'postgresql' && !pg!.standardConformingStrings);
      i = quoted(i, c, escapes, backend === 'postgresql' && !isIdentifier);
      emit(isIdentifier ? 'quoted-identifier' : 'string', start, i); continue;
    }
    if (backend === 'sqlite' && c === '[') {
      const end = text.indexOf(']', i + 1); if (end === -1) fail('UNTERMINATED_BRACKET_IDENTIFIER', start);
      i = end + 1; emit('quoted-identifier', start, i); continue;
    }
    if (backend !== 'postgresql' && /[xXbBnN]/.test(c) && text[i + 1] === "'"
        && (backend === 'mysql' || /[xX]/.test(c))) {
      i = quoted(i + 1, "'", backend === 'mysql' && /[nN]/.test(c) && !mysql!.noBackslashEscapes);
      emit(/[xX]/.test(c) ? 'hex-string' : /[bB]/.test(c) ? 'bit-string' : 'string', start, i); continue;
    }
    if (digit(c) || (c === '.' && digit(text[i + 1]))) {
      i = numberEnd(i);
      if (backend === 'mysql' && id(text[i])) { while (id(text[i])) i++; emit('word', start, i); }
      else emit('number', start, i);
      continue;
    }
    if (alpha(c) || (backend === 'mysql' && c === '$')) {
      i++; while (id(text[i])) i++; emit('word', start, i); continue;
    }
    if (backend === 'postgresql' && text.startsWith('..', i)) { i += 2; emit('operator', start, i); continue; }
    if ('(),.;[]'.includes(c)) { i++; emit(c === ';' ? 'semicolon' : 'punctuation', start, i); continue; }
    if (backend === 'postgresql' && '+-*/<>=~!@#%^&|`?'.includes(c)) {
      i++;
      while (i < text.length && '+-*/<>=~!@#%^&|`?'.includes(text[i]) && !text.startsWith('--', i) && !text.startsWith('/*', i)) i++;
      if (!/[~!@#%^&|`?]/.test(text.slice(start, i))) while (i > start + 1 && '+-'.includes(text[i - 1])) i--;
      emit('operator', start, i); continue;
    }
    const operators = backend === 'postgresql' ? ['::', ':=', '=>', '..']
      : backend === 'mysql' ? ['->>', '<=>', '->', ':=', '>=', '<=', '<>', '!=', '||', '&&', '<<', '>>']
      : ['->>', '->', '||', '<<', '>>', '<=', '>=', '==', '!=', '<>'];
    const operator = operators.find(value => text.startsWith(value, i));
    i += operator ? operator.length : 1; emit('operator', start, i);
  }
  if (activeExec) fail('UNTERMINATED_EXECUTABLE_COMMENT', activeExec.start);
  return { tokens: Object.freeze(tokens), issues: Object.freeze(issues), executableComments: Object.freeze(executableComments) };
}
