'use strict';
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {before,after,test}=require('node:test');
const pg=require('pg');
const {pathToFileURL}=require('node:url');
const {resolve}=require('node:path');
const base='../../../.generated/test-dist/src/';
const {PostgreSQLResourceOwner,contextForSource,isRetryablePostgreSQLFailure}=require(base+'adapters/postgresql/resources.js');
const {bindPostgreSQLTransaction}=require(base+'adapters/postgresql/transaction-profile.js');
const {logicalIdentity,encodeLogicalValue}=require(base+'core/runtime/value-codec.js');
const {createHash}=require('node:crypto');
const {PostgreSQLMetadataBudget,beginPostgreSQLMetadataOperation,currentPostgreSQLMetadataBudget}=require(base+'adapters/postgresql/metadata-budget.js');
const {openConnectionLocalCatalog}=require(base+'adapters/postgresql/local-catalog.js');
const {withPostgreSQLUnit}=require(base+'adapters/postgresql/operation.js');
const {runTemplate}=require(base+'adapters/postgresql/catalog.js');
const {PostgreSQLDocumentStore}=require(base+'adapters/postgresql/document-store.js');
const {PostgreSQLPublicRootHost}=require(base+'entry/runtime-postgresql-public.js');
const {reserveClient}=require(base+'adapters/postgresql/driver-gate.js');
const {beforeSqlUnitReturn}=require(base+'core/runtime/sql-source.js');
const {SqlSessionOwner}=require(base+'core/runtime/sql-session.js');
assert.ok(process.env.MONSQLIZE_TEST_PG_URL);
const url=new URL(process.env.MONSQLIZE_TEST_PG_URL),oracle=new pg.Client({connectionString:url.href,ssl:false});oracle.on('error',()=>{});
const q=value=>'"'+value.replaceAll('"','""')+'"';
const endpoint={host:url.hostname,port:Number(url.port),database:url.pathname.slice(1),user:url.username,tls:{mode:'disable'}};
before(async()=>{await oracle.connect();assert.equal((await oracle.query("SELECT current_setting('monsqlize.b02_nonce') AS n")).rows[0].n,process.env.MONSQLIZE_TEST_PG_NONCE);await require('./fixture-guard.cjs').prepareGuardRole(oracle,url.username);});
after(()=>oracle.end());

for(const variant of ['propagated','read','empty','caught'])test('nested admission failure retains '+variant+' outer dispatch evidence and preserves exact savepoint effects',async t=>{
    const schema='budget_'+randomUUID().replaceAll('-','');await oracle.query('CREATE SCHEMA '+q(schema));const owner=new PostgreSQLResourceOwner(),sessions=new SqlSessionOwner();let handle;
    t.after(async()=>{try{if(handle)await sessions.end(handle);}finally{try{await owner.close();}finally{await oracle.query('DROP SCHEMA '+q(schema)+' CASCADE');}}});
    const resource=await owner.connectEndpoint(endpoint,{schema,connectTimeoutMS:30000}),opened=await openConnectionLocalCatalog(resource),source=opened.source,scope={mappingContext:'test',logicalDatabase:'app',collection:'items'},limits={maxRows:2,maxBytes:1048576},store=new PostgreSQLDocumentStore(resource,source,opened.authority,scope,limits),conflict=new PostgreSQLDocumentStore(resource,source,opened.authority,{...scope,table:'other'},limits);await store.insertOne({...contextForSource(source,'dispatch-seed'),deadlineMs:Date.now()+30000},{_id:'seed'});
    handle=sessions.create(source,{...contextForSource(source,'dispatch-session'),deadlineMs:Date.now()+30000});await sessions.start(handle);
    const action=sessions.run(handle,{...contextForSource(source,'dispatch-action'),deadlineMs:Date.now()+30000},(_unit,context)=>withPostgreSQLUnit(source,context,async()=>{if(variant==='read')assert.deepEqual(await store.findEqual(context,{_id:'seed'}),{_id:'seed'});else if(variant!=='empty')await store.insertOne(context,{_id:'prior'});try{await conflict.insertOne(context,{_id:'forbidden'});assert.fail('Conflicting alias must reject');}catch(error){if(variant!=='caught')throw error;assert.equal(error.code,'MAPPING_INVALID');assert.equal(error.context.phase,'validate');assert.equal(error.context.outcome,'not-started');}}));
    if(variant==='caught')await action;else await assert.rejects(action,error=>{assert.equal(error.code,'MAPPING_INVALID');assert.equal(error.context.phase,variant==='empty'?'validate':'execute');assert.equal(error.context.outcome,variant==='empty'?'not-started':'rolled-back');return true;});
    assert.equal(sessions.transactionState(handle),'active');await sessions.commit(handle);assert.equal((await oracle.query('SELECT count(*)::int AS n FROM '+q(schema)+'.items')).rows[0].n,variant==='caught'?2:1);assert.equal((await oracle.query('SELECT to_regclass($1) AS object',[q(schema)+'.other'])).rows[0].object,null);
});

for(const catalog of ['empty','existing'])test('nested successful primitives restore '+catalog+' catalog and document pins when the outer savepoint rolls back before session COMMIT',async t=>{
    const schema='budget_'+randomUUID().replaceAll('-','');await oracle.query('CREATE SCHEMA '+q(schema));const owner=new PostgreSQLResourceOwner(),sessions=new SqlSessionOwner();let handle;
    t.after(async()=>{const failures=[];for(const action of [...(handle?[()=>sessions.end(handle)]:[]),()=>owner.close(),()=>oracle.query('DROP SCHEMA '+q(schema)+' CASCADE')])try{await action();}catch(error){failures.push(error);}if(failures.length)throw new AggregateError(failures,'Nested primitive cleanup failed');});
    const resource=await owner.connectEndpoint(endpoint,{schema,connectTimeoutMS:30000}),opened=await openConnectionLocalCatalog(resource),source=opened.source,store=new PostgreSQLDocumentStore(resource,source,opened.authority,{mappingContext:'test',logicalDatabase:'app',collection:'items'},{maxRows:2,maxBytes:1048576});
    if(catalog==='existing'){const anchor=new PostgreSQLDocumentStore(resource,source,opened.authority,{mappingContext:'test',logicalDatabase:'app',collection:'anchor'},{maxRows:2,maxBytes:1048576});await anchor.insertOne({...contextForSource(source,'anchor'),deadlineMs:Date.now()+30000},{_id:'anchor'});}
    handle=sessions.create(source,{...contextForSource(source,'nested-session'),deadlineMs:Date.now()+30000});await sessions.start(handle);const sentinel=new Error('Injected outer primitive failure after nested success');
    await assert.rejects(sessions.run(handle,{...contextForSource(source,'nested-action'),deadlineMs:Date.now()+30000},(_unit,context)=>withPostgreSQLUnit(source,context,async()=>{await store.insertOne(context,{_id:'rolled-back'});assert.deepEqual(await store.findEqual(context,{_id:'rolled-back'}),{_id:'rolled-back'});throw sentinel;})),error=>{assert.equal(error,sentinel);assert.equal(error.context.outcome,'rolled-back');return true;});
    assert.equal(sessions.transactionState(handle),'active');assert.equal((await oracle.query('SELECT to_regclass($1) AS object',[q(schema)+'.items'])).rows[0].object,null);await sessions.commit(handle);assert.equal((await oracle.query('SELECT to_regclass($1) AS object',[q(schema)+'.items'])).rows[0].object,null);
    if(catalog==='empty')assert.equal((await oracle.query('SELECT to_regclass($1) AS object',[q(schema)+'.__msq_scope_source'])).rows[0].object,null);else assert.equal((await oracle.query('SELECT count(*)::int AS n FROM '+q(schema)+'.anchor')).rows[0].n,1);
    await store.insertOne({...contextForSource(source,'after-nested-rollback'),deadlineMs:Date.now()+30000},{_id:'committed'});assert.deepEqual(await store.findEqual({...contextForSource(source,'after-nested-read'),deadlineMs:Date.now()+30000},{_id:'committed'}),{_id:'committed'});assert.equal((await oracle.query('SELECT count(*)::int AS n FROM '+q(schema)+'.items')).rows[0].n,1);
});

for(const format of ['cjs','esm'])test(format+' three catalog containers do not consume a two-business-row limit; the third business row still fails',async t=>{
    const schema='budget_'+randomUUID().replaceAll('-','');await oracle.query('CREATE SCHEMA '+q(schema));
    const options={type:'postgresql',database:'app',maxTimeMS:30000,config:{source:{endpoint},schema,execution:{maxRows:2,maxBytes:1048576}}};
    const Root=format==='cjs'?require('../../../dist/cjs/index.cjs'):(await import(pathToFileURL(resolve(__dirname,'../../../dist/esm/index.mjs')).href)).default;
    const root=new Root(options);t.after(async()=>{await root.close();await oracle.query('DROP SCHEMA '+q(schema)+' CASCADE');});
    const host=await root.connect();for(const name of ['one','two','three'])await host.db().collection(name).insertOne({_id:name,value:1});
    assert.equal((await host.db().collection('one').findOne({_id:'one'})).value,1);
    await host.db().collection('one').insertOne({_id:'second',value:2});assert.equal((await host.db().collection('one').findOne({value:2}))._id,'second');
    await host.db().collection('one').insertOne({_id:'third',value:3});await assert.rejects(host.db().collection('one').findOne({value:99}),{code:'RESOURCE_LIMIT'});
    assert.equal((await host.db().collection('one').findOne({_id:'one'}))._id,'one');
});

for(const format of ['cjs','esm'])test(format+' public execution byte increase raises the whole business metadata frame',async t=>{
    const schema='budget_'+randomUUID().replaceAll('-','');await oracle.query('CREATE SCHEMA '+q(schema));const roots=[];
    t.after(async()=>{for(const root of roots.reverse())await root.close();await oracle.query('DROP SCHEMA '+q(schema)+' CASCADE');});
    const Root=format==='cjs'?require('../../../dist/cjs/index.cjs'):(await import(pathToFileURL(resolve(__dirname,'../../../dist/esm/index.mjs')).href)).default;
    const open=async maxBytes=>{const root=new Root({type:'postgresql',database:'app',maxTimeMS:30000,config:{source:{endpoint},schema,...(maxBytes===undefined?{}:{execution:{maxRows:2,maxBytes}})}});roots.push(root);return{root,access:await root.connect()};};
    const seed=await open();await seed.access.collection('items').insertOne({_id:'seed',value:1});await seed.root.close();
    const previous=(await oracle.query('SELECT aliases FROM '+q(schema)+'.__msq_catalog WHERE physical_name=$1',['items'])).rows[0].aliases;
    const aliases=JSON.parse(previous.toString('utf8'));aliases.push(['x'.repeat(1500000),'app','large-context']);
    await oracle.query('UPDATE '+q(schema)+'.__msq_catalog SET aliases=$1 WHERE physical_name=$2',[Buffer.from(JSON.stringify(aliases)),'items']);
    const ordinary=await open();await assert.rejects(ordinary.access.collection('items').findOne({_id:'seed'}),{code:'RESOURCE_LIMIT'});await ordinary.root.close();
    const increased=await open(134217728);assert.equal((await increased.access.collection('items').findOne({_id:'seed'})).value,1);await increased.root.close();
    assert.equal((await oracle.query('SELECT count(*)::int AS n FROM '+q(schema)+'.items')).rows[0].n,1);
});

test('two genuine large native catalog reads share one operation allowance across units while independent calls each pass',async t=>{
    const schema='budget_'+randomUUID().replaceAll('-','');await oracle.query('CREATE SCHEMA '+q(schema));
    const owner=new PostgreSQLResourceOwner();t.after(async()=>{await owner.close();await oracle.query('DROP SCHEMA '+q(schema)+' CASCADE');});
    const resource=await owner.connectEndpoint(endpoint,{schema,connectTimeoutMS:30000}),opened=await openConnectionLocalCatalog(resource),source=opened.source;
    const store=new PostgreSQLDocumentStore(resource,source,opened.authority,{mappingContext:'test',logicalDatabase:'app',collection:'items'},{maxRows:2,maxBytes:1048576});
    await store.insertOne({...contextForSource(source,'large-seed'),deadlineMs:Date.now()+30000},{_id:'seed'});
    const aliases=Buffer.from(JSON.stringify([['test','app','x'.repeat(1500000)]]));
    await oracle.query('UPDATE '+q(schema)+'.__msq_catalog SET aliases=$1 WHERE physical_name=$2',[aliases,'items']);
    const read=context=>withPostgreSQLUnit(source,context,unit=>runTemplate(resource,unit,context,'registry-find',{schema,values:['items']}));
    for(const label of ['separate-one','separate-two']){
        const result=await read({...contextForSource(source,label),deadlineMs:Date.now()+30000});assert.equal(result.rows[0][2].length,aliases.length*2+2);
    }
    const context={...contextForSource(source,'combined'),deadlineMs:Date.now()+30000},end=beginPostgreSQLMetadataOperation(resource,context.operationId);
    try{await read(context);assert.ok(currentPostgreSQLMetadataBudget(resource,context.operationId).remaining().maxBytes<33554432);await assert.rejects(read(context),{code:'RESOURCE_LIMIT'});}
    finally{end();}
    const raised={...contextForSource(source,'raised'),deadlineMs:Date.now()+30000},finish=beginPostgreSQLMetadataOperation(resource,raised.operationId,{maxBytes:134217728});
    try{await read(raised);await read(raised);assert.ok(currentPostgreSQLMetadataBudget(resource,raised.operationId).remaining().maxBytes>0);}finally{finish();}
    assert.equal((await read({...contextForSource(source,'recovered'),deadlineMs:Date.now()+30000})).rows.length,1);
});

for(const poison of ['before-dispatch','native-error'])test(poison+' poisoned real operation refuses COMMIT, rolls back partial work and recovers',async t=>{
    const schema='budget_'+randomUUID().replaceAll('-','');await oracle.query('CREATE SCHEMA '+q(schema));
    let commits=0,status;const cleanup=[],owner=new PostgreSQLResourceOwner({gateFactory(driver,client){const gate=reserveClient(driver,client);status=()=>gate.status();return{...gate,query(text,bindings,control){if(text==='COMMIT')commits++;if(text==='ROLLBACK'||text.startsWith('ROLLBACK TO SAVEPOINT ')||text.startsWith('RELEASE SAVEPOINT '))cleanup.push({text,control,at:Date.now()});return gate.query(text,bindings,control);}};}});
    t.after(async()=>{await owner.close();await oracle.query('DROP SCHEMA '+q(schema)+' CASCADE');});
    const resource=await owner.connectEndpoint(endpoint,{schema,connectTimeoutMS:30000}),opened=await openConnectionLocalCatalog(resource),source=opened.source;
    const store=new PostgreSQLDocumentStore(resource,source,opened.authority,{mappingContext:'test',logicalDatabase:'app',collection:'items'},{maxRows:2,maxBytes:1048576});
    await store.insertOne({...contextForSource(source,'seed'),deadlineMs:Date.now()+30000},{_id:'seed',value:1});
    commits=0;
    const context={...contextForSource(source,'poison'),deadlineMs:Date.now()+30000},end=beginPostgreSQLMetadataOperation(resource,context.operationId),budget=currentPostgreSQLMetadataBudget(resource,context.operationId);
    try{
        await assert.rejects(withPostgreSQLUnit(source,context,async unit=>{
            await runTemplate(resource,unit,context,'meta',{schema,values:[schema,'items']});
            await runTemplate(resource,unit,context,'document-ddl',{schema,table:'prior_uncommitted'});
            // Inject prior accounted work to exercise the exact remaining-byte
            // boundary without allocating a 64 MiB fixture or a fake reply.
            budget.charge(0,budget.limits().maxBytes-(poison==='native-error'?8192:1));
            await assert.rejects(runTemplate(resource,unit,context,'meta',{schema,values:[schema,'items']}),{code:'RESOURCE_LIMIT'});
            assert.equal(status(),poison==='native-error'?'E':'T');
            await assert.rejects(runTemplate(resource,unit,context,'document-ddl',{schema,table:'forbidden'}),{code:'INVALID_OPERATION'});
            await assert.rejects(unit.commit(context),error=>error.code==='INVALID_OPERATION'&&error.context.phase==='commit'&&error.context.outcome==='not-started');assert.equal(unit.transactionState,'active');assert.equal(commits,0);
            return 'caught';
        }),{code:'INVALID_OPERATION'});
    }finally{end();}
    assert.equal((await oracle.query('SELECT to_regclass($1) AS value',[schema+'.forbidden'])).rows[0].value,null);
    assert.equal((await oracle.query('SELECT to_regclass($1) AS value',[schema+'.prior_uncommitted'])).rows[0].value,null);assert.equal(commits,0);
    assert.equal((await store.findEqual({...contextForSource(source,'next'),deadlineMs:Date.now()+30000},{_id:'seed'})).value,1);
    assert.ok(cleanup.some(value=>value.text==='ROLLBACK'));for(const item of cleanup){assert.equal(item.control.signal,undefined);assert.ok(item.control.deadlineMs>item.at&&item.control.deadlineMs<=item.at+1520);}
});

for(const terminal of ['idle','disconnected'])test(terminal+' poisoned COMMIT retains unknown outcome without dispatch or source reuse',async t=>{
    const schema='budget_'+randomUUID().replaceAll('-','');await oracle.query('CREATE SCHEMA '+q(schema));let held,commits=0;
    const owner=new PostgreSQLResourceOwner({gateFactory(driver,client){held=reserveClient(driver,client);return{...held,query(text,bindings,control){if(text==='COMMIT')commits++;return held.query(text,bindings,control);}};}});
    t.after(async()=>{await owner.close();await oracle.query('DROP SCHEMA '+q(schema)+' CASCADE');});
    const resource=await owner.connectEndpoint(endpoint,{schema,connectTimeoutMS:30000}),opened=await openConnectionLocalCatalog(resource),source=opened.source;
    const context={...contextForSource(source,'uncertain'),deadlineMs:Date.now()+30000},end=beginPostgreSQLMetadataOperation(resource,context.operationId),budget=currentPostgreSQLMetadataBudget(resource,context.operationId);
    const primary=Object.assign(new Error('Injected accounted quota failure'),{code:'RESOURCE_LIMIT'});
    try{await assert.rejects(withPostgreSQLUnit(source,context,async unit=>{
        await runTemplate(resource,unit,context,'document-ddl',{schema,table:'pending'});budget.fail(primary);
        if(terminal==='idle')await held.query('ROLLBACK',[],{deadlineMs:Date.now()+1500});
        else{assert.equal((await oracle.query('SELECT pg_terminate_backend($1) AS stopped',[Number(resource.info.backendPid)])).rows[0].stopped,true);for(let i=0;i<100&&held.status()!==null;i++)await new Promise(resolve=>setTimeout(resolve,10));}
        assert.equal(held.status(),terminal==='idle'?'I':null);
        await assert.rejects(unit.commit(context),error=>error.code==='INVALID_OPERATION'&&error.context.phase==='commit'&&error.context.outcome==='unknown');
        assert.equal(commits,0);assert.equal(unit.transactionState,'unknown');throw primary;
    }),error=>error.code==='RESOURCE_LIMIT'&&error.context.outcome==='unknown');}finally{end();}
    assert.equal((await oracle.query('SELECT to_regclass($1) AS value',[schema+'.pending'])).rows[0].value,null);
    await assert.rejects(source.acquire({...contextForSource(source,'no-reuse'),deadlineMs:Date.now()+30000}),{code:'CONNECTION_CLOSED'});
});

for(const variant of ['COMMIT','ROLLBACK','ABORTED-COMMIT'])test('confirmed '+variant+' then disconnect preserves settlement and quarantines the connection',async t=>{
    const command=variant==='ABORTED-COMMIT'?'COMMIT':variant,tag=variant==='ABORTED-COMMIT'?'ROLLBACK':command;
    const schema='budget_'+randomUUID().replaceAll('-','');await oracle.query('CREATE SCHEMA '+q(schema));let armed=true;
    const owner=new PostgreSQLResourceOwner({gateFactory(driver,client){const gate=reserveClient(driver,client);return{...gate,async query(text,bindings,control){
        const result=await gate.query(text,bindings,control);
        if(armed&&text===command){armed=false;assert.equal(result.command,tag);assert.equal(gate.status(),'I');assert.equal((await oracle.query('SELECT pg_terminate_backend($1) AS stopped',[client.processID])).rows[0].stopped,true);for(let i=0;i<100&&gate.status()!==null;i++)await new Promise(resolve=>setTimeout(resolve,10));assert.equal(gate.status(),null);}
        return result;
    }};}});
    t.after(async()=>{await owner.close();await oracle.query('DROP SCHEMA '+q(schema)+' CASCADE');});
    const resource=await owner.connectEndpoint(endpoint,{schema,connectTimeoutMS:30000}),opened=await openConnectionLocalCatalog(resource),source=opened.source;
    const context={...contextForSource(source,'post-settlement'),deadlineMs:Date.now()+30000},unit=await source.acquire(context);await unit.begin(context);let commitEvidence;beforeSqlUnitReturn(source,unit,evidence=>{commitEvidence=evidence.commit;});
    await runTemplate(resource,unit,context,'document-ddl',{schema,table:'pending'});
    if(variant==='ABORTED-COMMIT')await assert.rejects(runTemplate(resource,unit,context,'page',{schema,table:'absent',values:[0n,1048576n,true]}),{code:'DATABASE_ERROR'});
    let error,releasing;try{await(command==='COMMIT'?unit.commit(context):unit.rollback(context));}catch(caught){error=caught;}
    try{await unit.release();}catch(caught){releasing=caught;}
    assert.ok(error,'The failed connection must be reported without discarding confirmed settlement');assert.equal(error.context.phase,'post');assert.equal(error.context.outcome,tag==='COMMIT'?'committed':'rolled-back');assert.equal(unit.transactionState,'idle');assert.equal(releasing,undefined);
    assert.equal((await oracle.query('SELECT to_regclass($1) IS NOT NULL AS present',[schema+'.pending'])).rows[0].present,tag==='COMMIT');
    assert.equal(commitEvidence,tag==='COMMIT'?'confirmed':'unconfirmed');
    await assert.rejects(source.acquire({...contextForSource(source,'no-post-reuse'),deadlineMs:Date.now()+30000}),{code:'CONNECTION_CLOSED'});
});

test('injected lost COMMIT acknowledgement never publishes confirmed evidence despite independent durable commit',async t=>{
    const schema='budget_'+randomUUID().replaceAll('-','');await oracle.query('CREATE SCHEMA '+q(schema));const acknowledgement=new Error('Injected acknowledgement loss after actual COMMIT');let armed=true;
    const owner=new PostgreSQLResourceOwner({gateFactory(driver,client){const gate=reserveClient(driver,client);return{...gate,async query(text,values,control){const result=await gate.query(text,values,control);if(armed&&text==='COMMIT'){armed=false;assert.equal(result.command,'COMMIT');assert.equal(gate.status(),'I');assert.equal((await oracle.query('SELECT to_regclass($1) IS NOT NULL AS present',[schema+'.pending'])).rows[0].present,true);throw acknowledgement;}return result;}};}});
    t.after(async()=>{await owner.close();await oracle.query('DROP SCHEMA '+q(schema)+' CASCADE');});
    const resource=await owner.connectEndpoint(endpoint,{schema,connectTimeoutMS:30000}),opened=await openConnectionLocalCatalog(resource),source=opened.source,context={...contextForSource(source,'unknown-acknowledgement'),deadlineMs:Date.now()+30000},unit=await source.acquire(context);await unit.begin(context);await runTemplate(resource,unit,context,'document-ddl',{schema,table:'pending'});let commitEvidence;beforeSqlUnitReturn(source,unit,evidence=>{commitEvidence=evidence.commit;});
    await assert.rejects(unit.commit(context),error=>{assert.equal(error.context.phase,'commit');assert.equal(error.context.outcome,'unknown');return true;});await unit.release();assert.equal(armed,false);assert.equal(commitEvidence,'unconfirmed');assert.equal((await oracle.query('SELECT to_regclass($1) IS NOT NULL AS present',[schema+'.pending'])).rows[0].present,true);await assert.rejects(source.acquire({...contextForSource(source,'no-reuse-after-unknown'),deadlineMs:Date.now()+30000}),{code:'CONNECTION_CLOSED'});
});

test('natural COMMIT serialization error with Ready I remains rolled back after a subsequent backend disconnect',async t=>{
    const schema='budget_'+randomUUID().replaceAll('-','');await oracle.query('CREATE SCHEMA '+q(schema));let observed=false;
    const owner=new PostgreSQLResourceOwner({gateFactory(driver,client){const gate=reserveClient(driver,client);return{...gate,async query(text,bindings,control){
        try{return await gate.query(text,bindings,control);}catch(error){if(text==='COMMIT'&&error.code==='40001'){
            assert.equal(gate.status(),'I');observed=true;assert.equal((await oracle.query('SELECT pg_terminate_backend($1) AS stopped',[client.processID])).rows[0].stopped,true);
            for(let i=0;i<100&&gate.status()!==null;i++)await new Promise(resolve=>setTimeout(resolve,10));assert.equal(gate.status(),null);
        }throw error;}
    }};}}),native=new pg.Client({connectionString:url.href,ssl:false});native.on('error',()=>{});let nativeConnected=false;
    t.after(async()=>{const failures=[];for(const action of [...(nativeConnected?[()=>native.query('ROLLBACK')]:[]),()=>native.end(),()=>owner.close(),()=>oracle.query('DROP SCHEMA '+q(schema)+' CASCADE')])try{await action();}catch(error){failures.push(error);}if(failures.length)throw new AggregateError(failures,'Serialization fixture cleanup failed');});
    await native.connect();nativeConnected=true;
    const resource=await owner.connectEndpoint(endpoint,{schema,connectTimeoutMS:30000}),opened=await openConnectionLocalCatalog(resource),source=opened.source;
    for(const name of ['items','read_items']){const store=new PostgreSQLDocumentStore(resource,source,opened.authority,{mappingContext:'test',logicalDatabase:'app',collection:name},{maxRows:2,maxBytes:1048576});await store.insertOne({...contextForSource(source,'seed-'+name),deadlineMs:Date.now()+30000},{_id:'seed',value:0});}
    const generation=(await oracle.query('SELECT object_generation::text AS generation FROM '+q(schema)+'.__msq_catalog WHERE physical_name=$1',['items'])).rows[0].generation;
    await native.query('BEGIN ISOLATION LEVEL SERIALIZABLE');await native.query('SAVEPOINT read_probe');await native.query('SELECT count(*) FROM '+q(schema)+'.items');await native.query('ROLLBACK TO SAVEPOINT read_probe');
    const context=bindPostgreSQLTransaction({...contextForSource(source,'commit-conflict'),deadlineMs:Date.now()+30000},{isolationLevel:'serializable'});
    await assert.rejects(withPostgreSQLUnit(source,context,async unit=>{
        await runTemplate(resource,unit,context,'page',{schema,table:'read_items',values:[0n,1048576n,true]});
        await native.query('UPDATE '+q(schema)+'.read_items SET document_payload=convert_to($1,\'UTF8\')',[JSON.stringify({_id:'seed',value:1})]);
        const key=Buffer.from(logicalIdentity('pending')),payload=Buffer.from(encodeLogicalValue({_id:'pending'}));
        await runTemplate(resource,unit,context,'insert',{schema,table:'items',values:[2n,createHash('sha256').update(key).digest(),key,payload,generation]});
        await native.query('COMMIT');
    }),error=>{assert.equal(error.code,'WRITE_CONFLICT');assert.equal(error.context.phase,'post');assert.equal(error.context.outcome,'rolled-back');assert.equal(error.context.nativeCode,'40001');assert.equal(isRetryablePostgreSQLFailure(error),false);return true;});
    assert.equal(observed,true);assert.equal((await oracle.query('SELECT count(*)::int AS n FROM '+q(schema)+'.items')).rows[0].n,1);
    await assert.rejects(source.acquire({...contextForSource(source,'no-error-reuse'),deadlineMs:Date.now()+30000}),{code:'CONNECTION_CLOSED'});
});

test('admission resource charges real builtin probes and preserves RESOURCE_LIMIT without creating objects',async t=>{
    const schema='budget_'+randomUUID().replaceAll('-','');await oracle.query('CREATE SCHEMA '+q(schema));
    const budget=new PostgreSQLMetadataBudget();budget.charge(0,67108863);
    const owner=new PostgreSQLResourceOwner({},undefined,budget);t.after(async()=>{await owner.close();await oracle.query('DROP SCHEMA '+q(schema)+' CASCADE');});
    await assert.rejects(owner.connectEndpoint(endpoint,{schema,connectTimeoutMS:30000}),{code:'RESOURCE_LIMIT'});
    assert.equal((await oracle.query('SELECT count(*)::int AS n FROM pg_class WHERE relnamespace=$1::regnamespace',[schema])).rows[0].n,0);
});

test('a failed call rolls back its savepoint, preserves prior transaction writes and gives the next call a fresh budget',async t=>{
    const schema='budget_'+randomUUID().replaceAll('-','');await oracle.query('CREATE SCHEMA '+q(schema));
    const controls=[];let armed=false;
    const primary=Object.assign(new Error('Injected metadata quota boundary'),{code:'RESOURCE_LIMIT',beforeDispatch:true});
    const host=new PostgreSQLPublicRootHost({type:'postgresql',database:'app',maxTimeMS:30000,config:{source:{endpoint},schema}},randomUUID(),1,undefined,{owner:{gateFactory(driver,client){const gate=reserveClient(driver,client);return{...gate,query(text,bindings,control){
        if(armed&&text.includes("current_setting('monsqlize_guard.reply')")){armed=false;throw primary;}
        if(text.startsWith('ROLLBACK TO SAVEPOINT ')||text.startsWith('RELEASE SAVEPOINT '))controls.push({text,control,at:Date.now()});return gate.query(text,bindings,control);
    }};}}});
    t.after(async()=>{await host.close();await oracle.query('DROP SCHEMA '+q(schema)+' CASCADE');});await host.connect();
    await host.db().collection('items').insertOne({_id:'seed'});
    const tx=await host.startSession();await tx.start();
    try{
        await host.db().collection('items').insertOne({_id:'prior'},{session:tx.session});armed=true;
        await assert.rejects(host.db().collection('items').findOne({_id:'seed'},{session:tx.session}),error=>error.code==='RESOURCE_LIMIT'&&error.context.outcome==='rolled-back');
        const recovery=controls.slice(-2);assert.equal(recovery.length,2);assert.ok(recovery[0].text.startsWith('ROLLBACK TO SAVEPOINT '));assert.ok(recovery[1].text.startsWith('RELEASE SAVEPOINT '));
        assert.equal(recovery[0].control.deadlineMs,recovery[1].control.deadlineMs);for(const entry of recovery){assert.equal(entry.control.signal,undefined);assert.ok(entry.control.deadlineMs>entry.at&&entry.control.deadlineMs<=entry.at+1520);}
        await host.db().collection('items').insertOne({_id:'next'},{session:tx.session});await tx.commit();
    }finally{await tx.end();}
    assert.equal((await oracle.query('SELECT count(*)::int AS n FROM '+q(schema)+'.items')).rows[0].n,3);
});
