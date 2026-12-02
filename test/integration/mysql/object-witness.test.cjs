'use strict';
const assert=require('node:assert/strict');
const {before,test}=require('node:test');
const {randomUUID}=require('node:crypto');
const {pathToFileURL}=require('node:url');
const mysql=require('mysql2/promise');
assert.ok(process.env.MONSQLIZE_TEST_MYSQL_CONFIG,'An explicit dedicated fixture is required');
assert.ok(process.env.MONSQLIZE_TEST_MYSQL_MECHANISM,'Build the current internal mechanism first');
const input=JSON.parse(process.env.MONSQLIZE_TEST_MYSQL_CONFIG);
const q=name=>'`'+name.replaceAll('`','``')+'`';
let api;
before(async()=>{
 const asset=process.env.MONSQLIZE_TEST_MYSQL_MECHANISM;
 api=asset.endsWith('.mjs')?await import(pathToFileURL(asset).href):require(asset);
 const warm=api.MySQLResourceOwner.owned(input.endpoint);
 try{await warm.ready();assert.equal((await warm.resource()).identity.serverUUID,input.serverUUID);}finally{await warm.close();}
});

async function fixture(t,options={}){
 const name='obj_'+randomUUID().replaceAll('-','').slice(0,16)+(options.suffix||'');
 const f={name,target:q('b02_fixture')+'.'+q(name),anchor:q('b02_fixture')+'.'+q(name+'_anchor'),counter:q('b02_fixture')+'.'+q(name+'_counter'),function:q('b02_fixture')+'.'+q(name+'_fn'),user:name.slice(0,27)+'_u'};
 f.oracle=await mysql.createConnection(input.endpoint);
 t.after(async()=>{
  const failures=[];
  if(f.scope)try{await f.scope.close();}catch(error){failures.push(error);}
  else if(f.owner)try{await f.owner.close();}catch(error){failures.push(error);}
  if(f.owner?.state==='Quarantined')try{await f.owner.closeIsolatedNative();}catch(error){failures.push(error);}
  if(f.raw&&!f.raw.connection.stream.destroyed)try{await f.raw.end();}catch(error){failures.push(error);}
  try{
   const type=(await f.oracle.query('SELECT TABLE_TYPE FROM information_schema.tables WHERE TABLE_SCHEMA=? AND TABLE_NAME=?',['b02_fixture',name]))[0][0]?.TABLE_TYPE;
   await f.oracle.query((type==='VIEW'?'DROP VIEW IF EXISTS ':'DROP TABLE IF EXISTS ')+f.target);
   await f.oracle.query('DROP FUNCTION IF EXISTS '+f.function);
   await f.oracle.query('DROP TABLE IF EXISTS '+f.anchor+','+f.counter);
   if(options.limited)await f.oracle.query("DROP USER IF EXISTS '"+f.user+"'@'127.0.0.1'");
  }catch(error){failures.push(error);}
  try{await f.oracle.end();}catch(error){failures.push(error);}
  if(failures.length)throw new AggregateError(failures,'Object witness fixture cleanup failed');
 });
 assert.equal((await f.oracle.query('SELECT nonce FROM fixture_identity'))[0][0].nonce,input.nonce);
 await f.oracle.query('CREATE TABLE '+f.target+'(id BIGINT AUTO_INCREMENT PRIMARY KEY,payload VARCHAR(40)) ENGINE=InnoDB');
 await f.oracle.query('CREATE TABLE '+f.anchor+'(id INT PRIMARY KEY,version INT) ENGINE=InnoDB');
 await f.oracle.query('INSERT INTO '+f.anchor+' VALUES(1,0)');
 const endpoint={...input.endpoint,maxPreparedStatements:1,supportBigNumbers:true,bigNumberStrings:true,...options.endpoint};
 if(options.limited){
  const account="'"+f.user+"'@'127.0.0.1'";
  await f.oracle.query('CREATE USER '+account+" IDENTIFIED BY ''");
  await f.oracle.query('GRANT '+(options.readable===false?'INSERT,UPDATE,DELETE':'SELECT,INSERT,UPDATE,DELETE')+' ON b02_fixture.* TO '+account);
  await f.oracle.query('GRANT SELECT ON performance_schema.user_variables_by_thread TO '+account);
  await f.oracle.query('GRANT SELECT ON performance_schema.metadata_locks TO '+account);
  await f.oracle.query('GRANT SELECT(OWNER_THREAD_ID) ON performance_schema.prepared_statements_instances TO '+account);
  if(options.statistics!==false)await f.oracle.query('GRANT SELECT(STATEMENT_ID,STATEMENT_NAME,OBJECT_INSTANCE_BEGIN,TIMER_PREPARE,COUNT_REPREPARE) ON performance_schema.prepared_statements_instances TO '+account);
  endpoint.user=f.user;
 }
 if(options.borrowed){
  f.raw=await mysql.createConnection(endpoint);await f.raw.reset();
  if(options.nativeCharset)await f.raw.query('SET NAMES '+options.nativeCharset);
  f.owner=api.MySQLResourceOwner.native(f.raw,'borrowed');
 }else f.owner=api.MySQLResourceOwner.owned(endpoint);
 await f.owner.ready();f.lease=await f.owner.resource();
 f.runtimeId=randomUUID();
 f.scope=api.attachMySQLSource(f.owner,{physicalSourceId:f.lease.identity.authority+':'+f.lease.identity.connectionId,namespace:'b02_fixture',proof:'connection-local',generation:f.lease.identity.generation,codecVersion:'1'},f.runtimeId);
 f.manager=new api.MySQLObjectWitnesses(f.owner,f.scope,{maxObjects:options.maxObjects||8,maxDDLBytes:options.maxDDLBytes||1048576});
 return f;
}
async function begin(f,extra={}){
 const context={source:f.scope.source,runtimeId:f.runtimeId,leaseId:f.scope.leaseId,scopeGeneration:1,policyFingerprint:'fixture-policy',projectionFingerprint:'fixture-projection',operationId:randomUUID(),transactionId:randomUUID(),...extra};
 const unit=await f.scope.acquire(context);await unit.begin(context);return{context,unit};
}
async function finish(s){await s.unit.rollback(s.context);await s.unit.release();}
const bind=(f,s,validator=definition=>assert.equal(definition.engine,'InnoDB'))=>f.manager.bind(s.context,s.unit,'b02_fixture',f.name,validator);
async function businessWrite(f,s,witness){
 await f.manager.verify(witness,s.context,s.unit);
 await s.unit.execute(s.context,api.metadataExecution(f.owner,s.context,async lease=>{await lease.query('INSERT INTO '+f.target+'(payload) VALUES(\'business\')');}));
}
function countWrites(raw){
 const stream=raw.connection.stream,write=stream.write;let count=0;
 stream.write=function(...args){count++;return write.apply(this,args);};
 return{get count(){return count;},restore(){stream.write=write;}};
}

test('current native BASE binding is opaque and uses the genuine same managed unit',async t=>{
 const f=await fixture(t),s=await begin(f);let ddl;
 const witness=await bind(f,s,definition=>{ddl=definition.ddl;assert.equal(definition.engine,'InnoDB');});
 assert.deepEqual(Object.keys(witness),['kind']);assert(Object.isFrozen(witness));assert.match(ddl,/`payload` varchar\(40\)/i);
 await businessWrite(f,s,witness);await s.unit.commit(s.context);await s.unit.release();
 assert.equal((await f.oracle.query('SELECT payload FROM '+f.target))[0][0].payload,'business');
});
test('normal AUTO_INCREMENT advancement does not change schema proof',async t=>{
 const f=await fixture(t);let s=await begin(f);const witness=await bind(f,s);await finish(s);
 await f.oracle.query('INSERT INTO '+f.target+'(payload) VALUES(\'native\')');s=await begin(f);
 await businessWrite(f,s,witness);await finish(s);
 assert.equal((await f.oracle.query('SELECT COUNT(*) n FROM '+f.target))[0][0].n,1);
});
test('same-shape DROP CREATE rejects the old generation and never rebaselines it',async t=>{
 const f=await fixture(t);let s=await begin(f);const witness=await bind(f,s);await finish(s);
 await f.oracle.query('DROP TABLE '+f.target);await f.oracle.query('CREATE TABLE '+f.target+'(id BIGINT AUTO_INCREMENT PRIMARY KEY,payload VARCHAR(40)) ENGINE=InnoDB');
 s=await begin(f);await assert.rejects(businessWrite(f,s,witness),{code:'MAPPING_STALE'});
 await assert.rejects(bind(f,s),{code:'MAPPING_STALE'});await finish(s);
 assert.equal((await f.oracle.query('SELECT COUNT(*) n FROM '+f.target))[0][0].n,0);
 await f.scope.close();
 const freshOwner=api.MySQLResourceOwner.owned(input.endpoint);t.after(()=>freshOwner.close());await freshOwner.ready();
 const identity=(await freshOwner.resource()).identity;
 const runtimeId=randomUUID(),freshScope=api.attachMySQLSource(freshOwner,{physicalSourceId:identity.authority+':'+identity.connectionId,namespace:'b02_fixture',proof:'connection-local',generation:identity.generation,codecVersion:'1'},runtimeId);
 t.after(()=>freshScope.close());
 const fresh={...f,owner:freshOwner,scope:freshScope,runtimeId,manager:new api.MySQLObjectWitnesses(freshOwner,freshScope,{maxObjects:8,maxDDLBytes:1048576})};
 const admitted=await begin(fresh);const newWitness=await bind(fresh,admitted);assert.notStrictEqual(newWitness,witness);
 await businessWrite(fresh,admitted,newWitness);await finish(admitted);await freshScope.close();
 assert.equal(freshOwner.state,'Closed');
});
test('safe index change is conservatively stale in this weak profile',async t=>{
 const f=await fixture(t);let s=await begin(f);const witness=await bind(f,s);await finish(s);
 await f.oracle.query('CREATE INDEX native_index ON '+f.target+'(payload)');s=await begin(f);
 await assert.rejects(businessWrite(f,s,witness),{code:'MAPPING_STALE'});await finish(s);
 assert.equal((await f.oracle.query('SELECT COUNT(*) n FROM '+f.target))[0][0].n,0);
});
test('old RR dictionary cannot hide a current engine and field replacement',async t=>{
 const f=await fixture(t);let s=await begin(f);const witness=await bind(f,s);await finish(s);
 await f.lease.setSession('transaction_isolation','REPEATABLE-READ');s=await begin(f);
 await s.unit.execute(s.context,api.metadataExecution(f.owner,s.context,async lease=>{await lease.query('SELECT version FROM '+f.anchor);}));
 await f.oracle.query('DROP TABLE '+f.target);await f.oracle.query('CREATE TABLE '+f.target+'(id INT PRIMARY KEY,changed INT,KEY new_key(changed)) ENGINE=MyISAM');
 await assert.rejects(businessWrite(f,s,witness),{code:'MAPPING_STALE'});await finish(s);
 assert.equal((await f.oracle.query('SELECT COUNT(*) n FROM '+f.target))[0][0].n,0);
});
test('a replacement VIEW is rejected without an irreversible application-function effect',async t=>{
 const f=await fixture(t);let s=await begin(f);const witness=await bind(f,s);await finish(s);
 await f.oracle.query('CREATE TABLE '+f.counter+'(calls INT) ENGINE=MyISAM');await f.oracle.query('INSERT INTO '+f.counter+' VALUES(0)');
 await f.oracle.query('CREATE FUNCTION '+f.function+'() RETURNS INT DETERMINISTIC MODIFIES SQL DATA SQL SECURITY DEFINER BEGIN UPDATE '+f.counter+' SET calls=calls+1; RETURN 1; END');
 await f.oracle.query('START TRANSACTION');await f.oracle.query('SELECT '+f.function+'()');await f.oracle.query('ROLLBACK');
 assert.equal((await f.oracle.query('SELECT calls FROM '+f.counter))[0][0].calls,1);await f.oracle.query('UPDATE '+f.counter+' SET calls=0');
 await f.lease.setSession('transaction_isolation','REPEATABLE-READ');s=await begin(f);
 await s.unit.execute(s.context,api.metadataExecution(f.owner,s.context,async lease=>{await lease.query('SELECT version FROM '+f.anchor);}));
 await f.oracle.query('DROP TABLE '+f.target);await f.oracle.query('CREATE VIEW '+f.target+' AS SELECT '+f.function+'() AS payload');
 await assert.rejects(businessWrite(f,s,witness),{code:'MAPPING_STALE'});await finish(s);
 assert.equal((await f.oracle.query('SELECT calls FROM '+f.counter))[0][0].calls,0);
});
test('a completed statistics reset rejects a published witness',async t=>{
 const f=await fixture(t);let s=await begin(f);const witness=await bind(f,s);await finish(s);
 await f.oracle.query('TRUNCATE TABLE performance_schema.prepared_statements_instances');s=await begin(f);
 await assert.rejects(businessWrite(f,s,witness),{code:'MAPPING_STALE'});await assert.rejects(bind(f,s),{code:'MAPPING_STALE'});await finish(s);
 assert.equal((await f.oracle.query('SELECT COUNT(*) n FROM '+f.target))[0][0].n,0);
});
test('a clean count-only metadata role is admitted but cannot publish unproved object identity',async t=>{
 const f=await fixture(t,{limited:true,statistics:false}),s=await begin(f);
 await assert.rejects(bind(f,s),error=>error.code==='MAPPING_STALE'&&error.context.phase==='validate'&&error.context.outcome==='not-started');await finish(s);
 await f.scope.close();assert.equal(f.owner.state,'Closed');
});
test('lost statistics privilege invalidates an existing proof',async t=>{
 const f=await fixture(t,{limited:true});let s=await begin(f);const witness=await bind(f,s);await finish(s);
 await f.oracle.query('REVOKE SELECT(STATEMENT_ID,STATEMENT_NAME,OBJECT_INSTANCE_BEGIN,TIMER_PREPARE,COUNT_REPREPARE) ON performance_schema.prepared_statements_instances FROM '+"'"+f.user+"'@'127.0.0.1'");
 s=await begin(f);await assert.rejects(businessWrite(f,s,witness),{code:'MAPPING_STALE'});await finish(s);
});
test('two witnesses survive actual binary-driver LRU capacity one',async t=>{
 const f=await fixture(t);let s=await begin(f);const a=await bind(f,s),b=await f.manager.bind(s.context,s.unit,'b02_fixture',f.name+'_anchor',()=>{});
 await s.unit.execute(s.context,api.literalExecution(f.owner,s.context,1));await s.unit.execute(s.context,api.literalExecution(f.owner,s.context,2));
 await finish(s);s=await begin(f);await f.manager.verify(a,s.context,s.unit);await f.manager.verify(b,s.context,s.unit);await finish(s);
});
test('a synthetic unit cannot publish identity without executing the private program',async t=>{
 const f=await fixture(t,{borrowed:true}),s=await begin(f);const writes=countWrites(f.raw);
 try{
  const fake={...s.unit,transactionState:'active',execute:async()=>({columns:[],rows:[],changes:0n,lastInsertId:null})};
  await assert.rejects(f.manager.bind(s.context,fake,'b02_fixture',f.name,()=>{}),{code:'MAPPING_STALE'});assert.equal(writes.count,0);
 }finally{writes.restore();await finish(s);}
});
test('a forwarding fake cannot resolve while the genuine metadata program is still running',async t=>{
 const f=await fixture(t,{borrowed:true}),s=await begin(f);const stream=f.raw.connection.stream,original=stream.write;let dispatched,work;
 const firstDispatch=new Promise(resolve=>{dispatched=resolve;});let writes=0;
 stream.write=function(...args){writes++;const result=original.apply(this,args);dispatched();return result;};
 const fake={transactionState:'active',execute:async(context,program)=>{
  work=s.unit.execute(context,program);void work.catch(()=>{});await firstDispatch;
  return{columns:[],rows:[],changes:0n,lastInsertId:null};
 }};
 try{
  await assert.rejects(f.manager.bind(s.context,fake,'b02_fixture',f.name,()=>{}),{code:'MAPPING_STALE'});assert.equal(writes,0);
 }finally{if(work)await work;stream.write=original;await finish(s);}
});
test('a second controller cannot rebaseline the same source after ABA',async t=>{
 const f=await fixture(t);let s=await begin(f);const witness=await bind(f,s);await finish(s);
 await f.oracle.query('DROP TABLE '+f.target);await f.oracle.query('CREATE TABLE '+f.target+'(id BIGINT AUTO_INCREMENT PRIMARY KEY,payload VARCHAR(40)) ENGINE=InnoDB');
 s=await begin(f);await assert.rejects(f.manager.verify(witness,s.context,s.unit),{code:'MAPPING_STALE'});
 assert.throws(()=>new api.MySQLObjectWitnesses(f.owner,f.scope,{maxObjects:8,maxDDLBytes:1048576}),{code:'INVALID_OPERATION'});await finish(s);
});
test('a genuine foreign unit rejects the program before either driver dispatches',async t=>{
 const a=await fixture(t,{borrowed:true}),b=await fixture(t,{borrowed:true});const sa=await begin(a),sb=await begin(b),wa=countWrites(a.raw),wb=countWrites(b.raw);
 try{await assert.rejects(a.manager.bind(sa.context,sb.unit,'b02_fixture',a.name,()=>{}),{code:'TRANSACTION_SCOPE_MISMATCH'});assert.equal(wa.count,0);assert.equal(wb.count,0);}
 finally{wa.restore();wb.restore();await finish(sa);await finish(sb);}
});
test('cancelled metadata dispatches nothing and a valid future deadline permits the actual witness',async t=>{
 const f=await fixture(t,{borrowed:true}),s=await begin(f),writes=countWrites(f.raw),cancel=new globalThis.AbortController();cancel.abort();
 try{
  await assert.rejects(f.manager.bind({...s.context,signal:cancel.signal},s.unit,'b02_fixture',f.name,()=>{}),{code:'OPERATION_CANCELLED'});
  assert.equal(writes.count,0);
  const witness=await f.manager.bind({...s.context,deadlineMs:Date.now()+30000},s.unit,'b02_fixture',f.name,()=>{});assert.equal(witness.kind,'connection-local-mysql-object');assert(writes.count>0);
 }finally{writes.restore();await finish(s);}
});
for(const frozen of [false,true])test((frozen?'frozen':'mutable')+' unusable metadata error remains isolated even while native transaction is active',async t=>{
 const f=await fixture(t,{borrowed:true}),s=await begin(f),primary=api.createError('MAPPING_STALE','Injected metadata cleanup failure');
 primary.context={backend:'mysql',phase:'validate',outcome:'not-started',operationId:s.context.operationId,transactionId:s.context.transactionId};
 Object.defineProperty(primary,api.unusableSqlConnection,{value:true});if(frozen)Object.freeze(primary);
 await assert.rejects(s.unit.execute(s.context,api.metadataExecution(f.owner,s.context,async()=>{throw primary;})),error=>{
  assert.equal(error.code,'MAPPING_STALE');assert.equal(error[api.unusableSqlConnection],true);assert.equal(error[api.settledSqlTransaction],'active');if(frozen)assert.strictEqual(error.cause,primary);return true;
 });
 assert.equal(s.unit.transactionState,'unknown');const writes=countWrites(f.raw);
 try{await assert.rejects(s.unit.execute(s.context,api.literalExecution(f.owner,s.context,7)),{code:'CONNECTION_CLOSED'});assert.equal(writes.count,0);}finally{writes.restore();}
 await f.scope.close();assert.equal(f.owner.state,'Quarantined');await assert.rejects(f.raw.query('SELECT 1'),{code:'CONNECTION_IN_USE'});
 await f.owner.closeIsolatedNative();assert.equal(f.owner.state,'Closed');
});
test('owner close cleans tracked named PREPARE and HANDLER before returning borrowed native',async t=>{
 const f=await fixture(t,{borrowed:true});
 const statement='msq_p_'+randomUUID().replaceAll('-',''),handler='msq_h_'+randomUUID().replaceAll('-','');
 await f.lease.prepareNamed(statement,'SELECT 1 FROM '+f.target+' LIMIT 0');await f.lease.openHandler('b02_fixture',f.name,handler);
 await f.owner.close();assert.equal(f.owner.state,'Returned');assert.equal(String((await f.raw.query('SELECT 73 value'))[0][0].value),'73');
 const id=f.raw.connection.threadId;
 const remaining=(await f.oracle.query('SELECT STATEMENT_NAME FROM performance_schema.prepared_statements_instances WHERE OWNER_THREAD_ID=(SELECT THREAD_ID FROM performance_schema.threads WHERE PROCESSLIST_ID=?)',[id]))[0];assert.deepEqual(remaining,[]);
});
test('failed native PREPARE is registered early and cleaned without poisoning return',async t=>{
 const f=await fixture(t,{borrowed:true}),statement='msq_p_'+randomUUID().replaceAll('-','');
 await assert.rejects(f.lease.prepareNamed(statement,'THIS IS INVALID SQL'));
 await f.owner.close();assert.equal(f.owner.state,'Returned');assert.equal(String((await f.raw.query('SELECT 1 value'))[0][0].value),'1');
});
test('canonical metadata restores original ANSI, hidden identifiers and GIPK options',async t=>{
 const f=await fixture(t,{borrowed:true});await f.lease.setSession('sql_mode','ANSI');await f.lease.setSession('sql_quote_show_create',0);await f.lease.setSession('show_gipk_in_create_table_and_information_schema',0);
 const [[before]]=await f.lease.query('SELECT @@session.sql_mode mode,@@session.sql_quote_show_create quoted,@@session.show_gipk_in_create_table_and_information_schema gipk');
 const s=await begin(f);await bind(f,s);await finish(s);
 const [[after]]=await f.lease.query('SELECT @@session.sql_mode mode,@@session.sql_quote_show_create quoted,@@session.show_gipk_in_create_table_and_information_schema gipk');assert.deepEqual(after,before);
 await f.scope.close();assert.equal(f.owner.state,'Returned');
});
test('physical identifier quotes and representable Unicode remain literal',async t=>{
 const f=await fixture(t,{suffix:"_'`\u4e2d\u6587"}),s=await begin(f);const witness=await bind(f,s);await businessWrite(f,s,witness);await finish(s);
 assert.equal((await f.oracle.query('SELECT COUNT(*) n FROM '+f.target))[0][0].n,0);
});
test('canonical current definition includes an actual generated invisible primary key',async t=>{
 const f=await fixture(t);await f.oracle.query('SET SESSION sql_generate_invisible_primary_key=ON');
 try{await f.oracle.query('DROP TABLE '+f.target);await f.oracle.query('CREATE TABLE '+f.target+'(payload INT) ENGINE=InnoDB');}
 finally{await f.oracle.query('SET SESSION sql_generate_invisible_primary_key=OFF');}
 await f.lease.setSession('sql_quote_show_create',0);await f.lease.setSession('show_gipk_in_create_table_and_information_schema',0);
 const s=await begin(f);await bind(f,s,definition=>{assert.match(definition.ddl,/`my_row_id`/);assert.match(definition.ddl,/INVISIBLE/);});await finish(s);
 const [[restored]]=await f.lease.query('SELECT @@session.sql_quote_show_create quoted,@@session.show_gipk_in_create_table_and_information_schema gipk');
 assert.equal(String(restored.quoted),'0');assert.equal(String(restored.gipk),'0');
});
test('an untimed first preparation cannot publish an identity proof',async t=>{
 const f=await fixture(t),original=(await f.oracle.query("SELECT ENABLED,TIMED FROM performance_schema.setup_instruments WHERE NAME='statement/sql/prepare_sql'"))[0][0];
 assert.ok(original);await f.oracle.query("UPDATE performance_schema.setup_instruments SET ENABLED='YES',TIMED='NO' WHERE NAME='statement/sql/prepare_sql'");
 try{const s=await begin(f);await assert.rejects(bind(f,s),{code:'MAPPING_STALE'});await finish(s);}
 finally{await f.oracle.query("UPDATE performance_schema.setup_instruments SET ENABLED=?,TIMED=? WHERE NAME='statement/sql/prepare_sql'",[original.ENABLED,original.TIMED]);}
});
test('a native server KILL is unknown and cannot be mistaken for a clean object rejection',async t=>{
 const f=await fixture(t);let s=await begin(f);const witness=await bind(f,s);await finish(s);s=await begin(f);
 assert.match(String(f.lease.identity.connectionId),/^\d+$/);await f.oracle.query('KILL CONNECTION '+f.lease.identity.connectionId);
 await assert.rejects(businessWrite(f,s,witness),error=>{assert.equal(error.code,'DATABASE_ERROR');assert.equal(error[api.unusableSqlConnection],true);return true;});
 assert.equal(s.unit.transactionState,'unknown');await f.scope.close();assert.equal(f.owner.state,'Closed');
 assert.equal((await f.oracle.query('SELECT COUNT(*) n FROM '+f.target))[0][0].n,0);
});
test('object and current-definition budgets reject without silently replacing old proofs',async t=>{
 const f=await fixture(t,{maxObjects:1}),s=await begin(f);const witness=await bind(f,s);
 await assert.rejects(f.manager.bind(s.context,s.unit,'b02_fixture',f.name+'_anchor',()=>{}),{code:'RESOURCE_LIMIT'});
 await f.manager.verify(witness,s.context,s.unit);await finish(s);
 const tiny=await fixture(t,{maxDDLBytes:1}),next=await begin(tiny);
 await assert.rejects(bind(tiny,next),{code:'RESOURCE_LIMIT'});await finish(next);
});
test('initial explicit VIEW mapping is invalid before any business dispatch',async t=>{
 const f=await fixture(t);await f.oracle.query('DROP TABLE '+f.target);await f.oracle.query('CREATE VIEW '+f.target+' AS SELECT 1 AS payload');
 const s=await begin(f);await assert.rejects(bind(f,s),error=>error.code==='MAPPING_INVALID'&&error.context.outcome==='not-started');await finish(s);
});
test('initial explicit mapping without SELECT permission is invalid',async t=>{
 const f=await fixture(t,{limited:true,readable:false});
 const s=await begin(f);await assert.rejects(bind(f,s),error=>error.code==='MAPPING_INVALID'&&error.context.phase==='validate'&&error.context.outcome==='not-started');await finish(s);
});
test('the actual non-UTF8 driver profile accepts representable identifier characters',async t=>{
 const f=await fixture(t,{suffix:'_é',endpoint:{charset:'LATIN1_SWEDISH_CI'}}),s=await begin(f);const witness=await bind(f,s);await businessWrite(f,s,witness);await finish(s);
 assert.equal((await f.oracle.query('SELECT COUNT(*) n FROM '+f.target))[0][0].n,0);
});
test('an identifier unrepresentable by the actual driver is rejected without loss',async t=>{
 const f=await fixture(t,{suffix:'_\u4e2d\u6587',endpoint:{charset:'LATIN1_SWEDISH_CI'}}),s=await begin(f);
 await assert.rejects(bind(f,s),error=>error.code==='MAPPING_INVALID'&&error.context.outcome==='not-started');await finish(s);
 assert.equal((await f.oracle.query('SELECT COUNT(*) n FROM '+f.target))[0][0].n,0);
});
test('first binding reads actual new engine, fields and indexes despite an older RR read-view',async t=>{
 const f=await fixture(t);await f.lease.setSession('transaction_isolation','REPEATABLE-READ');const s=await begin(f);
 await s.unit.execute(s.context,api.metadataExecution(f.owner,s.context,async lease=>{await lease.query('SELECT version FROM '+f.anchor);}));
 await f.oracle.query('DROP TABLE '+f.target);await f.oracle.query('CREATE TABLE '+f.target+'(id INT PRIMARY KEY,changed INT,KEY new_key(changed)) ENGINE=MyISAM');
 await bind(f,s,definition=>{assert.equal(definition.engine,'MyISAM');assert.match(definition.ddl,/`changed` int/);assert.match(definition.ddl,/KEY `new_key`/);});await finish(s);
});
test('the actual component retains its transaction metadata pin after HANDLER CLOSE',async t=>{
 const f=await fixture(t),observer=await mysql.createConnection(input.endpoint);t.after(()=>observer.end());
 let s=await begin(f);const witness=await bind(f,s);let done=false;
 const ddl=f.oracle.query('ALTER TABLE '+f.target+' ADD COLUMN after_pin INT').then(value=>{done=true;return value;},error=>{done=true;throw error;});void ddl.catch(()=>{});
 try{
  let waiting=false;
  for(let attempt=0;attempt<100;attempt++){
   const locks=(await observer.query("SELECT LOCK_TYPE FROM performance_schema.metadata_locks WHERE OBJECT_SCHEMA='b02_fixture' AND OBJECT_NAME=? AND LOCK_STATUS='PENDING'",[f.name]))[0];
   if(locks.length){waiting=true;break;}if(done)break;await new Promise(resolve=>setTimeout(resolve,10));
  }
  assert.equal(waiting,true);assert.equal(done,false);await f.manager.verify(witness,s.context,s.unit);
 }finally{await finish(s);await ddl;}
 assert.equal(done,true);s=await begin(f);await assert.rejects(f.manager.verify(witness,s.context,s.unit),{code:'MAPPING_STALE'});await finish(s);
});
test('an asynchronous mapping validator is rejected before preparation and publication',async t=>{
 const f=await fixture(t,{borrowed:true}),s=await begin(f);let release,preparations=0;const stream=f.raw.connection.stream,write=stream.write;
 stream.write=function(...args){if(Buffer.isBuffer(args[0])&&args[0].includes(Buffer.from('PREPARE msq_p_')))preparations++;return write.apply(this,args);};
 const wait=new Promise(resolve=>{release=resolve;});let validation;
 try{
  await assert.rejects(bind(f,s,()=>{validation=(async()=>{await wait;throw api.createError('MAPPING_INVALID','Late validator failure');})();return validation;}),error=>error.code==='MAPPING_INVALID'&&error.details.reason==='SYNCHRONOUS_MAPPING_VALIDATOR_REQUIRED');
 }finally{release();if(validation)await assert.rejects(validation,{code:'MAPPING_INVALID'});}
 try{assert.equal(preparations,0);await bind(f,s);assert.equal(preparations,1);}finally{stream.write=write;await finish(s);}
});
test('an injected reset charset mismatch fails without reconfiguration or ownership transfer',async t=>{
 const raw=await mysql.createConnection({...input.endpoint,charset:'LATIN1_SWEDISH_CI'});let owner;
 t.after(async()=>{await owner?.close();if(!raw.connection.stream.destroyed)await raw.end();});await raw.reset();
 owner=api.MySQLResourceOwner.nativeForSource(raw,'owned').owner;
 await assert.rejects(owner.ready(),error=>error.code==='CONNECTION_FAILED'&&error.details.reason==='NATIVE_SESSION_UNCLEAN');
 const [[state]]=await raw.query('SELECT @@session.character_set_client client');assert.equal(state.client,'utf8mb4');assert.equal(raw.connection.stream.destroyed,false);
});
test('a caller-established matching charset remains eligible after the observed native reset',async t=>{
 const raw=await mysql.createConnection({...input.endpoint,charset:'LATIN1_SWEDISH_CI'});let owner;
 t.after(async()=>{await owner?.close();if(!raw.connection.stream.destroyed)await raw.end();});await raw.reset();await raw.query('SET NAMES latin1 COLLATE latin1_swedish_ci');
 owner=api.MySQLResourceOwner.nativeForSource(raw,'borrowed').owner;await owner.ready();await owner.close();assert.equal(owner.state,'Returned');
 const [[state]]=await raw.query('SELECT @@session.character_set_client client');assert.equal(state.client,'latin1');
});
test('non-UTF8 named preparation and reprepare restore the exact borrowed wire profile',async t=>{
 const f=await fixture(t,{borrowed:true,nativeCharset:'latin1 COLLATE latin1_swedish_ci',suffix:'_é',endpoint:{charset:'LATIN1_SWEDISH_CI'}});
 const profile=async()=>({...(await f.lease.query('SELECT @@session.character_set_client client,@@session.character_set_connection connection,@@session.collation_connection collation,@@session.character_set_results results'))[0][0],packetCharset:f.raw.connection.config.charsetNumber,clientEncoding:f.raw.connection.clientEncoding});
 const before=await profile();let s=await begin(f);const witness=await bind(f,s);await finish(s);assert.deepEqual(await profile(),before);
 const statementStats=async()=>(await f.oracle.query("SELECT COUNT_REPREPARE n FROM performance_schema.prepared_statements_instances WHERE OWNER_THREAD_ID=(SELECT THREAD_ID FROM performance_schema.threads WHERE PROCESSLIST_ID=?) AND STATEMENT_NAME LIKE 'msq_p_%'",[f.lease.identity.connectionId]))[0];
 const original=await statementStats();assert.equal(original.length,1);
 await f.oracle.query('DROP TABLE '+f.target);await f.oracle.query('CREATE TABLE '+f.target+'(id BIGINT AUTO_INCREMENT PRIMARY KEY,payload VARCHAR(40)) ENGINE=InnoDB');
 s=await begin(f);await assert.rejects(f.manager.verify(witness,s.context,s.unit),{code:'MAPPING_STALE'});await finish(s);
 const after=await statementStats();assert.equal(after.length,1);assert(BigInt(after[0].n)>BigInt(original[0].n),'The native server must actually reprepare the non-ASCII target');assert.deepEqual(await profile(),before);
 await f.scope.close();assert.equal(f.owner.state,'Returned');assert.equal(f.raw.connection.config.charsetNumber,before.packetCharset);assert.equal(f.raw.connection.clientEncoding,before.clientEncoding);
});
test('a multibyte client encoding preserves representable physical identifiers',async t=>{
 const f=await fixture(t,{suffix:'_\u4e2d',endpoint:{charset:'GBK_CHINESE_CI'}}),s=await begin(f);const witness=await bind(f,s);await businessWrite(f,s,witness);await finish(s);
 assert.equal((await f.oracle.query('SELECT COUNT(*) n FROM '+f.target))[0][0].n,0);
});
for(const member of ['enqueue','physical'])test('genuine core authority ignores a shadowed '+member+' execution member',async t=>{
 const f=await fixture(t,{borrowed:true}),s=await begin(f),stream=f.raw.connection.stream,write=stream.write;
 const original=s.unit[member];let used=false,work,dispatched;const firstDispatch=new Promise(resolve=>{dispatched=resolve;});
 stream.write=function(...args){const result=write.apply(this,args);dispatched();return result;};
 const fakeResult={columns:[],rows:[],changes:0n,lastInsertId:null};
 if(member==='enqueue')s.unit.enqueue=async(...args)=>{used=true;if(typeof original==='function'){work=original.apply(s.unit,args);void work.catch(()=>{});await firstDispatch;}return fakeResult;};
 else s.unit.physical={...original,async execute(...args){used=true;if(original){work=original.execute(...args);void work.catch(()=>{});await firstDispatch;}return fakeResult;}};
 try{const witness=await bind(f,s);assert.ok(witness,'Native validation must finish before binding resolves');assert.equal(used,false);}
 finally{if(work)await work;stream.write=write;if(original===undefined)delete s.unit[member];else s.unit[member]=original;await finish(s);}
});
test('queued SQL is revalidated after a temporary UTF8 parser window restores Latin1',async t=>{
 const f=await fixture(t,{borrowed:true,nativeCharset:'latin1 COLLATE latin1_swedish_ci',endpoint:{charset:'LATIN1_SWEDISH_CI'}});
 const stream=f.raw.connection.stream,write=stream.write,baseline=f.raw.connection.config.charsetNumber,utf8=require('mysql2').Charsets.UTF8MB4_UNICODE_CI;let late,lateWrites=0,trigger;
 stream.write=function(...args){
  if(Buffer.isBuffer(args[0])&&args[0].includes(Buffer.from('late_unrepresentable')))lateWrites++;
  if(!trigger&&Buffer.isBuffer(args[0])&&args[0].includes(Buffer.from('PREPARE msq_p_queue_probe'))&&f.raw.connection.config.charsetNumber===utf8&&f.raw.connection.clientEncoding==='utf8'){
   trigger={packetCharset:f.raw.connection.config.charsetNumber,clientEncoding:f.raw.connection.clientEncoding};late=f.lease.query("SELECT '\u4e2d' AS late_unrepresentable");void late.catch(()=>{});
  }
  return write.apply(this,args);
 };
 try{
  await f.lease.prepareNamed('msq_p_queue_probe','SELECT 1 FROM '+f.target+' LIMIT 0');assert.ok(late,'The query must be enqueued during the real temporary UTF8 window');
  assert.equal(trigger.packetCharset,utf8);assert.equal(trigger.clientEncoding,'utf8');assert.notEqual(baseline,utf8);
  await assert.rejects(late,{code:'MAPPING_INVALID'});assert.equal(lateWrites,0);assert.equal(f.raw.connection.config.charsetNumber,baseline);
 }finally{stream.write=write;}
});
test('native prepared-statement exhaustion retains RESOURCE_LIMIT',async t=>{
 const f=await fixture(t),s=await begin(f),[[before]]=await f.oracle.query('SELECT @@global.max_prepared_stmt_count value');
 await f.oracle.query('SET GLOBAL max_prepared_stmt_count=0');
 try{await assert.rejects(bind(f,s),error=>{assert.equal(error.code,'RESOURCE_LIMIT');assert.equal(error.cause?.errno,1461);return true;});}
 finally{await f.oracle.query('SET GLOBAL max_prepared_stmt_count=?',[Number(before.value)]);await finish(s);}
});
test('a real metadata lock timeout retains WRITE_CONFLICT',async t=>{
 const f=await fixture(t);await f.lease.setSession('lock_wait_timeout',1);const s=await begin(f);
 await f.oracle.query('LOCK TABLES '+f.target+' WRITE');
 try{await assert.rejects(bind(f,s),error=>{assert.equal(error.code,'WRITE_CONFLICT');assert.equal(error.cause?.errno,1205);return true;});}
 finally{await f.oracle.query('UNLOCK TABLES');await finish(s);}
});
test('an existing witness keeps nativeCode and remains usable after a real metadata lock timeout',async t=>{
 const f=await fixture(t);await f.lease.setSession('lock_wait_timeout',1);let s=await begin(f);const witness=await bind(f,s);await finish(s);s=await begin(f);
 await f.oracle.query('LOCK TABLES '+f.target+' WRITE');
 try{await assert.rejects(f.manager.verify(witness,s.context,s.unit),error=>{assert.equal(error.code,'WRITE_CONFLICT');assert.equal(error.context.nativeCode,1205);assert.equal(error.cause?.errno,1205);return true;});}
 finally{await f.oracle.query('UNLOCK TABLES');}
 await f.manager.verify(witness,s.context,s.unit);await finish(s);
});
test('a real server KILL at the statistics-read boundary remains a database failure',async t=>{
 const f=await fixture(t,{borrowed:true});let s=await begin(f);const witness=await bind(f,s);await finish(s);s=await begin(f);
 const stream=f.raw.connection.stream,write=stream.write;let triggered=false,kill;
 stream.write=function(...args){
  if(!triggered&&Buffer.isBuffer(args[0])&&args[0].includes(Buffer.from('FROM performance_schema.prepared_statements_instances WHERE'))){
   triggered=true;kill=f.oracle.query('KILL CONNECTION '+f.lease.identity.connectionId);void kill.catch(error=>stream.destroy(error));return true;
  }
  return write.apply(this,args);
 };
 try{
  await assert.rejects(f.manager.verify(witness,s.context,s.unit),error=>{assert.equal(triggered,true);assert.equal(error.code,'DATABASE_ERROR');assert.equal(error[api.unusableSqlConnection],true);return true;});
 }finally{stream.write=write;if(kill)await kill;}
 assert.equal(s.unit.transactionState,'unknown');await f.scope.close();assert.equal(f.owner.state,'Closed');
 assert.equal((await f.oracle.query('SELECT COUNT(*) n FROM '+f.target))[0][0].n,0);
});
