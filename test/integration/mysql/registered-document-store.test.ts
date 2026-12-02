import assert from 'node:assert/strict';
import {before,after,test,type TestContext} from 'node:test';
import {randomUUID,createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import mysql from 'mysql2/promise';
import type {SqlExecutionContext} from '../../../src/core/runtime/sql-port';
type API=typeof import('../../../src/adapters/mysql/registered-document-store')&typeof import('../../../src/adapters/mysql/catalog-authority')&typeof import('../../../src/adapters/mysql/source-registry')&typeof import('../../../src/adapters/mysql/manifest-catalog')&typeof import('../../../src/adapters/mysql/document-mapping')&typeof import('../../../src/adapters/mysql/operation')&typeof import('../../../src/adapters/mysql/physical')&typeof import('../../../src/core/runtime/sql-session');
const input=JSON.parse(process.env.MONSQLIZE_TEST_MYSQL_CONFIG!),mechanism=process.env.MONSQLIZE_TEST_MYSQL_MECHANISM!;assert.ok(mechanism);let api:API,admin:any;const functions=['__msq_mysql_guard_v1','__msq_mysql_catalog_v1','__msq_mysql_document_v1'],installed=new Set<string>();
const q=(name:string)=>'`'+name.replaceAll('`','``')+'`',limits={maxRows:1000,maxBytes:1048576};
const canonical=(id:number|string)=>Buffer.from('msq1:'+Buffer.from(JSON.stringify(id)).toString('base64url'));
async function install(name:string){await admin.query('CREATE FUNCTION '+name+" RETURNS INTEGER SONAME 'monsqlize_mysql_guard_v1.dll'");installed.add(name);}
async function remove(name:string){await admin.query('DROP FUNCTION '+name);installed.delete(name);}
before(async()=>{api=await new Function('url','return import(url)')(pathToFileURL(mechanism).href);admin=await mysql.createConnection(input.endpoint);for(const name of functions){assert.equal((await admin.query('SELECT name FROM mysql.func WHERE name=?',[name]))[0].length,0);await install(name);}});
after(async()=>{if(admin){for(const name of [...installed].reverse())await remove(name);await admin.end();}});
async function fixture(t:TestContext,table='orders'){
    const database='s_'+randomUUID().replaceAll('-','').slice(0,8),registries:any[]=[],sessions:any[]=[],cleanups:Array<()=>Promise<unknown>>=[];await admin.query('CREATE DATABASE '+q(database));
    t.after(async()=>{const errors:unknown[]=[],attempt=async(run:()=>Promise<unknown>)=>{try{await run();}catch(e){errors.push(e);}};for(const owner of sessions)await attempt(()=>owner.closeBeforeSources(async()=>{}));for(const r of registries)await attempt(()=>r.close());for(const run of cleanups)await attempt(run);await attempt(()=>admin.query('DROP DATABASE '+q(database)));if(errors.length)throw new AggregateError(errors,'MySQL registered store fixture cleanup failed');});
    const [[identity]]=await admin.query('SELECT @@server_uuid AS serverUUID,nonce FROM fixture_identity');assert.equal(identity.serverUUID,input.serverUUID);assert.equal(identity.nonce,input.nonce);
    await admin.query(api.mysqlManifestCatalogDefinition(database));await admin.query(api.mysqlRowCounterDefinition(database));await admin.query(api.mysqlRegisteredDocumentDefinition(database,table));const actual=(await admin.query('SHOW CREATE TABLE '+q(database)+'.'+q(table)))[0][0]['Create Table'].match(/^CREATE TABLE `((?:``|[^`])+)`/)[1].replaceAll('``','`');
    const generation=randomUUID(),alias={context:'mapping',database:'app',collection:'orders'},manifest={format:1 as const,generation:randomUUID(),serverUUID:input.serverUUID,database,objects:[{generation,physicalName:actual,codecVersion:1 as const,aliases:[alias]}]};
    await admin.query('INSERT INTO '+q(database)+'.__msq_scope_catalog VALUES(1,?)',[Buffer.from(JSON.stringify(manifest))]);await admin.query('INSERT INTO '+q(database)+'.__msq_row_counters VALUES(?,1)',[generation]);
    async function open(user?:string){const runtimeId=randomUUID(),r=new api.MySQLSourceRegistry({source:{endpoint:{...input.endpoint,database,...(user?{user}:{}),tls:{mode:'disable'}}}},'app',runtimeId,1,api.prepareMySQLCatalog);registries.push(r);await r.connect();r.commitAdmission();const scope=r.scope();
        const context=(readOnly=false):SqlExecutionContext=>({source:scope.source.source,leaseId:scope.source.leaseId,runtimeId,scopeGeneration:1,operationId:randomUUID(),policyFingerprint:'store-test',projectionFingerprint:'logical',readOnly,deadlineMs:Date.now()+20000});
        const store=(selected=table,extra:{alias?:typeof alias;mapping?:boolean;limits?:typeof limits;readonly?:boolean;authorize?:(aliases:readonly any[],table:string,write:boolean)=>void}={})=>{const wanted=extra.alias??alias;return new api.MySQLRegisteredDocumentStore(scope.owner,scope.source,scope.authority,{mappingContext:wanted.context,database:wanted.database,collection:wanted.collection,table:selected,readonly:extra.readonly},extra.limits??limits,extra.authorize,extra.mapping?api.grantMySQLDocumentMapping(scope.source,wanted,selected):undefined,limits);};
        return{scope,context,store};}
    async function rows(){return(await admin.query('SELECT CAST(row_key AS CHAR) AS row_key,canonical_key,document_payload,codec_version,schema_generation,key_digest FROM '+q(database)+'.'+q(table)+' ORDER BY row_key'))[0];}
    async function next(){return String((await admin.query('SELECT CAST(next_row AS CHAR) AS n FROM '+q(database)+'.__msq_row_counters WHERE object_generation=?',[generation]))[0][0].n);}
    async function replace(value:unknown){await admin.query('UPDATE '+q(database)+'.__msq_scope_catalog SET manifest=? WHERE format=1',[Buffer.from(JSON.stringify(value))]);}
    return{database,table,actual,generation,alias,manifest,open,rows,next,replace,cleanup:(run:()=>Promise<unknown>)=>cleanups.push(run),session:()=>{const owner=new api.SqlSessionOwner();sessions.push(owner);return owner;}};
}

test('registered document uses the configured table and independent raw codec bytes',async t=>{
    const f=await fixture(t),r=await f.open(),store=r.store(),value={_id:7,title:'hello',nested:{active:true},list:[1,null]};assert.deepEqual(await store.insertOne(r.context(),value),{acknowledged:true,insertedId:7});assert.deepEqual(await store.findEqual(r.context(true),{_id:7}),value);assert.equal(await store.findEqual(r.context(true),{_id:8}),null);
    const rows=await f.rows();assert.equal(rows.length,1);assert.equal(rows[0].row_key,'1');assert.deepEqual(rows[0].canonical_key,canonical(7));assert.equal(rows[0].document_payload.toString(),JSON.stringify(value));assert.equal(rows[0].codec_version,1);assert.equal(rows[0].schema_generation.toString(),f.generation);assert.equal(await f.next(),'2');
});

test('generated identity is detached and caller input remains unchanged',async t=>{
    const f=await fixture(t),r=await f.open(),store=r.store(),value={title:'generated'};const result=await store.insertOne(r.context(),value);assert.equal((result.insertedId as any)._bsontype,'ObjectId');assert.deepEqual(value,{title:'generated'});const found=await store.findEqual(r.context(true),{_id:result.insertedId});assert.equal(found?.title,'generated');assert.equal((found?._id as any).toHexString(),(result.insertedId as any).toHexString());
});

test('duplicate identity rolls back its earlier counter allocation',async t=>{
    const f=await fixture(t),r=await f.open(),store=r.store();await store.insertOne(r.context(),{_id:7});await assert.rejects(store.insertOne(r.context(),{_id:7}),{code:'DUPLICATE_KEY'});assert.equal((await f.rows()).length,1);assert.equal(await f.next(),'2');
});

for(const isolation of ['READ-COMMITTED','REPEATABLE-READ'])test('two real owners serialize duplicate canonical identity under '+isolation,async t=>{
    const f=await fixture(t),left=await f.open(),right=await f.open(),writers:number[]=[];for(const r of [left,right]){const context=r.context();await api.withMySQLUnit(r.scope.owner,r.scope.source,context,unit=>unit.execute(context,api.metadataExecution(r.scope.owner,context,async lease=>{await lease.setSession('transaction_isolation',isolation);writers.push(Number((await lease.query('SELECT CONNECTION_ID() AS id'))[0][0].id));})));}assert.equal(new Set(writers).size,2);
    const blocker:any=await mysql.createConnection({...input.endpoint,database:f.database});await blocker.query('START TRANSACTION');await blocker.query('SELECT next_row FROM __msq_row_counters FOR UPDATE');const pending=Promise.allSettled([left.store().insertOne(left.context(),{_id:42,writer:'left'}),right.store().insertOne(right.context(),{_id:42,writer:'right'})]);let outcomes:Awaited<typeof pending>;
    try{let waiting=false;for(let attempt=0;attempt<400;attempt++){const [[row]]=await admin.query("SELECT COUNT(DISTINCT w.REQUESTING_THREAD_ID) AS n FROM performance_schema.data_lock_waits w JOIN performance_schema.data_locks r ON r.ENGINE_LOCK_ID=w.REQUESTING_ENGINE_LOCK_ID JOIN performance_schema.threads t ON t.THREAD_ID=w.REQUESTING_THREAD_ID WHERE r.OBJECT_SCHEMA=? AND r.OBJECT_NAME='__msq_row_counters' AND t.PROCESSLIST_ID IN (?,?)",[f.database,...writers]);if(Number(row.n)===2){waiting=true;t.diagnostic(JSON.stringify({isolation,writerConnectionIds:writers,distinctCounterWaiters:2}));break;}await new Promise(resolve=>setTimeout(resolve,10));}assert.ok(waiting,'Both distinct real writers must have reached the counter barrier');}finally{await blocker.rollback();outcomes=await pending;await blocker.end();}
    assert.equal(outcomes.filter(value=>value.status==='fulfilled').length,1);const failure=outcomes.find(value=>value.status==='rejected') as PromiseRejectedResult;assert.equal(failure.reason.code,'DUPLICATE_KEY');assert.equal((await f.rows()).length,1);assert.deepEqual((await f.rows())[0].canonical_key,canonical(42));assert.equal(await f.next(),'2');
});

test('an oracle-seeded digest collision keeps distinct full canonical identities',async t=>{
    const f=await fixture(t),r=await f.open();const first=canonical('first'),second=canonical('second'),digest=createHash('sha256').update(first).digest();
    // Deliberately seed the same digest bucket; no claim of a real SHA collision.
    await admin.query('INSERT INTO '+q(f.database)+'.'+q(f.table)+' VALUES(1,?,?,?,1,?)',[digest,second,Buffer.from('{"_id":"second"}'),f.generation]);await admin.query('UPDATE '+q(f.database)+'.__msq_row_counters SET next_row=2');await r.store().insertOne(r.context(),{_id:'first'});const rows=await f.rows();assert.equal(rows.length,2);assert.deepEqual(rows.map((row:any)=>row.canonical_key.toString()),[second.toString(),first.toString()]);assert.deepEqual(rows[0].key_digest,rows[1].key_digest);
});

test('real savepoint failure preserves earlier user writes and outer abort restores rows and counter',async t=>{
    const f=await fixture(t),r=await f.open(),store=r.store(),sessions=f.session(),base=r.context(),session=sessions.create(r.scope.source,base);await sessions.start(session);
    await sessions.run(session,base,async(_unit,context)=>{await store.insertOne(context,{_id:1});});await sessions.run(session,base,async(_unit,context)=>{await assert.rejects(store.insertOne(context,{_id:1}),{code:'DUPLICATE_KEY'});assert.deepEqual(await store.findEqual(context,{_id:1}),{_id:1});});assert.equal((await f.rows()).length,0);await sessions.abort(session);assert.equal((await f.rows()).length,0);assert.equal(await f.next(),'1');await store.insertOne(r.context(),{_id:1});assert.equal(await f.next(),'2');
});

for(const table of ['Orders','\u6570'.repeat(22),'`odd name','\u0130\u00c5Orders'])test('actual server name handles configured case and physical spelling '+JSON.stringify(table),async t=>{
    const f=await fixture(t,table),r=await f.open(),store=r.store();await store.insertOne(r.context(),{_id:1});assert.deepEqual(await store.findEqual(r.context(true),{_id:1}),{_id:1});assert.equal((await f.rows()).length,1);if(table.startsWith('\u6570'))assert.ok(Buffer.byteLength(f.actual)>64);
});

test('two catalog spellings for the same physical object are refused',async t=>{
    const f=await fixture(t,'Orders'),r=await f.open();await f.replace({...f.manifest,objects:[...f.manifest.objects,{generation:randomUUID(),physicalName:'ORDERS',codecVersion:1,aliases:[{...f.alias,collection:'other'}]}]});await assert.rejects(r.store().insertOne(r.context(),{_id:1}),error=>{assert.equal((error as any).code,'MAPPING_INVALID');assert.equal((error as any).context.phase,'validate');assert.equal((error as any).context.outcome,'not-started');return true;});assert.equal((await f.rows()).length,0);assert.equal(await f.next(),'1');
});

test('readonly mapping receipt permits an unclaimed alias without writing the directory',async t=>{
    const f=await fixture(t),r=await f.open();await r.store().insertOne(r.context(),{_id:1});const [[before]]=await admin.query('SELECT manifest FROM '+q(f.database)+'.__msq_scope_catalog');const alias={...f.alias,collection:'reader'};await assert.rejects(r.store(f.table,{alias}).findEqual(r.context(true),{_id:1}),{code:'MAPPING_INVALID'});const store=r.store(f.table,{alias,mapping:true});assert.deepEqual(await store.findEqual(r.context(true),{_id:1}),{_id:1});await assert.rejects(r.store(f.table,{alias}).insertOne(r.context(),{_id:2}),{code:'MAPPING_INVALID'});const [[after]]=await admin.query('SELECT manifest FROM '+q(f.database)+'.__msq_scope_catalog');assert.deepEqual(after.manifest,before.manifest);
});

test('alias insertion rolls back with its operation and enclosing transaction', async t => {
    const f = await fixture(t), r = await f.open(), sessions = f.session(), base = r.context();
    const session = sessions.create(r.scope.source, base);
    const alias = { ...f.alias, collection: 'writer' };
    const store = r.store(f.table, { alias, mapping: true });
    const readManifest = async () => (await admin.query('SELECT manifest FROM ' + q(f.database) + '.__msq_scope_catalog'))[0][0].manifest;
    const original = await readManifest();
    await sessions.start(session);
    await sessions.run(session, base, async (_unit, context) => {
        await r.store().insertOne(context, { _id: 1 });
        await assert.rejects(store.insertOne(context, { _id: 1 }), { code: 'DUPLICATE_KEY' });
        await assert.rejects(r.store(f.table, { alias }).findEqual(context, { _id: 1 }), { code: 'MAPPING_INVALID' });
        assert.deepEqual(await r.store().findEqual(context, { _id: 1 }), { _id: 1 });
        await store.insertOne(context, { _id: 2 });
        assert.deepEqual(await r.store(f.table, { alias }).findEqual(context, { _id: 2 }), { _id: 2 });
    });
    assert.deepEqual(await readManifest(), original);
    assert.equal((await f.rows()).length, 0);
    await sessions.abort(session);
    assert.deepEqual(await readManifest(), original);
    assert.equal((await f.rows()).length, 0);
    assert.equal(await f.next(), '1');
});

test('two alias writers retry safely after a catalog reader releases its lock', async t => {
    const f = await fixture(t), left = await f.open(), right = await f.open();
    const alias = { ...f.alias, collection: 'writer' };
    const first = left.store(f.table, { alias, mapping: true });
    const second = right.store(f.table, { alias, mapping: true });
    const blocker = await mysql.createConnection({ ...input.endpoint, database: f.database });
    try {
        await blocker.beginTransaction();
        await blocker.query('SELECT format FROM __msq_scope_catalog WHERE format=1 FOR SHARE');
        const conflict = (error: any) => error.code === 'WRITE_CONFLICT' && error.context?.nativeCode === 3572 && error.context?.outcome === 'not-started';
        await Promise.allSettled([
            assert.rejects(first.insertOne(left.context(), { _id: 1 }), conflict),
            assert.rejects(second.insertOne(right.context(), { _id: 2 }), conflict),
        ]).then(results => {
            for (const result of results) if (result.status === 'rejected') throw result.reason;
        });
        assert.equal((await f.rows()).length, 0);
        assert.equal(await f.next(), '1');
    } finally {
        await blocker.rollback();
        await blocker.end();
    }
    await first.insertOne(left.context(), { _id: 1 });
    await second.insertOne(right.context(), { _id: 2 });
    const [[row]] = await admin.query('SELECT manifest FROM ' + q(f.database) + '.__msq_scope_catalog');
    assert.deepEqual(JSON.parse(row.manifest.toString()).objects[0].aliases, [f.alias, alias]);
    assert.equal((await f.rows()).length, 2);
    assert.equal(await f.next(), '3');
});

test('a mapping receipt cannot redirect an alias already owned by a different registered object',async t=>{
    const f=await fixture(t),r=await f.open();await admin.query(api.mysqlRegisteredDocumentDefinition(f.database,'second'));const other={generation:randomUUID(),physicalName:'second',codecVersion:1,aliases:[{...f.alias,collection:'second'}]};await f.replace({...f.manifest,objects:[...f.manifest.objects,other]});const before=JSON.stringify(f.manifest);await assert.rejects(r.store('second',{mapping:true}).findEqual(r.context(true),{}),{code:'MAPPING_INVALID'});assert.equal((await f.rows()).length,0);const [[row]]=await admin.query('SELECT manifest FROM '+q(f.database)+'.__msq_scope_catalog');assert.equal(JSON.parse(row.manifest.toString()).objects.length,2);assert.ok(before);
});

test('a replaced object generation invalidates a published handle',async t=>{
    const f=await fixture(t),r=await f.open(),store=r.store();await store.findEqual(r.context(true),{});await f.replace({...f.manifest,objects:[{...f.manifest.objects[0],generation:randomUUID()}]});for(let attempt=0;attempt<2;attempt++)await assert.rejects(store.findEqual(r.context(true),{}),{code:'MAPPING_STALE'});
});

test('a removed registration permanently invalidates the existing handle',async t=>{
    const f=await fixture(t),r=await f.open(),store=r.store();await store.findEqual(r.context(true),{});await f.replace({...f.manifest,objects:[]});await assert.rejects(store.findEqual(r.context(true),{}),error=>{assert.equal((error as any).code,'MAPPING_STALE');assert.equal((error as any).context.phase,'validate');assert.equal((error as any).context.outcome,'not-started');return true;});await f.replace({...f.manifest,objects:[{...f.manifest.objects[0],generation:randomUUID()}]});await assert.rejects(store.findEqual(r.context(true),{}),{code:'MAPPING_STALE'});
});

test('first use in a committed user transaction pins the generation for later units',async t=>{
    const f=await fixture(t),r=await f.open(),store=r.store(),sessions=f.session(),base=r.context(),session=sessions.create(r.scope.source,base);await sessions.start(session);await sessions.run(session,base,async(_unit,context)=>{assert.equal(await store.findEqual(context,{}),null);});await sessions.commit(session);await f.replace({...f.manifest,objects:[{...f.manifest.objects[0],generation:randomUUID()}]});for(let attempt=0;attempt<2;attempt++)await assert.rejects(store.findEqual(r.context(true),{}),{code:'MAPPING_STALE'});
});

test('aborted first-use generation pin does not poison the original registration',async t=>{
    const f=await fixture(t),r=await f.open(),store=r.store(),sessions=f.session(),base=r.context(),session=sessions.create(r.scope.source,base);await sessions.start(session);
    await sessions.run(session,base,async(unit,context)=>{await unit.execute(context,api.metadataExecution(r.scope.owner,context,lease=>lease.query('UPDATE '+q(f.database)+'.__msq_scope_catalog SET manifest=?',[Buffer.from(JSON.stringify({...f.manifest,objects:[{...f.manifest.objects[0],generation:randomUUID()}]}))],{backend:'mysql',style:'positional',slots:[{name:null,used:true}]})));assert.equal(await store.findEqual(context,{}),null);});await sessions.abort(session);assert.equal(await store.findEqual(r.context(true),{}),null);
});

test('readonly source reason has priority over readonly transaction and both perform zero writes',async t=>{
    const f=await fixture(t),r=await f.open();await assert.rejects(r.store(f.table,{readonly:true}).insertOne(r.context(true),{_id:1}),error=>{assert.equal((error as any).code,'INVALID_OPERATION');assert.equal((error as any).details.reason,'READ_ONLY_SOURCE');return true;});await assert.rejects(r.store().insertOne(r.context(true),{_id:1}),error=>{assert.equal((error as any).code,'INVALID_OPERATION');assert.equal((error as any).details.reason,'READ_ONLY_TRANSACTION');return true;});assert.equal((await f.rows()).length,0);assert.equal(await f.next(),'1');
});

test('unsupported supplementary-plane and oversized physical names refuse before data mutation',async t=>{
    const f=await fixture(t),r=await f.open();for(const table of ['\u{1f600}','a'.repeat(65)])await assert.rejects(r.store(table,{mapping:true}).findEqual(r.context(true),{}),{code:'MAPPING_INVALID'});assert.equal((await f.rows()).length,0);assert.equal(await f.next(),'1');
});

test('hidden trigger is refused before any irreversible audit effect or counter write',async t=>{
    const f=await fixture(t),user='msq_doc_'+randomUUID().replaceAll('-','').slice(0,10),account="'"+user+"'@'127.0.0.1'";await admin.query('CREATE TABLE '+q(f.database)+'.audit(id INT) ENGINE=MyISAM');await admin.query('CREATE TRIGGER '+q(f.database)+'.effect AFTER INSERT ON '+q(f.database)+'.'+q(f.table)+' FOR EACH ROW INSERT INTO '+q(f.database)+'.audit VALUES(1)');await admin.query('CREATE USER '+account+" IDENTIFIED BY ''");f.cleanup(()=>admin.query('DROP USER '+account));
    for(const table of ['__msq_scope_catalog','__msq_row_counters',f.table])await admin.query('GRANT SELECT ON '+q(f.database)+'.'+q(table)+' TO '+account);await admin.query('GRANT UPDATE ON '+q(f.database)+'.__msq_row_counters TO '+account);await admin.query('GRANT INSERT ON '+q(f.database)+'.'+q(f.table)+' TO '+account);await admin.query('GRANT SELECT ON mysql.func TO '+account);await admin.query('GRANT SELECT ON performance_schema.* TO '+account);
    const raw:any=await mysql.createConnection({...input.endpoint,database:f.database,user});try{assert.equal((await raw.query('SELECT TRIGGER_NAME FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=?',[f.database]))[0].length,0);}finally{await raw.end();}
    // Independent positive control: a raw write really fires the irreversible
    // trigger, even when the surrounding InnoDB transaction rolls back.
    const rawWriter:any=await mysql.createConnection({...input.endpoint,database:f.database});try{await rawWriter.query('START TRANSACTION');await rawWriter.query('INSERT INTO '+q(f.table)+' VALUES(99,?,?,?,1,?)',[createHash('sha256').update(canonical(99)).digest(),canonical(99),Buffer.from('{"_id":99}'),f.generation]);await rawWriter.rollback();}finally{await rawWriter.end();}assert.equal((await admin.query('SELECT COUNT(*) AS n FROM '+q(f.database)+'.audit'))[0][0].n,1);await admin.query('DELETE FROM '+q(f.database)+'.audit');
    const r=await f.open(user);await assert.rejects(r.store().insertOne(r.context(),{_id:1}),error=>{assert.equal((error as any).code,'MAPPING_INVALID');assert.equal((error as any).details.reason,'MYSQL_METADATA_TRIGGER_PRESENT');assert.equal((error as any).context.phase,'validate');assert.equal((error as any).context.outcome,'not-started');return true;});assert.equal((await f.rows()).length,0);assert.equal(await f.next(),'1');assert.equal((await admin.query('SELECT COUNT(*) AS n FROM '+q(f.database)+'.audit'))[0][0].n,0);
    await admin.query('DROP TRIGGER '+q(f.database)+'.effect');
    // Trigger DDL invalidates the old object witness; the same least-privilege
    // principal establishes a fresh source rather than rebaselining it.
    const recovered=await f.open(user);await recovered.store().insertOne(recovered.context(),{_id:1});assert.equal((await f.rows()).length,1);assert.equal(await f.next(),'2');
    const alias={...f.alias,collection:'unregistered'};
    const selected=recovered.store(f.table,{alias,mapping:true});
    await assert.rejects(selected.insertOne(recovered.context(),{_id:2}),(error:any)=>error.context?.nativeCode===1142);
    const [[row]]=await admin.query('SELECT manifest FROM '+q(f.database)+'.__msq_scope_catalog');
    assert.deepEqual(JSON.parse(row.manifest.toString()),f.manifest);
    assert.equal((await f.rows()).length,1);
    assert.equal(await f.next(),'2');
});

test('missing document module refuses before a same-name stored function can execute',async t=>{
    const f=await fixture(t),r=await f.open();await admin.query('CREATE TABLE '+q(f.database)+'.audit(id INT) ENGINE=MyISAM');await admin.query('CREATE FUNCTION '+q(f.database)+'.__msq_mysql_document_v1(db TEXT,tbl TEXT) RETURNS INT MODIFIES SQL DATA BEGIN INSERT INTO audit VALUES(1); RETURN 1; END');await remove('__msq_mysql_document_v1');
    try{const raw:any=await mysql.createConnection({...input.endpoint,database:f.database});try{await raw.query('SELECT __msq_mysql_document_v1(?,?)',[f.database,f.table]);}finally{await raw.end();}assert.equal((await admin.query('SELECT COUNT(*) AS n FROM '+q(f.database)+'.audit'))[0][0].n,1);await admin.query('DELETE FROM '+q(f.database)+'.audit');await assert.rejects(r.store().insertOne(r.context(),{_id:1}),{code:'SQL_POLICY_UNRESOLVED'});assert.equal((await admin.query('SELECT COUNT(*) AS n FROM '+q(f.database)+'.audit'))[0][0].n,0);assert.equal(await f.next(),'1');}
    finally{await install('__msq_mysql_document_v1');}
});

test('row and byte scan budgets reject truncation rather than report a false miss',async t=>{
    const f=await fixture(t),r=await f.open(),store=r.store();await store.insertOne(r.context(),{_id:1,text:'x'.repeat(200)});await store.insertOne(r.context(),{_id:2});await assert.rejects(r.store(f.table,{limits:{maxRows:1,maxBytes:1048576}}).findEqual(r.context(true),{_id:3}),{code:'RESOURCE_LIMIT'});await assert.rejects(r.store(f.table,{limits:{maxRows:1000,maxBytes:64}}).findEqual(r.context(true),{_id:1}),{code:'RESOURCE_LIMIT'});
});

test('counter and pagination preserve row keys beyond the JavaScript safe integer range',async t=>{
    const f=await fixture(t),r=await f.open(),store=r.store(),first=9007199254740993n;await admin.query('UPDATE '+q(f.database)+'.__msq_row_counters SET next_row=?',[first.toString()]);await store.insertOne(r.context(),{_id:1});await store.insertOne(r.context(),{_id:2});assert.deepEqual((await f.rows()).map((row:any)=>row.row_key),[first.toString(),(first+1n).toString()]);assert.deepEqual(await store.findEqual(r.context(true),{_id:2}),{_id:2});assert.equal(await f.next(),(first+2n).toString());
});

for(const corruption of ['generation','codec','canonical','utf8'] as const)test('independent malformed '+corruption+' row is refused rather than reported as absent',async t=>{
    const f=await fixture(t),r=await f.open(),key=canonical(corruption==='canonical'?8:7),payload=corruption==='utf8'?Buffer.from([255]):Buffer.from('{"_id":7}');await admin.query('INSERT INTO '+q(f.database)+'.'+q(f.table)+' VALUES(1,?,?,?,?,?)',[createHash('sha256').update(key).digest(),key,payload,corruption==='codec'?2:1,corruption==='generation'?randomUUID():f.generation]);await assert.rejects(r.store().findEqual(r.context(true),{_id:7}),{code:'VALUE_DECODE_FAILED'});assert.equal((await f.rows()).length,1);assert.equal(await f.next(),'1');
});

for(const rowKey of ['0','-1'])test('invalid physical row key '+rowKey+' is observed and refused rather than filtered into a false miss',async t=>{
    const f=await fixture(t),r=await f.open(),key=canonical(7);await admin.query('INSERT INTO '+q(f.database)+'.'+q(f.table)+' VALUES(?,?,?,?,1,?)',[rowKey,createHash('sha256').update(key).digest(),key,Buffer.from('{"_id":7}'),f.generation]);await assert.rejects(r.store().findEqual(r.context(true),{_id:7}),{code:'VALUE_DECODE_FAILED'});assert.equal((await f.rows())[0].row_key,rowKey);assert.equal(await f.next(),'1');
});

test('foreign context and forged mapping receipt do not authorize document access',async t=>{
    const f=await fixture(t),left=await f.open(),right=await f.open();
    await assert.rejects(left.store().findEqual(right.context(true),{}),{code:'TRANSACTION_SCOPE_MISMATCH'});
    const scope={mappingContext:f.alias.context,database:'app',collection:'writer',table:f.table};
    for(const receipt of [{},null,false]){
        assert.throws(()=>new api.MySQLRegisteredDocumentStore(left.scope.owner,left.scope.source,left.scope.authority,scope,limits,undefined,receipt as any),{code:'MAPPING_INVALID'});
    }
    assert.equal((await f.rows()).length,0);
    assert.equal(await f.next(),'1');
});

test('directory folding does not require SELECT on a different registered document table',async t=>{
    const f=await fixture(t),user='msq_read_'+randomUUID().replaceAll('-','').slice(0,10),account="'"+user+"'@'127.0.0.1'";await admin.query(api.mysqlRegisteredDocumentDefinition(f.database,'private_table'));await f.replace({...f.manifest,objects:[...f.manifest.objects,{generation:randomUUID(),physicalName:'private_table',codecVersion:1,aliases:[{...f.alias,collection:'private'}]}]});await admin.query('CREATE USER '+account+" IDENTIFIED BY ''");f.cleanup(()=>admin.query('DROP USER '+account));for(const table of ['__msq_scope_catalog','__msq_row_counters',f.table])await admin.query('GRANT SELECT ON '+q(f.database)+'.'+q(table)+' TO '+account);await admin.query('GRANT SELECT ON mysql.func TO '+account);await admin.query('GRANT SELECT ON performance_schema.* TO '+account);
    const raw:any=await mysql.createConnection({...input.endpoint,database:f.database,user});try{await assert.rejects(raw.query('SELECT * FROM private_table'),(error:any)=>error.errno===1142);}finally{await raw.end();}const r=await f.open(user);assert.equal(await r.store().findEqual(r.context(true),{}),null);
});

test('actual document SELECT refusal retains native1142 through scoped metadata validation',async t=>{
    const f=await fixture(t),user='msq_noselect_'+randomUUID().replaceAll('-','').slice(0,10),account="'"+user+"'@'127.0.0.1'";await admin.query('CREATE USER '+account+" IDENTIFIED BY ''");f.cleanup(()=>admin.query('DROP USER '+account));for(const table of ['__msq_scope_catalog','__msq_row_counters'])await admin.query('GRANT SELECT ON '+q(f.database)+'.'+q(table)+' TO '+account);await admin.query('GRANT UPDATE ON '+q(f.database)+'.'+q(f.table)+' TO '+account);await admin.query('GRANT SELECT ON mysql.func TO '+account);await admin.query('GRANT SELECT ON performance_schema.* TO '+account);
    const raw:any=await mysql.createConnection({...input.endpoint,database:f.database,user});try{await assert.rejects(raw.query('SELECT * FROM '+q(f.table)),(error:any)=>error.errno===1142);}finally{await raw.end();}const r=await f.open(user);await assert.rejects(r.store().insertOne(r.context(),{_id:1}),error=>{const actual=error as any;assert.equal(actual.code,'MAPPING_INVALID');assert.equal(actual.context.nativeCode,1142);assert.equal(actual.context.phase,'validate');assert.equal(actual.context.outcome,'not-started');return true;});assert.equal((await f.rows()).length,0);assert.equal(await f.next(),'1');
});

test('new document observer retains the old observer fixed domain and refuses reserved targets',async t=>{
    const f=await fixture(t),raw:any=await mysql.createConnection({...input.endpoint,database:f.database});try{assert.equal(Number((await raw.query('SELECT __msq_mysql_document_v1(?,?) AS proof',[f.database,f.table]))[0][0].proof),-1);await raw.query('START TRANSACTION');const target=q(f.database)+'.'+q(f.table);assert.equal(Number((await raw.query('SELECT __msq_mysql_guard_v1(?,?) AS proof,actual.row_key FROM (SELECT 1) seed LEFT JOIN '+target+' actual ON FALSE',[f.database,f.table]))[0][0].proof),-1);assert.equal(Number((await raw.query('SELECT __msq_mysql_document_v1(?,?) AS proof,actual.row_key FROM (SELECT 1) seed LEFT JOIN '+target+' actual ON FALSE',[f.database,f.table]))[0][0].proof),1);assert.equal(Number((await raw.query('SELECT __msq_mysql_document_v1(?,?) AS proof',[f.database,'__msq_scope_catalog']))[0][0].proof),-1);await raw.rollback();}finally{await raw.end();}
});
