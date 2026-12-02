'use strict';
const assert=require('node:assert/strict'),{test}=require('node:test');
const {lexSql,prepareSqlLex,reconcileSQLiteParameters,lexSqlScript}={ ...require('../../.generated/test-dist/src/core/query/sql-lex/sql-lex.js'), ...require('../../.generated/test-dist/src/core/query/sql-lex/sqlite-parameter-evidence.js') };
const sqlite={backend:'sqlite'};

test('UTF-16 validation does not require post-Node18 String APIs',()=>{
    const descriptor=Object.getOwnPropertyDescriptor(String.prototype,'isWellFormed');
    try{
        delete String.prototype.isWellFormed;
        const text="SELECT '\u8ba2\u5355𐀀\ufffd',?";
        assert.equal(prepareSqlLex(text,sqlite).lex.text,text);
        for(const text of ["SELECT '\ud800'","SELECT '\udc00'","SELECT 'a\ud800b'"]){
            assert.throws(()=>prepareSqlLex(text,sqlite),{code:'SQL_LEX_INVALID',reason:'ILL_FORMED_UNICODE_TEXT'});
        }
    }finally{if(descriptor)Object.defineProperty(String.prototype,'isWellFormed',descriptor);}
});

test('SQLite vertical tab is explicitly unresolved rather than swallowed as trivia',()=>{
    for(const text of ['SELECT\v?','SELECT \v?','SELECT ?;\v','SELECT ?; \v']){
        const result=lexSql(text,sqlite);
        assert.equal(result.boundaries.status,'requires-parser');assert.deepEqual(result.boundaries.statements,[]);
        assert.ok(result.boundaries.reasons.includes('SQLITE_VERTICAL_TAB_REQUIRES_ENGINE'));
        assert.ok(result.tokens.some(token=>token.raw==='\v'&&token.channel==='code'));
    }
    assert.equal(prepareSqlLex("SELECT '\v',? -- \v",sqlite).statement.bindings.maxIndex,1);
});

test('SQLite parameter reconciliation preserves engine aliases, prefixes, holes and original input',()=>{
    for(const [text,names] of [
        ['SELECT ?2,?,?1',['?1','?2',null]],['SELECT ?,?1',['?1']],
        ['SELECT ?01,?1',['?01']],['SELECT ?1,?01',['?1']],
        ['SELECT :x,@x,$x,:x',[':x','@x','$x']],
    ]){
        const parsed=prepareSqlLex(text,sqlite),actual=reconcileSQLiteParameters(parsed,names);
        assert.equal(actual.metadataMatches,true);assert.deepEqual(actual.parameterNames,names);
        assert.equal(actual.astRequired,true);assert.equal(actual.dispatchAllowedByThisResult,false);
        assert.equal(parsed.lex.text,text);
    }
    const parsed=prepareSqlLex('SELECT :x',sqlite);
    assert.throws(()=>reconcileSQLiteParameters(parsed,[]),{code:'SQL_PARAMETER_METADATA_MISMATCH'});
    assert.throws(()=>reconcileSQLiteParameters(parsed,['@x']),{code:'SQL_PARAMETER_METADATA_MISMATCH'});
});

test('structured statements retain separate parameter scopes and text identities',()=>{
    const items=[{text:'/* one */ SELECT ?2'},{text:'SELECT :x,:x; -- two'}],result=lexSqlScript(items,sqlite);
    assert.deepEqual(result.statements.map(value=>value.lex.text),items.map(value=>value.text));
    assert.deepEqual(result.statements.map(value=>value.statement.bindings.maxIndex),[2,1]);
    assert.equal(result.profileMustBeRecheckedBeforeEachDispatch,true);
});
