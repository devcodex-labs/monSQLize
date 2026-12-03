'use strict';
const assert=require('node:assert/strict');
const {test,before,after}=require('node:test');
const {randomUUID}=require('node:crypto');
const {readFileSync}=require('node:fs');
const {resolve}=require('node:path');
const pg=require('pg');
assert.ok(process.env.MONSQLIZE_TEST_PG_URL,'An explicit PostgreSQL fixture is required');
assert.ok(process.env.MONSQLIZE_TEST_PG_NONCE,'An owned fixture nonce is required');
const admin=new pg.Client({connectionString:process.env.MONSQLIZE_TEST_PG_URL,ssl:false});
admin.on('error',()=>{});
const q=value=>'"'+value.replaceAll('"','""')+'"';
before(async()=>{
 await admin.connect();
 await admin.query("SET statement_timeout='5000ms'");
 assert.equal((await admin.query("SELECT current_setting('monsqlize.b02_nonce') n")).rows[0].n,process.env.MONSQLIZE_TEST_PG_NONCE);
 const existing=await admin.query("SELECT oid FROM pg_catalog.pg_namespace WHERE nspname='monsqlize_guard'");
 if(!existing.rowCount)await admin.query(readFileSync(resolve(__dirname,'../../../packages/postgresql-guard/install.sql'),'utf8'));
 else await admin.query(readFileSync(resolve(__dirname,'../../../packages/postgresql-guard/upgrade-0.1.0-metadata-2.sql'),'utf8'));
});
after(async()=>admin.end());
async function fixture(t,{preload=true,grant=true}={}){
 const suffix=randomUUID().replaceAll('-','').slice(0,18),schema='guard_'+suffix,role='guard_user_'+suffix;
 let connected=false,createdRole=false,createdSchema=false;
 const url=new URL(process.env.MONSQLIZE_TEST_PG_URL);url.username=role;url.password='';
 const client=new pg.Client({connectionString:url.href,ssl:false});client.on('error',()=>{});
 t.after(async()=>{
  const failures=[];
  if(connected)for(const action of [()=>client.query('ROLLBACK'),()=>client.end()])try{await action();}catch(error){failures.push(error);}
  const statements=[...(createdSchema?['DROP SCHEMA '+q(schema)+' CASCADE']:[]),...(createdRole?['DROP OWNED BY '+q(role),'DROP ROLE '+q(role)]:[])];
  for(const statement of statements)try{await admin.query(statement);}catch(error){failures.push(error);}
  if(failures.length)throw new AggregateError(failures,'Native guard fixture cleanup failed');
 });
 await admin.query('CREATE ROLE '+q(role)+' LOGIN');
 createdRole=true;
 await admin.query('CREATE SCHEMA '+q(schema));
 createdSchema=true;
 await admin.query('GRANT USAGE,CREATE ON SCHEMA '+q(schema)+' TO '+q(role));
 await admin.query('GRANT USAGE ON SCHEMA monsqlize_guard TO '+q(role));
 if(grant)await admin.query('GRANT EXECUTE ON FUNCTION monsqlize_guard.authorize() TO '+q(role));
 if(preload)await admin.query('ALTER ROLE '+q(role)+" SET session_preload_libraries='monsqlize_guard'");
 await client.connect();connected=true;
 const oid=(await admin.query('SELECT oid::text FROM pg_catalog.pg_namespace WHERE nspname=$1',[schema])).rows[0].oid;
 const request=(opcode,extra={})=>({protocol:'monsqlize-pg-guard/1',opcode,nonce:randomUUID(),schema,schemaOid:oid,access:'read',table:null,key:null,maxRows:'100000',maxBytes:'67108864',build:process.env.MONSQLIZE_TEST_PG_GUARD_BUILD??'metadata-5',...extra});
 const rpc=async(opcode,extra={})=>{
  const input=request(opcode,extra);
  const row=(await client.query("WITH request AS MATERIALIZED (SELECT pg_catalog.set_config('monsqlize_guard.request',$1,true) AS value) SELECT pg_catalog.current_setting('monsqlize_guard.reply') AS reply FROM request WHERE request.value IS NOT NULL",[JSON.stringify(input)])).rows[0];
  const output=JSON.parse(row.reply);assert.equal(output.nonce,input.nonce);assert.equal(output.opcode,opcode);assert.equal(output.scope.schemaOid,oid);return output;
 };
 return{schema,role,client,rpc,request,oid};
}
test('native guard reports authentic backend and preserves an unassigned read-only XID',async t=>{
 const f=await fixture(t);await f.client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
 assert.equal((await f.client.query('SELECT pg_catalog.pg_current_xact_id_if_assigned() AS xid')).rows[0].xid,null);
 const status=await f.rpc('status');assert.equal(status.module.version,process.env.MONSQLIZE_TEST_PG_GUARD_BUILD==='metadata-4'?'0.1.0-pg180007':'0.1.1-pg180007');assert.equal(status.scope.backendPid,f.client.processID);
 assert.equal((await f.client.query('SELECT pg_catalog.pg_current_xact_id_if_assigned() AS xid')).rows[0].xid,null);
 assert.ok((await f.client.query('SELECT * FROM pg_catalog.pg_get_loaded_modules()')).rows.some(row=>row.module_name==='monsqlize_guard'&&row.version===status.module.version));
});
test('native guard requires the selected role EXECUTE grant',async t=>{
 const f=await fixture(t,{grant:false});await f.client.query('BEGIN');
 await assert.rejects(f.rpc('status'),error=>error.code==='42501'&&error.message==='PG_METADATA_GUARD_PERMISSION_UNAVAILABLE');
 await f.client.query('ROLLBACK');await admin.query('GRANT EXECUTE ON FUNCTION monsqlize_guard.authorize() TO '+q(f.role));
 await f.client.query('BEGIN');assert.equal((await f.rpc('status')).module.postgresVersion,180007);
});
test('native guard current metadata retains the business RR snapshot and lock until settlement',async t=>{
 const f=await fixture(t),table=q(f.schema)+'.target';
 const anchor=q(f.schema)+'.anchor';
 await admin.query('CREATE TABLE '+table+'(value int)');await admin.query('CREATE TABLE '+anchor+'(value int)');await admin.query('INSERT INTO '+anchor+' VALUES(1)');await admin.query('GRANT SELECT ON '+table+','+anchor+' TO '+q(f.role));
 await f.client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
 assert.equal((await f.client.query('SELECT value FROM '+anchor)).rows[0].value,1);
 await admin.query('UPDATE '+anchor+' SET value=2');
 await admin.query('ALTER TABLE '+table+' ENABLE ROW LEVEL SECURITY');
 const row=(await f.rpc('relation_metadata',{table:'target'})).rows[0];assert.equal(row[3],'true');
 const details=JSON.parse(row[8]);assert.equal(details.base[0][3],'t');
 assert.equal((await f.client.query('SELECT value FROM '+anchor)).rows[0].value,1);
 await admin.query("SET lock_timeout='70ms'");
 await assert.rejects(admin.query('ALTER TABLE '+table+' DISABLE ROW LEVEL SECURITY'),{code:'55P03'});
 await admin.query("SET lock_timeout='0'");
 await f.client.query('ROLLBACK');await admin.query('ALTER TABLE '+table+' DISABLE ROW LEVEL SECURITY');
 assert.equal((await admin.query('SELECT value FROM '+anchor)).rows[0].value,2);
});
test('native ordinary defaults account parser allocations and leave oversized values unqualified',async t=>{
 const f=await fixture(t),table=q(f.schema)+'.literals';
 const fields=Array.from({length:8},(_,index)=>'v'+index+' int NOT NULL DEFAULT 5').join(',');
 await f.client.query(`CREATE TABLE ${table} (id int PRIMARY KEY,${fields}, oversized text DEFAULT '${'x'.repeat(16000)}')`);
 await f.client.query('BEGIN');
 try{
  const qualified=await f.rpc('table-metadata',{table:'literals'});
  const details=JSON.parse(qualified.rows[0][8]);
  if(qualified.module.build==='metadata-4'){assert.equal(details.defaults,undefined);return;}
  assert.equal(details.defaults.filter(row=>row[2]==='t').length,8);
  const large=details.defaults.find(row=>row[0]==='10');
  assert.equal(large[2],'f');assert.equal(large[4],null);
  await f.client.query('SAVEPOINT operation');
  await assert.rejects(f.rpc('table-metadata',{table:'literals',maxBytes:'32000'}),{code:'54000'});
  await f.client.query('ROLLBACK TO SAVEPOINT operation');
  await f.client.query('INSERT INTO '+table+'(id) VALUES(1)');
  assert.equal((await f.client.query('SELECT v0,length(oversized) AS bytes FROM '+table)).rows[0].bytes,16000);
 }finally{await f.client.query('ROLLBACK');}
});
test('native catalog reads certify current storage before application planning and preserve exact values',async t=>{
 const f=await fixture(t),table=q(f.schema)+'."__msq_catalog"';
 await admin.query('CREATE TABLE '+table+'(object_generation uuid PRIMARY KEY,physical_name text COLLATE "C" NOT NULL UNIQUE,object_oid oid NOT NULL UNIQUE,aliases bytea NOT NULL,next_row bigint NOT NULL,codec_version int NOT NULL)');
 const generation=randomUUID();await admin.query('INSERT INTO '+table+' VALUES($1,\'items\',123,$2,9007199254740993,1)',[generation,Buffer.from([0,255,128,1])]);
 await admin.query('GRANT SELECT ON '+table+' TO '+q(f.role));
 await admin.query('REVOKE CREATE ON SCHEMA '+q(f.schema)+' FROM '+q(f.role));
 assert.equal((await f.client.query('SELECT pg_catalog.has_schema_privilege($1,\'CREATE\') AS allowed',[f.schema])).rows[0].allowed,false);
 await f.client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
 assert.equal((await f.client.query('SELECT pg_catalog.pg_current_xact_id_if_assigned() AS xid')).rows[0].xid,null);
 const row=(await f.rpc('registry-find',{key:'items'})).rows[0];assert.deepEqual(row,[generation,'123','\\x00ff8001','9007199254740993','1']);
 assert.equal((await f.client.query('SELECT pg_catalog.pg_current_xact_id_if_assigned() AS xid')).rows[0].xid,null);
 const absent=await f.rpc('registry-find',{key:'missing'});assert.equal(absent.columns.length,5);assert.deepEqual(absent.rows,[]);
 await f.client.query('ROLLBACK');
 await admin.query('CREATE INDEX extra_safe ON '+table+'(codec_version)');
 await f.client.query('BEGIN READ ONLY');assert.equal((await f.rpc('registry-find',{key:'items'})).rows.length,1);
});
test('native guard budget errors restore savepoint resources without abandoning earlier business writes',async t=>{
 const f=await fixture(t),table=q(f.schema)+'.items',target=q(f.schema)+'.target';await f.client.query('CREATE TABLE '+table+'(value int)');await f.client.query('CREATE TABLE '+target+'(value int)');
 await f.client.query('BEGIN');await f.client.query('INSERT INTO '+table+' VALUES(7)');await f.client.query('SAVEPOINT operation');
 await assert.rejects(f.rpc('relation_metadata',{table:'target',maxRows:'1'}),{code:'54000'});
 await f.client.query('ROLLBACK TO SAVEPOINT operation');
 await admin.query("SET lock_timeout='70ms'");
 try{await admin.query('ALTER TABLE '+target+' ADD COLUMN recovered int');await admin.query('ALTER SCHEMA '+q(f.schema)+' RENAME TO '+q(f.schema+'_renamed'));await admin.query('ALTER SCHEMA '+q(f.schema+'_renamed')+' RENAME TO '+q(f.schema));}
 finally{await admin.query("SET lock_timeout='0'");}
 assert.equal(JSON.parse((await f.rpc('relation_metadata',{table:'target'})).rows[0][8]).attributes.length,2);
 await f.client.query('COMMIT');assert.equal((await admin.query('SELECT value FROM '+table)).rows[0].value,7);
});
test('native authorization observes REVOKE after an established RR snapshot and recovers on regrant',async t=>{
 const f=await fixture(t);await f.client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');assert.equal((await f.rpc('status')).module.postgresVersion,180007);
 await admin.query('REVOKE EXECUTE ON FUNCTION monsqlize_guard.authorize() FROM '+q(f.role));
 await f.client.query('SAVEPOINT operation');await assert.rejects(f.rpc('status'),error=>error.code==='42501'&&error.message==='PG_METADATA_GUARD_PERMISSION_UNAVAILABLE');
 await f.client.query('ROLLBACK TO SAVEPOINT operation');await admin.query('GRANT EXECUTE ON FUNCTION monsqlize_guard.authorize() TO '+q(f.role));
 assert.equal((await f.rpc('status')).module.postgresVersion,180007);
});
test('a replaced SQL marker is independently callable but is never invoked by native authorization',async t=>{
 const f=await fixture(t),sequence=q(f.schema)+'.counter';await admin.query('CREATE SEQUENCE '+sequence);await admin.query('GRANT USAGE ON SEQUENCE '+sequence+' TO '+q(f.role));
 await f.client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');await f.rpc('status');
 try{
  await admin.query('CREATE OR REPLACE FUNCTION monsqlize_guard.authorize() RETURNS bool LANGUAGE plpgsql VOLATILE PARALLEL UNSAFE AS $$ BEGIN PERFORM pg_catalog.nextval(\''+f.schema+'.counter\'::regclass); RETURN true; END $$');
  await admin.query('SET ROLE '+q(f.role));await admin.query('BEGIN');
  try{await admin.query('SELECT monsqlize_guard.authorize()');}finally{await admin.query('ROLLBACK');await admin.query('RESET ROLE');}
  assert.equal((await admin.query('SELECT is_called FROM '+sequence)).rows[0].is_called,true);await admin.query('ALTER SEQUENCE '+sequence+' RESTART WITH 1');
  await assert.rejects(f.rpc('status'),error=>error.code==='42501'&&error.message==='PG_METADATA_GUARD_PERMISSION_UNAVAILABLE');
  assert.equal((await admin.query('SELECT is_called FROM '+sequence)).rows[0].is_called,false);
 }finally{await admin.query("CREATE OR REPLACE FUNCTION monsqlize_guard.authorize() RETURNS bool AS '$libdir/monsqlize_guard','msq_guard_authorize' LANGUAGE C VOLATILE PARALLEL UNSAFE");}
});
for(const mutation of ['expression-index','partial-index','oversized-check'])test('native catalog protection rejects '+mutation+' before application planning',async t=>{
 const f=await fixture(t),table=q(f.schema)+'."__msq_catalog"',sequence=q(f.schema)+'.counter';
 await admin.query('CREATE TABLE '+table+'(object_generation uuid PRIMARY KEY,physical_name text COLLATE "C" NOT NULL UNIQUE,object_oid oid NOT NULL UNIQUE,aliases bytea NOT NULL,next_row bigint NOT NULL,codec_version int NOT NULL)');
 await admin.query('INSERT INTO '+table+' VALUES($1,\'items\',123,$2,0,1)',[randomUUID(),Buffer.from([1,2])]);await admin.query('GRANT SELECT ON '+table+' TO '+q(f.role));
 await admin.query('CREATE SEQUENCE '+sequence);await admin.query('GRANT USAGE ON SEQUENCE '+sequence+' TO '+q(f.role));
 await admin.query('CREATE FUNCTION '+q(f.schema)+'.audit(bytea) RETURNS bigint LANGUAGE plpgsql IMMUTABLE AS $$ BEGIN RETURN pg_catalog.nextval(\''+f.schema+'.counter\'::regclass); END $$');
 await f.client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
 const catalogOid=(await admin.query('SELECT $1::regclass::oid::text AS oid',[table])).rows[0].oid;
 const indexCount=async()=>Number((await f.client.query('SELECT count(*) n FROM pg_catalog.pg_index WHERE indrelid=$1::oid',[catalogOid])).rows[0].n);
 const previous=await indexCount();
 if(mutation==='expression-index')await admin.query('CREATE INDEX unsafe ON '+table+'(('+q(f.schema)+'.audit(aliases)))');
 else if(mutation==='partial-index')await admin.query('CREATE INDEX unsafe ON '+table+'(codec_version) WHERE '+q(f.schema)+'.audit(aliases)>0');
 else await admin.query('ALTER TABLE '+table+' ADD CONSTRAINT oversized CHECK(codec_version>0 AND '+"'"+'x'.repeat(20000)+"'<>''"+')');
 await admin.query('ALTER SEQUENCE '+sequence+' RESTART WITH 1');
 if(mutation!=='oversized-check'){
  await admin.query('BEGIN');try{await admin.query('INSERT INTO '+table+' VALUES($1,\'positive\',124,$2,0,1)',[randomUUID(),Buffer.from([3,4])]);}finally{await admin.query('ROLLBACK');}
  assert.equal((await admin.query('SELECT is_called FROM '+sequence)).rows[0].is_called,true);await admin.query('ALTER SEQUENCE '+sequence+' RESTART WITH 1');
 }
 assert.equal(await indexCount(),previous,'The ordinary RR catalog query retains its old snapshot');
 if(mutation==='oversized-check')assert.ok((await f.rpc('relation_metadata',{table:'__msq_catalog'})).rows[0][6].includes('UNQUALIFIED CONSTRAINT'));
 await assert.rejects(f.rpc('registry-find',{key:'items'}),{code:'MSQ01'});
 assert.equal((await admin.query('SELECT is_called FROM '+sequence)).rows[0].is_called,false);
});
test('native guard refuses an old prepared frame and recovers after its operation savepoint',async t=>{
 const f=await fixture(t);await f.client.query('BEGIN');await f.client.query('SAVEPOINT operation');
 await f.client.query("SELECT pg_catalog.set_config('monsqlize_guard.request',$1,true)",[JSON.stringify(f.request('status'))]);
 await assert.rejects(f.client.query("SELECT pg_catalog.current_setting('monsqlize_guard.reply')"),{code:'55000'});
 await f.client.query('ROLLBACK TO SAVEPOINT operation');assert.equal((await f.rpc('status')).module.postgresVersion,180007);
});
test('native authorization follows the effective role and recovers after SET LOCAL ROLE rollback',async t=>{
 const f=await fixture(t),other='other_'+randomUUID().replaceAll('-','').slice(0,18);let created=false;
 t.after(async()=>{if(created){await admin.query('DROP OWNED BY '+q(other));await admin.query('DROP ROLE '+q(other));}});
 await admin.query('CREATE ROLE '+q(other));created=true;await admin.query('GRANT '+q(other)+' TO '+q(f.role));
 await f.client.query('BEGIN');await f.rpc('status');await f.client.query('SAVEPOINT operation');await f.client.query('SET LOCAL ROLE '+q(other));
 await assert.rejects(f.rpc('status'),error=>error.code==='42501'&&error.message==='PG_METADATA_GUARD_PERMISSION_UNAVAILABLE');
 await f.client.query('ROLLBACK TO SAVEPOINT operation');assert.equal((await f.rpc('status')).module.postgresVersion,180007);
});
test('native namespace USAGE is checked before entering a conflicting schema lock queue',async t=>{
 const f=await fixture(t);await admin.query('REVOKE USAGE ON SCHEMA '+q(f.schema)+' FROM '+q(f.role));
 await f.client.query("SET lock_timeout='70ms'");await f.client.query('BEGIN');
 await admin.query('BEGIN');
 try{
  await admin.query('ALTER SCHEMA '+q(f.schema)+' RENAME TO '+q(f.schema+'_blocked'));
  await assert.rejects(f.rpc('status'),{code:'42501'});
 }finally{await admin.query('ROLLBACK');}
});
test('native catalog certification rejects a changed physical-name collation',async t=>{
 const f=await fixture(t),table=q(f.schema)+'."__msq_catalog"';
 await admin.query('CREATE TABLE '+table+'(object_generation uuid PRIMARY KEY,physical_name text COLLATE "C" NOT NULL UNIQUE,object_oid oid NOT NULL UNIQUE,aliases bytea NOT NULL,next_row bigint NOT NULL,codec_version int NOT NULL)');
 await admin.query('INSERT INTO '+table+' VALUES($1,\'items\',123,$2,0,1)',[randomUUID(),Buffer.from([1])]);await admin.query('GRANT SELECT ON '+table+' TO '+q(f.role));
 await f.client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');await f.client.query('SELECT 1');
 await admin.query('ALTER TABLE '+table+' ALTER COLUMN physical_name TYPE text COLLATE "default"');
 await assert.rejects(f.rpc('registry-find',{key:'items'}),{code:'MSQ01'});
});
test('native control read refreshes after a real lock wait and retains a DML and index fence',async t=>{
 const f=await fixture(t),table=q(f.schema)+'."__msq_scope_source"',first=randomUUID(),second=randomUUID();
 await admin.query('CREATE TABLE '+table+'(format int PRIMARY KEY CHECK(format=1),database_oid oid NOT NULL,schema_oid oid NOT NULL,source_generation uuid NOT NULL)');
 await admin.query('INSERT INTO '+table+' VALUES(1,(SELECT oid FROM pg_catalog.pg_database WHERE datname=current_database()),$1,$2)',[f.oid,first]);
 await admin.query('GRANT SELECT ON '+table+' TO '+q(f.role));await admin.query('REVOKE CREATE ON SCHEMA '+q(f.schema)+' FROM '+q(f.role));
 await f.client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
 assert.equal((await f.client.query('SELECT source_generation FROM '+table)).rows[0].source_generation,first);
 await admin.query('BEGIN');let locked=true,pending;
 try{
  await admin.query('UPDATE '+table+' SET source_generation=$1',[second]);
  pending=f.rpc('scope-source-read').then(value=>({value}),error=>({error}));
  let waiting=false;
  for(let attempt=0;attempt<100;attempt++){
   waiting=(await admin.query("SELECT EXISTS(SELECT 1 FROM pg_catalog.pg_locks l JOIN pg_catalog.pg_stat_activity a ON a.pid=l.pid WHERE l.pid=$1 AND l.relation=$2::regclass AND NOT l.granted AND a.query LIKE '%monsqlize_guard.reply%') AS waiting",[f.client.processID,table])).rows[0].waiting;
   if(waiting)break;await new Promise(resolve=>setTimeout(resolve,20));
  }
  assert.equal(waiting,true);await admin.query('COMMIT');locked=false;
  const result=await pending;assert.equal(result.error,undefined);assert.equal(result.value.rows[0][3],second);
  assert.equal((await f.client.query('SELECT source_generation FROM '+table)).rows[0].source_generation,first);
  await admin.query("SET lock_timeout='70ms'");
  await assert.rejects(admin.query('UPDATE '+table+' SET source_generation=$1',[first]),{code:'55P03'});
  await assert.rejects(admin.query('CREATE INDEX blocked_plain ON '+table+'(format)'),{code:'55P03'});
  await assert.rejects(admin.query('CREATE INDEX CONCURRENTLY blocked_concurrent ON '+table+'(format)'),{code:'55P03'});
  await admin.query("SET lock_timeout='0'");await f.client.query('ROLLBACK');
  await admin.query('UPDATE '+table+' SET source_generation=$1',[first]);
 }finally{if(locked)await admin.query('ROLLBACK');if(pending)await pending;await admin.query("SET lock_timeout='0'");}
});
test('native DDL admission refuses an enabled callback before its irreversible side effect',async t=>{
 const f=await fixture(t),sequence=q(f.schema)+'.counter',event='guard_event_'+randomUUID().replaceAll('-','').slice(0,18);
 await admin.query('CREATE SEQUENCE '+sequence);
 await admin.query('GRANT USAGE ON SEQUENCE '+sequence+' TO '+q(f.role));
 await admin.query('CREATE FUNCTION '+q(f.schema)+'.audit_ddl() RETURNS event_trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_catalog.nextval(\''+f.schema+'.counter\'::regclass); END $$');
 await admin.query('CREATE EVENT TRIGGER '+q(event)+' ON ddl_command_start EXECUTE FUNCTION '+q(f.schema)+'.audit_ddl()');
 try{
  await admin.query('SET ROLE '+q(f.role));await admin.query('BEGIN');try{await admin.query('CREATE TABLE '+q(f.schema)+'.positive(value int)');}finally{await admin.query('ROLLBACK');await admin.query('RESET ROLE');}
  assert.equal((await admin.query('SELECT is_called FROM '+sequence)).rows[0].is_called,true);
  await admin.query('ALTER SEQUENCE '+sequence+' RESTART WITH 1');
  await f.client.query('BEGIN');await assert.rejects(f.rpc('ddl_guard',{access:'write'}),{code:'MSQ02'});
  assert.equal((await admin.query('SELECT is_called FROM '+sequence)).rows[0].is_called,false);
 }finally{await f.client.query('ROLLBACK');await admin.query('DROP EVENT TRIGGER '+q(event));}
});
for(const permission of ['neither','ordinary','installed','both'])test('installed attestation independently authorizes '+permission+' marker grants',async t=>{
 const ordinary=permission==='ordinary'||permission==='both',installed=permission==='installed'||permission==='both';
 const f=await fixture(t,{grant:ordinary});
 if(installed)await admin.query('GRANT EXECUTE ON FUNCTION monsqlize_guard.authorize_installed() TO '+q(f.role));
 const expected=(await admin.query("SELECT system_identifier::text,pg_catalog.current_setting('data_directory') AS data_directory FROM pg_catalog.pg_control_system()")).rows[0];
 await f.client.query('BEGIN READ ONLY');
 if(ordinary)assert.equal((await f.rpc('status')).module.postgresVersion,180007);
 else{await assert.rejects(f.rpc('status'),{code:'42501'});await f.client.query('ROLLBACK');await f.client.query('BEGIN READ ONLY');}
 if(installed)assert.deepEqual((await f.rpc('installed-attestation')).rows,[[expected.system_identifier,expected.data_directory]]);
 else await assert.rejects(f.rpc('installed-attestation'),error=>error.code==='42501'&&error.message==='PG_METADATA_GUARD_PERMISSION_UNAVAILABLE');
});

test('native function metadata preserves the exact permitted setting and rejects a large alternate array without unbounded output',async t=>{
 const f=await fixture(t),probe=q(f.schema)+'.__msq_source_probe';
 await admin.query('CREATE FUNCTION '+probe+'() RETURNS TABLE(system_identifier text,data_directory text) LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$ SELECT \'id\'::text,\'dir\'::text $$');
 await f.client.query('BEGIN');assert.equal((await f.rpc('function-meta')).rows[0][4],'{search_path=pg_catalog}');await f.client.query('ROLLBACK');
 await admin.query('ALTER FUNCTION '+probe+'() SET msq_test.large TO '+"'"+'x'.repeat(100000)+"'");
 await f.client.query('BEGIN');const observed=await f.rpc('function-meta',{maxBytes:'8192'});assert.equal(observed.rows[0][4],'NON_NULL_SETTINGS');assert.ok(Number(observed.usage.bytes)<=8192);
});
test('native missing-object and wire allocations remain charged under a tiny byte allowance and recover after rollback',async t=>{
 const f=await fixture(t);await f.client.query('BEGIN');const output=await f.rpc('relation_metadata',{table:'absent'});
 assert.deepEqual(output.rows,[]);assert.equal(output.columns.length,9);assert.ok(Number(output.usage.bytes)>=Buffer.byteLength(JSON.stringify(output)));
 await f.client.query('ROLLBACK');await f.client.query('BEGIN');await assert.rejects(f.rpc('relation_metadata',{table:'absent',maxBytes:'128'}),{code:'54000'});
 await f.client.query('ROLLBACK');await f.client.query('BEGIN');assert.deepEqual((await f.rpc('relation_metadata',{table:'absent'})).rows,[]);
});
