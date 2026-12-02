import assert from 'node:assert/strict';
import {after,before,test,type TestContext} from 'node:test';
import {pathToFileURL} from 'node:url';
import {randomUUID} from 'node:crypto';
import mysql from 'mysql2/promise';
import type {ConnectionOptions} from 'mysql2';
import type {SqlExecutionContext} from '../../../src/core/runtime/sql-port';
type API=typeof import('../../../src/adapters/mysql/manifest-catalog')&typeof import('../../../src/adapters/mysql/metadata-budget')&typeof import('../../../src/adapters/mysql/owner')&typeof import('../../../src/adapters/mysql/physical')&typeof import('../../../src/adapters/mysql/operation')&typeof import('../../../src/adapters/mysql/object-witness')&typeof import('../../../src/adapters/mysql/catalog-manifest')&typeof import('../../../src/core/runtime/sql-session');
const configured=process.env.MONSQLIZE_TEST_MYSQL_CONFIG,mechanism=process.env.MONSQLIZE_TEST_MYSQL_MECHANISM;
assert.ok(configured,'A dedicated MySQL fixture is required');assert.ok(mechanism,'A fresh manifest mechanism is required');
const input=JSON.parse(configured);let api:API;
const limits={maxRows:1000,maxBytes:1048576};
let installation:any,installed=false;
before(async()=>{
    api=await new Function('url','return import(url)')(pathToFileURL(mechanism).href);
    installation=await mysql.createConnection(input.endpoint);
    assert.equal((await installation.query("SELECT name FROM mysql.func WHERE name='__msq_mysql_guard_v1'"))[0].length,0);
    await installation.query("CREATE FUNCTION __msq_mysql_guard_v1 RETURNS INTEGER SONAME 'monsqlize_mysql_guard_v1.dll'");installed=true;
});
after(async()=>{const errors:unknown[]=[];if(installation&&installed)try{const [[row]]=await installation.query("SELECT dl FROM mysql.func WHERE name='__msq_mysql_guard_v1'");assert.equal(row.dl,'monsqlize_mysql_guard_v1.dll');await installation.query('DROP FUNCTION __msq_mysql_guard_v1');}catch(error){errors.push(error);}if(installation)try{await installation.end();}catch(error){errors.push(error);}if(errors.length)throw new AggregateError(errors,'MySQL effects installation fixture cleanup failed');});
async function restoreComponent(){
    const [rows]=await installation.query("SELECT dl FROM mysql.func WHERE name='__msq_mysql_guard_v1'");
    if(rows.length){assert.ok(['monsqlize_mysql_guard_v1.dll','monsqlize_mysql_guard_wrong_guid.dll'].includes(rows[0].dl));await installation.query('DROP FUNCTION __msq_mysql_guard_v1');installed=false;}
    await installation.query("CREATE FUNCTION __msq_mysql_guard_v1 RETURNS INTEGER SONAME 'monsqlize_mysql_guard_v1.dll'");installed=true;
}
async function fixture(t:TestContext,installed=true){
    const oracle:any=await mysql.createConnection(input.endpoint),database='msq_manifest_'+randomUUID().replaceAll('-','').slice(0,16);
    const owners:Array<ReturnType<API['MySQLResourceOwner']['owned']>>=[],cleanups:Array<()=>Promise<unknown>>=[];let created=false;
    t.after(async()=>{
        const errors:unknown[]=[],attempt=async(action:()=>Promise<unknown>)=>{try{await action();}catch(error){errors.push(error);}};
        for(const cleanup of cleanups)await attempt(cleanup);
        for(const owner of owners)await attempt(()=>owner.close());
        if(created)await attempt(()=>oracle.query('DROP DATABASE `'+database+'`'));
        await attempt(()=>oracle.end());if(errors.length)throw new AggregateError(errors,'MySQL manifest fixture cleanup failed');
    });
    const [[identity]]=await oracle.query('SELECT @@server_uuid AS serverUUID,nonce FROM fixture_identity');assert.equal(identity.serverUUID,input.serverUUID);assert.equal(identity.nonce,input.nonce);
    await oracle.query('CREATE DATABASE `'+database+'`');created=true;
    const objectGeneration=randomUUID(),manifest={format:1,generation:randomUUID(),serverUUID:input.serverUUID,database,objects:[{generation:objectGeneration,physicalName:'items',codecVersion:1,aliases:[{context:'fixture',database:'app',collection:'items'}]}]};
    if(installed){
        await oracle.query(api.mysqlManifestCatalogDefinition(database));await oracle.query(api.mysqlRowCounterDefinition(database));
        await oracle.query('INSERT INTO `'+database+'`.`__msq_scope_catalog` VALUES(1,?)',[Buffer.from(JSON.stringify(manifest))]);
        await oracle.query('INSERT INTO `'+database+'`.`__msq_row_counters` VALUES(?,1)',[objectGeneration]);
    }
    const open=async(customLimits=limits,driverOptions:ConnectionOptions={})=>{
        const owner=api.MySQLResourceOwner.owned({...input.endpoint,...driverOptions,database});owners.push(owner);await owner.ready();
        const lease=await owner.resource(),runtimeId=randomUUID(),source=api.attachMySQLSource(owner,{physicalSourceId:JSON.stringify(['manifest-fixture',lease.identity.authority,lease.identity.generation]),namespace:database,generation:lease.identity.generation,proof:'connection-local',codecVersion:'1'},runtimeId);
        const witnesses=new api.MySQLObjectWitnesses(owner,source,{maxObjects:20,maxDDLBytes:4096}),catalog=new api.MySQLManifestCatalog(owner,source,witnesses,{database,serverUUID:input.serverUUID},customLimits);
        const context=(readOnly=true):SqlExecutionContext=>({source:source.source,leaseId:source.leaseId,runtimeId,scopeGeneration:1,operationId:randomUUID(),policyFingerprint:'manifest-fixture',projectionFingerprint:'metadata',readOnly,deadlineMs:Date.now()+10000});
        return{owner,source,catalog,context};
    };
    return{oracle,database,manifest,objectGeneration,open,cleanup:(action:()=>Promise<unknown>)=>{cleanups.push(action);}};
}
test('empty manifest reads perform no DDL and reject incomplete reserved registration',async t=>{
    const f=await fixture(t,false),r=await f.open(),context=r.context();
    assert.equal(await api.withMySQLUnit(r.owner,r.source,context,unit=>r.catalog.read(context,unit)),undefined);
    assert.equal((await f.oracle.query('SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=?',[f.database]))[0].length,0);
    await f.oracle.query(api.mysqlManifestCatalogDefinition(f.database));
    const incomplete=r.context();await assert.rejects(api.withMySQLUnit(r.owner,r.source,incomplete,unit=>r.catalog.read(incomplete,unit)),{code:'MAPPING_INVALID'});
});
for(const settlement of ['commit','abort','savepoint'] as const)for(const mutation of ['generation','absence'] as const)test('first late manifest observation publishes only after '+settlement+' before native '+mutation+' mutation',async t=>{
    const f=await fixture(t,false),r=await f.open(),empty=r.context();assert.equal(await api.withMySQLUnit(r.owner,r.source,empty,unit=>r.catalog.read(empty,unit)),undefined);
    await f.oracle.query(api.mysqlManifestCatalogDefinition(f.database));await f.oracle.query(api.mysqlRowCounterDefinition(f.database));await f.oracle.query('INSERT INTO `'+f.database+'`.`__msq_scope_catalog` VALUES(1,?)',[Buffer.from(JSON.stringify(f.manifest))]);await f.oracle.query('INSERT INTO `'+f.database+'`.`__msq_row_counters` VALUES(?,1)',[f.objectGeneration]);
    const sessions=new api.SqlSessionOwner(),handle=sessions.create(r.source,r.context(false));t.after(()=>sessions.end(handle));await sessions.start(handle);
    if(settlement==='savepoint'){const sentinel=new Error('Outer savepoint rejects a successful first nested catalog read');await assert.rejects(sessions.run(handle,r.context(),(_unit,context)=>api.withMySQLUnit(r.owner,r.source,context,async()=>{assert.deepEqual(await api.withMySQLUnit(r.owner,r.source,context,unit=>r.catalog.read(context,unit)),f.manifest);throw sentinel;})),error=>error===sentinel);assert.equal(sessions.transactionState(handle),'active');await sessions.commit(handle);}
    else{assert.deepEqual(await sessions.run(handle,r.context(),(_unit,context)=>api.withMySQLUnit(r.owner,r.source,context,unit=>r.catalog.read(context,unit))),f.manifest);await sessions[settlement](handle);}await sessions.end(handle);
    const next={...f.manifest,generation:randomUUID()};
    if(mutation==='generation'){await f.oracle.query('UPDATE `'+f.database+'`.`__msq_scope_catalog` SET manifest=? WHERE format=1',[Buffer.from(JSON.stringify(next))]);assert.deepEqual(JSON.parse((await f.oracle.query('SELECT manifest FROM `'+f.database+'`.`__msq_scope_catalog`'))[0][0].manifest.toString()),next);}
    else{await f.oracle.query('DROP TABLE `'+f.database+'`.`__msq_row_counters`');await f.oracle.query('DROP TABLE `'+f.database+'`.`__msq_scope_catalog`');assert.equal((await f.oracle.query('SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=?',[f.database]))[0].length,0);}
    const read=()=>{const context=r.context();return api.withMySQLUnit(r.owner,r.source,context,unit=>r.catalog.read(context,unit));};
    if(settlement==='commit'){for(let attempt=0;attempt<2;attempt++)await assert.rejects(read(),{code:'MAPPING_STALE'});}else assert.deepEqual(await read(),mutation==='generation'?next:undefined);
    if(mutation==='generation'){assert.deepEqual(JSON.parse((await f.oracle.query('SELECT manifest FROM `'+f.database+'`.`__msq_scope_catalog`'))[0][0].manifest.toString()),next);assert.equal((await f.oracle.query('SELECT CAST(next_row AS CHAR) AS value FROM `'+f.database+'`.`__msq_row_counters`'))[0][0].value,'1');}
    else assert.equal((await f.oracle.query('SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=?',[f.database]))[0].length,0);
});
for(const isolation of ['READ COMMITTED','REPEATABLE READ'])test('manifest current read ignores an earlier business snapshot under '+isolation,async t=>{
    const f=await fixture(t),r=await f.open();await f.oracle.query('CREATE TABLE `'+f.database+'`.`business`(id INT PRIMARY KEY,value INT) ENGINE=InnoDB');await f.oracle.query('INSERT INTO `'+f.database+'`.`business` VALUES(1,1)');
    const setup=r.context();await api.withMySQLUnit(r.owner,r.source,setup,unit=>unit.execute(setup,api.metadataExecution(r.owner,setup,async native=>{await native.setSession('transaction_isolation',isolation.replaceAll(' ','-'));})));
    const context=r.context();
    await api.withMySQLUnit(r.owner,r.source,context,async unit=>{
        await unit.execute(context,api.metadataExecution(r.owner,context,async native=>{assert.equal((await native.query('SELECT value FROM `'+f.database+'`.`business`'))[0][0].value,1);}));
        const changed={...f.manifest,objects:[...f.manifest.objects,{generation:randomUUID(),physicalName:'other',codecVersion:1,aliases:[{context:'fixture',database:'app',collection:'other'}]}]};
        await f.oracle.query('UPDATE `'+f.database+'`.`__msq_scope_catalog` SET manifest=? WHERE format=1',[Buffer.from(JSON.stringify(changed))]);
        assert.deepEqual(await r.catalog.read(context,unit),changed);
        assert.equal(context.readOnly,true);assert.equal(r.source.source.proof,'connection-local');
    });
});
test('manifest S lock blocks a real alias writer until the SDK unit ends',async t=>{
    const f=await fixture(t),r=await f.open(),writer:any=await mysql.createConnection({...input.endpoint,database:f.database});let pending:Promise<unknown>|undefined;
    t.after(async()=>{try{if(pending)await pending;}finally{await writer.end();}});
    const [[thread]]=await writer.query('SELECT CONNECTION_ID() AS id'),context=r.context();let complete=false;
    await api.withMySQLUnit(r.owner,r.source,context,async unit=>{
        assert.deepEqual(await r.catalog.read(context,unit),f.manifest);
        pending=writer.query('UPDATE `__msq_scope_catalog` SET manifest=? WHERE format=1',[Buffer.from(JSON.stringify({...f.manifest,objects:[]}))]).then(()=>{complete=true;});
        let waiting=false;for(let i=0;i<100;i++){
            const [[row]]=await f.oracle.query('SELECT COUNT(*) AS n FROM performance_schema.data_lock_waits w JOIN performance_schema.threads t ON t.THREAD_ID=w.REQUESTING_THREAD_ID WHERE t.PROCESSLIST_ID=?',[thread.id]);
            if(Number(row.n)>0){waiting=true;break;}await new Promise(resolve=>setTimeout(resolve,10));
        }
        assert.equal(waiting,true);assert.equal(complete,false);assert.deepEqual(await r.catalog.read(context,unit),f.manifest);
    });
    await pending;assert.equal(complete,true);
});
test('separate counters serialize sources and a failed operation restores the allocated row number',async t=>{
    const f=await fixture(t),a=await f.open(),b=await f.open();
    const allocate=async(r:typeof a)=>{const context=r.context(false);return api.withMySQLUnit(r.owner,r.source,context,unit=>r.catalog.allocateRow(context,unit,f.objectGeneration));};
    const values=await Promise.all([allocate(a),allocate(b)]);assert.deepEqual(values.sort((x,y)=>x<y?-1:1),[1n,2n]);
    const sentinel=new Error('Rollback allocation'),context=a.context(false);
    await assert.rejects(api.withMySQLUnit(a.owner,a.source,context,async unit=>{assert.equal(await a.catalog.allocateRow(context,unit,f.objectGeneration),3n);throw sentinel;}),error=>error===sentinel);
    assert.equal(await allocate(b),3n);
    const [[row]]=await f.oracle.query('SELECT CAST(next_row AS CHAR) AS value FROM `'+f.database+'`.`__msq_row_counters`');assert.equal(row.value,'4');
    assert.deepEqual(JSON.parse((await f.oracle.query('SELECT manifest FROM `'+f.database+'`.`__msq_scope_catalog`'))[0][0].manifest.toString()),f.manifest);
});
test('metadata row allowance accumulates across reads and a swallowed failure cannot complete the budget scope',async t=>{
    const f=await fixture(t),r=await f.open({maxRows:4,maxBytes:1048576}),context=r.context();
    await assert.rejects(api.withMySQLUnit(r.owner,r.source,context,unit=>api.withMySQLMetadataBudget(r.owner,context,{maxRows:4,maxBytes:1048576},async()=>{
        assert.deepEqual(await r.catalog.read(context,unit),f.manifest);
        await assert.rejects(r.catalog.read(context,unit),{code:'RESOURCE_LIMIT'});
    })),{code:'RESOURCE_LIMIT'});
    const next=r.context();assert.deepEqual(await api.withMySQLUnit(r.owner,r.source,next,unit=>r.catalog.read(next,unit)),f.manifest);
});
test('oversized manifest bytes are refused through the guarded blob selection before JSON parsing',async t=>{
    const f=await fixture(t),r=await f.open({maxRows:1000,maxBytes:8192});
    await f.oracle.query('UPDATE `'+f.database+'`.`__msq_scope_catalog` SET manifest=?',[Buffer.from(' '.repeat(10000)+JSON.stringify(f.manifest))]);
    const context=r.context();await assert.rejects(api.withMySQLUnit(r.owner,r.source,context,unit=>r.catalog.read(context,unit)),{code:'RESOURCE_LIMIT'});
});
test('changed authority generation stays stale and cannot silently rebaseline',async t=>{
    const f=await fixture(t),r=await f.open(),read=async()=>{const context=r.context();return api.withMySQLUnit(r.owner,r.source,context,unit=>r.catalog.read(context,unit));};
    await read();await f.oracle.query('UPDATE `'+f.database+'`.`__msq_scope_catalog` SET manifest=?',[Buffer.from(JSON.stringify({...f.manifest,generation:randomUUID()}))]);
    await assert.rejects(read(),{code:'MAPPING_STALE'});await f.oracle.query('UPDATE `'+f.database+'`.`__msq_scope_catalog` SET manifest=?',[Buffer.from(JSON.stringify(f.manifest))]);await assert.rejects(read(),{code:'MAPPING_STALE'});
});

test('a decoder row-limit failure cannot be swallowed by the enclosing metadata scope',async t=>{
    const f=await fixture(t),r=await f.open({maxRows:2,maxBytes:1048576}),context=r.context();
    await assert.rejects(api.withMySQLUnit(r.owner,r.source,context,unit=>api.withMySQLMetadataBudget(r.owner,context,{maxRows:2,maxBytes:1048576},async()=>{
        await assert.rejects(r.catalog.read(context,unit),{code:'RESOURCE_LIMIT'});
    })),{code:'RESOURCE_LIMIT'});
});

test('registry big-number driver settings retain exact manifest byte accounting',async t=>{
    const f=await fixture(t),r=await f.open(limits,{supportBigNumbers:true,bigNumberStrings:true}),context=r.context();
    assert.deepEqual(await api.withMySQLUnit(r.owner,r.source,context,unit=>r.catalog.read(context,unit)),f.manifest);
});

test('same-value manifest replacement succeeds without CLIENT_FOUND_ROWS',async t=>{
    const f=await fixture(t),r=await f.open(limits,{flags:['-FOUND_ROWS']}),context=r.context(false);
    await api.withMySQLUnit(r.owner,r.source,context,async unit=>{
        const current=await r.catalog.read(context,unit);assert.ok(current);await r.catalog.replace(context,unit,current);
    });
    assert.deepEqual(JSON.parse((await f.oracle.query('SELECT manifest FROM `'+f.database+'`.`__msq_scope_catalog`'))[0][0].manifest.toString()),f.manifest);
});

test('counter trigger with irreversible effects is rejected before SDK update',async t=>{
    const f=await fixture(t),r=await f.open();
    await f.oracle.query('CREATE TABLE `'+f.database+'`.`audit`(value INT) ENGINE=MyISAM');
    await f.oracle.query('CREATE TRIGGER `'+f.database+'`.`counter_audit` AFTER UPDATE ON `'+f.database+'`.`__msq_row_counters` FOR EACH ROW INSERT INTO `'+f.database+'`.`audit` VALUES(1)');
    await f.oracle.beginTransaction();await f.oracle.query('UPDATE `'+f.database+'`.`__msq_row_counters` SET next_row=2');await f.oracle.rollback();
    assert.equal((await f.oracle.query('SELECT COUNT(*) AS n FROM `'+f.database+'`.`audit`'))[0][0].n,1);await f.oracle.query('DELETE FROM `'+f.database+'`.`audit`');
    const context=r.context(false),sentinel=new Error('Rollback after unsafe counter');let failure:unknown;
    try{await api.withMySQLUnit(r.owner,r.source,context,async unit=>{await r.catalog.allocateRow(context,unit,f.objectGeneration);throw sentinel;});}catch(error){failure=error;}
    assert.equal((await f.oracle.query('SELECT CAST(next_row AS CHAR) AS value FROM `'+f.database+'`.`__msq_row_counters`'))[0][0].value,'1');
    assert.equal((await f.oracle.query('SELECT COUNT(*) AS n FROM `'+f.database+'`.`audit`'))[0][0].n,0);
    assert.equal((failure as {code?:string})?.code,'MAPPING_INVALID');
});

for(const change of ['new-global-grant','table-revoke'])test('native trigger visibility is not proved by SHOW GRANTS: '+change,async t=>{
    const f=await fixture(t),user='msq_perm_'+randomUUID().replaceAll('-','').slice(0,16),account="'"+user+"'@'127.0.0.1'",connections:any[]=[];let created=false;
    f.cleanup(async()=>{const failures:unknown[]=[];for(const connection of connections)try{await connection.end();}catch(error){failures.push(error);}if(created)try{await f.oracle.query('DROP USER '+account);}catch(error){failures.push(error);}if(failures.length)throw new AggregateError(failures,'Native privilege fixture cleanup failed');});
    await f.oracle.query('CREATE USER '+account+" IDENTIFIED BY ''");created=true;await f.oracle.query('GRANT SELECT ON `'+f.database+'`.* TO '+account);
    await f.oracle.query('CREATE TRIGGER `'+f.database+'`.`visibility_probe` BEFORE UPDATE ON `'+f.database+'`.`__msq_row_counters` FOR EACH ROW SET NEW.next_row=NEW.next_row');
    const sql='SELECT COUNT(*) AS n FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=? AND EVENT_OBJECT_TABLE=?',values=[f.database,'__msq_row_counters'];
    assert.equal((await f.oracle.query(sql,values))[0][0].n,1);
    if(change==='table-revoke')await f.oracle.query('GRANT TRIGGER ON `'+f.database+'`.`__msq_row_counters` TO '+account);
    const raw:any=await mysql.createConnection({...input.endpoint,database:f.database,user});connections.push(raw);
    assert.equal((await raw.query('SELECT CURRENT_ROLE() AS role'))[0][0].role,'NONE');
    if(change==='new-global-grant'){
        assert.equal((await raw.query(sql,values))[0][0].n,0);await f.oracle.query('GRANT TRIGGER ON *.* TO '+account);
        assert.match(JSON.stringify((await raw.query('SHOW GRANTS FOR CURRENT_USER'))[0]),/TRIGGER/);
        assert.equal((await raw.query(sql,values))[0][0].n,0);
        const fresh:any=await mysql.createConnection({...input.endpoint,database:f.database,user});connections.push(fresh);assert.equal((await fresh.query(sql,values))[0][0].n,1);
    }else{
        assert.match(JSON.stringify((await raw.query('SHOW GRANTS FOR CURRENT_USER'))[0]),/TRIGGER/);assert.equal((await raw.query(sql,values))[0][0].n,1);
        await f.oracle.query('REVOKE TRIGGER ON `'+f.database+'`.`__msq_row_counters` FROM '+account);assert.equal((await raw.query(sql,values))[0][0].n,0);
    }
    assert.equal((await f.oracle.query(sql,values))[0][0].n,1);
});

test('manifest replacement refuses its own irreversible trigger before UPDATE',async t=>{
    const f=await fixture(t),r=await f.open();
    await f.oracle.query('CREATE TABLE `'+f.database+'`.`audit`(value INT) ENGINE=MyISAM');
    await f.oracle.query('CREATE TRIGGER `'+f.database+'`.`manifest_audit` AFTER UPDATE ON `'+f.database+'`.`__msq_scope_catalog` FOR EACH ROW INSERT INTO `'+f.database+'`.`audit` VALUES(1)');
    const next=api.decodeMySQLCatalogManifest(Buffer.from(JSON.stringify({...f.manifest,objects:[]})),{database:f.database,serverUUID:input.serverUUID},limits),context=r.context(false);
    await assert.rejects(api.withMySQLUnit(r.owner,r.source,context,unit=>r.catalog.replace(context,unit,next)),{code:'MAPPING_INVALID'});
    assert.equal((await f.oracle.query('SELECT COUNT(*) AS n FROM `'+f.database+'`.`audit`'))[0][0].n,0);
    assert.deepEqual(JSON.parse((await f.oracle.query('SELECT manifest FROM `'+f.database+'`.`__msq_scope_catalog`'))[0][0].manifest.toString()),f.manifest);
});

test('missing native component refuses before a same-name stored function can execute',async t=>{
    const f=await fixture(t),r=await f.open(),failures:unknown[]=[];
    try{
        await installation.query('DROP FUNCTION __msq_mysql_guard_v1');installed=false;
        await f.oracle.query('CREATE TABLE `'+f.database+'`.`audit`(value INT) ENGINE=MyISAM');
        await f.oracle.query('CREATE FUNCTION `'+f.database+'`.__msq_mysql_guard_v1(db_name VARCHAR(255),table_name VARCHAR(255)) RETURNS INTEGER MODIFIES SQL DATA BEGIN INSERT INTO `'+f.database+'`.`audit` VALUES(1); RETURN 1; END');
        assert.equal((await f.oracle.query('SELECT `'+f.database+'`.__msq_mysql_guard_v1(?,?) AS value',[f.database,'__msq_row_counters']))[0][0].value,1);
        assert.equal((await f.oracle.query('SELECT COUNT(*) AS n FROM `'+f.database+'`.`audit`'))[0][0].n,1);await f.oracle.query('DELETE FROM `'+f.database+'`.`audit`');
        const context=r.context(false);
        await assert.rejects(api.withMySQLUnit(r.owner,r.source,context,unit=>r.catalog.allocateRow(context,unit,f.objectGeneration)),error=>{assert.equal((error as any).code,'SQL_POLICY_UNRESOLVED');assert.equal((error as any).details.reason,'MYSQL_EFFECTS_REGISTRATION_UNAVAILABLE');return true;});
        assert.equal((await f.oracle.query('SELECT COUNT(*) AS n FROM `'+f.database+'`.`audit`'))[0][0].n,0);
        assert.equal((await f.oracle.query('SELECT COUNT(*) AS n FROM mysql.func WHERE name=\'__msq_mysql_guard_v1\''))[0][0].n,0);
    }catch(error){failures.push(error);}
    try{await restoreComponent();}catch(error){failures.push(error);}
    if(failures.length)throw new AggregateError(failures,'Missing observer refusal or restoration failed');
});

test('persistent registration cannot substitute for a different loaded UDF cache',async t=>{
    const f=await fixture(t),r=await f.open(),failures:unknown[]=[];
    try{
        await installation.query('DROP FUNCTION __msq_mysql_guard_v1');installed=false;
        await installation.query("CREATE FUNCTION __msq_mysql_guard_v1 RETURNS INTEGER SONAME 'monsqlize_mysql_guard_wrong_guid.dll'");installed=true;
        await installation.query("UPDATE mysql.func SET dl='monsqlize_mysql_guard_v1.dll' WHERE name='__msq_mysql_guard_v1'");
        const [[registered]]=await installation.query("SELECT dl FROM mysql.func WHERE name='__msq_mysql_guard_v1'");assert.equal(registered.dl,'monsqlize_mysql_guard_v1.dll');
        const [[cached]]=await installation.query("SELECT UDF_LIBRARY FROM performance_schema.user_defined_functions WHERE UDF_NAME='__msq_mysql_guard_v1'");assert.equal(cached.UDF_LIBRARY,'monsqlize_mysql_guard_wrong_guid.dll');
        const context=r.context(false);
        await assert.rejects(api.withMySQLUnit(r.owner,r.source,context,unit=>r.catalog.allocateRow(context,unit,f.objectGeneration)),error=>{assert.equal((error as any).code,'SQL_POLICY_UNRESOLVED');assert.equal((error as any).details.reason,'MYSQL_EFFECTS_CACHE_UNAVAILABLE');return true;});
        assert.equal((await f.oracle.query('SELECT CAST(next_row AS CHAR) AS value FROM `'+f.database+'`.`__msq_row_counters`'))[0][0].value,'1');
    }catch(error){failures.push(error);}
    try{await restoreComponent();}catch(error){failures.push(error);}
    if(failures.length)throw new AggregateError(failures,'Cache mismatch refusal or restoration failed');
});

test('UDF replacement waits for the real unit registration fence to settle',async t=>{
    const f=await fixture(t),r=await f.open(),writer:any=await mysql.createConnection(input.endpoint),failures:unknown[]=[];let pending:Promise<unknown>|undefined;
    f.cleanup(()=>writer.end());
    try{
        const [[thread]]=await writer.query('SELECT CONNECTION_ID() AS id'),context=r.context(false);
        await api.withMySQLUnit(r.owner,r.source,context,async unit=>{
            assert.equal(await r.catalog.allocateRow(context,unit,f.objectGeneration),1n);
            pending=writer.query('DROP FUNCTION __msq_mysql_guard_v1');void pending!.catch(()=>{});let waiting=false;
            for(let index=0;index<100;index++){
                const [[row]]=await f.oracle.query("SELECT COUNT(*) AS n FROM performance_schema.metadata_locks m JOIN performance_schema.threads t ON t.THREAD_ID=m.OWNER_THREAD_ID WHERE t.PROCESSLIST_ID=? AND m.OBJECT_SCHEMA='mysql' AND m.OBJECT_NAME='func' AND m.LOCK_STATUS='PENDING'",[thread.id]);
                if(Number(row.n)>0){waiting=true;break;}await new Promise(resolve=>setTimeout(resolve,10));
            }
            // A fresh mysql.func reader would itself queue behind the waiting
            // exclusive DDL and prevent this callback from releasing its MDL.
            assert.equal(waiting,true);assert.equal(unit.transactionState,'active');
        });
    }catch(error){failures.push(error);}
    try{if(pending){await pending;installed=false;}}catch(error){failures.push(error);}
    try{await restoreComponent();}catch(error){failures.push(error);}
    if(failures.length)throw new AggregateError(failures,'Registration fence or restoration failed');
    const context=r.context(false);assert.equal(await api.withMySQLUnit(r.owner,r.source,context,unit=>r.catalog.allocateRow(context,unit,f.objectGeneration)),2n);
});

for(const canReadRegistration of [true,false])test('ordinary writer without TRIGGER privilege cannot bypass effects or metadata visibility; registration='+canReadRegistration,async t=>{
    const f=await fixture(t),user='msq_writer_'+randomUUID().replaceAll('-','').slice(0,16),account="'"+user+"'@'127.0.0.1'";
    let made=false,resource:Awaited<ReturnType<typeof f.open>>|undefined;
    f.cleanup(async()=>{const failures:unknown[]=[];if(resource)try{await resource.owner.close();}catch(error){failures.push(error);}if(made)try{await f.oracle.query('DROP USER '+account);}catch(error){failures.push(error);}if(failures.length)throw new AggregateError(failures,'Ordinary writer cleanup failed');});
    await f.oracle.query('CREATE USER '+account+" IDENTIFIED BY ''");made=true;
    await f.oracle.query('GRANT SELECT,UPDATE ON `'+f.database+'`.* TO '+account);
    await f.oracle.query('GRANT SELECT ON performance_schema.* TO '+account);
    if(canReadRegistration)await f.oracle.query('GRANT SELECT ON mysql.func TO '+account);
    await f.oracle.query('CREATE TABLE `'+f.database+'`.`audit`(value INT) ENGINE=MyISAM');
    await f.oracle.query('CREATE TRIGGER `'+f.database+'`.`counter_audit` AFTER UPDATE ON `'+f.database+'`.`__msq_row_counters` FOR EACH ROW INSERT INTO `'+f.database+'`.`audit` VALUES(1)');
    resource=await f.open(limits,{user});const current=resource,reading=current.context();
    await api.withMySQLUnit(current.owner,current.source,reading,unit=>unit.execute(reading,api.metadataExecution(current.owner,reading,async native=>{
        const [[row]]=await native.query('SELECT COUNT(*) AS n FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=?',[f.database],{backend:'mysql',style:'positional',slots:[{name:null,used:true}]});assert.equal(Number(row.n),0);
    })));
    const context=current.context(false);
    await assert.rejects(api.withMySQLUnit(current.owner,current.source,context,unit=>current.catalog.allocateRow(context,unit,f.objectGeneration)),error=>{
        assert.equal((error as any).code,canReadRegistration?'MAPPING_INVALID':'SQL_POLICY_UNRESOLVED');
        assert.equal((error as any).context.phase,'validate');assert.equal((error as any).context.outcome,'not-started');return true;
    });
    assert.equal((await f.oracle.query('SELECT COUNT(*) AS n FROM `'+f.database+'`.`audit`'))[0][0].n,0);
    assert.equal((await f.oracle.query('SELECT CAST(next_row AS CHAR) AS value FROM `'+f.database+'`.`__msq_row_counters`'))[0][0].value,'1');
});
