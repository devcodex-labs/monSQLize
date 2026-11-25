import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RuntimeSqlOwner, type SqlRootHost, type SqlDatabaseSlice, type SqlDatabaseExecutionPort } from '../../../src/entry/runtime-sql-owner';

function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>(yes => { resolve = yes; });
    return { promise, resolve };
}
function host(overrides: Partial<SqlRootHost> = {}): SqlRootHost {
    return { backend: 'sqlite', async connect() {}, async close() {},
        db: (name = 'app') => ({ name, raw: () => ({}), collection: collection => ({
            getNamespace: () => ({ iid: 'test-owner', type: 'sqlite', db: name, collection }),
            raw: () => ({}), insertOne: async input => ({ acknowledged: true, insertedId: input._id }),
            findOne: async () => null,
        }) }), ...overrides };
}

test('SQL root admission hook rejects before factory work and permits an unadmitted retry', async () => {
    let blocked=true,factories=0,checks=0;
    const primary=Object.assign(new Error('Bootstrap has not settled'),{code:'INVALID_OPERATION'});
    const owner=new RuntimeSqlOwner({},()=>{factories++;return host();},()=>{},{beforeAdmission:()=>{checks++;if(blocked)throw primary;}});
    await assert.rejects(owner.connect(),error=>error===primary);
    assert.equal(factories,0);assert.equal(owner.retainedCleanupOwner,false);
    blocked=false;await owner.connect();assert.equal(factories,1);assert.equal(checks,2);await owner.close();
});

test('SQL root close synchronously invalidates administrative startup even before a host exists', async () => {
    const pending=deferred();let cancelled=false,finished=false,factories=0;
    const owner=new RuntimeSqlOwner({},()=>{factories++;return host();},()=>{},{
        beforeAdmission:()=>{if(cancelled)throw Object.assign(new Error('Administrative startup was closed'),{code:'CONNECTION_CLOSED'});},
        closeRequested:()=>{cancelled=true;return pending.promise;},
    });
    const closing=owner.close();assert.equal(cancelled,true);assert.equal(factories,0);assert.equal(closing,owner.close());
    void closing.then(()=>{finished=true;});await Promise.resolve();assert.equal(finished,false);
    pending.resolve();await closing;await assert.rejects(owner.connect(),{code:'CONNECTION_CLOSED'});assert.equal(factories,0);
});

test('SQL root retains both administrative and host cleanup failures until a successful retry', async () => {
    const primary=Object.assign(new Error('Host cleanup failed'),{code:'CONNECTION_FAILED'});
    const administrative=new Error('Administrative cleanup failed');let fail=true,closes=0;
    const owner=new RuntimeSqlOwner({},()=>host({close:async()=>{closes++;if(fail)throw primary;}}),()=>{},
        {closeRequested:()=>{if(fail)throw administrative;}});
    await owner.connect();
    await assert.rejects(owner.close(),error=>error instanceof AggregateError
        &&Object.getOwnPropertyDescriptor(error,'cause')?.value===primary&&error.errors.includes(primary)&&error.errors.includes(administrative));
    assert.equal(owner.connected,false);assert.equal(owner.retainedCleanupOwner,true);assert.equal(closes,1);
    fail=false;await owner.close();assert.equal(owner.retainedCleanupOwner,false);assert.equal(closes,2);
    await owner.connect();await owner.close();
});

test('SQL root shares startup and closes admission before settling late startup', async () => {
    const gate = deferred(); let closes = 0;
    const owner = new RuntimeSqlOwner({}, () => host({
        connect: () => gate.promise,
        close: async () => { closes++; gate.resolve(); },
    }));
    const first = owner.connect();
    assert.equal(first, owner.connect());
    const refused = assert.rejects(first, { code: 'CONNECTION_CLOSED' });
    const closing = owner.close();
    assert.equal(closes, 1);
    assert.equal(closing, owner.close());
    assert.equal(owner.connected, false);
    await closing; await refused;
    assert.equal(owner.retainedCleanupOwner, false);
});

test('SQL root expires every accessor from a closed generation', async () => {
    let factories = 0;
    const owner = new RuntimeSqlOwner({}, () => { factories++; return host(); });
    assert.equal(factories, 0);
    const accessors = await owner.connect();
    const database = accessors.db(), collection = database.collection('items');
    const scope = accessors.use('archive');
    await owner.close();
    for (const operation of [() => database.raw(), () => collection.raw(),
        () => collection.getNamespace(), () => collection.findOne(), () => scope.collection('items'),
        () => accessors.collection('items'), () => accessors.db()]) {
        assert.throws(operation, { code: 'CONNECTION_CLOSED' });
    }
    await owner.connect(); assert.equal(factories, 2); await owner.close();
});

test('SQL root keeps failed cleanup and original startup cause until explicit recovery', async () => {
    const primary = Object.assign(new Error('startup failed'), { code: 'CONNECTION_FAILED' });
    let cleanupFails = true, factories = 0;
    const owner = new RuntimeSqlOwner({}, () => {
        factories++;
        return host({ connect: async () => { if (factories === 1) throw primary; },
            close: async () => { if (cleanupFails) throw new Error('cleanup failed'); } });
    });
    await assert.rejects(owner.connect(), error => error instanceof AggregateError
        && (error as AggregateError & { cause: unknown }).cause === primary
        && (error as AggregateError & { code: string }).code === primary.code);
    assert.equal(owner.retainedCleanupOwner, true);
    await assert.rejects(owner.connect(), /cleanup failed/); assert.equal(factories, 1);
    cleanupFails = false;
    await owner.close(); assert.equal(owner.retainedCleanupOwner, false);
    await owner.connect(); assert.equal(factories, 2); await owner.close();
});

for (const backend of ['sqlite', 'postgresql', 'mysql'] as const) {
    test(`${backend} root forwards SQL ports unchanged and rejects stale calls asynchronously`, async () => {
        const observed: Array<{ method: string; args: unknown[] }> = [];
        const owner = new RuntimeSqlOwner({}, () => host({ backend,
            db: (name = 'app') => ({ ...host().db(name),
                async sql(...args: unknown[]) { observed.push({ method: 'sql', args }); return { backend, rows: args }; },
                async prepare(...args: unknown[]) { observed.push({ method: 'prepare', args }); return { backend, prepared: args }; },
            }),
        }));
        const accessors = await owner.connect();
        const db = accessors.db() as SqlDatabaseSlice & SqlDatabaseExecutionPort;
        const bindings = [true, 9007199254740995n], options = { rowMode: 'array' };
        const script = [{ text: 'SELECT 1' }];
        assert.deepEqual(await db.sql('SELECT ?', bindings, options), { backend, rows: ['SELECT ?', bindings, options] });
        await db.sql(script, options);
        await db.prepare('SELECT ?', options);
        assert.strictEqual(observed[0].args[1], bindings);
        assert.strictEqual(observed[1].args[0], script);
        assert.equal(observed[2].method, 'prepare');
        await owner.close();
        for (const method of ['sql', 'prepare'] as const) {
            const pending = db[method]('SELECT 1');
            assert.ok(pending instanceof Promise);
            await assert.rejects(pending, (error: unknown) => {
                const actual = error as Error & { code: string; context: { backend: string; phase: string; outcome: string; operationId: string } };
                return actual.code === 'CONNECTION_CLOSED' && actual.context.backend === backend
                    && actual.context.phase === 'validate' && actual.context.outcome === 'not-started'
                    && typeof actual.context.operationId === 'string';
            });
        }
        assert.equal(observed.length, 3);
    });
}
