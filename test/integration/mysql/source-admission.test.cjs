'use strict';
const assert = require('node:assert/strict');
const { before, test } = require('node:test');
const { pathToFileURL } = require('node:url');
const mysql = require('mysql2/promise');
assert.ok(process.env.MONSQLIZE_TEST_MYSQL_CONFIG, 'A dedicated MySQL fixture config is required');
assert.ok(process.env.MONSQLIZE_TEST_MYSQL_MECHANISM, 'Build the current source mechanism asset before this explicit suite');
const input = JSON.parse(process.env.MONSQLIZE_TEST_MYSQL_CONFIG);
let api;
before(async () => {
    const asset = process.env.MONSQLIZE_TEST_MYSQL_MECHANISM;
    api = asset.endsWith('.mjs') ? await import(pathToFileURL(asset).href) : require(asset);
    const owner = api.MySQLResourceOwner.owned(input.endpoint);
    try { await owner.ready(); assert.equal((await owner.resource()).identity.serverUUID, input.serverUUID); }
    finally { await owner.close(); }
    const oracle = await mysql.createConnection(input.endpoint);
    try { assert.equal((await oracle.query('SELECT nonce FROM fixture_identity'))[0][0].nonce, input.nonce); }
    finally { await oracle.end(); }
});

test('source grouping uses actual native identity and rejects a constructor getter without evaluating it', async t => {
    const raw = await mysql.createConnection(input.endpoint); let reads = 0;
    t.after(async () => { delete raw.connection.constructor; if (!raw.connection.stream.destroyed) await raw.end(); });
    await raw.reset();
    assert.equal(api.nativeReference(raw), raw.connection); assert.equal(api.nativeReference(raw.connection), raw.connection);
    Object.defineProperty(raw.connection, 'constructor', {configurable: true, get() { reads++; throw Error('Native constructor getter must not run'); }});
    assert.throws(() => api.nativeReference(raw), {code: 'CONNECTION_FAILED'});
    const rejected = api.MySQLResourceOwner.nativeForSource(raw, 'owned');
    await assert.rejects(rejected.owner.ready(), {code: 'CONNECTION_FAILED'}); await rejected.owner.close();
    assert.equal(reads, 0); delete raw.connection.constructor;
    assert.equal((await raw.query('SELECT 1 AS value'))[0][0].value, 1);
});

async function fixture(t, requested = 'owned') {
    const raw = await mysql.createConnection(input.endpoint); let ended = 0, admission;
    raw.connection.stream.on('close', () => ended++);
    t.after(async () => {
        const failures = [];
        try { await admission?.owner.close(); }
        catch (error) { try { await admission.owner.closeIsolatedNative(); } catch (cleanup) { failures.push(error, cleanup); } }
        if (!raw.connection.stream.destroyed) try { await raw.end(); } catch (error) { failures.push(error); }
        if (failures.length) throw new AggregateError(failures, 'MySQL source fixture cleanup failed');
    });
    await raw.reset();
    const query = raw.query.bind(raw);
    admission = api.MySQLResourceOwner.nativeForSource(raw, requested);
    await admission.owner.ready();
    assert.equal((await admission.owner.resource()).ownership, 'borrowed');
    assert.strictEqual(admission.reference(), raw.connection);
    await assert.rejects(query('SELECT 1'), { code: 'CONNECTION_IN_USE' });
    return { raw, query, admission, get ended() { return ended; } };
}

test('requested owned before full source acceptance returns the caller connection alive', async t => {
    const f = await fixture(t); await f.admission.owner.close();
    assert.equal(f.admission.owner.state, 'Returned'); assert.equal(f.ended, 0);
    assert.equal((await f.query('SELECT 73 value'))[0][0].value, 73);
});
test('accepted owned responsibility moves in place and close occurs exactly once', async t => {
    const f = await fixture(t); api.commitMySQLSourceAdmissions([f.admission]);
    assert.equal((await f.admission.owner.resource()).ownership, 'owned');
    await assert.rejects(f.query('SELECT 1'), { code: 'CONNECTION_IN_USE' });
    await f.admission.owner.close(); await f.admission.owner.close();
    assert.equal(f.admission.owner.state, 'Closed'); assert.equal(f.ended, 1);
});
test('accepted borrowed responsibility returns without closing the native handle', async t => {
    const f = await fixture(t, 'borrowed'); api.commitMySQLSourceAdmissions([f.admission]);
    await f.admission.owner.close(); assert.equal(f.ended, 0);
    assert.equal((await f.query('SELECT 73 value'))[0][0].value, 73);
});
test('a later stopped source prevents ownership transfer of every earlier source', async t => {
    const first = await fixture(t), second = await fixture(t);
    await second.admission.owner.close();
    assert.throws(() => api.commitMySQLSourceAdmissions([first.admission, second.admission]), { code: 'CONNECTION_CLOSED' });
    assert.equal((await first.admission.owner.resource()).ownership, 'borrowed');
    await first.admission.owner.close();
    for (const f of [first, second]) { assert.equal(f.ended, 0); assert.equal((await f.query('SELECT 73 value'))[0][0].value, 73); }
});
test('forged batch receipts cannot move earlier authentic ownership', async t => {
    const f = await fixture(t); let invoked = false;
    assert.throws(() => api.commitMySQLSourceAdmissions([f.admission, { assertCommit() { invoked = true; }, commit() { invoked = true; } }]), { code: 'INVALID_ARGUMENT' });
    assert.equal(invoked, false); assert.equal((await f.admission.owner.resource()).ownership, 'borrowed');
});
test('duplicate authentic admissions commit once and borrowed remains borrowed', async t => {
    const owned = await fixture(t), borrowed = await fixture(t, 'borrowed');
    api.commitMySQLSourceAdmissions([owned.admission, borrowed.admission, owned.admission]);
    assert.equal((await owned.admission.owner.resource()).ownership, 'owned');
    assert.equal((await borrowed.admission.owner.resource()).ownership, 'borrowed');
    await owned.admission.owner.close(); await borrowed.admission.owner.close();
    assert.equal(owned.ended, 1); assert.equal(borrowed.ended, 0);
});
test('a destroyed native stream is rejected before its close notification reaches admission', async t => {
    const first = await fixture(t), second = await fixture(t);
    second.raw.connection.stream.destroy();
    assert.equal(second.raw.connection.stream.destroyed, true);
    assert.throws(() => api.commitMySQLSourceAdmissions([first.admission, second.admission]), { code: 'CONNECTION_CLOSED' });
    assert.equal((await first.admission.owner.resource()).ownership, 'borrowed');
    await first.admission.owner.close(); assert.equal(first.ended, 0);
    assert.equal((await first.query('SELECT 73 value'))[0][0].value, 73);
});
test('server KILL of a later source preserves ownership of earlier source', async t => {
    const first = await fixture(t), second = await fixture(t), oracle = await mysql.createConnection(input.endpoint);
    try {
        const id = (await second.admission.owner.resource()).identity.connectionId; assert.match(String(id), /^\d+$/);
        const closed = new Promise(resolve => second.raw.connection.stream.once('close', resolve));
        await oracle.query('KILL CONNECTION ' + id); await closed;
        assert.throws(() => api.commitMySQLSourceAdmissions([first.admission, second.admission]), { code: 'CONNECTION_CLOSED' });
        assert.equal((await first.admission.owner.resource()).ownership, 'borrowed');
    } finally { await oracle.end(); }
});
test('dirty active borrowed state stays isolated until the explicit owner closes it', async t => {
    const f = await fixture(t); await (await f.admission.owner.resource()).query('START TRANSACTION');
    await assert.rejects(f.admission.owner.close()); assert.equal(f.admission.owner.state, 'Quarantined');
    assert.equal(f.ended, 0); await assert.rejects(f.query('SELECT 1'), { code: 'CONNECTION_IN_USE' });
    await f.admission.owner.closeIsolatedNative(); assert.equal(f.admission.owner.state, 'Closed'); assert.equal(f.ended, 1);
});
test('concurrent isolated-close requests share one actual native close', async t => {
    const f = await fixture(t); await (await f.admission.owner.resource()).query('START TRANSACTION');
    await assert.rejects(f.admission.owner.close());
    const first=f.admission.owner.closeIsolatedNative(),second=f.admission.owner.closeIsolatedNative();
    assert.strictEqual(first,second); await Promise.all([first,second]);
    assert.equal(f.admission.owner.state, 'Closed'); assert.equal(f.ended, 1);
});
test('an isolated-close failure remains retryable without ending the host twice', async t => {
    const f = await fixture(t); await (await f.admission.owner.resource()).query('START TRANSACTION');
    await assert.rejects(f.admission.owner.close());
    const native = f.raw.connection, original = native.end, sentinel = new Error('injected end acknowledgement failure'); let calls = 0;
    native.end = function(callback) { calls++; if (calls === 1) { callback(sentinel); return; } return original.call(this, callback); };
    await assert.rejects(f.admission.owner.closeIsolatedNative(), error => error === sentinel);
    assert.equal(f.ended, 0); await f.admission.owner.closeIsolatedNative();
    assert.equal(calls, 2); assert.equal(f.admission.owner.state, 'Closed'); assert.equal(f.ended, 1);
});
