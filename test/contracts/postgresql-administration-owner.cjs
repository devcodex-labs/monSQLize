'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const {syncBuiltinESMExports}=require('node:module');
const {createHash}=require('node:crypto');

(async()=>{
 const input=JSON.parse(process.env.MONSQLIZE_TEST_PG_PACKAGE_OWNER),api=input.format==='esm'?await import('monsqlize/administration'):require('monsqlize/administration');
 const options=input.options,original=fs.link;
 if(input.pause){
  fs.link=async(from,to)=>{
   const result=await original(from,to);
   if(to===options.manifestPath+input.pause){
    const record=JSON.parse(await fs.readFile(to,'utf8'));
    await new Promise(resolve=>{process.once('message',message=>{assert.equal(message,'continue');resolve();});process.send({event:'paused',pid:process.pid,payload:record.payload});});
   }
   return result;
  };syncBuiltinESMExports();
 }
 try{
  if(input.mode==='bootstrap'){
   const Root=input.format==='esm'?(await import('monsqlize')).default:require('monsqlize'),root=new Root({type:'postgresql',database:'app',config:{schema:options.schema,source:{endpoint:{...options.endpoint,user:options.businessRole}},connectTimeoutMS:30000}});
   try{
    await api.bootstrapLocalInstallations(root,{installations:[{type:'postgresql',manifestPath:options.manifestPath,scopes:[{pool:null,database:'app'}]}],timeoutMS:30000});
    await root.connect();await root.collection('fresh_process').insertOne({_id:'fresh-'+input.format,pid:process.pid});
    assert.equal((await root.collection('fresh_process').findOne({_id:'fresh-'+input.format})).pid,process.pid);
   }finally{await root.close();}
  }else if(input.mode==='resume')await api.resumeLocalPostgreSQL({...options,installationId:input.installationId});
  else await api.installLocalPostgreSQL(options);
  const bytes=await fs.readFile(options.manifestPath),manifest=JSON.parse(bytes);
  process.stdout.write(JSON.stringify({ok:true,pid:process.pid,sourceGeneration:manifest.sourceGeneration,manifestSha256:createHash('sha256').update(bytes).digest('hex')})+'\n');
 }catch(error){process.stdout.write(JSON.stringify({ok:false,pid:process.pid,code:error.code,reason:error.details?.reason,context:error.context})+'\n');process.exitCode=2;}
 finally{fs.link=original;syncBuiltinESMExports();process.disconnect?.();}
})().catch(error=>{console.error(error);process.exitCode=1;process.disconnect?.();});
