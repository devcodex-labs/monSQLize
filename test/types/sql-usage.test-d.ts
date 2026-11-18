import { expectAssignable, expectError, expectNotAssignable, expectType } from 'tsd';
import MonSQLize, {
    type ManagedSqlSession,
    type ManagedStatement,
    type MongoSession,
    type SQLBindings,
    type SQLNativeValue,
    type SQLResult,
    type SQLScriptResult,
    type Transaction,
} from '../..';

const mongo = new MonSQLize({ type: 'mongodb' });
const sqlite = new MonSQLize({ type: 'sqlite', config: { source: { memory: true } } });
const pg = new MonSQLize({ type: 'postgresql', config: { source: { endpoint: { host: 'localhost', database: 'shop', user: 'app' } } } });
const mysql = new MonSQLize({ type: 'mysql', config: { source: { endpoint: { host: 'localhost', database: 'shop', user: 'app' } } } });

expectType<Promise<Transaction>>(mongo.startSession());
mongo.withTransaction(async tx => { expectType<MongoSession>(tx.session); });
sqlite.withTransaction(async tx => {
    expectType<ManagedSqlSession<'sqlite'>>(tx.session);
    expectNotAssignable<MongoSession>(tx.session);
    await sqlite.db().sql('INSERT INTO items VALUES (?)', ['id'], { session: tx.session });
    await sqlite.collection('items').insertOne({ _id: 'id' }, { session: tx.session });
    sqlite.collection('items').find({}, { session: tx.session });
    sqlite.collection('items').find({}, { _id: 1 }, { session: tx.session });
    sqlite.collection('items').findPage({ options: { session: tx.session } });
    expectError(pg.db().sql('SELECT $1', [1], { session: tx.session }));
    await tx.recordInvalidation('items:*');
    expectType<Promise<void>>(tx.start());
    expectType<Promise<void>>(tx.abort());
    expectType<Promise<void>>(tx.end());
});

expectType<Promise<never>>(mongo.db().sql('SELECT 1'));
expectType<Promise<never>>(mongo.db().prepare('SELECT 1'));
expectType<Promise<SQLResult<'sqlite'>>>(sqlite.db().sql('SELECT :x', { ':x': 1n }));
expectType<Promise<ManagedStatement<'sqlite'>>>(sqlite.db().prepare('SELECT ?'));
expectType<Promise<SQLScriptResult<'sqlite'>>>(sqlite.db().sql([{ text: 'SELECT ?', bindings: [1] }], { atomic: true }));
expectType<Promise<SQLResult<'postgresql'>>>(pg.db().sql('SELECT $1', [true]));
expectType<Promise<SQLResult<'mysql'>>>(mysql.db().sql('SELECT ?', [false]));
expectType<Promise<SQLResult<'sqlite'>>>(sqlite.pool('writer').db('shop').sql('SELECT 1'));
expectType<Promise<ManagedStatement<'postgresql'>>>(pg.pool('writer').db('shop').prepare('SELECT $1'));
expectType<Promise<SQLResult<'mysql'>>>(mysql.pool('writer').db().sql('SELECT ?'));

declare const wrongSqlSession: ManagedSqlSession<'postgresql'>;
declare const mongoSession: MongoSession;
expectError(sqlite.collection('items').insertOne({}, { session: wrongSqlSession }));
expectError(sqlite.collection('items').findOne({}, { session: mongoSession }));
expectError(sqlite.collection('items').find({}, { session: wrongSqlSession }));
expectError(sqlite.collection('items').find({}, { _id: 1 }, { session: wrongSqlSession }));
expectError(sqlite.collection('items').findPage({ options: { session: mongoSession } }));
expectError(sqlite.collection('items').updateOne({}, {}, { session: {} }));
expectError(mysql.collection('items').deleteMany({}, { session: wrongSqlSession }));
expectError(pg.collection('items').aggregate([], { session: mongoSession }));
expectError(sqlite.collection('items').incrementOne({}, { count: 1 }, { session: mongoSession }));
expectError(sqlite.collection('items').incrementOne({}, 'count', 1, { session: wrongSqlSession }));
sqlite.collection('items').find({}, { session: 1 }, undefined);
sqlite.collection('items').find({}, { session: false }, {});
interface OrdinaryFindOptions { session: ManagedSqlSession<'sqlite'>; maxTimeMS: number }
declare const ordinaryOptions: OrdinaryFindOptions;
sqlite.collection('items').findOne({}, ordinaryOptions);
interface ExtendedOptions { extensionOption: boolean }
declare const extendedOptions: ExtendedOptions;
sqlite.collection('items').findOne({}, extendedOptions);
const typedCollection: import('../..').Collection<{ _id: string }, 'sqlite'> = sqlite.collection<{ _id: string }>('items');
expectType<'sqlite'>(typedCollection.getNamespace().type);

expectAssignable<SQLBindings<'sqlite'>>([null, 1, 1n, 'text', new Uint8Array()]);
expectAssignable<SQLBindings<'sqlite'>>({ ':name': 'value', '$other': null });
expectNotAssignable<SQLBindings<'sqlite'>>([true]);
expectNotAssignable<SQLBindings<'postgresql'>>({ name: 1 });
expectNotAssignable<SQLBindings<'mysql'>>([new Date()]);
expectError(sqlite.db().sql('SELECT ?', [true]));
expectError(pg.db().sql('SELECT $1', { x: 1 }));
expectError(mysql.db().sql('SELECT ?', [{ encoding: 'text', value: '1', backend: 'mysql', type: 'decimal' }]));
expectError(sqlite.db().sql('SELECT 1', [], { atomic: true }));
expectError(sqlite.startSession({ isolationLevel: 'serializable' }));
expectError(sqlite.startSession({ readOnly: true }));
expectError(pg.startSession({ readConcern: { level: 'snapshot' } }));
expectError(mysql.startSession({ isolationLevel: 'snapshot' }));
pg.startSession({ database: 'shop', pool: 'writer', readOnly: true, isolationLevel: 'serializable' });
mysql.startSession({ maxDuration: 30000, timeout: 500, enableRetry: false, isolationLevel: 'repeatable-read' });

declare const sqlResult: SQLResult<'sqlite'>;
expectType<bigint | null>(sqlResult.lastInsertRowid);
expectError(sqlResult.lastInsertId);
declare const pgResult: SQLResult<'postgresql'>;
expectType<null>(pgResult.lastInsertRowid);
expectType<null>(pgResult.lastInsertId);
expectType<'postgresql'>(pgResult.backend);
declare const mysqlResult: SQLResult<'mysql'>;
expectType<bigint | null>(mysqlResult.lastInsertId);
declare const native: SQLNativeValue<'postgresql'>;
if (native.encoding === 'text') expectType<string>(native.value);
else expectType<Uint8Array>(native.value);
expectNotAssignable<SQLNativeValue<'mysql'>>(native);

declare const result: SQLResult<'postgresql' | 'mysql'>;
if (result.backend === 'postgresql') expectType<null>(result.lastInsertId);
else expectType<bigint | null>(result.lastInsertId);
