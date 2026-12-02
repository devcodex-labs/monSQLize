'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { lexSql, prepareSqlLex, lexSqlScript } = { ...require('../../.generated/test-dist/src/core/query/sql-lex/sql-lex.js'), ...require('../../.generated/test-dist/src/core/query/sql-lex/sqlite-parameter-evidence.js') };
const sqlite = Object.freeze({ backend: 'sqlite' });
const pg = Object.freeze({ backend: 'postgresql', majorVersion: 18, clientEncoding: 'UTF8', standardConformingStrings: true, backslashQuote: 'safe_encoding' });
const mysql = Object.freeze({ backend: 'mysql', serverVersion: 80403, characterSet: 'utf8mb4', ansiQuotes: false, noBackslashEscapes: false });
const plan = (text, profile = sqlite) => prepareSqlLex(text, profile).statement.bindings;
function intact(result) {
  let cursor = 0;
  for (const token of result.tokens) {
    assert.equal(token.range.start, cursor); assert.equal(token.raw, result.text.slice(token.range.start, token.range.end));
    cursor = token.range.end; assert.equal(Object.isFrozen(token), true); assert.equal(Object.isFrozen(token.range), true);
  }
  assert.equal(cursor, result.text.length); assert.equal(result.tokens.map(token => token.raw).join(''), result.text);
  assert.equal(result.dispatchAllowedByThisResult, false); assert.equal(result.engineMetadataRequired, true);
}

test('exact original SQL and UTF-16 source positions survive Unicode and comments', () => {
  const text = '/* \u62a5\u8868 */ SELECT \'😀;?\', "\u5206\u53f7;\u5217", ?; -- \u5c3e\u90e8';
  const result = prepareSqlLex(text, sqlite); intact(result.lex);
  const marker = result.statement.bindings.occurrences[0];
  assert.equal(marker.range.start, text.lastIndexOf('?')); assert.equal(marker.raw, '?');
  assert.equal(result.lex.text, text); assert.equal(result.statement.terminator.start, text.indexOf('; --'));
  assert.equal(text.slice(result.lex.boundaries.tailRange.start), ' -- \u5c3e\u90e8');
});

test('one-string entrance rejects multiple, empty, and extra empty statements', () => {
  for (const profile of [sqlite, pg, mysql]) {
    for (const text of ['', ' -- note', '/* note */', ';', '; SELECT 1', 'SELECT 1;;', 'SELECT 1; SELECT 2']) {
      assert.throws(() => prepareSqlLex(text, profile), { code: 'SQL_LEX_STATEMENT_COUNT' });
    }
    intact(prepareSqlLex("SELECT ';'; /* tail */", profile).lex);
  }
});

test('script locating keeps each original range and resets parameter numbering', () => {
  const text = ' SELECT ?;\n /* next */ SELECT ?2, ?; -- tail';
  const result = lexSql(text, sqlite); intact(result);
  assert.equal(result.boundaries.statements.length, 2);
  assert.equal(text.slice(result.boundaries.statements[0].range.start, result.boundaries.statements[0].range.end), ' SELECT ?;');
  assert.equal(text.slice(result.boundaries.statements[1].range.start, result.boundaries.statements[1].range.end), '\n /* next */ SELECT ?2, ?;');
  assert.deepEqual(result.boundaries.statements.map(statement => statement.bindings.maxIndex), [1, 3]);
  const script = lexSqlScript([{ text: 'SELECT ?2', bindings: [null, 1] }, { text: 'SELECT ?' }], sqlite);
  assert.deepEqual(script.statements.map(entry => entry.statement.bindings.maxIndex), [2, 1]);
  assert.equal(script.profileMustBeRecheckedBeforeEachDispatch, true);
  assert.throws(() => lexSqlScript([{ text: 'SELECT 1' }, { text: 'SELECT 2; SELECT 3' }], sqlite), { code: 'SQL_LEX_STATEMENT_COUNT', statementIndex: 1 });
});

test('SQLite anonymous and explicit numbering preserve holes without allocating slots', () => {
  const evidence = plan('SELECT ?2, ?, ?2, ?01');
  assert.deepEqual(evidence.occurrences.map(value => value.index), [2, 3, 2, 1]);
  assert.equal(evidence.maxIndex, 3); assert.deepEqual(evidence.unusedIndexRanges, []);
  assert.deepEqual(plan('SELECT ?2, ?').unusedIndexRanges, [{ startIndex: 1, endIndex: 1 }]);
  assert.equal(plan('SELECT ?2').unusedBindingsMustBeNull, true);
  assert.throws(() => plan('SELECT ?0'), { code: 'SQL_LEX_BINDING_SHAPE' });
});

test('SQLite named keys retain prefixes, repeated names and Tcl parameter suffixes', () => {
  const evidence = plan('SELECT :name, @name, $scope::x(y;z), :name, :scope::a(x)');
  assert.deepEqual(evidence.namedKeys, [':name', '@name', '$scope::x(y;z)', ':scope::a(x)']);
  assert.deepEqual(evidence.occurrences.map(value => value.index), [1, 2, 3, 1, 4]);
  assert.throws(() => plan('SELECT :name, ?'), { code: 'SQL_LEX_BINDING_SHAPE' });
  assert.throws(() => plan('SELECT $scope::x(unfinished'), { code: 'SQL_LEX_INVALID' });
});

test('SQLite trigger completeness protects CASE END and internal semicolons', () => {
  const trigger = "CREATE TEMP TRIGGER audit AFTER UPDATE ON orders BEGIN INSERT INTO log VALUES(CASE WHEN NEW.n>0 THEN 'paid;yes' ELSE 'no' END); UPDATE totals SET n=n+1; END";
  const result = prepareSqlLex(trigger, sqlite); intact(result.lex);
  assert.equal(result.statement.terminator, null); assert.equal(result.lex.boundaries.statements.length, 1);
  const document = lexSql(trigger + '; SELECT 1;', sqlite); assert.equal(document.boundaries.statements.length, 2);
  assert.equal(document.boundaries.statements[0].range.end, trigger.length + 1);
  assert.throws(() => prepareSqlLex('CREATE TRIGGER t AFTER INSERT ON x BEGIN SELECT 1;', sqlite), { code: 'SQL_LEX_ENGINE_REQUIRED' });
});

test('SQLite UTF-8 BOM remains trivia at the start of a trigger token stream', () => {
  const text = '\ufeffCREATE TRIGGER t AFTER INSERT ON orders BEGIN SELECT 1; SELECT 2; END;';
  const result = prepareSqlLex(text, sqlite); intact(result.lex);
  assert.equal(result.lex.boundaries.statements.length, 1);
  assert.equal(result.lex.tokens[0].kind, 'whitespace'); assert.equal(result.lex.tokens[0].raw, '\ufeff');
});

test('dialect quoting hides parameter-looking text and semicolons', () => {
  assert.equal(plan("SELECT 'it''s ?;', \"a\"\";b\", [x;?], `y``;?`, X'ABCD', ?").maxIndex, 1);
  assert.equal(plan("SELECT E'it\\'s $2;', U&'d\\0061t', U&\"a;name\", B'10', X'FF', $1", pg).maxIndex, 1);
  assert.equal(plan("SELECT 'it\\'s ?;', `a``;b`, N'?', X'FF', B'10', ?", mysql).maxIndex, 1);
});

test('PostgreSQL dollar quotes and identifier-dollar adjacency are distinct', () => {
  const text = 'SELECT $body$ begin; $q$nested$q$ $2 \\ end $body$, amount$usd, $1;';
  const result = prepareSqlLex(text, pg); intact(result.lex);
  assert.equal(result.statement.bindings.maxIndex, 1);
  assert.equal(result.lex.tokens.filter(token => token.kind === 'dollar-string').length, 1);
  assert.ok(result.lex.tokens.some(token => token.kind === 'word' && token.raw === 'amount$usd'));
  assert.throws(() => lexSql('SELECT $Tag$body$tag$', pg), { reason: 'UNTERMINATED_DOLLAR_QUOTE' });
});

test('PostgreSQL E-string newline continuation keeps escape state', () => {
  const text = "SELECT E'first'\n'it\\'s; still text', $1";
  const result = prepareSqlLex(text, pg); intact(result.lex);
  assert.equal(result.lex.tokens.filter(token => token.kind === 'string').length, 1);
  assert.equal(result.statement.bindings.maxIndex, 1);
  assert.equal(plan("SELECT 'it\\'s; text', $1", { ...pg, standardConformingStrings: false }).maxIndex, 1);
  assert.throws(() => plan("SELECT E'it\\'s', $1", { ...pg, backslashQuote: 'off' }), { reason: 'BACKSLASH_QUOTE_DISABLED' });
});

test('PostgreSQL nested comments, repeated numbering and native question operators', () => {
  const text = "SELECT payload ? 'key', payload ?| ARRAY['a'], $2, $1, $2 /* first /* $9; */ end */";
  const result = prepareSqlLex(text, pg); intact(result.lex);
  assert.deepEqual(result.statement.bindings.occurrences.map(value => value.index), [2, 1, 2]);
  assert.throws(() => plan('SELECT $2', pg), { reason: 'PG_NON_DENSE_PARAMETER_NUMBERING' });
  assert.throws(() => plan('SELECT $1total', pg), { reason: 'TRAILING_PARAMETER_JUNK' });
});

test('line comment endings use actual dialect rules', () => {
  assert.equal(plan('SELECT ? -- ignored\r, ?').maxIndex, 1); // SQLite waits for LF.
  assert.equal(plan('SELECT $1 -- ignored\r, $2', pg).maxIndex, 2);
  assert.equal(plan('SELECT ? -- ignored\r, ?', mysql).maxIndex, 1);
  assert.equal(plan('SELECT 3--2, ?', mysql).maxIndex, 1); // No whitespace after second dash.
  assert.equal(plan('SELECT ? # ignored ?;\n, ?', mysql).maxIndex, 2);
});

test('MySQL effective quote modes are explicit, snapshot and respected', () => {
  assert.throws(() => lexSql('SELECT ?', { backend: 'mysql' }), { reason: 'ACTUAL_MYSQL84_UTF8MB4_PROFILE_REQUIRED' });
  assert.throws(() => lexSql('SELECT $1', { backend: 'postgresql' }), { reason: 'ACTUAL_PG18_UTF8_PROFILE_REQUIRED' });
  const profile = { ...mysql }, result = prepareSqlLex('SELECT "quarter;?", ?', profile); profile.ansiQuotes = true;
  assert.equal(result.lex.profile.ansiQuotes, false);
  assert.ok(result.lex.tokens.some(token => token.kind === 'string' && token.raw === '"quarter;?"'));
  assert.ok(prepareSqlLex('SELECT "quarter;?", ?', { ...mysql, ansiQuotes: true }).lex.tokens.some(token => token.kind === 'quoted-identifier' && token.raw === '"quarter;?"'));
  assert.equal(plan("SELECT 'Dianne\\'s order', ?", mysql).maxIndex, 1);
  assert.throws(() => plan("SELECT 'Dianne\\'s order', ?", { ...mysql, noBackslashEscapes: true }), { reason: 'UNTERMINATED_QUOTE' });
});

test('MySQL user and system variables are separated from prepared markers', () => {
  const result = prepareSqlLex('SELECT @total, @"display;name", @`user-var`, @@session.sql_mode, amount$usd, ?, ?', mysql);
  assert.equal(result.statement.bindings.maxIndex, 2);
  assert.equal(result.lex.tokens.filter(token => token.kind === 'user-variable').length, 3);
  assert.equal(result.lex.tokens.filter(token => token.kind === 'system-variable').length, 1);
  assert.equal(lexSql('SELECT ?alias, ?2', mysql).boundaries.statements[0].bindings.maxIndex, 0);
});

test('MySQL executable version comments expose active code and leave original text intact', () => {
  for (const header of ['/*!', '/*!80400', '/*!080400']) {
    const text = `SELECT ${header} ? + */ ?`;
    const result = prepareSqlLex(text, mysql); intact(result.lex);
    assert.equal(result.statement.bindings.maxIndex, 2); assert.equal(result.lex.executableComments[0].active, true);
  }
  const inactive = prepareSqlLex('SELECT /*!80404 ? + */ ?', mysql);
  assert.equal(inactive.statement.bindings.maxIndex, 1); assert.equal(inactive.lex.executableComments[0].active, false);
  assert.equal(plan("SELECT /*!80400 'text*/;?' + */ ?", mysql).maxIndex, 1);
  const warning = prepareSqlLex('SELECT /*!80400+ ? */', mysql); assert.equal(warning.lex.issues[0].code, 'MYSQL_VERSION_SEPARATOR_WARNING');
  assert.equal(plan('SELECT /*+ MAX_EXECUTION_TIME(1000) */ ?', mysql).maxIndex, 1);
});

test('grammar-dependent compound boundaries are returned as unresolved', () => {
  for (const [text, profile, reason] of [
    ['CREATE FUNCTION f() RETURNS int LANGUAGE SQL BEGIN ATOMIC SELECT 1; SELECT 2; END;', pg, 'PG_BEGIN_ATOMIC_REQUIRES_PARSER'],
    ['CREATE PROCEDURE p() BEGIN SELECT 1; SELECT 2; END;', mysql, 'MYSQL_STORED_PROGRAM_REQUIRES_PARSER'],
    ['CREATE TRIGGER t AFTER INSERT ON x FOR EACH ROW SET @x=1;', mysql, 'MYSQL_STORED_PROGRAM_REQUIRES_PARSER'],
    ['DELIMITER $$', mysql, 'MYSQL_CLIENT_DELIMITER_IS_NOT_SERVER_SQL'],
  ]) {
    const result = lexSql(text, profile); assert.equal(result.boundaries.status, 'requires-parser');
    assert.ok(result.boundaries.reasons.includes(reason)); assert.deepEqual(result.boundaries.statements, []);
    assert.throws(() => prepareSqlLex(text, profile), { code: 'SQL_LEX_ENGINE_REQUIRED' }); intact(result);
  }
  const rule = lexSql('CREATE RULE r AS ON INSERT TO t DO (NOTIFY first; NOTIFY second;); SELECT 1;', pg);
  assert.equal(rule.boundaries.statements.length, 2);
});

test('malformed text and unfinished quotes are rejected without changing original values', () => {
  for (const profile of [sqlite, pg, mysql]) {
    assert.throws(() => lexSql('SELECT\0 1', profile), { reason: 'NUL_IN_SQL_TEXT' });
    assert.throws(() => lexSql('SELECT \ud800', profile), { reason: 'ILL_FORMED_UNICODE_TEXT' });
    assert.throws(() => lexSql("SELECT 'unfinished", profile), { reason: 'UNTERMINATED_QUOTE' });
  }
  assert.equal(plan('SELECT ? /* trailing note').maxIndex, 1); // Actual pinned SQLite tokenization.
  for (const profile of [pg, mysql]) assert.throws(() => lexSql('SELECT 1 /* trailing note', profile), { reason: 'UNTERMINATED_BLOCK_COMMENT' });
});
