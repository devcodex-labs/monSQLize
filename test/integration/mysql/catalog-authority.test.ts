import assert from 'node:assert/strict';
import {before,test,type TestContext} from 'node:test';
import {randomUUID} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import mysql from 'mysql2/promise';
import type {SqlExecutionContext} from '../../../src/core/runtime/sql-port';
import type {MySQLCatalogAuthority} from '../../../src/adapters/mysql/catalog-authority';
type API=typeof import('../../../src/adapters/mysql/catalog-authority')&typeof import('../../../src/adapters/mysql/source-registry')&typeof import('../../../src/adapters/mysql/manifest-catalog')&typeof import('../../../src/adapters/mysql/operation');
const configured=process.env.MONSQLIZE_TEST_MYSQL_CONFIG,mechanism=process.env.MONSQLIZE_TEST_MYSQL_MECHANISM;
assert.ok(configured,'A dedicated MySQL fixture is required');assert.ok(mechanism,'A fresh authority mechanism is required');
const input=JSON.parse(configured),runtimeIds=new WeakMap<object,string>();let api:API;
before(async()=>{api=await new Function('url','return import(url)')(pathToFileURL(mechanism).href);});
async function fixture(t:TestContext,installed=false){
    const oracle:any=await mysql.createConnection(input.endpoint),database='msq_authority_'+randomUUID().replaceAll('-','').slice(0,16),registries:Array<InstanceType<API['MySQLSourceRegistry']>>=[],cleanups:Array<()=>Promise<unknown>>=[];
    let created=false;
    t.after(async()=>{const errors:unknown[]=[],attempt=async(action:()=>Promise<unknown>)=>{try{await action();}catch(error){errors.push(error);}};for(const registry of registries)await attempt(()=>registry.close());for(const cleanup of cleanups)await attempt(cleanup);if(created)await attempt(()=>oracle.query('DROP DATABASE `'+database+'`'));await attempt(()=>oracle.end());if(errors.length)throw new AggregateError(errors,'MySQL authority fixture cleanup failed');});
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
    const f=await fixture(t),r=f.open();await r.connect();assert.throws(()=>r.scope(),{code:'NOT_CONNECTED'});assert.equal(r.preparedScopes()[0]!.source.source.proof,'connection-local');r.commitAdmission();assert.equal(r.scope().database,'app');
    assert.equal((await f.oracle.query('SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=?',[f.database]))[0].length,0);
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

test('positive fixed rows cannot publish an operational authority without complete reserved-name visibility',async t=>{
    const f=await fixture(t,true),r=f.open();await assert.rejects(r.connect(),error=>{assert.equal((error as any).code,'SQL_POLICY_UNRESOLVED');assert.equal((error as any).details.reason,'MYSQL_DIRECTORY_VISIBILITY_UNPROVEN');assert.equal((error as any).context.phase,'validate');assert.equal((error as any).context.outcome,'not-started');return true;});
    assert.throws(()=>r.scope(),{code:'NOT_CONNECTED'});
});

test('no visible metadata is an unresolved observation rather than permission to initialize',async t=>{
    const f=await fixture(t),r=f.open();await r.connect();r.commitAdmission();const scope=r.scope(),reading=context(scope);
    assert.deepEqual(await api.withMySQLUnit(scope.owner,scope.source,reading,unit=>api.readMySQLCatalogAuthority(scope.authority as MySQLCatalogAuthority,scope.source,reading,unit)),{kind:'unresolved-absence'});
    assert.equal((await f.oracle.query('SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA=?',[f.database]))[0][0].n,0);
});

test('ACL-hidden legacy alongside visible fixed metadata is refused before authority publication',async t=>{
    const f=await fixture(t,true),user='msq_hidden_'+randomUUID().replaceAll('-','').slice(0,12),account="'"+user+"'@'127.0.0.1'";let raw:any,r:ReturnType<typeof f.open>|undefined;
    await f.oracle.query('CREATE TABLE `'+f.database+'`.`__msq_source`(id INT) ENGINE=InnoDB');await f.oracle.query('CREATE USER '+account+" IDENTIFIED BY ''");
    f.cleanup(async()=>{if(raw)await raw.end();await f.oracle.query('DROP USER '+account);});
    for(const name of ['__msq_scope_catalog','__msq_row_counters'])await f.oracle.query('GRANT SELECT ON `'+f.database+'`.`'+name+'` TO '+account);
    await f.oracle.query('GRANT SELECT ON performance_schema.* TO '+account);
    raw=await mysql.createConnection({...input.endpoint,database:f.database,user});
    const [visible]=await raw.query('SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=?',[f.database]);assert.deepEqual(visible.map((row:any)=>row.TABLE_NAME).sort(),['__msq_row_counters','__msq_scope_catalog']);
    assert.equal((await f.oracle.query('SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA=? AND TABLE_NAME=?',[f.database,'__msq_source']))[0][0].n,1);
    r=f.open({source:{endpoint:{...f.endpoint,user}}});await assert.rejects(r.connect(),{code:'SQL_POLICY_UNRESOLVED'});assert.throws(()=>r!.scope(),{code:'NOT_CONNECTED'});
});

test('later visible metadata is refused with real validation evidence in the original unit',async t=>{
    const f=await fixture(t),r=f.open();await r.connect();r.commitAdmission();const scope=r.scope();
    await f.oracle.query(api.mysqlManifestCatalogDefinition(f.database));await f.oracle.query(api.mysqlRowCounterDefinition(f.database));await f.oracle.query('INSERT INTO `'+f.database+'`.`__msq_scope_catalog` VALUES(1,?)',[Buffer.from(JSON.stringify(f.manifest))]);
    const reading=context(scope);await assert.rejects(api.withMySQLUnit(scope.owner,scope.source,reading,unit=>api.readMySQLCatalogAuthority(scope.authority as MySQLCatalogAuthority,scope.source,reading,unit)),error=>{
        assert.equal((error as any).code,'SQL_POLICY_UNRESOLVED');assert.equal((error as any).context.operationId,reading.operationId);assert.equal((error as any).context.phase,'validate');assert.equal((error as any).context.outcome,'not-started');return true;
    });
});
