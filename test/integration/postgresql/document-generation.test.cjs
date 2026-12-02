'use strict';
const assert=require('node:assert/strict'),{before,after,test}=require('node:test'),{randomUUID}=require('node:crypto'),{resolve}=require('node:path'),{pathToFileURL}=require('node:url'),pg=require('pg');
const address=process.env.MONSQLIZE_TEST_PG_URL;assert.ok(address,'A dedicated PostgreSQL fixture is required');const endpointURL=new URL(address),oracle=new pg.Client({connectionString:address,ssl:false}),role='b02_pin_'+randomUUID().replaceAll('-','');
oracle.on('error',()=>{});const q=value=>'"'+value.replaceAll('"','""')+'"';
before(async()=>{await oracle.connect();assert.equal((await oracle.query("SELECT current_setting('monsqlize.b02_nonce') AS n")).rows[0].n,process.env.MONSQLIZE_TEST_PG_NONCE);await oracle.query('CREATE ROLE '+q(role)+' LOGIN');await require('./fixture-guard.cjs').prepareGuardRole(oracle,role);});
after(async()=>{try{await oracle.query('DROP OWNED BY '+q(role)+' CASCADE');await oracle.query('DROP ROLE '+q(role));}finally{await oracle.end();}});
function stale(error){assert.equal(error.code,'MAPPING_STALE');assert.equal(error.context.phase,'validate');assert.equal(error.context.outcome,'not-started');return true;}
async function fixture(t,format,seed=true){
    const schema='pin_'+randomUUID().replaceAll('-',''),roots=[];await oracle.query('CREATE SCHEMA '+q(schema));await oracle.query('GRANT USAGE,CREATE ON SCHEMA '+q(schema)+' TO '+q(role));
    const Constructor=format==='cjs'?require('../../../dist/cjs/index.cjs'):(await import(pathToFileURL(resolve(__dirname,'../../../dist/esm/index.mjs')).href)).default;
    t.after(async()=>{const errors=[];for(const root of roots.reverse())try{await root.close();}catch(error){errors.push(error);}try{await oracle.query('DROP SCHEMA '+q(schema)+' CASCADE');}catch(error){errors.push(error);}if(errors.length)throw new AggregateError(errors,'PostgreSQL generation fixture cleanup failed');});
    const open=async(config={})=>{const root=new Constructor({type:'postgresql',database:'shop',maxTimeMS:10000,config:{source:{endpoint:{host:endpointURL.hostname,port:Number(endpointURL.port),database:endpointURL.pathname.slice(1),user:role,tls:{mode:'disable'}}},schema,connectTimeoutMS:10000,...config}});roots.push(root);return{root,access:await root.connect()};};
    if(seed){const original=await open();await original.access.collection('items').insertOne({_id:'seed'});await original.root.close();}
    const identity=async()=>{const rows=(await oracle.query('SELECT object_generation::text AS generation,object_oid::text AS oid FROM '+q(schema)+'.__msq_catalog WHERE physical_name=$1',['items'])).rows;assert.equal(rows.length,1);return rows[0];};
    const first=seed?await identity():undefined;
    const replace=async()=>{await oracle.query('DELETE FROM '+q(schema)+'.__msq_catalog WHERE physical_name=$1',['items']);await oracle.query('DROP TABLE '+q(schema)+'.items');const writer=await open();await writer.access.collection('items').insertOne({_id:'replacement'});await writer.root.close();const second=await identity();assert.notEqual(second.generation,first.generation);assert.notEqual(second.oid,first.oid);assert.deepEqual((await oracle.query('SELECT canonical_key FROM '+q(schema)+'.items')).rows[0].canonical_key,Buffer.from('msq1:'+Buffer.from('"replacement"').toString('base64url')));};
    return{schema,open,replace,identity,first};
}
for(const format of ['cjs','esm']){
    for(const settlement of ['commit','abort'])test(format+' first observation of a later catalog obeys '+settlement+' settlement before publishing its source generation',async t=>{
        const f=await fixture(t,format,false),{root,access}=await f.open(),writer=await f.open();await writer.access.collection('later').insertOne({_id:'external'});await writer.root.close();const tx=await root.startSession();try{await tx.start();assert.deepEqual(await access.collection('later').findOne({_id:'external'},{session:tx.session}),{_id:'external'});await tx[settlement]();}finally{await tx.end();}
        const source=q(f.schema)+'.__msq_scope_source',before=(await oracle.query('SELECT source_generation::text AS generation FROM '+source)).rows[0].generation,replacement=randomUUID();await oracle.query('UPDATE '+source+' SET source_generation=$1::uuid',[replacement]);assert.notEqual(replacement,before);assert.equal((await oracle.query('SELECT source_generation::text AS generation FROM '+source)).rows[0].generation,replacement);
        if(settlement==='commit'){await assert.rejects(access.collection('other').insertOne({_id:'must-not-write'}),stale);assert.equal((await oracle.query('SELECT to_regclass($1) AS object',[q(f.schema)+'.other'])).rows[0].object,null);}else{await access.collection('other').insertOne({_id:'allowed'});assert.deepEqual(await access.collection('other').findOne({_id:'allowed'}),{_id:'allowed'});}
    });
    test(format+' a catalog created solely inside a committed session keeps its source generation on the next unit',async t=>{
        const f=await fixture(t,format,false),{root,access}=await f.open(),tx=await root.startSession();try{await tx.start();await access.collection('first').insertOne({_id:'committed'},{session:tx.session});await tx.commit();}finally{await tx.end();}
        const source=q(f.schema)+'.__msq_scope_source',before=(await oracle.query('SELECT source_generation::text AS generation FROM '+source)).rows;assert.equal(before.length,1);const replacement=randomUUID();await oracle.query('UPDATE '+source+' SET source_generation=$1::uuid',[replacement]);assert.notEqual(replacement,before[0].generation);assert.equal((await oracle.query('SELECT source_generation::text AS generation FROM '+source)).rows[0].generation,replacement);
        for(let attempt=0;attempt<2;attempt++)await assert.rejects(access.collection('other').insertOne({_id:'must-not-write'}),stale);
        assert.equal((await oracle.query('SELECT count(*)::int AS n FROM '+q(f.schema)+'.__msq_catalog WHERE physical_name=$1',['other'])).rows[0].n,0);assert.equal((await oracle.query('SELECT count(*)::int AS n FROM '+q(f.schema)+'.first')).rows[0].n,1);assert.equal((await oracle.query('SELECT to_regclass($1) AS object',[q(f.schema)+'.other'])).rows[0].object,null);
    });
    test(format+' an aborted first catalog creation does not pin an uncommitted source generation',async t=>{
        const f=await fixture(t,format,false),{root,access}=await f.open(),tx=await root.startSession();try{await tx.start();await access.collection('first').insertOne({_id:'rolled-back'},{session:tx.session});await tx.abort();}finally{await tx.end();}assert.equal((await oracle.query('SELECT to_regclass($1) AS object',[q(f.schema)+'.__msq_scope_source'])).rows[0].object,null);
        const writer=await f.open();await writer.access.collection('replacement').insertOne({_id:'new-generation'});await writer.root.close();await access.collection('other').insertOne({_id:'allowed'});assert.deepEqual(await access.collection('other').findOne({_id:'allowed'}),{_id:'allowed'});assert.equal((await oracle.query('SELECT to_regclass($1) AS object',[q(f.schema)+'.first'])).rows[0].object,null);
    });
    test(format+' first read solely inside a committed user transaction pins the old generation',async t=>{
        const f=await fixture(t,format),{root,access}=await f.open(),items=access.collection('items'),tx=await root.startSession();try{await tx.start();assert.deepEqual(await items.findOne({_id:'seed'},{session:tx.session}),{_id:'seed'});await tx.commit();}finally{await tx.end();}await f.replace();for(let attempt=0;attempt<2;attempt++)await assert.rejects(items.findOne({_id:'replacement'}),stale);
    });
    test(format+' aborted first read does not publish a temporary generation pin',async t=>{
        const f=await fixture(t,format),{root,access}=await f.open(),items=access.collection('items'),tx=await root.startSession();try{await tx.start();assert.deepEqual(await items.findOne({_id:'seed'},{session:tx.session}),{_id:'seed'});await tx.abort();}finally{await tx.end();}await f.replace();assert.deepEqual(await items.findOne({_id:'replacement'}),{_id:'replacement'});
    });
    test(format+' successful configured mapping inspection pins its generation before the first user query',async t=>{
        const f=await fixture(t,format),mapping=JSON.stringify(['shop','mapped']),{access}=await f.open({mappings:{[mapping]:{mode:'document',table:'items'}}});await f.replace();for(let attempt=0;attempt<2;attempt++)await assert.rejects(access.collection('mapped').findOne({_id:'replacement'}),stale);
    });
    test(format+' first write solely inside a committed session pins its generation and refuses later writes to a replacement',async t=>{
        const f=await fixture(t,format),{root,access}=await f.open(),items=access.collection('items'),tx=await root.startSession();try{await tx.start();await items.insertOne({_id:'own-write'},{session:tx.session});await tx.commit();}finally{await tx.end();}await f.replace();const before=(await oracle.query('SELECT next_row::text AS value FROM '+q(f.schema)+'.__msq_catalog WHERE physical_name=$1',['items'])).rows;await assert.rejects(items.insertOne({_id:'must-not-write'}),stale);await assert.rejects(items.findOne({_id:'replacement'}),stale);assert.deepEqual((await oracle.query('SELECT next_row::text AS value FROM '+q(f.schema)+'.__msq_catalog WHERE physical_name=$1',['items'])).rows,before);assert.equal((await oracle.query('SELECT count(*)::int AS n FROM '+q(f.schema)+'.items')).rows[0].n,1);
    });
    for(const key of ['0','-1'])test(format+' invalid row key '+key+' is rejected rather than silently filtered into a false miss',async t=>{
        const f=await fixture(t,format),{access}=await f.open();await oracle.query('UPDATE '+q(f.schema)+'.items SET row_key=$1::bigint',[key]);await assert.rejects(access.collection('items').findOne({_id:'seed'}),{code:'VALUE_DECODE_FAILED'});assert.equal((await oracle.query('SELECT row_key::text AS value FROM '+q(f.schema)+'.items')).rows[0].value,key);
    });
}
