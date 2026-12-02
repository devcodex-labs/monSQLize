'use strict';
const assert=require('node:assert/strict');
const {test,before,after}=require('node:test');
const {randomUUID}=require('node:crypto');
const {join}=require('node:path');
const pg=require('pg');
const {PostgreSQLResourceOwner}=require('../../../.generated/test-dist/src/adapters/postgresql/resources.js');
const {PostgreSQLMetadataBudget}=require('../../../.generated/test-dist/src/adapters/postgresql/metadata-budget.js');
const {installLocalCatalog,authenticateInstalledSource,sourceBinding,reopenLocalInstallationRecord,makeContext,validateLockedCatalog}=require('../../../.generated/test-dist/src/adapters/postgresql/catalog.js');
const {withPostgreSQLUnit}=require('../../../.generated/test-dist/src/adapters/postgresql/operation.js');
const {PostgreSQLInstallationRegistry}=require('../../../.generated/test-dist/src/adapters/postgresql/installation-registry.js');
const {sourceProbeBody}=require('../../../.generated/test-dist/src/adapters/postgresql/compiler.js');
const {readFileSync}=require('node:fs');
const {prepareGuardRole}=require('./fixture-guard.cjs');
const {reserveClient}=require('../../../.generated/test-dist/src/adapters/postgresql/driver-gate.js');
for(const name of ['MONSQLIZE_TEST_PG_URL','MONSQLIZE_TEST_PG_NONCE','MONSQLIZE_TEST_PG_DATA','MONSQLIZE_TEST_PG_EXECUTABLE','MONSQLIZE_TEST_PG_ARTIFACTS'])assert.ok(process.env[name],name+' is required');
const url=new URL(process.env.MONSQLIZE_TEST_PG_URL),admin=new pg.Client({connectionString:url.href,ssl:false}),q=value=>'"'+value.replaceAll('"','""')+'"';
admin.on('error',()=>{});
before(async()=>{await admin.connect();assert.equal((await admin.query("SELECT current_setting('monsqlize.b02_nonce') AS n")).rows[0].n,process.env.MONSQLIZE_TEST_PG_NONCE);});
after(async()=>admin.end());
async function fixture(t,{borrowed=false,installed=true,hooks={},requestedOwned=false,control={},metadataBudget}={}){
 const token=randomUUID().replaceAll('-',''),schema='installed_'+token.slice(0,18),role='installed_user_'+token.slice(0,18);
 const owners=[];let createdRole=false,createdSchema=false,native,ended=0;
 t.after(async()=>{
  const failures=[];for(const owner of owners.reverse())try{await owner.close();}catch(error){failures.push(error);}
  if(native&&!ended)try{await native.end();}catch(error){failures.push(error);}
  for(const text of [...(createdSchema?['DROP SCHEMA '+q(schema)+' CASCADE']:[]),...(createdRole?['DROP OWNED BY '+q(role),'DROP ROLE '+q(role)]:[])])try{await admin.query(text);}catch(error){failures.push(error);}
  if(failures.length)throw new AggregateError(failures,'Installed source fixture cleanup failed');
 });
 await admin.query('CREATE ROLE '+q(role)+' LOGIN');createdRole=true;await admin.query('CREATE SCHEMA '+q(schema));createdSchema=true;
 await prepareGuardRole(admin,role);if(installed)await admin.query('GRANT EXECUTE ON FUNCTION monsqlize_guard.authorize_installed() TO '+q(role));
 const endpoint=user=>({host:url.hostname,port:Number(url.port),database:url.pathname.slice(1),user,tls:{mode:'disable'}});
 const installer=new PostgreSQLResourceOwner();owners.push(installer);
 const installResource=await installer.connectEndpoint(endpoint(url.username),{schema,connectTimeoutMS:30000});
 const manifestPath=join(process.env.MONSQLIZE_TEST_PG_ARTIFACTS,'installation-'+token+'.json');
 const receipt=await installLocalCatalog(installResource,process.env.MONSQLIZE_TEST_PG_DATA,manifestPath,role,process.env.MONSQLIZE_TEST_PG_EXECUTABLE);
 await installer.close();
 const consumer=new PostgreSQLResourceOwner(hooks,undefined,metadataBudget);owners.push(consumer);const notices=[];
 if(borrowed){native=new pg.Client({...endpoint(role),ssl:false});native.on('error',()=>{});native.on('end',()=>ended++);await native.connect();}
 const resource=borrowed?await consumer.acceptNative({connection:native,ownership:requestedOwned?'owned':'borrowed',deferOwnership:requestedOwned,schema,connectTimeoutMS:30000,...control,onIsolation:notice=>notices.push(notice)}):await consumer.connectEndpoint(endpoint(role),{schema,connectTimeoutMS:30000,...control});
 return{consumer,resource,receipt,manifestPath,schema,role,endpoint,native,notices,ended:()=>ended};
}
function seam(intercept){
 let gate;const queries=[],controls=[];
 return{queries,controls,get gate(){return gate;},hooks:{gateFactory(driver,client){gate=reserveClient(driver,client);return Object.freeze({...gate,query:async(text,values=[],control={})=>{queries.push(text);controls.push({text,...control,dispatchedAt:Date.now()});return intercept(text,values,control,()=>gate.query(text,values,control),gate);}});}}};
}
function contains(error,expected,seen=new Set()){
 if(error===expected)return true;if(!error||typeof error!=='object'||seen.has(error))return false;seen.add(error);
 return contains(error.cause,expected,seen)||(error.errors??[]).some(child=>contains(child,expected,seen));
}
test('installed source authenticates through the actual native and Windows peer producer',async t=>{
 const f=await fixture(t);const source=await authenticateInstalledSource(f.resource,f.receipt);
 assert.deepEqual(source.source,sourceBinding(f.receipt));assert.equal(source.source.proof,'verified');await source.close();
});
for(const mode of ['disconnect','authentication conflict'])test('a raw candidate '+mode+' preserves authenticated business admission',async t=>{
 const budget=new PostgreSQLMetadataBudget();
 let gateCount=0,rawPid;
 const f=await fixture(t,{metadataBudget:budget,hooks:{gateFactory(driver,client){
  const gate=reserveClient(driver,client);
  if(++gateCount===1)return gate;
  return Object.freeze({...gate,async query(text,values,control){
   if(text==='SELECT pg_catalog.current_schema()'){
    rawPid=gate.client.processID;
    const stopped=await admin.query('SELECT pg_catalog.pg_terminate_backend($1,3000) AS stopped',[rawPid]);
    assert.equal(stopped.rows[0].stopped,true);
   }
   if(mode==='authentication conflict'&&text.includes('monsqlize_guard.reply')){
    rawPid=gate.client.processID;
    throw Object.assign(new Error('Injected conflict during optional raw authentication'),{code:'40001',beforeDispatch:true});
   }
   return gate.query(text,values,control);
  }});
 }}});
 const source=await authenticateInstalledSource(f.resource,f.receipt);
 const before=budget.remaining().maxRows;
 assert.equal(await f.consumer.reserveEndpointRaw(f.resource,f.endpoint(f.role),{schema:f.schema,connectTimeoutMS:30000},f.receipt),false);
 assert.ok(rawPid);assert.notEqual(String(rawPid),f.resource.info.backendPid);
 assert.throws(()=>source.raw(),error=>error.code==='INVALID_OPERATION'&&error.details.reason==='RAW_SCOPE_UNAVAILABLE');
 const live=await admin.query('SELECT pid FROM pg_catalog.pg_stat_activity WHERE usename=$1',[f.role]);
 assert.deepEqual(live.rows,[{pid:Number(f.resource.info.backendPid)}]);
 f.consumer.assertMetadataAdmission();assert.ok(budget.remaining().maxRows<before);
 f.consumer.finishMetadataAdmission();
 const context=makeContext(source,randomUUID());
 await withPostgreSQLUnit(source,context,unit=>validateLockedCatalog(f.resource,unit,context,f.receipt,false));
});
test('ordinary-only complete authentication returns the original requested-owned Client without handoff',async t=>{
 const f=await fixture(t,{borrowed:true,installed:false,requestedOwned:true});
 await assert.rejects(authenticateInstalledSource(f.resource,f.receipt),error=>error.code==='EXTENSION_UNAVAILABLE'&&error.details.reason==='PG_METADATA_GUARD_PERMISSION_UNAVAILABLE'&&error.context.phase==='validate'&&error.context.outcome==='not-started');
 assert.equal(f.resource.info.ownership,'borrowed');await f.consumer.close();assert.equal(f.ended(),0);
 assert.equal((await f.native.query('SELECT 1 AS value')).rows[0].value,1);
});
test('authentication COMMIT response fault after real COMMIT and idle quarantines rather than reusing the borrowed Client',async t=>{
 const primary=Object.assign(new Error('Injected authentication COMMIT response fault'),{code:'DATABASE_ERROR'});let observed=false;
 const fault=seam(async(text,values,control,send,gate)=>{const result=await send();if(text==='COMMIT'){assert.equal(result.command,'COMMIT');assert.equal(gate.status(),'I');observed=true;throw primary;}return result;});
 const f=await fixture(t,{borrowed:true,hooks:fault.hooks});
 await assert.rejects(authenticateInstalledSource(f.resource,f.receipt),error=>contains(error,primary)&&error.context.phase==='commit'&&error.context.outcome==='unknown');
 assert.equal(observed,true);assert.equal(f.ended(),0);
 await assert.rejects(authenticateInstalledSource(f.resource,f.receipt),{code:'INVALID_OPERATION'});
 await assert.rejects(f.consumer.close());assert.equal(f.notices.length,1);assert.equal(f.ended(),0);
 await f.notices[0].ownerClose();assert.equal(f.ended(),1);await f.consumer.close();
});

for(const command of ['COMMIT','ROLLBACK'])test('authentication confirmed '+command+' then disconnect preserves SQL settlement without admitting a source',async t=>{
 const primary=Object.assign(new Error('Injected authentication validation failure'),{code:'RESOURCE_LIMIT',beforeDispatch:true});let observed=false;
 const fault=seam(async(text,values,control,send,gate)=>{
  if(command==='ROLLBACK'&&text.includes('monsqlize_guard.reply'))throw primary;
  const result=await send();if(text===command){assert.equal(result.command,command);assert.equal(gate.status(),'I');observed=true;
   assert.equal((await admin.query('SELECT pg_terminate_backend($1) AS stopped',[gate.client.processID])).rows[0].stopped,true);
   for(let i=0;i<100&&gate.status()!==null;i++)await new Promise(resolve=>setTimeout(resolve,10));assert.equal(gate.status(),null);
  }return result;
 });
 const f=await fixture(t,{borrowed:true,hooks:fault.hooks});
 await assert.rejects(authenticateInstalledSource(f.resource,f.receipt),error=>{
  assert.equal(error.context.phase,'post');assert.equal(error.context.outcome,command==='COMMIT'?'committed':'rolled-back');
  assert.equal(error.details.authenticationTransaction,'read-only');assert.equal(error.details.sourceAdmission,'not-admitted');if(command==='ROLLBACK')assert(contains(error,primary));return true;
 });
 assert.equal(observed,true);await assert.rejects(authenticateInstalledSource(f.resource,f.receipt),{code:'INVALID_OPERATION'});
 await assert.rejects(f.consumer.close());assert.equal(f.notices.length,1);await f.notices[0].ownerClose();await f.consumer.close();
});
test('authentication probe and ROLLBACK faults preserve both errors and require explicit borrowed owner recovery',async t=>{
 const primary=Object.assign(new Error('Injected authentication probe deadline'),{code:'QUERY_TIMEOUT',beforeDispatch:true});
 const cleanup=Object.assign(new Error('Injected authentication ROLLBACK failure'),{code:'DATABASE_ERROR',beforeDispatch:true});
 const fault=seam(async(text,values,control,send)=>{if(text==='ROLLBACK')throw cleanup;if(text.includes('monsqlize_guard.reply'))throw primary;return send();});
 const f=await fixture(t,{borrowed:true,hooks:fault.hooks});
 await assert.rejects(authenticateInstalledSource(f.resource,f.receipt),error=>contains(error,primary)&&contains(error,cleanup)&&error.context.outcome==='unknown');
 assert.equal(fault.gate.status(),'T');assert.equal(f.ended(),0);await assert.rejects(f.consumer.close());
 assert.equal(f.notices.length,1);await f.notices[0].ownerClose();await f.consumer.close();
});
test('concurrent authentication rejects before a second BEGIN and close waits bounded recovery without late attachment',async t=>{
 let reached,release;const arrived=new Promise(resolve=>{reached=resolve;}),blocked=new Promise(resolve=>{release=resolve;});
 const fault=seam(async(text,values,control,send)=>{if(text.includes('monsqlize_guard.reply')){reached();await blocked;}return send();});
 const f=await fixture(t,{borrowed:true,hooks:fault.hooks});
 const pending=authenticateInstalledSource(f.resource,f.receipt).then(value=>({value}),error=>({error}));
 await arrived;
 try{
  await assert.rejects(authenticateInstalledSource(f.resource,f.receipt),{code:'INVALID_OPERATION'});
  assert.equal(fault.queries.filter(text=>text.startsWith('BEGIN ')).length,1);
  let settled=false;const closing=f.resource.close().then(()=>{settled=true;});await Promise.resolve();assert.equal(settled,false);
  release();const result=await pending;assert.equal(result.value,undefined);assert.ok(['OPERATION_CANCELLED','CONNECTION_CLOSED'].includes(result.error?.code));
  await closing;assert.equal(f.ended(),0);assert.equal((await f.native.query('SELECT 1 AS value')).rows[0].value,1);
 }finally{release();await pending;}
});
for(const state of ['T','E'])test('authentication rejects a borrowed '+state+' state without rolling back the existing transaction',async t=>{
 const fault=seam(async(text,values,control,send)=>send());const f=await fixture(t,{borrowed:true,hooks:fault.hooks});
 await fault.gate.query('BEGIN');await fault.gate.query('CREATE TABLE '+q(f.schema)+'.host_pending(value int)');await fault.gate.query('INSERT INTO '+q(f.schema)+'.host_pending VALUES(9)');
 await fault.gate.query('SAVEPOINT host_error');
 if(state==='E')await assert.rejects(fault.gate.query('SELECT 1/0'),{code:'22012'});
 const previous=fault.queries.length;
 await assert.rejects(authenticateInstalledSource(f.resource,f.receipt),{code:'CONNECTION_FAILED'});
 assert.equal(fault.queries.length,previous);assert.equal(fault.gate.status(),state);assert.equal(f.ended(),0);
 if(state==='E')await fault.gate.query('ROLLBACK TO SAVEPOINT host_error');
 assert.equal((await fault.gate.query('SELECT value FROM '+q(f.schema)+'.host_pending')).rows[0][0],'9');
 await fault.gate.query('ROLLBACK');await f.consumer.close();assert.equal(f.ended(),0);
});
test('replaced legacy source-probe has a same-role irreversible positive control but is never executed by authentication',async t=>{
 const f=await fixture(t),sequence=q(f.schema)+'.counter',probe=q(f.schema)+'."__msq_source_probe"';
 await admin.query('CREATE SEQUENCE '+sequence);
 await admin.query('CREATE OR REPLACE FUNCTION '+probe+'() RETURNS TABLE(system_identifier text,data_directory text) LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$ BEGIN PERFORM pg_catalog.nextval(\''+f.schema+'.counter\'::regclass); RETURN QUERY SELECT \'forged\'::text,\'forged\'::text; END $$');
 await admin.query('GRANT EXECUTE ON FUNCTION '+probe+'() TO '+q(f.role));await admin.query('SET ROLE '+q(f.role));await admin.query('BEGIN');
 try{await admin.query('SELECT * FROM '+probe+'()');}finally{await admin.query('ROLLBACK');await admin.query('RESET ROLE');}
 assert.equal((await admin.query('SELECT is_called FROM '+sequence)).rows[0].is_called,true);await admin.query('ALTER SEQUENCE '+sequence+' RESTART WITH 1');
 await assert.rejects(authenticateInstalledSource(f.resource,f.receipt),error=>error.code==='CONNECTION_FAILED'&&error.context.phase==='validate'&&error.context.outcome==='not-started');
 assert.equal((await admin.query('SELECT is_called FROM '+sequence)).rows[0].is_called,false);
});
test('legacy body changed after its compatibility observation is never called and cannot forge the actual source',async t=>{
 let f,changed=false;
 const replace=()=>admin.query('CREATE OR REPLACE FUNCTION '+q(f.schema)+'."__msq_source_probe"() RETURNS TABLE(system_identifier text,data_directory text) LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$ BEGIN PERFORM pg_catalog.nextval(\''+f.schema+'.counter\'::regclass); RETURN QUERY SELECT \'forged\'::text,\'forged\'::text; END $$');
 const fault=seam(async(text,values,control,send)=>{const result=await send();if(!changed&&text.includes('monsqlize_guard.reply')&&JSON.parse(values[0]).opcode==='function-meta'){await replace();changed=true;}return result;});
 f=await fixture(t,{hooks:fault.hooks});const probe=q(f.schema)+'."__msq_source_probe"()',sequence=q(f.schema)+'.counter';
 await admin.query('CREATE SEQUENCE '+sequence);await replace();await admin.query('GRANT EXECUTE ON FUNCTION '+probe+' TO '+q(f.role));
 await admin.query('SET ROLE '+q(f.role));await admin.query('BEGIN');try{await admin.query('SELECT * FROM '+probe);}finally{await admin.query('ROLLBACK');await admin.query('RESET ROLE');}
 assert.equal((await admin.query('SELECT is_called FROM '+sequence)).rows[0].is_called,true);await admin.query('ALTER SEQUENCE '+sequence+' RESTART WITH 1');
 await admin.query('CREATE OR REPLACE FUNCTION '+probe+' RETURNS TABLE(system_identifier pg_catalog.text,data_directory pg_catalog.text) LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $msq$'+sourceProbeBody+'$msq$');
 const source=await authenticateInstalledSource(f.resource,f.receipt);assert.equal(changed,true);assert.deepEqual(source.source,sourceBinding(f.receipt));
 assert.equal((await admin.query('SELECT is_called FROM '+sequence)).rows[0].is_called,false);await source.close();
});

test('one resource cannot consume conflicting complete installation facts hidden behind matching source bindings',async t=>{
 const f=await fixture(t);const changed=JSON.parse(readFileSync(f.manifestPath,'utf8'));changed.sourceOid=String(BigInt(changed.sourceOid)+1n);
 const stale=reopenLocalInstallationRecord(changed);assert.deepEqual(sourceBinding(stale),sourceBinding(f.receipt));
 const approvals=new PostgreSQLInstallationRegistry();approvals.register({pool:null,database:'stale'},stale);approvals.register({pool:null,database:'correct'},f.receipt);
 await assert.rejects(approvals.authenticate(f.resource,null,['stale','correct']),{code:'MAPPING_INVALID'});
 const source=await authenticateInstalledSource(f.resource,f.receipt);assert.equal(source.source.proof,'verified');await source.close();
});

test('source registration is protected during authentication and a post-COMMIT generation change is rejected by first business validation',async t=>{
 let f,locked=false,updated=false;
 const fault=seam(async(text,values,control,send)=>{
  const result=await send();
  if(text.includes('monsqlize_guard.reply')&&JSON.parse(values[0]).opcode==='source-read'){
   await admin.query("SET lock_timeout='120ms'");try{await assert.rejects(admin.query('UPDATE '+q(f.schema)+'."__msq_source" SET source_generation=\''+randomUUID()+'\''),{code:'55P03'});locked=true;}finally{await admin.query('RESET lock_timeout');}
  }
  if(text==='COMMIT'&&!updated){await admin.query('UPDATE '+q(f.schema)+'."__msq_source" SET source_generation=\''+randomUUID()+'\'');updated=true;}
  return result;
 });
 f=await fixture(t,{hooks:fault.hooks});const source=await authenticateInstalledSource(f.resource,f.receipt);assert.equal(locked,true);assert.equal(updated,true);
 const context=makeContext(source,randomUUID());
 await assert.rejects(withPostgreSQLUnit(source,context,unit=>validateLockedCatalog(f.resource,unit,context,f.receipt,false)),{code:'MAPPING_STALE'});
 await source.close();
});

test('replaced installed marker is rejected by the complete producer without invoking its same-role side effect',async t=>{
 const f=await fixture(t),sequence=q(f.schema)+'.counter';await admin.query('CREATE SEQUENCE '+sequence);await admin.query('GRANT USAGE ON SEQUENCE '+sequence+' TO '+q(f.role));
 try{
  await admin.query('CREATE OR REPLACE FUNCTION monsqlize_guard.authorize_installed() RETURNS bool LANGUAGE plpgsql VOLATILE PARALLEL UNSAFE AS $$ BEGIN PERFORM pg_catalog.nextval(\''+f.schema+'.counter\'::regclass); RETURN true; END $$');
  await admin.query('SET ROLE '+q(f.role));await admin.query('BEGIN');try{await admin.query('SELECT monsqlize_guard.authorize_installed()');}finally{await admin.query('ROLLBACK');await admin.query('RESET ROLE');}
  assert.equal((await admin.query('SELECT is_called FROM '+sequence)).rows[0].is_called,true);await admin.query('ALTER SEQUENCE '+sequence+' RESTART WITH 1');
  await assert.rejects(authenticateInstalledSource(f.resource,f.receipt),error=>error.code==='EXTENSION_UNAVAILABLE'&&error.details.reason==='PG_METADATA_GUARD_PERMISSION_UNAVAILABLE'&&error.context.phase==='validate'&&error.context.outcome==='not-started');
  assert.equal((await admin.query('SELECT is_called FROM '+sequence)).rows[0].is_called,false);
 }finally{await admin.query("CREATE OR REPLACE FUNCTION monsqlize_guard.authorize_installed() RETURNS bool AS '$libdir/monsqlize_guard','msq_guard_authorize_installed' LANGUAGE C VOLATILE PARALLEL UNSAFE SECURITY INVOKER");}
});
for(const stop of ['signal','deadline','close'])test('installed authentication '+stop+' interrupts a real native guard lock wait and uses an independent cleanup budget',async t=>{
 const controller=new globalThis.AbortController(),fault=seam(async(text,values,control,send)=>send());
 const f=await fixture(t,{borrowed:true,hooks:fault.hooks,control:{signal:controller.signal,connectTimeoutMS:stop==='deadline'?1000:30000}});
 const table=q(f.schema)+'."__msq_source"';let locked=false,pending,closing;
 try{
  await admin.query('BEGIN');locked=true;await admin.query('LOCK TABLE '+table+' IN ACCESS EXCLUSIVE MODE');
  pending=authenticateInstalledSource(f.resource,f.receipt).then(value=>({value}),error=>({error}));
  let waiting=false;
  for(let attempt=0;attempt<100;attempt++){
   waiting=(await admin.query("SELECT EXISTS(SELECT 1 FROM pg_catalog.pg_locks l JOIN pg_catalog.pg_stat_activity a ON a.pid=l.pid WHERE l.pid=$1 AND l.relation=$2::regclass AND NOT l.granted AND a.query LIKE '%monsqlize_guard.reply%') AS waiting",[f.native.processID,table])).rows[0].waiting;
   if(waiting)break;await new Promise(resolve=>setTimeout(resolve,20));
  }
  assert.equal(waiting,true,'The actual native authentication guard must be waiting');
  if(stop==='signal')controller.abort();if(stop==='close')closing=f.resource.close();
  const result=await pending;assert.equal(result.value,undefined);
  assert.ok((stop==='deadline'?['QUERY_TIMEOUT']:stop==='signal'?['OPERATION_CANCELLED']:['OPERATION_CANCELLED','CONNECTION_CLOSED']).includes(result.error?.code));
  assert.equal(result.error.context.outcome,'rolled-back');assert.equal(fault.gate.status(),'I');
  const rollback=fault.controls.findLast(control=>control.text==='ROLLBACK');
  assert.ok(rollback);assert.equal(rollback.signal,undefined);assert.ok(rollback.deadlineMs-rollback.dispatchedAt>0&&rollback.deadlineMs-rollback.dispatchedAt<=1520);
  if(stop==='deadline'){const original=fault.controls.find(control=>control.text.startsWith('BEGIN '));assert.ok(rollback.dispatchedAt>=original.deadlineMs);assert.ok(rollback.deadlineMs>original.deadlineMs);}
  if(closing)await closing;await f.consumer.close();assert.equal(f.ended(),0);assert.equal(f.notices.length,0);
  // The blocker is intentionally still held: recovery cannot depend on it.
  assert.equal((await f.native.query('SELECT 1 AS value')).rows[0].value,1);
 }finally{if(locked)await admin.query('ROLLBACK');if(pending)await pending;if(closing)await closing;}
});
