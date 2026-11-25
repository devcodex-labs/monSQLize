'use strict';
const assert=require('node:assert/strict');
const {test,before,after}=require('node:test');
const {randomUUID}=require('node:crypto');
const fs=require('node:fs/promises');
const {join,resolve}=require('node:path');
const {execFileSync,fork}=require('node:child_process');
const pg=require('pg');
const {prepareGuardRole}=require('./fixture-guard.cjs');
for(const name of ['MONSQLIZE_TEST_PG_URL','MONSQLIZE_TEST_PG_NONCE','MONSQLIZE_TEST_PG_DATA','MONSQLIZE_TEST_PG_EXECUTABLE','MONSQLIZE_TEST_PG_ARTIFACTS','MONSQLIZE_TEST_PACK_CONSUMER'])assert.ok(process.env[name],name+' is required');
const url=new URL(process.env.MONSQLIZE_TEST_PG_URL),admin=new pg.Client({connectionString:url.href,ssl:false}),q=value=>'"'+value.replaceAll('"','""')+'"';
admin.on('error',()=>{});
before(async()=>{await admin.connect();assert.equal((await admin.query("SELECT current_setting('monsqlize.b02_nonce') AS n")).rows[0].n,process.env.MONSQLIZE_TEST_PG_NONCE);await admin.query("SET statement_timeout='5s'");});after(()=>admin.end());

function packageProcesses(t,consumer,script,options){
 const children=new Set();
 const stop=async()=>{for(const child of children)if(child.exitCode===null&&child.signalCode===null){const stopped=new Promise(resolve=>child.once('close',resolve));child.kill();await stopped;}};t.after(stop);
 const env=input=>({...process.env,MONSQLIZE_TEST_PG_PACKAGE_OWNER:JSON.stringify({options,...input})});
 return{
  stop,
  invoke(input){try{return JSON.parse(execFileSync(process.execPath,[script],{cwd:consumer,env:env(input),encoding:'utf8',timeout:45000,windowsHide:true,maxBuffer:1024*1024}));}
   catch(error){if(error.status===2)return JSON.parse(error.stdout);throw error;}},
  launch(input){
   const child=fork(script,[],{cwd:consumer,env:env(input),stdio:['ignore','pipe','pipe','ipc'],windowsHide:true});children.add(child);
   let stdout='',stderr='';child.stdout.on('data',chunk=>{stdout+=chunk;});child.stderr.on('data',chunk=>{stderr+=chunk;});
   const done=new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',(code,signal)=>resolve({code,signal,stdout,stderr}));});
   const paused=new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(new Error('Owned package process did not reach the actual journal barrier')),45000);child.once('message',message=>{clearTimeout(timer);resolve(message);});child.once('close',()=>{clearTimeout(timer);reject(new Error('Owned package process exited before journal barrier: '+stderr+stdout));});});void paused.catch(()=>{});
   return{child,done,paused};
  },
 };
}
test('installed tarball shares only management settlement between require and import and preserves business authority isolation',async t=>{
 const schemas=[],roles=[],scenarios=[],consumer=resolve(process.env.MONSQLIZE_TEST_PACK_CONSUMER);
 t.after(async()=>{const errors=[];for(const schema of schemas.reverse())try{await admin.query('DROP SCHEMA '+q(schema)+' CASCADE');}catch(error){errors.push(error);}for(const role of roles.reverse())for(const text of ['DROP OWNED BY '+q(role),'DROP ROLE '+q(role)])try{await admin.query(text);}catch(error){errors.push(error);}if(errors.length)throw new AggregateError(errors,'Package fixture cleanup failed');});
 for(const direction of ['cjs-to-esm','esm-to-cjs']){
  const token=randomUUID().replaceAll('-','').slice(0,20),schema='package_'+token,role='package_user_'+token;
  await admin.query('CREATE ROLE '+q(role)+' LOGIN');roles.push(role);await admin.query('CREATE SCHEMA '+q(schema));schemas.push(schema);await prepareGuardRole(admin,role);
  scenarios.push({direction,options:{endpoint:{host:url.hostname,port:Number(url.port),database:url.pathname.slice(1),user:url.username,tls:{mode:'disable'}},schema,businessRole:role,approvedDataDirectory:process.env.MONSQLIZE_TEST_PG_DATA,approvedExecutable:process.env.MONSQLIZE_TEST_PG_EXECUTABLE,manifestPath:join(process.env.MONSQLIZE_TEST_PG_ARTIFACTS,'package-'+token+'.json'),grantInstalledAuthorization:true,connectTimeoutMS:30000}});
 }
 const script=join(consumer,'postgresql-administration-consumer.cjs');await fs.copyFile(resolve('test/contracts/postgresql-administration-consumer.cjs'),script);
 const stdout=execFileSync(process.execPath,[script],{cwd:consumer,env:{...process.env,MONSQLIZE_TEST_PG_PACKAGE_SCENARIOS:JSON.stringify(scenarios)},encoding:'utf8',timeout:120000,windowsHide:true,maxBuffer:1024*1024});
 const result=JSON.parse(stdout);assert.equal(result.brokerPaths.length,1);assert.equal(result.results.length,2);for(const row of result.results){assert.equal(row.oldCleanupSettled,'settled');assert.equal(row.sourceGenerationUnchanged,true);assert.equal(row.rootAuthorityIsolated,true);assert.equal(row.sessionAuthorityIsolated,true);}
 await fs.writeFile(join(process.env.MONSQLIZE_TEST_PG_ARTIFACTS,'package-consumer-result.json'),JSON.stringify(result,null,2)+'\n',{flag:'wx'});
});

test('installed public recovery fences a live owner and persists a fresh attempt after its actual process exits',async t=>{
 const consumer=resolve(process.env.MONSQLIZE_TEST_PACK_CONSUMER),token=randomUUID().replaceAll('-','').slice(0,20),schema='owner_'+token,role='owner_user_'+token;
 let roleCreated=false,schemaCreated=false;
 const options={endpoint:{host:url.hostname,port:Number(url.port),database:url.pathname.slice(1),user:url.username,tls:{mode:'disable'}},schema,businessRole:role,approvedDataDirectory:process.env.MONSQLIZE_TEST_PG_DATA,approvedExecutable:process.env.MONSQLIZE_TEST_PG_EXECUTABLE,manifestPath:join(process.env.MONSQLIZE_TEST_PG_ARTIFACTS,'owner-'+token+'.json'),grantInstalledAuthorization:true,connectTimeoutMS:30000};
 const script=join(consumer,'postgresql-administration-owner.cjs');await fs.copyFile(resolve('test/contracts/postgresql-administration-owner.cjs'),script);
 const processes=packageProcesses(t,consumer,script,options);
 t.after(async()=>{const errors=[];try{await processes.stop();}catch(error){errors.push(error);}for(const text of [...(schemaCreated?['DROP SCHEMA '+q(schema)+' CASCADE']:[]),...(roleCreated?['DROP OWNED BY '+q(role),'DROP ROLE '+q(role)]:[])])try{await admin.query(text);}catch(error){errors.push(error);}if(errors.length)throw new AggregateError(errors,'Owned package process and database cleanup failed');});
 await admin.query('CREATE ROLE '+q(role)+' LOGIN');roleCreated=true;await admin.query('CREATE SCHEMA '+q(schema));schemaCreated=true;await prepareGuardRole(admin,role);
 const sourceCount=async()=>(await admin.query("SELECT (SELECT count(*) FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1)+(SELECT count(*) FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=$1) AS n",[schema])).rows[0].n;
 const first=processes.launch({mode:'install',pause:'.pending.000002'}),ready=await first.paused;
 assert.equal(ready.event,'paused');assert.equal(ready.payload.stage,'db-ready');assert.equal(ready.payload.owner.pid,first.child.pid);
 const original=await fs.readFile(options.manifestPath+'.pending.000002');
 const busy=processes.invoke({mode:'resume',installationId:ready.payload.installationId});assert.equal(busy.ok,false);assert.equal(busy.reason,'INSTALLATION_BUSY');assert.equal(busy.context.outcome,'not-started');
 assert.deepEqual(await fs.readFile(options.manifestPath+'.pending.000002'),original);assert.equal(await sourceCount(),'0');
 await assert.rejects(fs.readFile(options.manifestPath+'.pending.000003'),{code:'ENOENT'});
 first.child.kill();const exited=await first.done;assert.ok(exited.signal||exited.code!==0);
 const second=processes.launch({mode:'resume',installationId:ready.payload.installationId,pause:'.pending.000003'}),reserved=await second.paused;
 assert.equal(reserved.payload.stage,'reserved');assert.equal(reserved.payload.installationId,ready.payload.installationId);assert.notEqual(reserved.payload.attemptId,ready.payload.attemptId);assert.notEqual(reserved.payload.generation,ready.payload.generation);assert.equal(reserved.payload.owner.pid,second.child.pid);
 const reservedBytes=await fs.readFile(options.manifestPath+'.pending.000003');
 assert.equal(processes.invoke({mode:'resume',installationId:ready.payload.installationId}).reason,'INSTALLATION_BUSY');assert.equal(await sourceCount(),'0');
 assert.deepEqual(await fs.readFile(options.manifestPath+'.pending.000003'),reservedBytes);await assert.rejects(fs.readFile(options.manifestPath+'.pending.000004'),{code:'ENOENT'});
 second.child.send('continue');const completed=await second.done;assert.equal(completed.code,0,completed.stderr+completed.stdout);const result=JSON.parse(completed.stdout);assert.equal(result.sourceGeneration,reserved.payload.generation);
 assert.equal((await admin.query('SELECT source_generation::text AS generation FROM '+q(schema)+'."__msq_source"')).rows[0].generation,reserved.payload.generation);
 const fresh=[];for(const format of ['cjs','esm']){const business=processes.invoke({mode:'bootstrap',format});assert.equal(business.ok,true);assert.notEqual(business.pid,second.child.pid);assert.equal(business.sourceGeneration,result.sourceGeneration);assert.equal(business.manifestSha256,result.manifestSha256);fresh.push({...business,format});}
 assert.equal((await admin.query('SELECT count(*)::text AS n FROM '+q(schema)+'.fresh_process')).rows[0].n,'2');
 await fs.writeFile(join(process.env.MONSQLIZE_TEST_PG_ARTIFACTS,'package-owner-result.json'),JSON.stringify({firstOwner:ready.payload.owner,oldAttempt:ready.payload.attemptId,oldGeneration:ready.payload.generation,newOwner:reserved.payload.owner,newAttempt:reserved.payload.attemptId,newGeneration:reserved.payload.generation,liveOwnerRefusals:2,freshBusinessProcess:fresh},null,2)+'\n',{flag:'wx'});
});
