'use strict';
// Real adapter/session integration. Compile tests first; use the installed optional
// companion selected by NODE_PATH/package resolution. No task-directory paths or
// candidate engine hashes are production test dependencies.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { test } = require('node:test');
const api = {
    ...require('../../../.generated/test-dist/src/adapters/sqlite/sql-runtime.js'),
    ...require('../../../.generated/test-dist/src/adapters/sqlite/sql-plan.js'),
    ...require('../../../.generated/test-dist/src/core/runtime/sql-session.js'),
    ...require('../../../.generated/test-dist/src/core/runtime/sql-source.js'),
    ...require('../../../.generated/test-dist/src/adapters/sqlite/source-registry.js'),
    ...require('../../../.generated/test-dist/src/adapters/sqlite/document-store.js'),
    ...require('../../../.generated/test-dist/src/adapters/sqlite/table-store.js'),
    ...require('../../../.generated/test-dist/src/core/errors/index.js'),
};
const installed = (() => { try { require.resolve('@monsqlize/sqlite-native'); return true; } catch { return false; } })();

const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function fixture(){
  const runtimeId=crypto.randomUUID(),registry=new api.SQLiteSourceRegistry({source:{memory:{name:crypto.randomUUID()}},capture:{mode:'off'}},'app',runtimeId);
  await registry.connect();const scope=registry.scope(),raw=scope.source.raw('app');
  await raw.execute('CREATE TABLE t(id INTEGER PRIMARY KEY,v TEXT,b BLOB)');
  const names=['t','audit','newt','other','orders'];
  const rules=names.map(collection=>({context:scope.mappingContext,database:'app',collection,write:'allow',management:true}));
  const policy=new api.SQLiteSqlPlanOwner('app',scope.mappingContext,rules),sessions=new api.SqlSessionOwner('sqlite');
  const base={runtimeId,scopeGeneration:1,policyFingerprint:'fixture-policy',projectionFingerprint:'fixture-visible'};
  const sql=new api.SQLiteManagedSql(scope.source,base,policy,sessions);
  const context=()=>({...base,source:scope.source.source,leaseId:scope.source.leaseId,operationId:crypto.randomUUID()});
  return {registry,scope,raw,rules,policy,sessions,sql,context,async close(){await sql.close();await sessions.closeBeforeSources(()=>registry.close());}};
}

function check(name, action) {
    test('SQLite managed SQL: ' + name, { skip: !installed }, async t => {
        const f = await fixture();
        t.after(() => f.close());
        await action(f);
    });
}
async function reject(promise, code) {
    await assert.rejects(promise, error => { assert.equal(error.code, code); return true; });
}

check('single actual rows, zero rows, named physical values and metadata',async f=>{
  assert.deepEqual(await f.sql.sql('SELECT 1 AS value'),{columns:['value'],rows:[{value:1}],changes:0n,lastInsertRowid:null});
  const empty=await f.sql.sql('SELECT id FROM t');assert.deepEqual(empty.columns,['id']);assert.deepEqual(empty.rows,[]);
  await reject(f.sql.sql('SELECT :v AS v,@v AS other,? AS third',[1]),'SQL_BINDING_INVALID');
});
check('fullprefix repeated named, Tcl semicolon, holes and finite raw doubles',async f=>{
  assert.deepEqual((await f.sql.sql('SELECT :a(x;y) AS a,:a(x;y) AS b',{':a(x;y)':'\u4e2d\0𠮷'})).rows,[{a:'\u4e2d\0𠮷',b:'\u4e2d\0𠮷'}]);
  assert.deepEqual((await f.sql.sql('SELECT ?2 AS a,? AS b',[null,7,8])).rows,[{a:7,b:8}]);
  for(const value of [Number.MIN_VALUE,-0,1.25])await f.sql.sql('SELECT ? AS value',[value]);
  await reject(f.sql.sql('SELECT ?2',[0,7]),'SQL_BINDING_INVALID');
  await reject(f.sql.sql('SELECT :x,@x',{':x':1}),'SQL_BINDING_INVALID');
  await reject(f.sql.sql('SELECT :x,?',[1,2]),'SQL_BINDING_INVALID');
});
check('binding bytes copied before actual source admission',async f=>{
  const blocker=await f.scope.source.acquire(f.context());const bytes=new Uint8Array([1,2]);
  const pending=f.sql.sql('INSERT INTO t VALUES(?,?,?)',[1,'one',bytes]);bytes[0]=9;
  await blocker.release();await pending;assert.deepEqual((await f.raw.execute('SELECT b FROM t')).rows,[[Buffer.from([1,2])]]);
});
check('single writes and RETURNING decode remain protected',async f=>{
  const result=await f.sql.sql("INSERT INTO t VALUES(1,'one',NULL) RETURNING id,v");assert.equal(result.changes,1n);assert.equal(result.lastInsertRowid,1n);
  await reject(f.sql.sql("UPDATE t SET v='bad' RETURNING 9223372036854775807 AS value"),'VALUE_DECODE_FAILED');
  assert.deepEqual((await f.raw.execute('SELECT v FROM t')).rows,[['one']]);
  const bigint=await f.sql.sql('SELECT 9223372036854775807 AS value',[],{integers:'bigint'});assert.equal(bigint.rows[0].value,9223372036854775807n);
});
check('duplicate columns refuse before target step including zero rows',async f=>{
  await reject(f.sql.sql("INSERT INTO t VALUES(1,'x',NULL) RETURNING id AS same,v AS same"),'SQL_RESULT_AMBIGUOUS');
  assert.deepEqual((await f.raw.execute('SELECT * FROM t')).rows,[]);
  await reject(f.sql.sql('SELECT id AS same,v AS same FROM t'),'SQL_RESULT_AMBIGUOUS');
  assert.deepEqual((await f.sql.sql('SELECT 1 AS same,2 AS same',[],{rowMode:'array'})).rows,[[1,2]]);
});
check('CTE uses native action dependencies, indirect write policy is not skipped',async f=>{
  await f.raw.execute('CREATE TABLE audit(value TEXT)');
  await f.raw.execute('CREATE TRIGGER user_after AFTER INSERT ON t BEGIN INSERT INTO audit VALUES(NEW.v); END');
  f.policy.replaceRules(f.rules.map(rule=>rule.collection==='audit'?{...rule,write:'throw'}:rule));
  await reject(f.sql.sql("WITH q AS (SELECT 1 AS n) INSERT INTO t(id,v) SELECT n,'one' FROM q"),'INVALID_OPERATION');
  assert.deepEqual((await f.raw.execute('SELECT * FROM t')).rows,[]);assert.deepEqual((await f.raw.execute('SELECT * FROM audit')).rows,[]);
});
check('controls, dynamic functions, virtual and nonregistered PRAGMA remain gated',async f=>{
  for(const text of ['BEGIN','PRAGMA writable_schema=ON',"SELECT load_extension('none')"])await reject(f.sql.sql(text),'SQL_OPERATION_FORBIDDEN');
  await reject(f.sql.sql('SELECT abs(-1)'),'SQL_POLICY_UNRESOLVED');
  await reject(f.sql.sql('CREATE VIRTUAL TABLE newt USING fts5(value)'),'SQL_POLICY_UNRESOLVED');
  const info=await f.sql.sql("PRAGMA table_info('t')");assert(info.rows.length>0);
});
check('prepare is real metadata only, busy and finalize are deterministic',async f=>{
  const statement=await f.sql.prepare('INSERT INTO t VALUES(?,?,?)');assert.deepEqual((await f.raw.execute('SELECT * FROM t')).rows,[]);
  const first=statement.execute([1,'one',null]);await reject(statement.execute([2,'two',null]),'STATEMENT_BUSY');await first;
  const close=statement.finalize();assert.strictEqual(statement.finalize(),close);await close;
  await reject(statement.execute([2,'two',null]),'STATEMENT_CLOSED');assert.equal(statement.closed,true);
});
check('prepared output and dependency changes refuse without replay',async f=>{
  const statement=await f.sql.prepare('SELECT * FROM t');
  await f.raw.execute('ALTER TABLE t ADD COLUMN extra TEXT');await reject(statement.execute(),'STATEMENT_STALE');await statement.finalize();
  const policy=await f.sql.prepare("UPDATE t SET v='one'");
  f.policy.replaceRules(f.rules.map(rule=>rule.collection==='t'?{...rule,write:'throw'}:rule));await reject(policy.execute(),'INVALID_OPERATION');await policy.finalize();
});
check('script shape and value snapshots precede every target dispatch',async f=>{
  await reject(f.sql.sql([{text:"INSERT INTO t VALUES(1,'one',NULL)"},{text:'SELECT ?',bindings:[undefined]}]),'SQL_BINDING_INVALID');
  assert.deepEqual((await f.raw.execute('SELECT * FROM t')).rows,[]);
  await reject(f.sql.sql([{text:'SELECT 1'},{text:'SELECT 2',bad:true}]),'INVALID_ARGUMENT');
});
check('non-atomic script reports exact committed prefix',async f=>{
  await assert.rejects(f.sql.sql([{text:"INSERT INTO t VALUES(1,'one',NULL)"},{text:'broken SQL'}]),error=>{
    assert.equal(error.context.statementIndex,1);assert.equal(error.context.outcome,'partial');assert.equal(error.context.partialResult.length,1);return true;});
  assert.deepEqual((await f.raw.execute('SELECT id FROM t')).rows,[[1n]]);
});
check('atomic script permits CREATE then dependent INSERT and rolls failures back',async f=>{
  const result=await f.sql.sql([{text:'CREATE TABLE newt(id INTEGER PRIMARY KEY,v TEXT)'},{text:"INSERT INTO newt VALUES(1,'one')"}],{atomic:true});
  assert.equal(result.outcome,'committed');assert.deepEqual((await f.raw.execute('SELECT * FROM newt')).rows,[[1n,'one']]);
  await assert.rejects(f.sql.sql([{text:"INSERT INTO t VALUES(1,'one',NULL)"},{text:"INSERT INTO t VALUES(1,'duplicate',NULL)"}],{atomic:true}),error=>{assert.equal(error.context.outcome,'rolled-back');assert.equal(error.context.statementIndex,1);return true;});
  assert.deepEqual((await f.raw.execute('SELECT * FROM t')).rows,[]);
});
check('atomic class/policy preflight rejects uncertain later item before first write',async f=>{
  await reject(f.sql.sql([{text:"INSERT INTO t VALUES(1,'one',NULL)"},{text:'SELECT abs(-1)'}],{atomic:true}),'SQL_POLICY_UNRESOLVED');
  assert.deepEqual((await f.raw.execute('SELECT * FROM t')).rows,[]);
});
check('session savepoint decode failure preserves prior pending work',async f=>{
  const session=f.sessions.create(f.scope.source,f.context());await f.sessions.start(session);
  await f.sql.sql("INSERT INTO t VALUES(1,'one',NULL)",[],{session});
  await reject(f.sql.sql("UPDATE t SET v='bad' RETURNING 9223372036854775807 AS value",[],{session}),'VALUE_DECODE_FAILED');
  assert.deepEqual((await f.sql.sql('SELECT v FROM t',[],{session})).rows,[{v:'one'}]);
  await f.sessions.commit(session);assert.deepEqual((await f.raw.execute('SELECT v FROM t')).rows,[['one']]);
});
check('session atomic and partial scripts retain real outer transaction semantics',async f=>{
  const session=f.sessions.create(f.scope.source,f.context());await f.sessions.start(session);
  await f.sql.sql("INSERT INTO t VALUES(1,'outer',NULL)",[],{session});
  await assert.rejects(f.sql.sql([{text:"INSERT INTO t VALUES(2,'two',NULL)"},{text:"INSERT INTO t VALUES(2,'bad',NULL)"}],{session,atomic:true}));
  assert.deepEqual((await f.sql.sql('SELECT id FROM t',[],{session})).rows,[{id:1}]);
  await assert.rejects(f.sql.sql([{text:"INSERT INTO t VALUES(3,'three',NULL)"},{text:'broken SQL'}],{session}),error=>{assert.equal(error.context.outcome,'partial');assert.equal(error.context.transactionId,session.id);return true;});
  assert.deepEqual((await f.sql.sql('SELECT id FROM t ORDER BY id',[],{session})).rows,[{id:1},{id:3}]);await f.sessions.abort(session);
  assert.deepEqual((await f.raw.execute('SELECT * FROM t')).rows,[]);
});
check('whole logical actions serialize and commit waits non-driver awaits',async f=>{
  const session=f.sessions.create(f.scope.source,f.context());await f.sessions.start(session);
  let release,entered;const gate=new Promise(resolve=>release=resolve),started=new Promise(resolve=>entered=resolve);let finished=false;
  const action=f.sessions.run(session,f.context(),async(unit,context)=>{await unit.execute(context,{text:"INSERT INTO t VALUES(1,'one',NULL)",bindings:[]});entered();await gate;finished=true;});
  await started;let committed=false;const commit=f.sessions.commit(session).then(()=>committed=true);await wait(10);assert.equal(committed,false);
  await reject(f.sessions.run(session,f.context(),async()=>{}),'INVALID_OPERATION');release();await action;await commit;assert.equal(finished,true);
  assert.deepEqual((await f.raw.execute('SELECT id FROM t')).rows,[[1n]]);
});
check('prepared write iteration rolls back early return, commits only exhaustion',async f=>{
  await f.raw.execute("INSERT INTO t VALUES(1,'a',NULL),(2,'b',NULL)");const statement=await f.sql.prepare("UPDATE t SET v='x' RETURNING id");
  const iterator=statement.iterate()[Symbol.asyncIterator]();assert.equal((await iterator.next()).done,false);await iterator.return();
  assert.deepEqual((await f.raw.execute('SELECT v FROM t ORDER BY id')).rows,[['a'],['b']]);
  const values=[];for await(const row of statement.iterate())values.push(row.id);assert.deepEqual(values,[1,2]);
  assert.deepEqual((await f.raw.execute('SELECT v FROM t ORDER BY id')).rows,[['x'],['x']]);await statement.finalize();
});
check('aborting suspended write iteration rolls back and admits the queued operation', async f => {
  await f.raw.execute("INSERT INTO t VALUES(1,'a',NULL),(2,'b',NULL)");
  const statement = await f.sql.prepare("UPDATE t SET v='discard' RETURNING id");
  const controller = new globalThis.AbortController();
  try {
    const iterator = statement.iterate([], { signal: controller.signal })[Symbol.asyncIterator]();
    assert.equal((await iterator.next()).done, false);
    const queued = f.sql.sql("UPDATE t SET v='kept' WHERE id=2 RETURNING v", [], { maxTimeMS: 1000 });
    controller.abort();
    assert.deepEqual((await queued).rows, [{ v: 'kept' }]);
    await assert.rejects(iterator.next(), error => {
      assert.equal(error.code, 'OPERATION_CANCELLED');
      assert.equal(error.context.phase, 'execute');
      assert.equal(error.context.outcome, 'rolled-back');
      return true;
    });
    assert.deepEqual((await f.raw.execute('SELECT v FROM t ORDER BY id')).rows, [['a'], ['kept']]);
  } finally { await statement.finalize(); }
});
check('deadline settles a suspended write iterator without rolling back prior session work', async f => {
  await f.raw.execute("INSERT INTO t VALUES(1,'a',NULL),(2,'b',NULL)");
  const session = f.sessions.create(f.scope.source, f.context());
  await f.sessions.start(session);
  await f.sql.sql("UPDATE t SET v='prior' WHERE id=1", [], { session });
  const statement = await f.sql.prepare("UPDATE t SET v='discard' RETURNING id", { session });
  try {
    const iterator = statement.iterate([], { maxTimeMS: 250 })[Symbol.asyncIterator]();
    assert.equal((await iterator.next()).done, false);
    const queued = await f.sql.sql('SELECT v FROM t ORDER BY id', [], { session, maxTimeMS: 1000 });
    assert.deepEqual(queued.rows, [{ v: 'prior' }, { v: 'b' }]);
    await assert.rejects(iterator.next(), error => {
      assert.equal(error.code, 'QUERY_TIMEOUT');
      assert.equal(error.context.phase, 'execute');
      assert.equal(error.context.outcome, 'rolled-back');
      assert.equal(error.context.transactionId, session.id);
      return true;
    });
    await f.sessions.commit(session);
    assert.deepEqual((await f.raw.execute('SELECT v FROM t ORDER BY id')).rows, [['prior'], ['b']]);
  } finally { await statement.finalize(); }
});
check('buffered results observe abort and absolute deadline before callbacks run', async f => {
  await f.raw.execute("INSERT INTO t VALUES(1,'a',NULL),(2,'b',NULL)");
  const statement = await f.sql.prepare("UPDATE t SET v='discard' RETURNING id");
  const controller = new globalThis.AbortController();
  const cases = [
    { settings: { signal: controller.signal }, stop: () => controller.abort(), code: 'OPERATION_CANCELLED' },
    { settings: { maxTimeMS: 250 }, stop: () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300), code: 'QUERY_TIMEOUT' },
  ];
  try {
    for (const { settings, stop, code } of cases) {
      const iterator = statement.iterate([], settings)[Symbol.asyncIterator]();
      assert.equal((await iterator.next()).done, false);
      stop();
      await assert.rejects(iterator.next(), error => {
        assert.equal(error.code, code);
        assert.equal(error.context.outcome, 'rolled-back');
        return true;
      });
      assert.deepEqual((await f.raw.execute('SELECT v FROM t ORDER BY id')).rows, [['a'], ['b']]);
    }
    assert.deepEqual((await statement.execute()).rows, [{ id: 1 }, { id: 2 }]);
    assert.deepEqual((await f.raw.execute('SELECT v FROM t ORDER BY id')).rows, [['discard'], ['discard']]);
  } finally { await statement.finalize(); }
});
check('return reports cancellation or timeout that preceded the close request', async f => {
  await f.raw.execute("INSERT INTO t VALUES(1,'a',NULL),(2,'b',NULL)");
  const statement = await f.sql.prepare("UPDATE t SET v='discard' RETURNING id");
  const controller = new globalThis.AbortController();
  const cases = [
    { settings: { signal: controller.signal }, stop: () => controller.abort(), code: 'OPERATION_CANCELLED' },
    { settings: { maxTimeMS: 250 }, stop: () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300), code: 'QUERY_TIMEOUT' },
  ];
  try {
    for (const { settings, stop, code } of cases) {
      const iterator = statement.iterate([], settings)[Symbol.asyncIterator]();
      assert.equal((await iterator.next()).done, false);
      stop();
      const interruption = error => {
        assert.equal(error.code, code);
        assert.equal(error.context.outcome, 'rolled-back');
        return true;
      };
      await assert.rejects(iterator.return(), interruption);
      await assert.rejects(iterator.next(), interruption);
      assert.deepEqual((await f.raw.execute('SELECT v FROM t ORDER BY id')).rows, [['a'], ['b']]);
    }
  } finally { await statement.finalize(); }
});
check('repeated return and finalize wait for the same active write iterator rollback', async f => {
  await f.raw.execute("INSERT INTO t VALUES(1,'a',NULL),(2,'b',NULL)");
  const session = f.sessions.create(f.scope.source, f.context());
  await f.sessions.start(session);
  const statement = await f.sql.prepare("UPDATE t SET v='discard' RETURNING id", { session });
  const iterator = statement.iterate()[Symbol.asyncIterator]();
  assert.equal((await iterator.next()).done, false);
  const returning = iterator.return();
  try {
    assert.equal((await iterator.return()).done, true);
    await statement.finalize();
    await f.sessions.commit(session);
    assert.deepEqual((await f.raw.execute('SELECT v FROM t ORDER BY id')).rows, [['a'], ['b']]);
  } finally { await returning; }
});
check('finalize waits for natural write exhaustion without cancelling its release', async f => {
  await f.raw.execute("INSERT INTO t VALUES(1,'a',NULL)");
  const session = f.sessions.create(f.scope.source, f.context());
  await f.sessions.start(session);
  const statement = await f.sql.prepare("UPDATE t SET v='kept' RETURNING id", { session });
  const iterator = statement.iterate()[Symbol.asyncIterator]();
  assert.equal((await iterator.next()).done, false);
  const draining = iterator.next();
  await Promise.resolve();
  try {
    await statement.finalize();
    await f.sessions.commit(session);
    assert.deepEqual((await f.raw.execute('SELECT v FROM t')).rows, [['kept']]);
  } finally { assert.equal((await draining).done, true); }
});
check('abort before the first next rejects validation and leaves no reservation', async f => {
  await f.raw.execute("INSERT INTO t VALUES(1,'a',NULL)");
  const transaction = f.sessions.create(f.scope.source, f.context());
  await f.sessions.start(transaction);
  for (const session of [transaction, undefined]) {
    const statement = await f.sql.prepare("UPDATE t SET v='discard' RETURNING id", { session });
    const controller = new globalThis.AbortController();
    try {
      const iterator = statement.iterate([], { signal: controller.signal })[Symbol.asyncIterator]();
      controller.abort();
      await assert.rejects(iterator.next(), error => {
        assert.equal(error.code, 'OPERATION_CANCELLED');
        assert.equal(error.context?.phase, 'validate');
        assert.equal(error.context?.outcome, 'not-started');
        return true;
      });
      assert.equal((await iterator.next()).done, true);
      assert.throws(() => statement.iterate([], { signal: controller.signal }), error => {
        assert.equal(error.code, 'OPERATION_CANCELLED');
        assert.equal(error.context?.phase, 'validate');
        assert.equal(error.context?.outcome, 'not-started');
        return true;
      });
      if (session) await f.sessions.commit(session);
    } finally { await statement.finalize(); }
  }
  assert.deepEqual((await f.raw.execute('SELECT v FROM t')).rows, [['a']]);
});
check('queued cancellation and timeout reject while the prior session iterator is still open', async f => {
  await f.raw.execute("INSERT INTO t VALUES(1,'a',NULL),(2,'b',NULL)");
  const session = f.sessions.create(f.scope.source, f.context());
  await f.sessions.start(session);
  const reading = await f.sql.prepare('SELECT id FROM t ORDER BY id', { session });
  const writing = await f.sql.prepare("UPDATE t SET v='discard' RETURNING id", { session });
  const head = reading.iterate()[Symbol.asyncIterator]();
  try {
    assert.deepEqual(await head.next(), { done: false, value: { id: 1 } });
    const controller = new globalThis.AbortController();
    const aborted = writing.iterate([], { signal: controller.signal })[Symbol.asyncIterator]().next();
    const checkQueue = (code, pending) => assert.rejects(pending, error => {
      assert.equal(error.code, code);
      assert.equal(error.context?.phase, 'queue');
      assert.equal(error.context?.outcome, 'not-started');
      assert.equal(error.context?.transactionId, session.id);
      return true;
    });
    const abortResult = checkQueue('OPERATION_CANCELLED', aborted);
    controller.abort();
    await Promise.race([abortResult, wait(300).then(() => { throw new Error('Queued abort waited for the open iterator'); })]);
    const expired = writing.iterate([], { maxTimeMS: 40 })[Symbol.asyncIterator]().next();
    await Promise.race([checkQueue('QUERY_TIMEOUT', expired), wait(300).then(() => { throw new Error('Queued deadline waited for the open iterator'); })]);
    assert.deepEqual(await head.next(), { done: false, value: { id: 2 } });
    await head.return();
    assert.deepEqual((await f.sql.sql('SELECT v FROM t ORDER BY id', [], { session })).rows, [{ v: 'a' }, { v: 'b' }]);
    await f.sql.sql("UPDATE t SET v='kept' WHERE id=2", [], { session });
    await f.sessions.commit(session);
    assert.deepEqual((await f.raw.execute('SELECT v FROM t ORDER BY id')).rows, [['a'], ['kept']]);
  } finally {
    try { await head.return(); } finally { try { await writing.finalize(); } finally { await reading.finalize(); } }
  }
});
check('abort cannot reach a queued native write as the prior action returns in the same turn', async f => {
  await f.raw.execute("INSERT INTO t VALUES(1,'original',NULL)");
  const session = f.sessions.create(f.scope.source, f.context());
  await f.sessions.start(session);
  let release;
  const held = new Promise(resolve => { release = resolve; });
  let entered;
  const started = new Promise(resolve => { entered = resolve; });
  const head = f.sessions.run(session, f.context(), () => { entered(); return held; });
  try {
    await started;
    const controller = new globalThis.AbortController();
    controller.signal.addEventListener('abort', event => event.stopImmediatePropagation());
    const pending = f.sql.sql("UPDATE t SET v='changed' WHERE id=1", [], { session, signal: controller.signal });
    const rejected = assert.rejects(pending, error => {
      assert.equal(error.code, 'OPERATION_CANCELLED');
      assert.equal(error.context?.phase, 'queue');
      assert.equal(error.context?.outcome, 'not-started');
      assert.equal(error.context?.transactionId, session.id);
      return true;
    });
    controller.abort();
    release();
    await head;
    await rejected;
    await f.sessions.commit(session);
    assert.deepEqual((await f.raw.execute('SELECT v FROM t')).rows, [['original']]);
  } finally { release(); await head; }
});
check('session commit refuses active write iterator and stale session statement',async f=>{
  await f.raw.execute("INSERT INTO t VALUES(1,'a',NULL)");const session=f.sessions.create(f.scope.source,f.context());await f.sessions.start(session);
  const statement=await f.sql.prepare("UPDATE t SET v='x' RETURNING id",{session});const iterator=statement.iterate()[Symbol.asyncIterator]();await iterator.next();
  await reject(f.sessions.commit(session),'INVALID_OPERATION');await iterator.return();await f.sessions.commit(session);
  await reject(statement.execute(),'STATEMENT_STALE');await statement.finalize();assert.deepEqual((await f.raw.execute('SELECT v FROM t')).rows,[['a']]);
});
check('finalize cancels/waits real queued execution and does not cancel next call',async f=>{
  const statement=await f.sql.prepare('SELECT id FROM t');const blocker=await f.scope.source.acquire(f.context());
  const pending=statement.execute();const closing=statement.finalize();await blocker.release();await assert.rejects(pending);await closing;
  assert.deepEqual((await f.sql.sql('SELECT 7 AS value')).rows,[{value:7}]);
});
check('close-before-source waits full logical work and late start cleans owned unit',async f=>{
  const blocker=await f.scope.source.acquire(f.context()),session=f.sessions.create(f.scope.source,f.context());
  const starting=f.sessions.start(session);const closing=f.sessions.closeBeforeSources(async()=>{});await blocker.release();await assert.rejects(starting);await closing;
  assert.equal(session.state,'ended');
});
check('actual document insert/find and managed SQL share one transaction without reacquire',async f=>{
  await f.raw.execute('CREATE TABLE audit(value TEXT)');
  const store=new api.SQLiteDocumentStore(f.scope.source,{database:'app',collection:'orders',mappingContext:f.scope.mappingContext,table:'orders'},{maxRows:100,maxBytes:100000});
  const session=f.sessions.create(f.scope.source,f.context());await f.sessions.start(session);
  await f.sessions.run(session,f.context(),(_unit,context)=>store.insertOne(context,{_id:'a',value:'document',missing:undefined}));
  const doc=await f.sessions.run(session,f.context(),(_unit,context)=>store.findEqual(context,{_id:'a'}));assert.equal(doc.value,'document');
  assert.equal((await f.sql.sql('SELECT doc FROM orders',[],{session})).rows.length,1);
  await f.sql.sql("INSERT INTO audit VALUES('pending')",[],{session});
  await f.sessions.abort(session);assert.deepEqual((await f.raw.execute('SELECT * FROM audit')).rows,[]);
  assert.deepEqual((await f.raw.execute("SELECT name FROM sqlite_schema WHERE name='orders'")).rows,[]);
});
check('actual table insert/find and SQL rollback share receipt; no-session queues behind it',async f=>{
  await f.raw.execute('CREATE TABLE audit(value TEXT)');
  const declaration={mode:'table',table:'t',key:{columns:['id'],kind:'scalar',codecs:['number']},fields:{v:{column:'v',type:'string',nullable:true},b:{column:'b',type:'binary',nullable:true}}};
  const store=new api.SQLiteTableStore(f.scope.source,{database:'app',collection:'t',mappingContext:f.scope.mappingContext,declaration},{maxRows:100,maxBytes:100000});
  const session=f.sessions.create(f.scope.source,f.context());await f.sessions.start(session);
  await f.sessions.run(session,f.context(),(_unit,context)=>store.insertOne(context,{_id:5,v:'table',b:Buffer.from([4])}));
  const row=await f.sessions.run(session,f.context(),(_unit,context)=>store.findEqual(context,{_id:5}));assert.equal(row.v,'table');
  assert.deepEqual((await f.sql.sql('SELECT id,v FROM t',[],{session})).rows,[{id:5,v:'table'}]);
  await f.sql.sql("INSERT INTO audit VALUES('pending')",[],{session});
  let observed=false;const outside=f.sql.sql('SELECT id FROM t').then(result=>{observed=true;return result;});await wait(10);assert.equal(observed,false);
  await f.sessions.abort(session);assert.deepEqual((await outside).rows,[]);assert.deepEqual((await f.raw.execute('SELECT * FROM audit')).rows,[]);
});
check('private logical-action receipt rejects spread/stale/source-mismatched contexts',async f=>{
  const session=f.sessions.create(f.scope.source,f.context());await f.sessions.start(session);let saved;
  await f.sessions.run(session,f.context(),async(unit,context)=>{
    saved=context;assert.strictEqual(api.borrowSqlSessionUnit(f.scope.source,context),unit);
    assert.strictEqual(api.borrowSqlSessionUnit(f.scope.source,api.deriveSqlReadContext(context)),unit);
    assert.throws(()=>api.borrowSqlSessionUnit(f.scope.source,{...context}),{code:'TRANSACTION_SCOPE_MISMATCH'});
    assert.throws(()=>api.borrowSqlSessionUnit({...f.scope.source},context),{code:'TRANSACTION_SCOPE_MISMATCH'});
  });
  assert.throws(()=>api.borrowSqlSessionUnit(f.scope.source,saved),{code:'TRANSACTION_SCOPE_MISMATCH'});
  await f.sessions.abort(session);await reject(f.sessions.start(session),'INVALID_OPERATION');
});
check('session start real BUSY failure cleans its unit; owner never adopts a forged handle',async f=>{
  await f.raw.execute('BEGIN EXCLUSIVE');
  const context={...f.context(),deadlineMs:Date.now()+50};const session=f.sessions.create(f.scope.source,context);
  await assert.rejects(f.sessions.start(session));await f.raw.execute('ROLLBACK');
  assert.equal(session.state,'failed');assert.deepEqual((await f.sql.sql('SELECT 9 AS value')).rows,[{value:9}]);
  await reject(f.sessions.run({id:session.id,state:'active'},f.context(),async()=>{}),'TRANSACTION_SCOPE_MISMATCH');
});
check('validation and atomic preflight retain exact phase/outcome/failing index',async f=>{
  for(const start of [()=>f.sql.sql("INSERT INTO t VALUES(1,'x',NULL) RETURNING id AS a,v AS a"),()=>f.sql.prepare('SELECT abs(-1)'),()=>f.sql.sql('SELECT 1',[],{maxTimeMS:null})]){
    await assert.rejects(start(),error=>{assert.equal(error.context.phase,'validate');assert.equal(error.context.outcome,'not-started');return true;});
  }
  await assert.rejects(f.sql.sql([{text:"INSERT INTO t VALUES(1,'one',NULL)"},{text:'SELECT abs(-1)'}],{atomic:true}),error=>{
    assert.equal(error.context.phase,'validate');assert.equal(error.context.outcome,'not-started');assert.equal(error.context.statementIndex,1);return true;});
  assert.deepEqual((await f.raw.execute('SELECT * FROM t')).rows,[]);
});
check('deferred atomic foreign dependency refuses before CREATE rather than claiming rollback proof',async f=>{
  await reject(f.sql.sql([{text:'CREATE TABLE newt(id INTEGER REFERENCES t(id))'},{text:'INSERT INTO newt VALUES(1)'}],{atomic:true}),'SQL_POLICY_UNRESOLVED');
  assert.deepEqual((await f.raw.execute("SELECT name FROM sqlite_schema WHERE name='newt'")).rows,[]);
});
check('engine whole-transaction rollback marks session unusable and retains genuine outcome',async f=>{
  const session=f.sessions.create(f.scope.source,f.context());await f.sessions.start(session);
  await f.sql.sql("INSERT INTO t VALUES(1,'one',NULL)",[],{session});
  await assert.rejects(f.sql.sql("INSERT OR ROLLBACK INTO t VALUES(1,'two',NULL)",[],{session}),error=>{assert.equal(error.code,'DUPLICATE_KEY');assert.equal(error.context.outcome,'rolled-back');return true;});
  assert.equal(session.state,'failed');await reject(f.sql.sql('SELECT id FROM t',[],{session}),'STATEMENT_STALE');await f.sessions.abort(session);
  assert.deepEqual((await f.raw.execute('SELECT * FROM t')).rows,[]);
});
check('queued full logical action deadline prevents callback and clean commit still settles',async f=>{
  const session=f.sessions.create(f.scope.source,f.context());await f.sessions.start(session);let release,entered,ran=false;
  const gate=new Promise(resolve=>release=resolve),started=new Promise(resolve=>entered=resolve);
  const first=f.sessions.run(session,f.context(),async(unit,context)=>{await unit.execute(context,{text:'SELECT 1',bindings:[]});entered();await gate;});await started;
  const late=f.sessions.run(session,{...f.context(),deadlineMs:Date.now()+10},async()=>{ran=true;});void late.catch(()=>{});
  await wait(20);release();await first;await reject(late,'QUERY_TIMEOUT');assert.equal(ran,false);await f.sessions.commit(session);
});
check('owner closes actual source only after full logical action settles and rollback is visible',async f=>{
  const session=f.sessions.create(f.scope.source,f.context());await f.sessions.start(session);let release,entered,sourceClosing=false;
  const gate=new Promise(resolve=>release=resolve),started=new Promise(resolve=>entered=resolve);
  const first=f.sessions.run(session,f.context(),async(unit,context)=>{await unit.execute(context,{text:"INSERT INTO t VALUES(1,'one',NULL)",bindings:[]});entered();await gate;});await started;
  const closing=f.sessions.closeBeforeSources(async()=>{sourceClosing=true;assert.deepEqual((await f.raw.execute('SELECT * FROM t')).rows,[]);await f.registry.close();});
  await wait(10);assert.equal(sourceClosing,false);release();await first;await closing;assert.equal(f.raw.closed,true);
});
check('read iterator does not reserve write admission; stale session prevents late start',async f=>{
  const session=f.sessions.create(f.scope.source,f.context());await f.sessions.start(session);
  const statement=await f.sql.prepare('SELECT id FROM t',{session}),iterator=statement.iterate()[Symbol.asyncIterator]();
  await f.sessions.commit(session);await reject(iterator.next(),'STATEMENT_STALE');await statement.finalize();
});
check('session non-atomic script owns its whole logical action without mid-script interleave',async f=>{
  const session=f.sessions.create(f.scope.source,f.context());await f.sessions.start(session);
  const running=f.sql.sql([{text:"INSERT INTO t VALUES(1,'one',NULL)"},{text:"INSERT INTO t VALUES(2,'two',NULL)"}],{session});
  const observed=f.sessions.run(session,f.context(),(unit,context)=>unit.execute(context,{text:'SELECT id FROM t ORDER BY id',bindings:[]}));
  await running;assert.deepEqual((await observed).rows,[[1n],[2n]]);await f.sessions.abort(session);
});
check('script maxTimeMS is one budget across sequential actual source acquisitions',async f=>{
  const deadlines=[],actual=f.scope.source;
  const delayed={source:actual.source,leaseId:actual.leaseId,raw:scope=>actual.raw(scope),close:()=>actual.close(),acquire:async context=>{deadlines.push(context.deadlineMs);const unit=await actual.acquire(context);await wait(10);return unit;}};
  const sql=new api.SQLiteManagedSql(delayed,f.sql.base,f.policy,f.sessions);
  try{await sql.sql([{text:'SELECT 1 AS a'},{text:'SELECT 2 AS b'}],{maxTimeMS:1000});assert.equal(deadlines.length,2);assert.equal(deadlines[0],deadlines[1]);}finally{await sql.close();}
});
check('non-atomic session script reports engine whole rollback rather than false partial',async f=>{
  const session=f.sessions.create(f.scope.source,f.context());await f.sessions.start(session);
  await assert.rejects(f.sql.sql([{text:"INSERT INTO t VALUES(1,'one',NULL)"},{text:"INSERT OR ROLLBACK INTO t VALUES(1,'two',NULL)"}],{session}),error=>{
    assert.equal(error.context.outcome,'rolled-back');assert.equal(error.context.statementIndex,1);assert.equal(error.context.transactionId,session.id);return true;});
  assert.equal(session.state,'failed');await f.sessions.abort(session);assert.deepEqual((await f.raw.execute('SELECT * FROM t')).rows,[]);
});
check('runtime close waits standalone logical metadata await before source close',async f=>{
  let enter,release,delayedOnce=false,sourceClosing=false;const entered=new Promise(resolve=>enter=resolve),gap=new Promise(resolve=>release=resolve),actual=f.scope.source;
  const delayed={source:actual.source,leaseId:actual.leaseId,raw:scope=>actual.raw(scope),close:()=>actual.close(),acquire:async context=>{
    const unit=await actual.acquire(context);return{source:unit.source,get transactionState(){return unit.transactionState;},inspect:(...args)=>unit.inspect(...args),begin:context=>unit.begin(context),commit:context=>unit.commit(context),rollback:context=>unit.rollback(context),release:()=>unit.release(),execute:async(...args)=>{const result=await unit.execute(...args);if(!delayedOnce){delayedOnce=true;enter();await gap;}return result;}};
  }};
  const sql=new api.SQLiteManagedSql(delayed,f.sql.base,f.policy,f.sessions),running=sql.sql('SELECT id FROM t');void running.catch(()=>{});await entered;
  const close=sql.close().then(()=>{sourceClosing=true;});await wait(10);assert.equal(sourceClosing,false);release();await assert.rejects(running);await close;
  assert.deepEqual((await f.raw.execute('SELECT * FROM t')).rows,[]);
});
check('frozen lexer unresolved VT is pending evidence, not a fabricated binding failure',async f=>{
  assert.deepEqual((await f.raw.execute('SELECT \v? AS value',[7n])).rows,[[7n]]);
  await reject(f.sql.sql('SELECT \v? AS value',[7]),'SQL_POLICY_UNRESOLVED');
  await reject(f.sql.sql('SELECT 1; SELECT 2'),'INVALID_ARGUMENT');
});
check('session readonly cannot be weakened by a later operation context',async f=>{
  const session=f.sessions.create(f.scope.source,{...f.context(),readOnly:true});await f.sessions.start(session);
  await f.sessions.run(session,{...f.context(),readOnly:false},async(_unit,context)=>assert.equal(context.readOnly,true));
  await reject(f.sql.sql("INSERT INTO t VALUES(1,'one',NULL)",[],{session}),'INVALID_OPERATION');
  await f.sessions.abort(session);assert.deepEqual((await f.raw.execute('SELECT * FROM t')).rows,[]);
});
