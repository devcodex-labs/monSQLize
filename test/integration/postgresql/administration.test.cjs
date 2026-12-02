'use strict';
const assert=require('node:assert/strict');
const {test,before,after}=require('node:test');
const {randomUUID}=require('node:crypto');
const {join}=require('node:path');
const fs=require('node:fs/promises');
const pg=require('pg');
const {prepareGuardRole}=require('./fixture-guard.cjs');
const {installLocalPostgreSQL,resumeLocalPostgreSQL}=require('../../../.generated/test-dist/src/adapters/postgresql/installation-manager.js');
const {bootstrapLocalInstallations}=require('../../../.generated/test-dist/src/entry/runtime-administration.js');
const Root=require('../../../.generated/test-dist/src/entry/index.js');
const {PostgreSQLResourceOwner}=require('../../../.generated/test-dist/src/adapters/postgresql/resources.js');
const resources=require('../../../.generated/test-dist/src/adapters/postgresql/resources.js');
const {reserveClient}=require('../../../.generated/test-dist/src/adapters/postgresql/driver-gate.js');
for(const name of ['MONSQLIZE_TEST_PG_URL','MONSQLIZE_TEST_PG_NONCE','MONSQLIZE_TEST_PG_DATA','MONSQLIZE_TEST_PG_EXECUTABLE','MONSQLIZE_TEST_PG_ARTIFACTS'])assert.ok(process.env[name],name+' is required');
const url=new URL(process.env.MONSQLIZE_TEST_PG_URL),admin=new pg.Client({connectionString:url.href,ssl:false}),q=value=>'"'+value.replaceAll('"','""')+'"';
admin.on('error',()=>{});
before(async()=>{await admin.connect();assert.equal((await admin.query("SELECT current_setting('monsqlize.b02_nonce') AS n")).rows[0].n,process.env.MONSQLIZE_TEST_PG_NONCE);});
after(async()=>admin.end());
async function installationState(f){
 const source=(await admin.query('SELECT format,system_identifier,database_oid::text,schema_oid::text,installation_anchor,source_generation::text FROM '+q(f.schema)+'."__msq_source"')).rows;
 const objects=(await admin.query("SELECT c.relname,c.oid::text,c.relowner::text,c.relacl::text FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1 AND c.relname IN ('__msq_source','__msq_catalog') ORDER BY c.relname",[f.schema])).rows;
 const functions=(await admin.query("SELECT p.oid::text,p.proowner::text,p.proacl::text,p.prosrc FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=$1 AND p.proname='__msq_source_probe'",[f.schema])).rows;
 const privileges=(await admin.query("SELECT r.oid::text,has_schema_privilege(r.oid,$2,'USAGE') AS usage,has_schema_privilege(r.oid,$2,'CREATE') AS create_schema,has_table_privilege(r.oid,$3,'SELECT') AS read_source,has_table_privilege(r.oid,$4,'SELECT,INSERT,UPDATE') AS use_catalog,has_function_privilege(r.oid,'monsqlize_guard.authorize()','EXECUTE') AS ordinary,has_function_privilege(r.oid,'monsqlize_guard.authorize_installed()','EXECUTE') AS installed FROM pg_catalog.pg_roles r WHERE rolname=$1",[f.role,f.schema,f.schema+'.__msq_source',f.schema+'.__msq_catalog'])).rows;
 return{source,objects,functions,privileges};
}
async function fixture(t){
 const token=randomUUID().replaceAll('-','').slice(0,20),schema='managed_'+token,role='managed_user_'+token,roots=[],clients=[];
 let createdRole=false,createdSchema=false;
 t.after(async()=>{const errors=[];for(const root of roots.reverse())try{await root.close();}catch(error){errors.push(error);}for(const client of clients)try{await client.end();}catch(error){errors.push(error);}
  for(const text of [...(createdSchema?['DROP SCHEMA '+q(schema)+' CASCADE']:[]),...(createdRole?['DROP OWNED BY '+q(role),'DROP ROLE '+q(role)]:[])])try{await admin.query(text);}catch(error){errors.push(error);}if(errors.length)throw new AggregateError(errors,'Administration fixture cleanup failed');});
 await admin.query('CREATE ROLE '+q(role)+' LOGIN');createdRole=true;await admin.query('CREATE SCHEMA '+q(schema));createdSchema=true;await prepareGuardRole(admin,role);
 const endpoint=user=>({host:url.hostname,port:Number(url.port),database:url.pathname.slice(1),user,tls:{mode:'disable'}});
 const options={endpoint:endpoint(url.username),schema,businessRole:role,approvedDataDirectory:process.env.MONSQLIZE_TEST_PG_DATA,approvedExecutable:process.env.MONSQLIZE_TEST_PG_EXECUTABLE,manifestPath:join(process.env.MONSQLIZE_TEST_PG_ARTIFACTS,'managed-'+token+'.json'),connectTimeoutMS:30000,grantInstalledAuthorization:true};
 const root=(source={endpoint:endpoint(role)},databases)=>{const value=new Root({type:'postgresql',database:'app',config:{schema,source,connectTimeoutMS:30000,...(databases?{databases}:{}),execution:{maxRows:100000,maxBytes:67108864}}});roots.push(value);return value;};
 const native=async()=>{const value=new pg.Client({...endpoint(role),ssl:false});value.on('error',()=>{});await value.connect();clients.push(value);return value;};
 const bootstrap=(value,installations=[{type:'postgresql',manifestPath:options.manifestPath,scopes:[{pool:null,database:'app'}]}])=>bootstrapLocalInstallations(value,{installations,timeoutMS:30000});
 return{options,schema,role,root,native,bootstrap};
}

test('explicit administrative installer publishes a complete intent and the compiled default Root consumes its approval',async t=>{
 const f=await fixture(t);await installLocalPostgreSQL(f.options);const manifest=JSON.parse(await fs.readFile(f.options.manifestPath,'utf8'));
 assert.equal(manifest.version,2);assert.match(manifest.sourceGeneration,/^[a-f0-9-]{36}$/);assert.equal((await admin.query('SELECT source_generation::text AS generation FROM '+q(f.schema)+'."__msq_source"')).rows[0].generation,manifest.sourceGeneration);
 const root=f.root();await f.bootstrap(root);await f.bootstrap(root);const connected=await root.connect();const items=connected.collection('items');await items.insertOne({_id:'native-oracle',value:9});assert.equal((await items.findOne({_id:'native-oracle'})).value,9);
 assert.equal((await admin.query('SELECT count(*)::text AS n FROM '+q(f.schema)+'.items')).rows[0].n,'1');await root.close();await root.connect();await root.close();
 await assert.rejects(f.bootstrap(root),error=>error.code==='INVALID_OPERATION'&&error.details.reason==='BOOTSTRAP_FROZEN');
});
test('explicit installed authorization is independent and a failed strong Root never changes an ordinary sibling',async t=>{
 const f=await fixture(t);await installLocalPostgreSQL({...f.options,grantInstalledAuthorization:false});
 assert.equal((await admin.query("SELECT has_function_privilege($1,'monsqlize_guard.authorize_installed()','EXECUTE') AS allowed",[f.role])).rows[0].allowed,false);
 const strong=f.root(),ordinary=f.root();await f.bootstrap(strong);
 await assert.rejects(strong.connect(),error=>error.code==='EXTENSION_UNAVAILABLE'&&error.details.reason==='PG_METADATA_GUARD_PERMISSION_UNAVAILABLE');
 const connected=await ordinary.connect();await connected.collection('ordinary').insertOne({_id:1});assert.equal((await connected.collection('ordinary').findOne({_id:1}))._id,1);await ordinary.close();
});
test('committed database installation survives manifest publication failure and explicit recovery preserves its exact generation and OIDs',async t=>{
 const f=await fixture(t),nativeLink=fs.link;let failure;
 fs.link=async(existing,destination)=>{if(destination===f.options.manifestPath)throw Object.assign(new Error('Injected filesystem publication denial'),{code:'EACCES'});return nativeLink(existing,destination);};
 try{await assert.rejects(installLocalPostgreSQL(f.options),error=>{failure=error;return error.context.phase==='post'&&error.context.outcome==='committed'&&typeof error.details.recovery.installationId==='string';});}
 finally{fs.link=nativeLink;}
 await assert.rejects(fs.readFile(f.options.manifestPath),{code:'ENOENT'});
 const before=await installationState(f);
 await resumeLocalPostgreSQL({...f.options,installationId:failure.details.recovery.installationId});
 const after=await installationState(f);assert.deepEqual(after,before);
 const bytes=await fs.readFile(f.options.manifestPath);await resumeLocalPostgreSQL({...f.options,installationId:failure.details.recovery.installationId});assert.deepEqual(await fs.readFile(f.options.manifestPath),bytes);
 const root=f.root();await f.bootstrap(root);await root.connect();await root.close();
});
test('repeating installation preserves the original manifest and all source facts',async t=>{
 const f=await fixture(t);await installLocalPostgreSQL(f.options);const before=await fs.readFile(f.options.manifestPath),facts=await installationState(f);
 await assert.rejects(installLocalPostgreSQL(f.options),error=>error.code==='MAPPING_INVALID'&&error.context.phase==='validate'&&error.context.outcome==='not-started');assert.deepEqual(await fs.readFile(f.options.manifestPath),before);assert.deepEqual(await installationState(f),facts);
});

for(const exhausted of ['manifest',1,2,3,4])test('exhausted '+exhausted+' staging is rejected before catalog DDL or business grants',async t=>{
 const f=await fixture(t),path=f.options.manifestPath+(exhausted==='manifest'?'':exhausted===1?'.pending':'.pending.'+String(exhausted).padStart(6,'0'));
 for(let index=1;index<=8;index++)await fs.writeFile(path+'.tmp-'+String(index).padStart(6,'0'),'foreign-slot-'+index,{flag:'wx'});
 await assert.rejects(installLocalPostgreSQL(f.options),error=>error.code==='RESOURCE_LIMIT'&&error.context.phase==='validate'&&error.context.outcome==='not-started'&&error.details.recovery===undefined);
 assert.equal((await admin.query("SELECT count(*)::text AS n FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1",[f.schema])).rows[0].n,'0');
 assert.equal((await admin.query("SELECT has_function_privilege($1,'monsqlize_guard.authorize_installed()','EXECUTE') AS allowed",[f.role])).rows[0].allowed,false);
 await assert.rejects(fs.readFile(f.options.manifestPath+'.pending'),{code:'ENOENT'});
 for(let index=1;index<=8;index++)assert.equal(await fs.readFile(path+'.tmp-'+String(index).padStart(6,'0'),'utf8'),'foreign-slot-'+index);
});

test('staging exhaustion after confirmed COMMIT preserves its committed outcome and original database facts',async t=>{
 const f=await fixture(t),original=fs.link;let armed=true;
 fs.link=async(from,to)=>{const result=await original(from,to);if(armed&&to===f.options.manifestPath+'.pending.000003'){armed=false;for(let index=1;index<=8;index++)await fs.writeFile(f.options.manifestPath+'.tmp-'+String(index).padStart(6,'0'),'late-foreign-'+index,{flag:'wx'});}return result;};
 let failure;try{await assert.rejects(installLocalPostgreSQL(f.options),error=>{failure=error;return error.code==='RESOURCE_LIMIT'&&error.context.phase==='post'&&error.context.outcome==='committed';});}
 finally{fs.link=original;}
 assert.equal(armed,false);const facts=await installationState(f);assert.equal(facts.source.length,1);await assert.rejects(fs.readFile(f.options.manifestPath),{code:'ENOENT'});
 await assert.rejects(resumeLocalPostgreSQL({...f.options,installationId:failure.details.recovery.installationId}),error=>error.code==='RESOURCE_LIMIT'&&error.context.phase==='post'&&error.context.outcome==='committed');
 assert.deepEqual(await installationState(f),facts);
});
test('conflicting complete approvals for native aliases reject before requested-owned handoff',async t=>{
 const f=await fixture(t);await installLocalPostgreSQL(f.options);const wrong=JSON.parse(await fs.readFile(f.options.manifestPath,'utf8'));wrong.sourceOid=String(BigInt(wrong.sourceOid)+1n);
 const wrongPath=f.options.manifestPath+'.wrong';await fs.writeFile(wrongPath,JSON.stringify(wrong),{flag:'wx'});
 const native=await f.native();let ended=0;native.on('end',()=>ended++);const source={connection:native,ownership:'owned'};
 const root=f.root(source,{other:{source,schema:f.schema}});await f.bootstrap(root,[{type:'postgresql',manifestPath:wrongPath,scopes:[{pool:null,database:'app'}]},{type:'postgresql',manifestPath:f.options.manifestPath,scopes:[{pool:null,database:'other'}]}]);
 await assert.rejects(root.connect(),{code:'MAPPING_INVALID'});await root.close();assert.equal(ended,0);assert.equal((await native.query('SELECT 1 AS n')).rows[0].n,1);
});
test('an unmatched approval scope rejects complete native admission without ownership transfer',async t=>{
 const f=await fixture(t);await installLocalPostgreSQL(f.options);const native=await f.native();let ended=0;native.on('end',()=>ended++);const root=f.root({connection:native,ownership:'owned'});
 await f.bootstrap(root,[{type:'postgresql',manifestPath:f.options.manifestPath,scopes:[{pool:null,database:'app'},{pool:null,database:'missing'}]}]);
 await assert.rejects(root.connect(),error=>error.code==='MAPPING_INVALID'&&error.details.reason==='INSTALLATION_SCOPE_UNMATCHED');await root.close();assert.equal(ended,0);assert.equal((await native.query('SELECT 1 AS n')).rows[0].n,1);
});

test('failed administrative cleanup before an installation id exists remains reachable by exact-target retry',async t=>{
 const f=await fixture(t),pending=f.options.manifestPath+'.pending';await fs.writeFile(pending,'{',{flag:'wx'});
 const original=PostgreSQLResourceOwner.prototype.close,injected=Object.assign(new Error('Injected error before actual administrative close'),{code:'CONNECTION_FAILED'});let failedOwner,receipt;
 PostgreSQLResourceOwner.prototype.close=function(){if(!failedOwner){failedOwner=this;return Promise.reject(injected);}return original.call(this);};
 const initialLocks=(await admin.query("SELECT pid,classid::text,objid::text,objsubid FROM pg_catalog.pg_locks WHERE locktype='advisory' AND granted AND pid<>pg_catalog.pg_backend_pid()")).rows;assert.deepEqual(initialLocks,[]);
 try{await assert.rejects(installLocalPostgreSQL(f.options),error=>{receipt=error.details.cleanupReceipt;return error.code==='INVALID_ARGUMENT'&&error.details.recovery===undefined&&error.cause instanceof AggregateError;});}
 finally{PostgreSQLResourceOwner.prototype.close=original;}
 t.after(async()=>{if(failedOwner)await original.call(failedOwner);});
 assert.ok(failedOwner);const holders=(await admin.query("SELECT pid,classid::text,objid::text,objsubid FROM pg_catalog.pg_locks WHERE locktype='advisory' AND granted AND pid<>pg_catalog.pg_backend_pid()")).rows;assert.equal(holders.length,1);const holder=holders[0];t.diagnostic('retainedAdministrativeHolder='+JSON.stringify(holder));
 assert.equal((await admin.query('SELECT count(*)::text AS n FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1 AND c.relname=\'__msq_source\'',[f.schema])).rows[0].n,'0');
 assert.equal(Object.isFrozen(receipt),true);assert.equal(receipt.ownerClosed,false);assert.equal(receipt.state,'failed');assert.ok(receipt.failures.includes(injected));
 await fs.unlink(pending);await installLocalPostgreSQL(f.options);assert.ok(JSON.parse(await fs.readFile(f.options.manifestPath,'utf8')).sourceOid);assert.equal(receipt.ownerClosed,true);assert.equal(receipt.state,'settled');assert.ok(receipt.failures.includes(injected));
 assert.equal((await admin.query("SELECT count(*)::text AS n FROM pg_catalog.pg_locks WHERE locktype='advisory' AND granted AND pid<>pg_catalog.pg_backend_pid()")).rows[0].n,'0');
 assert.equal((await admin.query("SELECT count(*)::text AS n FROM pg_catalog.pg_locks WHERE locktype='advisory' AND pid=$1 AND classid::text=$2 AND objid::text=$3",[holder.pid,holder.classid,holder.objid])).rows[0].n,'0');
});

test('administrative cancellation returns bounded cleanup evidence and retains late real-close failure without releasing the live owner early',async t=>{
 const f=await fixture(t),path=f.options.manifestPath+'.pending',nativeOpen=fs.open;await fs.writeFile(path,'{}',{flag:'wx'});
 let arrived,release;const reached=new Promise(resolve=>{arrived=resolve;}),barrier=new Promise(resolve=>{release=resolve;});
 const cleanup=new Error('Injected response fault after actual pending-journal handle close');
 fs.open=async(...args)=>{const handle=await nativeOpen(...args);if(args[0]===path){const read=handle.read.bind(handle),close=handle.close.bind(handle);
  handle.read=async(...readArgs)=>{const result=await read(...readArgs);arrived();await barrier;return result;};handle.close=async()=>{await close();throw cleanup;};}return handle;};
 const controller=new globalThis.AbortController();let error,receipt;
 const pending=installLocalPostgreSQL({...f.options,signal:controller.signal}).then(()=>({}),failure=>({error:failure}));
 try{
  await reached;const stoppedAt=process.hrtime.bigint();controller.abort();const result=await pending;const elapsed=Number(process.hrtime.bigint()-stoppedAt)/1e6;t.diagnostic('cleanupProjectionMs='+elapsed.toFixed(3));assert.ok(elapsed>=1400&&elapsed<5000);error=result.error;assert.equal(error.code,'OPERATION_CANCELLED');assert.equal(error.context.outcome,'not-started');receipt=error.details.cleanupReceipt;
  assert.equal(receipt.state,'pending');assert.equal(receipt.ownerClosed,false);assert.equal(error.details.recovery,undefined);
  await assert.rejects(installLocalPostgreSQL(f.options),failure=>failure.code==='INVALID_OPERATION'&&failure.details.reason==='INSTALLATION_BUSY');
  assert.equal((await admin.query('SELECT count(*)::text AS n FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1 AND c.relname=\'__msq_source\'',[f.schema])).rows[0].n,'0');
 }finally{release();fs.open=nativeOpen;await pending;}
 for(let index=0;index<100&&receipt.state==='pending';index++)await new Promise(resolve=>setTimeout(resolve,10));
 assert.equal(receipt.ownerClosed,true);assert.equal(receipt.state,'failed');
 const contains=(value,wanted)=>value===wanted||!!value&&typeof value==='object'&&(contains(value.cause,wanted)||(value.errors??[]).some(child=>contains(child,wanted)));
 assert.ok(receipt.failures.some(failure=>contains(failure,cleanup)));
 await fs.unlink(path);await installLocalPostgreSQL(f.options);assert.ok(JSON.parse(await fs.readFile(f.options.manifestPath,'utf8')).sourceGeneration);
});

test('installer real COMMIT followed by an injected acknowledgement fault remains unknown and recovers without recreating any registered object',async t=>{
 const f=await fixture(t),Original=resources.PostgreSQLResourceOwner,ack=new Error('Injected installer acknowledgement fault after real COMMIT');let observed=false,failure;
 resources.PostgreSQLResourceOwner=class extends Original{
  constructor(){super({gateFactory(driver,client){const gate=reserveClient(driver,client);return Object.freeze({...gate,query:async(text,values,control)=>{
   const result=await gate.query(text,values,control);if(text==='COMMIT'&&!observed){
    let ready;try{ready=JSON.parse(await fs.readFile(f.options.manifestPath+'.pending.000002','utf8'));}catch(error){if(error.code!=='ENOENT')throw error;}
    if(ready?.payload.stage==='db-ready'){assert.equal(result.command,'COMMIT');assert.equal(gate.status(),'I');const actual=await installationState(f);assert.equal(actual.source[0].source_generation,ready.payload.generation);observed=true;throw ack;}
   }return result;
  }});}});}
 };
 try{await assert.rejects(installLocalPostgreSQL(f.options),error=>{failure=error;return error.context.phase==='commit'&&error.context.outcome==='unknown'&&typeof error.details.recovery.installationId==='string';});}
 finally{resources.PostgreSQLResourceOwner=Original;}
 assert.equal(observed,true);await assert.rejects(fs.readFile(f.options.manifestPath),{code:'ENOENT'});const facts=await installationState(f);
 await resumeLocalPostgreSQL({...f.options,installationId:failure.details.recovery.installationId});assert.deepEqual(await installationState(f),facts);assert.equal(JSON.parse(await fs.readFile(f.options.manifestPath,'utf8')).sourceGeneration,facts.source[0].source_generation);
});
