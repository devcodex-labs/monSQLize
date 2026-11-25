'use strict';
const assert=require('node:assert/strict');
const {test}=require('node:test');
const {randomUUID}=require('node:crypto');
const {resolve}=require('node:path');
const {pathToFileURL}=require('node:url');
const pg=require('pg');
assert.ok(process.env.MONSQLIZE_TEST_PG_URL,'A dedicated PostgreSQL fixture URL is required');
assert.ok(process.env.MONSQLIZE_TEST_PG_NONCE,'The fixture nonce is required');
const url=new URL(process.env.MONSQLIZE_TEST_PG_URL),q=value=>'"'+value.replaceAll('"','""')+'"';

for(const format of ['cjs','esm'])for(const isolation of ['read-committed','repeatable-read'])for(const mutation of ['trigger','row-policy','expression-index']){
 test(format+' '+isolation+' rejects newly installed '+mutation+' before application side effects',async t=>{
  const token=randomUUID().replaceAll('-',''),schema='current_'+token.slice(0,20),role='current_user_'+token.slice(0,20);
  const oracle=new pg.Client({connectionString:url.href,ssl:false});oracle.on('error',()=>{});
  let connected=false,created=false,root,session;
  t.after(async()=>{
   const failures=[];
   if(session){try{await session.abort();}catch(error){failures.push(error);}try{await session.end();}catch(error){failures.push(error);}}
   if(root)try{await root.close();}catch(error){failures.push(error);}
   if(connected&&created)for(const text of ['RESET ROLE','ROLLBACK','DROP SCHEMA IF EXISTS '+q(schema)+' CASCADE','DROP OWNED BY '+q(role),'DROP ROLE IF EXISTS '+q(role)])try{await oracle.query(text);}catch(error){failures.push(error);}
   try{await oracle.end();}catch(error){failures.push(error);}
   if(failures.length)throw new AggregateError(failures,'Metadata currentness fixture cleanup failed');
  });
  await oracle.connect();connected=true;
  assert.equal((await oracle.query("SELECT current_setting('monsqlize.b02_nonce') n")).rows[0].n,process.env.MONSQLIZE_TEST_PG_NONCE);
  await oracle.query('CREATE ROLE '+q(role)+' LOGIN');created=true;
  await require('./fixture-guard.cjs').prepareGuardRole(oracle,role);
  assert.deepEqual((await oracle.query('SELECT rolsuper,rolbypassrls FROM pg_catalog.pg_roles WHERE rolname=$1',[role])).rows,[{rolsuper:false,rolbypassrls:false}]);
  await oracle.query('CREATE SCHEMA '+q(schema));await oracle.query('GRANT USAGE,CREATE ON SCHEMA '+q(schema)+' TO '+q(role));
  const Runtime=format==='cjs'?require('../../../dist/cjs/index.cjs'):(await import(pathToFileURL(resolve(__dirname,'../../../dist/esm/index.mjs')).href)).default;
  root=new Runtime({type:'postgresql',database:'shop',maxTimeMS:5000,config:{schema,connectTimeoutMS:10000,source:{endpoint:{host:url.hostname,port:Number(url.port),database:url.pathname.slice(1),user:role,tls:{mode:'disable'}}}}});
  const access=await root.connect(),anchor=access.collection('anchor'),target=access.collection('target');
  await anchor.insertOne({_id:'anchor',value:0});await target.insertOne({_id:'existing',value:0});
  session=await root.startSession({isolationLevel:isolation,timeout:15000});await session.start();
  assert.equal((await anchor.findOne({_id:'anchor'},{session:session.session})).value,0);
  const table=q(schema)+'."target"',sequence=q(schema)+'."audit_seq"';
  await oracle.query('CREATE SEQUENCE '+sequence);await oracle.query('GRANT USAGE ON SEQUENCE '+sequence+' TO '+q(role));
  if(mutation==='trigger'){
   await oracle.query('CREATE FUNCTION '+q(schema)+'."audit"() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_catalog.nextval(\''+schema+'.audit_seq\'::pg_catalog.regclass); RETURN NEW; END $$');
   await oracle.query('CREATE TRIGGER audit BEFORE INSERT ON '+table+' FOR EACH ROW EXECUTE FUNCTION '+q(schema)+'."audit"()');
   await oracle.query('BEGIN');
   try{await assert.rejects(oracle.query('INSERT INTO '+table+' SELECT * FROM '+table+' LIMIT 1'),{code:'23505'});}
   finally{await oracle.query('ROLLBACK');}
  }else if(mutation==='row-policy'){
   await oracle.query('ALTER TABLE '+table+' ENABLE ROW LEVEL SECURITY');await oracle.query('ALTER TABLE '+table+' FORCE ROW LEVEL SECURITY');
   await oracle.query('CREATE POLICY audit ON '+table+' USING (pg_catalog.nextval(\''+schema+'.audit_seq\'::pg_catalog.regclass)>0)');
   await oracle.query('SET ROLE '+q(role));await oracle.query('BEGIN');
   try{assert.equal((await oracle.query('SELECT count(*) n FROM '+table)).rows[0].n,'1');}
   finally{await oracle.query('ROLLBACK');await oracle.query('RESET ROLE');}
  }else{
   // A deliberately declared IMMUTABLE application index function can still
   // call nextval. Catalog inspection must not assume the declaration makes
   // an unknown expression safe or rely on rollback to erase the evidence.
   await oracle.query('CREATE FUNCTION '+q(schema)+'."audit"(pg_catalog.bytea) RETURNS pg_catalog.int8 LANGUAGE plpgsql IMMUTABLE AS $$ BEGIN RETURN pg_catalog.nextval(\''+schema+'.audit_seq\'::pg_catalog.regclass); END $$');
   await oracle.query('CREATE INDEX audit ON '+table+'(('+q(schema)+'."audit"(document_payload)))');
   await oracle.query('ALTER SEQUENCE '+sequence+' RESTART WITH 1');
   assert.equal((await oracle.query('SELECT is_called FROM '+sequence)).rows[0].is_called,false,'Index construction must not satisfy the rollback positive control');
   await oracle.query('BEGIN');
   try{await oracle.query('INSERT INTO '+table+' SELECT row_key+100,key_digest,canonical_key,document_payload,codec_version,schema_generation FROM '+table+' LIMIT 1');}
   finally{await oracle.query('ROLLBACK');}
  }
  assert.equal((await oracle.query('SELECT is_called FROM '+sequence)).rows[0].is_called,true,'The native side effect must survive rollback');
  await oracle.query('ALTER SEQUENCE '+sequence+' RESTART WITH 1');
  assert.equal((await oracle.query('SELECT is_called FROM '+sequence)).rows[0].is_called,false);
  let accepted=false,failure;
  try{if(mutation!=='row-policy')await target.insertOne({_id:'should-not-write',value:1},{session:session.session});else await target.findOne({_id:'existing'},{session:session.session});accepted=true;}
  catch(error){failure=error;}
  await session.abort();await session.end();session=undefined;
  const called=(await oracle.query('SELECT is_called FROM '+sequence)).rows[0].is_called;
  t.diagnostic(JSON.stringify({format,isolation,mutation,accepted,errorCode:failure?.code,nativeCode:failure?.context?.nativeCode,irreversibleSideEffect:called}));
  assert.equal(accepted,false,'A schema policy installed after an older metadata snapshot must not be accepted');
  assert.ok(['MAPPING_INVALID','MAPPING_STALE'].includes(failure?.code),'The native policy change must be reported as mapping invalidation');
  assert.equal(failure.context.phase,'validate');assert.equal(failure.context.outcome,'not-started');
  assert.equal(called,false,'Metadata validation must reject before application trigger or policy execution');
 });
}
