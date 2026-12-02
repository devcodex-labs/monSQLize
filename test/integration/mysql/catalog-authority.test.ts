import assert from 'node:assert/strict';
import {before,after,test,type TestContext} from 'node:test';
import {randomUUID} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import mysql from 'mysql2/promise';
import type {SqlExecutionContext} from '../../../src/core/runtime/sql-port';
import type {MySQLCatalogAuthority} from '../../../src/adapters/mysql/catalog-authority';
type API=typeof import('../../../src/adapters/mysql/catalog-authority')&typeof import('../../../src/adapters/mysql/source-registry')&typeof import('../../../src/adapters/mysql/manifest-catalog')&typeof import('../../../src/adapters/mysql/operation')&typeof import('../../../src/adapters/mysql/physical')&typeof import('../../../src/adapters/mysql/metadata-budget')&typeof import('../../../src/adapters/mysql/directory-observation');
const configured=process.env.MONSQLIZE_TEST_MYSQL_CONFIG,mechanism=process.env.MONSQLIZE_TEST_MYSQL_MECHANISM;
assert.ok(configured,'A dedicated MySQL fixture is required');assert.ok(mechanism,'A fresh authority mechanism is required');
const input=JSON.parse(configured),runtimeIds=new WeakMap<object,string>();let api:API,component:any,componentInstalled=false;
async function installComponent(){await component.query("CREATE FUNCTION __msq_mysql_catalog_v1 RETURNS INTEGER SONAME 'monsqlize_mysql_guard_v1.dll'");componentInstalled=true;}
async function removeComponent(){await component.query('DROP FUNCTION __msq_mysql_catalog_v1');componentInstalled=false;}
before(async()=>{api=await new Function('url','return import(url)')(pathToFileURL(mechanism).href);component=await mysql.createConnection(input.endpoint);assert.equal((await component.query("SELECT name FROM mysql.func WHERE name='__msq_mysql_catalog_v1'"))[0].length,0);await installComponent();});
after(async()=>{if(component){if(componentInstalled)await removeComponent();await component.end();}});
async function fixture(t:TestContext,installed=false){
    const oracle:any=await mysql.createConnection(input.endpoint),database='msq_authority_'+randomUUID().replaceAll('-','').slice(0,16),registries:Array<InstanceType<API['MySQLSourceRegistry']>>=[],cleanups:Array<()=>Promise<unknown>>=[];
    let created=false;
    t.after(async()=>{const errors:unknown[]=[],attempt=async(action:()=>Promise<unknown>)=>{try{await action();}catch(error){errors.push(error);}};for(const registry of registries)await attempt(()=>registry.close());for(const cleanup of cleanups)await attempt(cleanup);if(created)await attempt(()=>oracle.query('DROP DATABASE IF EXISTS `'+database+'`'));await attempt(()=>oracle.end());if(errors.length)throw new AggregateError(errors,'MySQL authority fixture cleanup failed');});
    const [[identity]]=await oracle.query('SELECT @@server_uuid AS serverUUID,nonce FROM fixture_identity');assert.equal(identity.serverUUID,input.serverUUID);assert.equal(identity.nonce,input.nonce);
    await oracle.query('CREATE DATABASE `'+database+'`');created=true;
    const manifest={format:1,generation:randomUUID(),serverUUID:input.serverUUID,database,objects:[]};
    if(installed){await oracle.query(api.mysqlManifestCatalogDefinition(database));await oracle.query(api.mysqlRowCounterDefinition(database));await oracle.query('INSERT INTO `'+database+'`.`__msq_scope_catalog` VALUES(1,?)',[Buffer.from(JSON.stringify(manifest))]);}
    const endpoint={...input.endpoint,database,tls:{mode:'disable' as const}};
    const open=(extra:Record<string,unknown>={})=>{const runtimeId=randomUUID(),registry=new api.MySQLSourceRegistry({source:{endpoint},...extra},'app',runtimeId,1,async options=>{const prepared=await api.prepareMySQLCatalog(options);runtimeIds.set(prepared.source,runtimeId);return prepared;});registries.push(registry);return registry;};
    return{oracle,database,manifest,endpoint,open,cleanup:(action:()=>Promise<unknown>)=>{cleanups.push(action);}};
}
function context(scope:any,readOnly=true):SqlExecutionContext{const runtimeId=runtimeIds.get(scope.source);assert.ok(runtimeId);return{source:scope.source.source,leaseId:scope.source.leaseId,runtimeId,scopeGeneration:1,operationId:randomUUID(),policyFingerprint:'authority-test',projectionFingerprint:'metadata',readOnly,deadlineMs:Date.now()+10000};}

test('ordinary empty source opens without DLL or DDL and publishes only after admission',async t=>{
    await removeComponent();try{const f=await fixture(t),r=f.open();await r.connect();assert.throws(()=>r.scope(),{code:'NOT_CONNECTED'});assert.equal(r.preparedScopes()[0]!.source.source.proof,'connection-local');r.commitAdmission();assert.equal(r.scope().database,'app');
        const scope=r.scope(),reading=context(scope);
        assert.deepEqual(await api.withMySQLUnit(scope.owner,scope.source,reading,unit=>api.readMySQLCatalogAuthority(scope.authority as MySQLCatalogAuthority,scope.source,reading,unit)),{kind:'unresolved-absence'});
        assert.equal((await f.oracle.query('SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=?',[f.database]))[0].length,0);
    }finally{await installComponent();}
});

test('equal endpoint declarations keep separate ordinary authorities and sources',async t=>{
    const f=await fixture(t),r=f.open({databases:{other:{source:{endpoint:f.endpoint}}}});await r.connect();r.commitAdmission();
    assert.notEqual(r.scope('app').authority,r.scope('other').authority);assert.notEqual(r.scope('app').source.source.physicalSourceId,r.scope('other').source.source.physicalSourceId);assert.equal(r.scope('other').source.source.proof,'connection-local');
});

test('partial reserved metadata fails preparation without creating its companion table',async t=>{
    const f=await fixture(t);await f.oracle.query(api.mysqlManifestCatalogDefinition(f.database));const r=f.open();await assert.rejects(r.connect(),{code:'MAPPING_INVALID'});
    assert.equal((await f.oracle.query('SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA=?',[f.database]))[0][0].n,1);
});

test('legacy metadata is rejected without silent adoption or migration',async t=>{
    const f=await fixture(t);await f.oracle.query('CREATE TABLE `'+f.database+'`.`__msq_source`(id INT) ENGINE=InnoDB');const r=f.open();await assert.rejects(r.connect(),{code:'MAPPING_INVALID'});
    assert.equal((await f.oracle.query('SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA=?',[f.database]))[0][0].n,1);
});

test('forged and cross-source authority tokens cannot authorize even a metadata read',async t=>{
    const f=await fixture(t),r=f.open({databases:{other:{source:{endpoint:f.endpoint}}}});await r.connect();r.commitAdmission();const left=r.scope('app'),right=r.scope('other'),reading=context(left);
    await api.withMySQLUnit(left.owner,left.source,reading,async unit=>{
        await assert.rejects(api.readMySQLCatalogAuthority({profile:'connection-local-observation'},left.source,reading,unit),{code:'TRANSACTION_SCOPE_MISMATCH'});
        await assert.rejects(api.readMySQLCatalogAuthority(right.authority as MySQLCatalogAuthority,left.source,reading,unit),{code:'TRANSACTION_SCOPE_MISMATCH'});
    });
});

test('valid fixed directory is admitted with current native proof and connection-local identity',async t=>{
    const f=await fixture(t,true),r=f.open();await r.connect();r.commitAdmission();const scope=r.scope(),reading=context(scope);
    const observed=await api.withMySQLUnit(scope.owner,scope.source,reading,unit=>api.readMySQLCatalogAuthority(scope.authority as MySQLCatalogAuthority,scope.source,reading,unit));
    assert.equal(observed.kind,'registered');if(observed.kind==='registered')assert.equal(observed.manifest.generation,f.manifest.generation);assert.equal(scope.source.source.proof,'connection-local');
});

test('the native observer confirms the four fixed names are empty within the admitted unit',async t=>{
    const f=await fixture(t),r=f.open();await r.connect();r.commitAdmission();const scope=r.scope(),reading=context(scope);
    assert.deepEqual(await api.withMySQLUnit(scope.owner,scope.source,reading,unit=>api.readMySQLCatalogAuthority(scope.authority as MySQLCatalogAuthority,scope.source,reading,unit)),{kind:'empty-fixed-directory'});
    assert.equal((await f.oracle.query('SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA=?',[f.database]))[0][0].n,0);
});

test('the empty-directory proof keeps the fixed names locked until its own unit returns',async t=>{
    const f=await fixture(t),r=f.open();await r.connect();r.commitAdmission();
    const scope=r.scope(),reading=context(scope);
    const actor=await mysql.createConnection({...input.endpoint,database:f.database});
    const unit=await scope.source.acquire(reading);
    let creation:Promise<unknown>|undefined;
    try{
        await unit.begin(reading);
        assert.equal((await api.readMySQLCatalogAuthority(scope.authority as MySQLCatalogAuthority,scope.source,reading,unit)).kind,'empty-fixed-directory');
        const [[identity]]=await actor.query<any[]>('SELECT CONNECTION_ID() AS id');
        creation=actor.query(api.mysqlManifestCatalogDefinition(f.database)).then(()=>undefined,error=>error);
        let waiting=false;
        for(let attempt=0;attempt<100&&!waiting;attempt++){
            const [[row]]=await f.oracle.query("SELECT COUNT(*) AS n FROM performance_schema.metadata_locks m JOIN performance_schema.threads t ON t.THREAD_ID=m.OWNER_THREAD_ID WHERE t.PROCESSLIST_ID=? AND m.LOCK_STATUS='PENDING' AND m.OBJECT_SCHEMA=? AND m.OBJECT_NAME='__msq_scope_catalog'",[identity.id,f.database]);
            waiting=Number(row.n)>0;
            if(!waiting)await new Promise(resolve=>setTimeout(resolve,10));
        }
        assert.equal(waiting,true);
        await unit.commit(reading);
        assert.equal(await creation,undefined);
        creation=undefined;
    }finally{
        try{await unit.release();if(creation){const result=await creation;if(result)throw result;}}
        finally{await actor.end();}
    }
    const later=context(scope);
    await assert.rejects(api.withMySQLUnit(scope.owner,scope.source,later,unit=>
        api.readMySQLCatalogAuthority(scope.authority as MySQLCatalogAuthority,scope.source,later,unit)),{code:'MAPPING_INVALID'});
});

test('an optional empty-directory probe keeps the configured metadata budget',async t=>{
    const f=await fixture(t),r=f.open({execution:{maxBytes:1024,maxRows:1}});await r.connect();r.commitAdmission();const scope=r.scope(),reading=context(scope);
    assert.deepEqual(await api.withMySQLUnit(scope.owner,scope.source,reading,unit=>api.readMySQLCatalogAuthority(scope.authority as MySQLCatalogAuthority,scope.source,reading,unit)),{kind:'unresolved-absence'});
});

test('a hidden fixed object prevents an empty-directory observation and source publication',async t=>{
    const f=await fixture(t),user='msq_empty_'+randomUUID().replaceAll('-','').slice(0,12),account="'"+user+"'@'127.0.0.1'";
    await f.oracle.query('CREATE USER '+account+" IDENTIFIED BY ''");f.cleanup(()=>f.oracle.query('DROP USER '+account));
    await f.oracle.query('CREATE TABLE `'+f.database+'`.visible_table(id INT) ENGINE=InnoDB');
    await f.oracle.query('CREATE TABLE `'+f.database+'`.__msq_source(id INT) ENGINE=InnoDB');
    await f.oracle.query('GRANT SELECT ON `'+f.database+'`.visible_table TO '+account);
    await f.oracle.query('GRANT SELECT ON mysql.func TO '+account);
    await f.oracle.query('GRANT SELECT ON performance_schema.* TO '+account);
    const native=await mysql.createConnection({...input.endpoint,database:f.database,user});
    try{
        const [visible]=await native.query('SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=?',[f.database]);
        assert.deepEqual(visible,[{TABLE_NAME:'visible_table'}]);
    }finally{await native.end();}
    const r=f.open({source:{endpoint:{...f.endpoint,user}}});
    await assert.rejects(r.connect(),scoped('MAPPING_INVALID','MYSQL_DIRECTORY_REGISTRATION_UNVALIDATED'));
    assert.throws(()=>r.scope(),{code:'NOT_CONNECTED'});
    const [actual]=await f.oracle.query('SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=? ORDER BY TABLE_NAME',[f.database]);
    assert.deepEqual(actual,[{TABLE_NAME:'__msq_source'},{TABLE_NAME:'visible_table'}]);
});

test('ACL-hidden legacy alongside visible fixed metadata is refused before authority publication',async t=>{
    const f=await fixture(t,true),user='msq_hidden_'+randomUUID().replaceAll('-','').slice(0,12),account="'"+user+"'@'127.0.0.1'";let raw:any,r:ReturnType<typeof f.open>|undefined;
    await f.oracle.query('CREATE TABLE `'+f.database+'`.`__msq_source`(id INT) ENGINE=InnoDB');await f.oracle.query('CREATE USER '+account+" IDENTIFIED BY ''");
    f.cleanup(async()=>{if(raw)await raw.end();await f.oracle.query('DROP USER '+account);});
    for(const name of ['__msq_scope_catalog','__msq_row_counters'])await f.oracle.query('GRANT SELECT ON `'+f.database+'`.`'+name+'` TO '+account);
    await f.oracle.query('GRANT SELECT ON performance_schema.* TO '+account);
    await f.oracle.query('GRANT SELECT ON mysql.func TO '+account);
    raw=await mysql.createConnection({...input.endpoint,database:f.database,user});
    const [visible]=await raw.query('SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=?',[f.database]);assert.deepEqual(visible.map((row:any)=>row.TABLE_NAME).sort(),['__msq_row_counters','__msq_scope_catalog']);
    assert.equal((await f.oracle.query('SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA=? AND TABLE_NAME=?',[f.database,'__msq_source']))[0][0].n,1);
    r=f.open({source:{endpoint:{...f.endpoint,user}}});await assert.rejects(r.connect(),error=>{assert.equal((error as any).code,'MAPPING_INVALID');assert.equal((error as any).details.mask,7);assert.equal((error as any).context.phase,'validate');assert.equal((error as any).context.outcome,'not-started');return true;});assert.throws(()=>r!.scope(),{code:'NOT_CONNECTED'});
});

test('later valid metadata is verified in the original unit without initialization by the SDK',async t=>{
    const f=await fixture(t),r=f.open();await r.connect();r.commitAdmission();const scope=r.scope();
    await f.oracle.query(api.mysqlManifestCatalogDefinition(f.database));await f.oracle.query(api.mysqlRowCounterDefinition(f.database));await f.oracle.query('INSERT INTO `'+f.database+'`.`__msq_scope_catalog` VALUES(1,?)',[Buffer.from(JSON.stringify(f.manifest))]);
    const reading=context(scope),observed=await api.withMySQLUnit(scope.owner,scope.source,reading,unit=>api.readMySQLCatalogAuthority(scope.authority as MySQLCatalogAuthority,scope.source,reading,unit));assert.equal(observed.kind,'registered');
});

test('ordinary readonly principal needs actual object and observer metadata rights, not global SELECT',async t=>{
    const f=await fixture(t,true),user='msq_reader_'+randomUUID().replaceAll('-','').slice(0,12),account="'"+user+"'@'127.0.0.1'";await f.oracle.query('CREATE USER '+account+" IDENTIFIED BY ''");f.cleanup(()=>f.oracle.query('DROP USER '+account));
    for(const name of ['__msq_scope_catalog','__msq_row_counters'])await f.oracle.query('GRANT SELECT ON `'+f.database+'`.`'+name+'` TO '+account);await f.oracle.query('GRANT SELECT ON mysql.func TO '+account);await f.oracle.query('GRANT SELECT ON performance_schema.* TO '+account);
    const r=f.open({source:{endpoint:{...f.endpoint,user}},readonly:true});await r.connect();r.commitAdmission();const scope=r.scope(),reading=context(scope);assert.equal((await api.withMySQLUnit(scope.owner,scope.source,reading,unit=>api.readMySQLCatalogAuthority(scope.authority as MySQLCatalogAuthority,scope.source,reading,unit))).kind,'registered');assert.equal(scope.readonly,true);
});

test('missing module rejects registered metadata before a same-name stored-function fallback',async t=>{
    const f=await fixture(t,true);await f.oracle.query('CREATE TABLE `'+f.database+'`.audit(id INT) ENGINE=MyISAM');await f.oracle.query('CREATE FUNCTION `'+f.database+'`.__msq_mysql_catalog_v1(db TEXT) RETURNS BIGINT MODIFIES SQL DATA BEGIN INSERT INTO audit VALUES(1); RETURN 3; END');
    await removeComponent();try{await f.oracle.query('SELECT `'+f.database+'`.__msq_mysql_catalog_v1(?)',[f.database]);assert.equal((await f.oracle.query('SELECT COUNT(*) AS n FROM `'+f.database+'`.audit'))[0][0].n,1);await f.oracle.query('DELETE FROM `'+f.database+'`.audit');
        const r=f.open();await assert.rejects(r.connect(),error=>{assert.equal((error as any).code,'SQL_POLICY_UNRESOLVED');assert.equal((error as any).context.phase,'validate');assert.equal((error as any).context.outcome,'not-started');return true;});assert.equal((await f.oracle.query('SELECT COUNT(*) AS n FROM `'+f.database+'`.audit'))[0][0].n,0);
    }finally{await installComponent();}
});

test('directory generation replacement makes the old ordinary authority stale',async t=>{
    const f=await fixture(t,true),r=f.open();await r.connect();r.commitAdmission();const scope=r.scope();await f.oracle.query('UPDATE `'+f.database+'`.__msq_scope_catalog SET manifest=? WHERE format=1',[Buffer.from(JSON.stringify({...f.manifest,generation:randomUUID()}))]);
    for(let attempt=0;attempt<2;attempt++){const reading=context(scope);await assert.rejects(api.withMySQLUnit(scope.owner,scope.source,reading,unit=>api.readMySQLCatalogAuthority(scope.authority as MySQLCatalogAuthority,scope.source,reading,unit)),{code:'MAPPING_STALE'});}
});

test('a companion view is not accepted as a registered fixed storage table',async t=>{
    const f=await fixture(t,true);await f.oracle.query('DROP TABLE `'+f.database+'`.__msq_row_counters');await f.oracle.query('CREATE VIEW `'+f.database+'`.__msq_row_counters AS SELECT 1 AS object_generation');await assert.rejects(f.open().connect(),{code:'MAPPING_INVALID'});
});

function scoped(code:string,reason?:string){return(error:unknown)=>{const actual=error as any;assert.equal(actual.code,code);if(reason)assert.equal(actual.details.reason,reason);assert.equal(actual.context.phase,'validate');assert.equal(actual.context.outcome,'not-started');return true;};}
async function rawObservation(scope:any,reading:SqlExecutionContext){return api.withMySQLUnit(scope.owner,scope.source,reading,unit=>api.withMySQLMetadataBudget(scope.owner,reading,{maxBytes:1048576,maxRows:1000},budget=>api.observeMySQLReservedNames(scope.owner,scope.source,reading,unit,scope.source.source.namespace,budget)));}
async function scopedObservation(scope:any){
    const reading=context(scope);
    return api.withMySQLUnit(scope.owner,scope.source,reading,unit=>api.readMySQLCatalogAuthority(scope.authority as MySQLCatalogAuthority,scope.source,reading,unit));
}

test('counter visibility without SELECT cannot publish a registered authority',async t=>{
    const f=await fixture(t,true),user='msq_noselect_'+randomUUID().replaceAll('-','').slice(0,12),account="'"+user+"'@'127.0.0.1'";await f.oracle.query('CREATE USER '+account+" IDENTIFIED BY ''");f.cleanup(()=>f.oracle.query('DROP USER '+account));
    await f.oracle.query('GRANT SELECT ON `'+f.database+'`.__msq_scope_catalog TO '+account);await f.oracle.query('GRANT UPDATE ON `'+f.database+'`.__msq_row_counters TO '+account);await f.oracle.query('GRANT SELECT ON mysql.func TO '+account);await f.oracle.query('GRANT SELECT ON performance_schema.* TO '+account);
    const raw:any=await mysql.createConnection({...input.endpoint,database:f.database,user});try{assert.equal((await raw.query('SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=?',[f.database]))[0].length,2);await assert.rejects(raw.query('SELECT * FROM __msq_row_counters'),(error:any)=>error.errno===1142);}finally{await raw.end();}
    const r=f.open({source:{endpoint:{...f.endpoint,user}}});await assert.rejects(r.connect(),scoped('MAPPING_INVALID'));assert.throws(()=>r.scope(),{code:'NOT_CONNECTED'});assert.equal((await f.oracle.query('SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA=?',[f.database]))[0][0].n,2);
});

test('SDK maps a reserved temporary shadow to scoped UNKNOWN without publishing proof',async t=>{
    const f=await fixture(t),r=f.open();await r.connect();r.commitAdmission();const scope=r.scope(),reading=context(scope,false);
    await api.withMySQLUnit(scope.owner,scope.source,reading,unit=>unit.execute(reading,api.metadataExecution(scope.owner,reading,lease=>lease.query('CREATE TEMPORARY TABLE __msq_scope_catalog(id INT)'))));
    await assert.rejects(rawObservation(scope,context(scope)),scoped('SQL_POLICY_UNRESOLVED','MYSQL_DIRECTORY_OBSERVATION_UNKNOWN'));
    assert.deepEqual(await scopedObservation(scope),{kind:'unresolved-absence'});
    assert.equal((await f.oracle.query('SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA=?',[f.database]))[0][0].n,0);
});

test('SDK maps a disappeared selected database to scoped stale rather than empty',async t=>{
    const f=await fixture(t),r=f.open();await r.connect();r.commitAdmission();const scope=r.scope();await f.oracle.query('DROP DATABASE `'+f.database+'`');
    // Direct internal observer: registered-manifest reads can reject earlier.
    await assert.rejects(rawObservation(scope,context(scope)),scoped('MAPPING_STALE','MYSQL_DIRECTORY_SCHEMA_MISSING'));
    await assert.rejects(scopedObservation(scope),scoped('MAPPING_STALE','MYSQL_DIRECTORY_SCHEMA_MISSING'));
});

test('SDK maps a genuine pending schema DROP to scoped conflict and recovers after settlement',async t=>{
    const f=await fixture(t),r=f.open();await r.connect();r.commitAdmission();const scope=r.scope(),blocker:any=await mysql.createConnection({...input.endpoint,database:f.database}),writer:any=await mysql.createConnection(input.endpoint);let pending:Promise<any>|undefined;
    try{
        await f.oracle.query('CREATE TABLE `'+f.database+'`.business(id INT) ENGINE=InnoDB');await blocker.query('START TRANSACTION');await blocker.query('SELECT * FROM business');const [[thread]]=await writer.query('SELECT CONNECTION_ID() AS id');
        pending=writer.query('DROP DATABASE `'+f.database+'`').then(()=>undefined,(error:unknown)=>error);let waiting=false;
        for(let attempt=0;attempt<100;attempt++){const [[row]]=await f.oracle.query("SELECT COUNT(*) AS n FROM performance_schema.metadata_locks m JOIN performance_schema.threads t ON t.THREAD_ID=m.OWNER_THREAD_ID WHERE t.PROCESSLIST_ID=? AND m.LOCK_STATUS='PENDING'",[thread.id]);if(Number(row.n)){waiting=true;break;}await new Promise(resolve=>setTimeout(resolve,10));}assert.ok(waiting,'The real schema writer must be waiting');
        await assert.rejects(rawObservation(scope,context(scope)),scoped('WRITE_CONFLICT','MYSQL_DIRECTORY_MDL_BUSY'));
        await assert.rejects(scopedObservation(scope),scoped('WRITE_CONFLICT','MYSQL_DIRECTORY_MDL_BUSY'));
        await blocker.rollback();const error=await pending;if(error)throw error;pending=undefined;
        await f.oracle.query('CREATE DATABASE `'+f.database+'`');assert.equal(await rawObservation(scope,context(scope)),0);
    }finally{await blocker.rollback();if(pending){const error=await pending;if(error)throw error;}await blocker.end();await writer.end();}
});
