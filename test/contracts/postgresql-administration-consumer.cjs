'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const {realpathSync}=require('node:fs');
const {join,dirname}=require('node:path');
const {syncBuiltinESMExports}=require('node:module');
const {randomUUID}=require('node:crypto');
const pg=require('pg');
let step='load';

(async()=>{
 const scenarios=JSON.parse(process.env.MONSQLIZE_TEST_PG_PACKAGE_SCENARIOS),consumer=realpathSync(process.cwd());
 const installed=realpathSync(require.resolve('monsqlize/package.json'));assert.equal(installed,join(consumer,'node_modules','monsqlize','package.json'));
 const CJSRoot=require('monsqlize'),cjs=require('monsqlize/administration');
 const ESMRoot=(await import('monsqlize')).default,esm=await import('monsqlize/administration');
 assert.deepEqual(Object.keys(cjs).sort(),['bootstrapLocalInstallations','installLocalPostgreSQL','resumeLocalPostgreSQL']);
 assert.deepEqual(Object.keys(esm).sort(),Object.keys(cjs).sort());
 assert.throws(()=>require('monsqlize/dist/shared/administrative-settlement.cjs'),{code:'ERR_PACKAGE_PATH_NOT_EXPORTED'});
 const brokerPaths=Object.keys(require.cache).filter(value=>value.endsWith('administrative-settlement.cjs'));assert.deepEqual(brokerPaths,[join(dirname(installed),'dist','shared','administrative-settlement.cjs')]);
 const admin=new pg.Client({connectionString:process.env.MONSQLIZE_TEST_PG_URL,ssl:false});admin.on('error',()=>{});await admin.connect();
 const quote=value=>'"'+value.replaceAll('"','""')+'"',results=[];
 try{
  assert.equal((await admin.query("SELECT current_setting('monsqlize.b02_nonce') AS n")).rows[0].n,process.env.MONSQLIZE_TEST_PG_NONCE);
  for(const scenario of scenarios){
   step=scenario.direction+':install';
   const producer=scenario.direction==='cjs-to-esm'?cjs:esm,recovery=scenario.direction==='cjs-to-esm'?esm:cjs;
   const options=scenario.options,originalLink=fs.link;let failure;
   fs.link=async(existing,destination)=>{if(destination===options.manifestPath)throw Object.assign(new Error('Injected package-consumer manifest publication failure'),{code:'EACCES'});return originalLink(existing,destination);};syncBuiltinESMExports();
   try{await assert.rejects(producer.installLocalPostgreSQL(options),error=>{failure=error;return error.context.phase==='post'&&error.context.outcome==='committed'&&error.details.cleanupReceipt.ownerClosed===true;});}
   finally{fs.link=originalLink;syncBuiltinESMExports();}
   await assert.rejects(fs.readFile(options.manifestPath),{code:'ENOENT'});
   const before=(await admin.query('SELECT *,tableoid::text AS actual_oid FROM '+quote(options.schema)+'."__msq_source"')).rows;
   step=scenario.direction+':recover';
   await recovery.resumeLocalPostgreSQL({...options,installationId:failure.details.recovery.installationId});
   assert.deepEqual((await admin.query('SELECT *,tableoid::text AS actual_oid FROM '+quote(options.schema)+'."__msq_source"')).rows,before);
   const manifest=JSON.parse(await fs.readFile(options.manifestPath,'utf8'));assert.equal(manifest.sourceGeneration,before[0].source_generation);
   const configuration={type:'postgresql',database:'app',maxTimeMS:30000,config:{source:{endpoint:{...options.endpoint,user:options.businessRole}},schema:options.schema,connectTimeoutMS:30000}};
   const a=new CJSRoot(configuration),b=new ESMRoot(configuration),bootstrap={installations:[{type:'postgresql',manifestPath:options.manifestPath,scopes:[{pool:null,database:'app'}]}],timeoutMS:30000};let transaction;
   try{
    await assert.rejects(esm.bootstrapLocalInstallations(a,bootstrap),{code:'INVALID_ARGUMENT'});await assert.rejects(cjs.bootstrapLocalInstallations(b,bootstrap),{code:'INVALID_ARGUMENT'});
    step=scenario.direction+':bootstrap';await cjs.bootstrapLocalInstallations(a,bootstrap);await esm.bootstrapLocalInstallations(b,bootstrap);await a.connect();await b.connect();
    step=scenario.direction+':crud';
    await a.collection('items').insertOne({_id:'from-cjs',value:1});await b.collection('items').insertOne({_id:'from-esm',value:2});assert.equal((await b.collection('items').findOne({_id:'from-cjs'})).value,1);
    for(const [origin,foreign]of [[a,b],[b,a]]){
     step=scenario.direction+':foreign-session';
     transaction=await origin.startSession();await transaction.start();
     await assert.rejects(foreign.collection('items').insertOne({_id:'foreign-session'},{session:transaction.session}),{code:'TRANSACTION_SCOPE_MISMATCH'});
     await transaction.abort();await transaction.end();transaction=undefined;
    }
    assert.equal((await admin.query('SELECT count(*)::text AS n FROM '+quote(options.schema)+'.items')).rows[0].n,'2');
    const wrongPath=options.manifestPath+'.wrong-generation';await fs.writeFile(wrongPath,JSON.stringify({...manifest,sourceGeneration:randomUUID()}),{flag:'wx'});
    for(const [Root,api]of [[CJSRoot,cjs],[ESMRoot,esm]]){
     step=scenario.direction+':wrong-generation';
     const strong=new Root(configuration),ordinary=new Root(configuration);
     try{
      await api.bootstrapLocalInstallations(strong,{installations:[{type:'postgresql',manifestPath:wrongPath,scopes:[{pool:null,database:'app'}]}],timeoutMS:30000});
      await assert.rejects(strong.connect(),{code:'MAPPING_STALE'});
      await ordinary.connect();assert.equal((await ordinary.collection('items').findOne({_id:'from-cjs'})).value,1);
     }finally{await Promise.all([strong.close(),ordinary.close()]);}
    }
    results.push({direction:scenario.direction,oldCleanupSettled:failure.details.cleanupReceipt.state,sourceGenerationUnchanged:true,rootAuthorityIsolated:true,sessionAuthorityIsolated:true});
   }finally{if(transaction)await transaction.end();await Promise.all([a.close(),b.close()]);}
  }
  process.stdout.write(JSON.stringify({installed,brokerPaths,results})+'\n');
 }finally{await admin.end();}
})().catch(error=>{console.error('Package consumer step:',step,'context:',error.context);console.error(error);process.exitCode=1;});
