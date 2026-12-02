'use strict';
const {before,after,test}=require('node:test'),assert=require('node:assert/strict'),{randomUUID}=require('node:crypto'),{createRequire}=require('node:module');
const mysql=createRequire(__dirname+'/../../../package.json')('mysql2/promise');
const input=JSON.parse(process.env.MONSQLIZE_TEST_MYSQL_CONFIG),fn='__msq_mysql_catalog_v1';let admin,installed=false;
const quote=name=>'`'+name.replaceAll('`','``')+'`';
before(async()=>{admin=await mysql.createConnection(input.endpoint);const [[identity]]=await admin.query('SELECT @@server_uuid AS serverUUID,nonce FROM fixture_identity');assert.equal(identity.serverUUID,input.serverUUID);assert.equal(identity.nonce,input.nonce);assert.equal((await admin.query('SELECT name FROM mysql.func WHERE name=?',[fn]))[0].length,0);await admin.query('CREATE FUNCTION '+fn+" RETURNS INTEGER SONAME 'monsqlize_mysql_guard_v1.dll'");installed=true;});
after(async()=>{if(admin){if(installed)await admin.query('DROP FUNCTION '+fn);await admin.end();}});
async function fixture(t,suffix=''){
    const database='msq_directory_'+randomUUID().replaceAll('-','').slice(0,12)+suffix,connections=[],cleanups=[];await admin.query('CREATE DATABASE '+quote(database));
    t.after(async()=>{const errors=[],attempt=async run=>{try{await run();}catch(error){errors.push(error);}};for(const raw of connections)await attempt(async()=>{await raw.rollback();await raw.end();});for(const cleanup of cleanups)await attempt(cleanup);await attempt(()=>admin.query('DROP DATABASE IF EXISTS '+quote(database)));if(errors.length)throw new AggregateError(errors,'Directory native cleanup failed');});
    const connect=async(extra={})=>{const raw=await mysql.createConnection({...input.endpoint,database,...extra});connections.push(raw);return raw;};
    const observe=async(raw,selected)=>{const db=selected??(await raw.query('SELECT DATABASE() AS db'))[0][0].db;return Number((await raw.query('SELECT '+fn+'(CONVERT(? USING utf8mb4)) AS mask',[db]))[0][0].mask);};
    const discard=raw=>{raw.destroy();const index=connections.indexOf(raw);if(index>=0)connections.splice(index,1);};
    return{database,connect,observe,discard,cleanup:run=>cleanups.push(run)};
}
async function waiting(processId,object){
    for(let attempt=0;attempt<100;attempt++){const [[row]]=await admin.query("SELECT COUNT(*) AS n FROM performance_schema.metadata_locks m JOIN performance_schema.threads t ON t.THREAD_ID=m.OWNER_THREAD_ID WHERE t.PROCESSLIST_ID=? AND m.LOCK_STATUS='PENDING'"+(object===undefined?'':' AND m.OBJECT_NAME=?'),object===undefined?[processId]:[processId,object]);if(Number(row.n))return;await new Promise(resolve=>setTimeout(resolve,10));}const [locks]=await admin.query('SELECT m.OBJECT_TYPE,m.OBJECT_SCHEMA,m.OBJECT_NAME,m.LOCK_STATUS,m.LOCK_TYPE FROM performance_schema.metadata_locks m JOIN performance_schema.threads t ON t.THREAD_ID=m.OWNER_THREAD_ID WHERE t.PROCESSLIST_ID=?',[processId]);assert.fail('Expected real conflicting DDL to wait: '+JSON.stringify(locks));
}

test('directory observer requires a transaction and observes empty names without DDL',async t=>{
    const f=await fixture(t),raw=await f.connect();assert.equal(Number((await raw.query('SELECT @@lower_case_table_names AS mode'))[0][0].mode),1);assert.equal(await f.observe(raw),-1);await raw.query('START TRANSACTION READ ONLY');assert.equal(await f.observe(raw),0);assert.equal((await raw.query('SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA=?',[f.database]))[0][0].n,0);await raw.rollback();assert.equal(await f.observe(raw),-1);
});

test('native dictionary detects a legacy table hidden from the actual caller',async t=>{
    const f=await fixture(t),user='msq_dir_'+randomUUID().replaceAll('-','').slice(0,12),account="'"+user+"'@'127.0.0.1'";
    for(const name of ['__msq_scope_catalog','__msq_row_counters','__msq_source'])await admin.query('CREATE TABLE '+quote(f.database)+'.'+quote(name)+'(id INT) ENGINE=InnoDB');
    await admin.query('CREATE USER '+account+" IDENTIFIED BY ''");f.cleanup(()=>admin.query('DROP USER '+account));
    for(const name of ['__msq_scope_catalog','__msq_row_counters'])await admin.query('GRANT SELECT ON '+quote(f.database)+'.'+quote(name)+' TO '+account);
    const raw=await f.connect({user});const [visible]=await raw.query('SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=?',[f.database]);assert.equal(visible.length,2);
    await raw.query('START TRANSACTION READ ONLY');assert.equal(await f.observe(raw),7);await assert.rejects(raw.query('SELECT * FROM __msq_source'),error=>error.errno===1142);assert.equal(await f.observe(raw),7);await raw.rollback();
});

test('views are dictionary objects and their stored-function body is never executed',async t=>{
    const f=await fixture(t),raw=await f.connect();await raw.query('CREATE TABLE audit(id INT) ENGINE=MyISAM');
    await raw.query('CREATE FUNCTION effect() RETURNS INT MODIFIES SQL DATA BEGIN INSERT INTO audit VALUES(1); RETURN 1; END');await raw.query('CREATE VIEW __msq_catalog AS SELECT effect() AS id');
    await raw.query('SELECT * FROM __msq_catalog');assert.equal((await raw.query('SELECT COUNT(*) AS n FROM audit'))[0][0].n,1);await raw.query('DELETE FROM audit');
    await raw.query('START TRANSACTION READ ONLY');assert.equal(await f.observe(raw),8);assert.equal((await raw.query('SELECT COUNT(*) AS n FROM audit'))[0][0].n,0);await raw.rollback();
});

test('the current database is required and reserved temporary shadows are refused',async t=>{
    const f=await fixture(t),raw=await f.connect();await raw.query('START TRANSACTION');assert.equal(await f.observe(raw,input.endpoint.database),-1);await raw.rollback();
    await raw.query('CREATE TEMPORARY TABLE __msq_scope_catalog(id INT)');await raw.query('START TRANSACTION');assert.equal(await f.observe(raw),-1);await raw.rollback();await raw.query('DROP TEMPORARY TABLE __msq_scope_catalog');
    await raw.query('CREATE TEMPORARY TABLE unrelated(id INT)');await raw.query('START TRANSACTION');assert.equal(await f.observe(raw),0);await raw.rollback();await raw.query('DROP TEMPORARY TABLE unrelated');
});

for(const isolation of ['READ COMMITTED','REPEATABLE READ'])test('current dictionary preserves original business snapshot under '+isolation,async t=>{
    const f=await fixture(t),raw=await f.connect();await raw.query('CREATE TABLE business(id INT PRIMARY KEY,value INT) ENGINE=InnoDB');await raw.query('INSERT INTO business VALUES(1,1)');
    await raw.query('SET TRANSACTION ISOLATION LEVEL '+isolation);await raw.query('START TRANSACTION');assert.equal((await raw.query('SELECT value FROM business'))[0][0].value,1);
    await admin.query('UPDATE '+quote(f.database)+'.business SET value=2 WHERE id=1');await admin.query('CREATE TABLE '+quote(f.database)+'.__msq_source(id INT) ENGINE=InnoDB');
    assert.equal(await f.observe(raw),4);assert.equal((await raw.query('SELECT value FROM business'))[0][0].value,isolation==='REPEATABLE READ'?1:2);await raw.rollback();
});

test('absent-name transaction MDL blocks real CREATE until the observing transaction settles',async t=>{
    const f=await fixture(t),reader=await f.connect(),writer=await f.connect();await reader.query('START TRANSACTION READ ONLY');assert.equal(await f.observe(reader),0);
    const [[identity]]=await writer.query('SELECT CONNECTION_ID() AS id');let outcome;
    const pending=writer.query('CREATE TABLE __msq_source(id INT) ENGINE=InnoDB').then(()=>{outcome='created';},error=>{outcome=error;});
    try{await waiting(identity.id,'__msq_source');assert.equal(outcome,undefined);assert.equal(await f.observe(reader),0);}finally{await reader.rollback();await pending;}
    assert.equal(outcome,'created');await reader.query('START TRANSACTION READ ONLY');assert.equal(await f.observe(reader),4);await reader.rollback();
});

test('substatement callbacks and LOCK TABLES cannot obtain directory evidence',async t=>{
    const f=await fixture(t),raw=await f.connect();await raw.query('CREATE TABLE business(id INT) ENGINE=InnoDB');await raw.query('CREATE FUNCTION msq_nested() RETURNS BIGINT READS SQL DATA RETURN '+fn+'(DATABASE())');
    await raw.query('START TRANSACTION');assert.equal(Number((await raw.query('SELECT msq_nested() AS mask'))[0][0].mask),-1);await raw.rollback();
    await raw.query('LOCK TABLES business READ');assert.equal(await f.observe(raw),-1);await raw.query('UNLOCK TABLES');
});

test('a conflicting schema lock returns BUSY without waiting for DROP DATABASE',async t=>{
    const f=await fixture(t),blocker=await f.connect(),writer=await f.connect(),reader=await f.connect();await blocker.query('CREATE TABLE business(id INT) ENGINE=InnoDB');await blocker.query('START TRANSACTION');await blocker.query('SELECT * FROM business');
    const [[identity]]=await writer.query('SELECT CONNECTION_ID() AS id');const pending=writer.query('DROP DATABASE '+quote(f.database)).then(()=>({dropped:true}),error=>({error}));
    const failures=[];
    try{await waiting(identity.id);await reader.query('START TRANSACTION');assert.equal(await f.observe(reader),-2);}
    catch(error){failures.push(error);}
    for(const connection of [reader,blocker]){
        try{await connection.rollback();}
        catch(error){
            failures.push(error);
            try{f.discard(connection);}catch(discardError){failures.push(discardError);}
        }
    }
    const result=await pending;
    if('error' in result)failures.push(result.error);
    if(failures.length>1)throw new AggregateError(failures,'MySQL directory test and cleanup failed');
    if(failures.length)throw failures[0];
});

test('orphan routines and unrelated internal-prefix objects are not executed or adopted',async t=>{
    const f=await fixture(t),raw=await f.connect();await raw.query('CREATE TABLE audit(id INT) ENGINE=MyISAM');await raw.query('CREATE TABLE __msq_foreign(id INT) ENGINE=InnoDB');await raw.query('CREATE FUNCTION __msq_probe() RETURNS INT MODIFIES SQL DATA BEGIN INSERT INTO audit VALUES(1); RETURN 1; END');
    await raw.query('START TRANSACTION READ ONLY');assert.equal(await f.observe(raw),0);assert.equal((await raw.query('SELECT COUNT(*) AS n FROM audit'))[0][0].n,0);await raw.rollback();
    assert.equal((await raw.query('SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA=?',[f.database]))[0][0].n,2);
});

test('actual normalized database names preserve Unicode and reject a different spelling',async t=>{
    const f=await fixture(t,'_\u4e2d\u6587AB'),raw=await f.connect();const actual=(await raw.query('SELECT DATABASE() AS db'))[0][0].db;assert.ok(actual.includes('\u4e2d\u6587'));
    await raw.query('START TRANSACTION READ ONLY');assert.equal(await f.observe(raw,actual),0);assert.equal(await f.observe(raw,actual.toUpperCase()),-1);await raw.rollback();
});

test('a dropped selected database is not reported as an empty existing directory',async t=>{
    const f=await fixture(t),raw=await f.connect();await admin.query('DROP DATABASE '+quote(f.database));assert.equal((await raw.query('SELECT DATABASE() AS db'))[0][0].db,f.database);
    await raw.query('START TRANSACTION READ ONLY');assert.equal(await f.observe(raw),-3);await raw.rollback();
});

test('dictionary reads do not commit prior uncommitted business writes',async t=>{
    const f=await fixture(t),writer=await f.connect(),reader=await f.connect();await writer.query('CREATE TABLE business(id INT PRIMARY KEY) ENGINE=InnoDB');
    await writer.query('START TRANSACTION');await writer.query('INSERT INTO business VALUES(1)');assert.equal(await f.observe(writer),0);assert.equal((await writer.query('SELECT COUNT(*) AS n FROM business'))[0][0].n,1);assert.equal((await reader.query('SELECT COUNT(*) AS n FROM business'))[0][0].n,0);
    await writer.rollback();assert.equal((await reader.query('SELECT COUNT(*) AS n FROM business'))[0][0].n,0);
});

test('wrong private function RVA is refused at initialization before a server call',async t=>{
    const f=await fixture(t),raw=await f.connect();await admin.query('DROP FUNCTION '+fn);installed=false;
    try{await admin.query('CREATE FUNCTION '+fn+" RETURNS INTEGER SONAME 'monsqlize_mysql_catalog_wrong_rva.dll'");installed=true;await raw.query('START TRANSACTION READ ONLY');await assert.rejects(f.observe(raw),error=>error.errno===1123&&/image\/ABI/.test(error.message));await raw.rollback();assert.equal((await raw.query('SELECT 1 AS alive'))[0][0].alive,1);}
    finally{if(installed){await admin.query('DROP FUNCTION '+fn);installed=false;}await admin.query('CREATE FUNCTION '+fn+" RETURNS INTEGER SONAME 'monsqlize_mysql_guard_v1.dll'");installed=true;}
});
