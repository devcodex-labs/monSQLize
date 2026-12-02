'use strict';
const assert=require('node:assert/strict');
const {test,before,after}=require('node:test');
const {pathToFileURL}=require('node:url');
const {resolve,join}=require('node:path');
const pg=require('pg');
const {prepareGuardRole}=require('./fixture-guard.cjs');
for(const name of ['MONSQLIZE_TEST_PG_URL','MONSQLIZE_TEST_PG_NONCE','MONSQLIZE_TEST_PG_DATA','MONSQLIZE_TEST_PG_EXECUTABLE','MONSQLIZE_TEST_PG_ARTIFACTS'])assert.ok(process.env[name],name+' is required');
const url=new URL(process.env.MONSQLIZE_TEST_PG_URL),admin=new pg.Client({connectionString:url.href,ssl:false}),q=value=>'"'+value.replaceAll('"','""')+'"';admin.on('error',()=>{});
before(async()=>{await admin.connect();assert.equal((await admin.query("SELECT current_setting('monsqlize.b02_nonce') AS n")).rows[0].n,process.env.MONSQLIZE_TEST_PG_NONCE);await admin.query("SET statement_timeout='5s'");await prepareGuardRole(admin,url.username);});after(()=>admin.end());
function refusedRaw(invoke,reason='RAW_SCOPE_UNAVAILABLE'){
 assert.throws(invoke,error=>error.code==='INVALID_OPERATION'&&error.details.reason===reason);
}

for(const [format,database,role,schema]of [['cjs','   ',' ','  '],['esm','    ','  ',' ']])test(format+' default entry and explicit administration preserve native whitespace identifiers',async t=>{
 let createdDatabase=false,createdRole=false,databaseAdmin;const roots=[],clients=[];
 t.after(async()=>{const errors=[];for(const root of roots.reverse())try{await root.close();}catch(error){errors.push(error);}try{await databaseAdmin?.end();}catch(error){errors.push(error);}
  for(const client of clients)try{await client.end();}catch(error){errors.push(error);}for(const text of [...(createdDatabase?['DROP DATABASE '+q(database)]:[]),...(createdRole?['DROP ROLE '+q(role)]:[])])try{await admin.query(text);}catch(error){errors.push(error);}if(errors.length)throw new AggregateError(errors,'Whitespace identifier fixture cleanup failed');});
 assert.equal((await admin.query('SELECT count(*)::int AS n FROM pg_catalog.pg_database WHERE datname=$1',[database])).rows[0].n,0,'Do not adopt an existing database');
 assert.equal((await admin.query('SELECT count(*)::int AS n FROM pg_catalog.pg_roles WHERE rolname=$1',[role])).rows[0].n,0,'Do not adopt an existing role');
 await admin.query('CREATE ROLE '+q(role)+' LOGIN');createdRole=true;await admin.query('CREATE DATABASE '+q(database)+" TEMPLATE template0 ENCODING 'UTF8'");createdDatabase=true;
 const endpoint=user=>({host:url.hostname,port:Number(url.port),database,user,tls:{mode:'disable'}});
 databaseAdmin=new pg.Client({...endpoint(url.username),ssl:false});databaseAdmin.on('error',()=>{});await databaseAdmin.connect();await databaseAdmin.query("SET statement_timeout='5s'");await databaseAdmin.query('CREATE SCHEMA '+q(schema));
 await prepareGuardRole(databaseAdmin,url.username);await prepareGuardRole(databaseAdmin,role);
 const Root=format==='cjs'?require('../../../dist/cjs/index.cjs'):(await import(pathToFileURL(resolve('dist/esm/index.mjs')).href)).default;
 const api=format==='cjs'?require('../../../dist/cjs/administration.cjs'):await import(pathToFileURL(resolve('dist/esm/administration.mjs')).href);
 const manifestPath=join(process.env.MONSQLIZE_TEST_PG_ARTIFACTS,'whitespace-'+format+'.json');
 await api.installLocalPostgreSQL({endpoint:endpoint(url.username),schema,businessRole:role,approvedDataDirectory:process.env.MONSQLIZE_TEST_PG_DATA,approvedExecutable:process.env.MONSQLIZE_TEST_PG_EXECUTABLE,manifestPath,grantInstalledAuthorization:true,connectTimeoutMS:30000});
 const create=(alias='app',source={endpoint:endpoint(role)},extra={},writePathPolicy)=>{const root=new Root({type:'postgresql',...(alias===null?{}:{database:alias}),maxTimeMS:30000,writePathPolicy,config:{schema,source,connectTimeoutMS:30000,execution:{maxRows:2},...extra}});roots.push(root);return root;};
 const approve=(root,databases=['app'])=>api.bootstrapLocalInstallations(root,{installations:[{type:'postgresql',manifestPath,scopes:databases.map(database=>({pool:null,database}))}],timeoutMS:30000});
 const ordinary=create(),strong=create();await ordinary.connect();await ordinary.collection('items').insertOne({_id:'first',value:1});
 await approve(strong);await strong.connect();await strong.collection('items').insertOne({_id:'second',value:2});
 assert.equal((await strong.collection('items').findOne({_id:'second'})).value,2);
 const actual=(await databaseAdmin.query('SELECT current_database() AS database,(SELECT nspname FROM pg_catalog.pg_namespace WHERE nspname=$1) AS schema, (SELECT rolname FROM pg_catalog.pg_roles WHERE rolname=$2) AS role',[schema,role])).rows[0];assert.deepEqual(actual,{database,schema,role});
 assert.equal((await databaseAdmin.query('SELECT count(*)::text AS n FROM '+q(schema)+'.items')).rows[0].n,'2');
 const sessions=async()=> (await databaseAdmin.query("SELECT pid,usename,state FROM pg_catalog.pg_stat_activity WHERE datname=$1 AND pid<>pg_catalog.pg_backend_pid() AND backend_type='client backend'",[database])).rows;
 const opened=await sessions();
 assert.equal(opened.length,3);assert.ok(opened.every(session=>session.usename===role),'Independent server observation must prove the actual SDK login role');
 const oldDb=strong.db(),oldItems=oldDb.collection('raw_isolation_items'),raw=oldDb.raw();
 assert.equal(Object.getPrototypeOf(raw),pg.Client.prototype);
 assert.strictEqual(oldItems.raw(),raw);
 assert.equal(opened.find(session=>session.pid===raw.processID)?.state,'idle');
 assert.deepEqual((await raw.query('SELECT current_database() AS database, session_user AS role, current_schema() AS schema, pg_catalog.has_schema_privilege($1,\'CREATE\') AS writable',[schema])).rows[0],{database,role,schema,writable:true});
 await raw.query('CREATE TABLE raw_permission_probe (value pg_catalog.int4)');
 await raw.query('INSERT INTO raw_permission_probe VALUES ($1)',[71]);
 assert.equal((await databaseAdmin.query('SELECT value FROM '+q(schema)+'.raw_permission_probe')).rows[0].value,71);
 refusedRaw(()=>ordinary.db().raw());
 await strong.withTransaction(async tx=>{
  await oldItems.insertOne({_id:'isolated-raw-close'},{session:tx.session});
  const active=(await sessions()).filter(session=>session.state==='idle in transaction');
  assert.equal(active.length,1);assert.notEqual(active[0].pid,raw.processID);
  assert.strictEqual(oldDb.raw(),raw);
  await raw.end();
  refusedRaw(()=>oldDb.raw());refusedRaw(()=>oldItems.raw());
  assert.equal((await oldItems.findOne({_id:'isolated-raw-close'},{session:tx.session}))._id,'isolated-raw-close');
 });
 assert.equal((await oldItems.findOne({_id:'isolated-raw-close'}))._id,'isolated-raw-close');
 await strong.close();
 refusedRaw(()=>oldDb.raw());refusedRaw(()=>oldItems.raw());
 await strong.connect();
 const nextRaw=strong.db().raw();assert.notStrictEqual(nextRaw,raw);assert.notEqual(nextRaw.processID,raw.processID);
 assert.equal((await nextRaw.query('SELECT pg_catalog.pg_backend_pid() AS pid')).rows[0].pid,nextRaw.processID);
 refusedRaw(()=>oldDb.raw());
 const ending=nextRaw.end();
 await strong.close();
 assert.equal((await sessions()).some(session=>session.pid===nextRaw.processID),false);
 await ending;

 const registered=create('app',undefined,{databases:{registered:{schema,source:{endpoint:endpoint(role)}}}});
 await approve(registered,['app','registered']);await registered.connect();
 const primary=registered.db().raw(),named=registered.use('registered').collection('items').raw();
 assert.notStrictEqual(primary,named);assert.notEqual(primary.processID,named.processID);
 assert.equal((await named.query('SELECT current_database() AS database')).rows[0].database,database);
 await registered.close();
 assert.ok((await sessions()).every(session=>session.pid!==primary.processID&&session.pid!==named.processID));

 const restricted=create('app',undefined,{databases:{'archive:daily':{schema,source:{endpoint:endpoint(role)}}}},{namespaces:{'archive:daily.items':{raw:'block'}}});
 await approve(restricted,['app','archive:daily']);await restricted.connect();
 for(const getRaw of [()=>restricted.db().raw(),()=>restricted.collection('other').raw(),()=>restricted.use('archive:daily').collection('items').raw()]){
  assert.throws(getRaw,error=>error.code==='INVALID_OPERATION'&&error.details[0].reason==='WRITE_PATH_POLICY');
 }
 await restricted.close();

 for(const [extra,reason] of [[{readonly:true},'READ_ONLY_SOURCE'],[{maxConnections:1},'RAW_SCOPE_UNAVAILABLE']]){
  const before=await sessions(),limited=create('app',undefined,extra);
  await approve(limited);await limited.connect();
  assert.equal((await sessions()).length,before.length+1);
  refusedRaw(()=>limited.db().raw(),reason);refusedRaw(()=>limited.collection('items').raw(),reason);
  assert.equal((await limited.collection('items').findOne({_id:'second'})).value,2);
  await limited.close();
 }
 await ordinary.close();
 const capacityLimited=create();
 await admin.query('ALTER ROLE '+q(role)+' CONNECTION LIMIT 1');
 try {
  await approve(capacityLimited);await capacityLimited.connect();
  assert.equal((await sessions()).length,1);
  refusedRaw(()=>capacityLimited.db().raw());
  assert.equal((await capacityLimited.collection('items').findOne({_id:'second'})).value,2);
 } finally {
  await capacityLimited.close();
  await admin.query('ALTER ROLE '+q(role)+' CONNECTION LIMIT -1');
 }
 await assert.rejects(async()=>{const invalid=create(' ');await invalid.connect();},{code:'INVALID_CONFIG'});
 const implicit=create(null);await implicit.connect();assert.equal(implicit.db().name,database);assert.equal(implicit.collection('implicit_items').getNamespace().db,database);
 await implicit.collection('implicit_items').insertOne({_id:'inferred',value:3});assert.equal((await implicit.db(database).collection('implicit_items').findOne({_id:'inferred'})).value,3);
 assert.throws(()=>implicit.db(database+' '),{code:'INVALID_ARGUMENT'});
 const mapped=create(null,undefined,{mappings:{[JSON.stringify([database,'mapped'])]:{mode:'document',table:'implicit_items'}}});await mapped.connect();assert.equal((await mapped.collection('mapped').findOne({_id:'inferred'})).value,3);
 const native=new pg.Client({...endpoint(role),ssl:false});clients.push(native);native.on('error',()=>{});await native.connect();let ended=0;native.on('end',()=>ended++);
 const borrowed=create(null,{connection:native});await borrowed.connect();assert.equal((await borrowed.collection('implicit_items').findOne({_id:'inferred'})).value,3);
 refusedRaw(()=>borrowed.db().raw());
 assert.equal((await borrowed.db(database).collection('implicit_items').findOne({_id:'inferred'})).value,3);assert.throws(()=>borrowed.db(database+' '),{code:'INVALID_ARGUMENT'});
 for(const options of [undefined,{database}]){const tx=await borrowed.startSession(options);try{await tx.start();await borrowed.collection('implicit_items').insertOne({_id:'borrowed-uncommitted'},{session:tx.session});await tx.abort();}finally{await tx.end();}}
 await borrowed.close();assert.equal(ended,0);
 assert.deepEqual((await native.query('SELECT current_database() AS database,current_user AS role')).rows[0],{database,role});
 const nativeForMapping=async()=>{const value=new pg.Client({...endpoint(role),ssl:false});clients.push(value);value.on('error',()=>{});await value.connect();return value;};
 const mappedNative=await nativeForMapping(),borrowedMapped=create(null,{connection:mappedNative},{mappings:{[JSON.stringify([database,'mapped'])]:{mode:'document',table:'implicit_items'}}});
 await borrowedMapped.connect();assert.equal((await borrowedMapped.collection('mapped').findOne({_id:'inferred'})).value,3);
 const mismatchedNative=await nativeForMapping();let mismatchedEnded=0;mismatchedNative.on('end',()=>mismatchedEnded++);
 const mismatched=create(null,{connection:mismatchedNative,ownership:'owned'},{mappings:{[JSON.stringify([database+' ','mapped'])]:{mode:'document',table:'implicit_items'}}});
 await assert.rejects(mismatched.connect(),{code:'INVALID_DATABASE_NAME'});await mismatched.close();assert.equal(mismatchedEnded,0);assert.equal((await mismatchedNative.query('SELECT 71::int AS n')).rows[0].n,71);
 const approved=create(null);await api.bootstrapLocalInstallations(approved,{installations:[{type:'postgresql',manifestPath,scopes:[{pool:null,database}]}],timeoutMS:30000});await approved.connect();
 for(const options of [undefined,{database}]){const tx=await approved.startSession(options);try{await tx.start();await approved.collection('implicit_items').insertOne({_id:'uncommitted'},{session:tx.session});await tx.abort();}finally{await tx.end();}}
 assert.equal((await databaseAdmin.query('SELECT count(*)::text AS n FROM '+q(schema)+'.implicit_items')).rows[0].n,'1');
});
