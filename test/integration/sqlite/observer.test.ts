import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { NativeConnection, SQLiteObserverProgram } from '../../../src/adapters/sqlite/native';

const installed = (() => { try { require.resolve('@monsqlize/sqlite-native'); return true; } catch { return false; } })();
const options = { skip: !installed };
const proofDDL = 'CREATE TABLE __msq_observer_catalog(triggerName TEXT PRIMARY KEY NOT NULL,tableName TEXT NOT NULL,operation INTEGER NOT NULL,objectUUID TEXT NOT NULL,captureFingerprint TEXT NOT NULL,engineHash TEXT NOT NULL,programSql TEXT NOT NULL)';
const fingerprint = 'b'.repeat(64);

async function open(): Promise<NativeConnection> {
    return (require('@monsqlize/sqlite-native') as { open(options: unknown): Promise<NativeConnection> }).open({ memory: true });
}

async function fixture(db: NativeConnection): Promise<readonly SQLiteObserverProgram[]> {
    await db.execute('CREATE TABLE rows(id INTEGER PRIMARY KEY,value TEXT DEFAULT \'fallback\')');
    await db.execute('CREATE TABLE journal(operation INTEGER,mask TEXT,root INTEGER,id INTEGER,oldValue TEXT,newValue TEXT)');
    await db.execute(proofDDL);
    const { runtime } = require('@monsqlize/sqlite-native');
    const lease = await runtime.claimConnection(db);
    const engineHash = lease.info.engineBuildHash as string;
    await lease.close();
    const programs: SQLiteObserverProgram[] = [];
    for (const [verb, operation] of [['INSERT', 18], ['UPDATE', 23], ['DELETE', 9]] as const) {
        const trigger = `__msq_test_${verb.toLowerCase()}`;
        const oldValue = verb === 'INSERT' ? 'NULL' : 'OLD.value';
        const newValue = verb === 'DELETE' ? 'NULL' : 'NEW.value';
        const id = verb === 'DELETE' ? 'OLD.id' : 'NEW.id';
        const sql = `CREATE TRIGGER ${trigger} AFTER ${verb} ON rows BEGIN INSERT INTO journal SELECT monsqlize_observer_operation(),monsqlize_observer_mask(),monsqlize_observer_root(),${id},${oldValue},${newValue}; END`;
        await db.execute(sql);
        await db.execute('INSERT INTO __msq_observer_catalog VALUES(?,?,?,?,?,?,?)', [trigger, 'rows', BigInt(operation), 'object-rows', fingerprint, engineHash, sql]);
        programs.push({ schema: 'main', table: 'rows', trigger, sql, objectUUID: 'object-rows', captureFingerprint: fingerprint, operation });
    }
    return programs;
}

test('SQLite product observer authenticates each connection and reads origin only inside its own frame', options, async t => {
    const db = await open(); t.after(() => db.close());
    const programs = await fixture(db);
    await assert.rejects(db.execute("INSERT INTO rows VALUES(1,'rejected')"), /MSQ_OBSERVER_UNAUTHENTICATED/);
    assert.deepEqual((await db.execute('SELECT * FROM rows')).rows, []);
    await db.activateObserver(programs);
    await db.execute("INSERT INTO rows(rowid,value) VALUES(31,'first')");
    await db.execute("UPDATE rows SET value='second' WHERE id=31");
    await db.execute('DELETE FROM rows WHERE id=31');
    assert.deepEqual((await db.execute('SELECT * FROM journal')).rows, [
        [18n, '11', 1n, 31n, null, 'first'], [23n, '01', 1n, 31n, 'first', 'second'], [9n, '00', 1n, 31n, 'second', null],
    ]);
    await assert.rejects(db.execute('SELECT monsqlize_observer_mask()'), /MSQ_OBSERVER_ORIGIN_REQUIRED/);
    await db.revokeObserver();
    await assert.rejects(db.execute("INSERT INTO rows VALUES(2,'rejected')"), /MSQ_OBSERVER_STALE/);
    assert.deepEqual((await db.execute('SELECT count(*) FROM journal')).rows, [[3n]]);
});

test('SQLite product observer handles BEFORE re-entry, schema re-registration and rollback', options, async t => {
    const db = await open(); t.after(() => db.close());
    const programs = await fixture(db);
    await db.execute("CREATE TRIGGER ordinary_before BEFORE UPDATE ON rows WHEN OLD.value='before' BEGIN UPDATE rows SET value='inside' WHERE id=OLD.id; END");
    await db.activateObserver(programs);
    await db.execute("INSERT INTO rows VALUES(1,'before')");
    await db.execute('DELETE FROM journal');
    await db.execute("UPDATE rows SET value='after' WHERE id=1");
    assert.deepEqual((await db.execute('SELECT operation,mask,root,oldValue,newValue FROM journal ORDER BY rowid')).rows,
        [[23n, '01', 0n, 'before', 'inside'], [23n, '01', 1n, 'inside', 'after']]);
    await db.execute('BEGIN');
    await db.execute("UPDATE rows SET value='rollback' WHERE id=1");
    await db.execute('ROLLBACK');
    assert.deepEqual((await db.execute('SELECT value FROM rows')).rows, [['after']]);
    assert.deepEqual((await db.execute('SELECT count(*) FROM journal')).rows, [[2n]]);
    const cookie = (await db.execute('PRAGMA schema_version')).rows[0][0] as bigint;
    await db.execute(`PRAGMA schema_version=${cookie}`);
    await assert.rejects(db.execute("UPDATE rows SET value='rejected'"), /MSQ_OBSERVER_STALE/);
    await db.activateObserver(programs);
    await db.execute("UPDATE rows SET value='registered'");
    assert.deepEqual((await db.execute('SELECT value FROM rows')).rows, [['registered']]);
});

test('SQLite failed replacement proof preserves the previous valid registry and borrowed release revokes it', options, async t => {
    const db = await open(); t.after(() => db.close());
    const programs = await fixture(db);
    const { runtime } = require('@monsqlize/sqlite-native');
    const lease = await runtime.claimConnection(db);
    await lease.activateObserver(programs);
    await assert.rejects(lease.activateObserver(programs.map((program: SQLiteObserverProgram) => ({ ...program, objectUUID: 'wrong-object' }))));
    await lease.execute("INSERT INTO rows VALUES(1,'valid')");
    await lease.close();
    assert.equal(db.closed, false);
    await assert.rejects(db.execute("INSERT INTO rows VALUES(2,'rejected')"), /MSQ_OBSERVER_STALE/);
    assert.deepEqual((await db.execute('SELECT id FROM rows')).rows, [[1n]]);
});
