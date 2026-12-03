'use strict';
const assert=require('node:assert/strict'),{randomUUID}=require('node:crypto'),{resolve}=require('node:path'),{pathToFileURL}=require('node:url');
const {before,after,test}=require('node:test'),pg=require('pg');
assert.ok(process.env.MONSQLIZE_TEST_PG_URL);const expected=process.env.MONSQLIZE_TEST_PG_GUARD_BUILD;assert.ok(['metadata-2','metadata-3','metadata-4','metadata-5'].includes(expected));
const url=new URL(process.env.MONSQLIZE_TEST_PG_URL),oracle=new pg.Client({connectionString:url.href,ssl:false}),q=value=>'"'+value.replaceAll('"','""')+'"';oracle.on('error',()=>{});
before(async()=>{await oracle.connect();assert.equal((await oracle.query("SELECT current_setting('monsqlize.b02_nonce') AS n")).rows[0].n,process.env.MONSQLIZE_TEST_PG_NONCE);await require('./fixture-guard.cjs').prepareGuardRole(oracle,url.username);});after(()=>oracle.end());
for(const format of ['cjs','esm'])test(format+' actual '+expected+' module preserves explicit upgrade and borrowed ownership boundaries',async t=>{
    const schema='upgrade_'+randomUUID().replaceAll('-','');await oracle.query('CREATE SCHEMA '+q(schema));
    const schemaOid=(await oracle.query('SELECT oid::text FROM pg_namespace WHERE nspname=$1',[schema])).rows[0].oid;
    const request={protocol:'monsqlize-pg-guard/1',opcode:'status',nonce:randomUUID(),schema,schemaOid,access:'read',table:null,key:null,maxRows:'100000',maxBytes:'67108864',build:expected};
    await oracle.query('BEGIN');try{
        const row=(await oracle.query("WITH request AS MATERIALIZED (SELECT set_config('monsqlize_guard.request',$1,true) AS value) SELECT current_setting('monsqlize_guard.reply') AS reply FROM request WHERE value IS NOT NULL",[JSON.stringify(request)])).rows[0];
        assert.equal(JSON.parse(row.reply).module.build,expected,'The native build must be observed, not inferred from a fixture label');
    }finally{await oracle.query('ROLLBACK');}
    const Root=format==='cjs'?require('../../../dist/cjs/index.cjs'):(await import(pathToFileURL(resolve(__dirname,'../../../dist/esm/index.mjs')).href)).default;
    const roots=[],clients=[];t.after(async()=>{for(const root of roots.reverse())await root.close();for(const client of clients)await client.end();await oracle.query('DROP SCHEMA '+q(schema)+' CASCADE');});
    for(const kind of ['endpoint','borrowed']){
        const client=kind==='borrowed'?new pg.Client({connectionString:url.href,ssl:false}):undefined;let ended=0;
        if(client){client.on('error',()=>{});client.on('end',()=>ended++);await client.connect();clients.push(client);}
        const source=client?{connection:client}:{endpoint:{host:url.hostname,port:Number(url.port),database:url.pathname.slice(1),user:url.username,tls:{mode:'disable'}}};
        const root=new Root({type:'postgresql',database:'app',maxTimeMS:30000,config:{source,schema}});roots.push(root);const access=await root.connect();
        const items=access.collection('items_'+kind);
        if(!['metadata-4','metadata-5'].includes(expected)){
            await assert.rejects(items.insertOne({_id:'blocked'}),error=>error.code==='EXTENSION_UNAVAILABLE'&&error.details.reason==='PG_METADATA_GUARD_VERSION_MISMATCH');
            assert.equal((await oracle.query('SELECT count(*)::int AS n FROM pg_class WHERE relnamespace=$1::oid',[schemaOid])).rows[0].n,0,'Old-module failure must not create managed objects');
        }else{await items.insertOne({_id:'accepted'});assert.equal((await items.findOne({_id:'accepted'}))._id,'accepted');}
        await root.close();if(client){assert.equal(ended,0);assert.equal((await client.query('SELECT 73::int AS n')).rows[0].n,73);}
    }
});
