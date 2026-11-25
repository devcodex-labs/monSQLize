import assert from 'node:assert/strict';
import {before, test, type TestContext} from 'node:test';
import {pathToFileURL} from 'node:url';
import tls from 'node:tls';
import mysql from 'mysql2/promise';
import mysqlDriver from 'mysql2';
import {createHash, randomUUID} from 'node:crypto';
import net from 'node:net';

type API = typeof import('../../../src/adapters/mysql/owner') & typeof import('../../../src/adapters/mysql/gate-lazy');
type Owner = ReturnType<API['MySQLResourceOwner']['owned']>;
const configured = process.env.MONSQLIZE_TEST_MYSQL_CONFIG, mechanism = process.env.MONSQLIZE_TEST_MYSQL_MECHANISM;
assert.ok(configured, 'A dedicated real MySQL fixture is required'); assert.ok(mechanism, 'A fresh TLS mechanism is required');
const input = JSON.parse(configured); assert.equal(typeof input.tlsCA, 'string', 'The dedicated server CA must be bound');
assert.equal(createHash('sha256').update(input.tlsCA).digest('hex'), input.tlsCAsha256);
// The fixture uses an auto-generated server certificate without a DNS identity.
// Its actual CA remains verified; this does not alter public TLS defaults.
const endpoint = {...input.endpoint, ssl: {ca: input.tlsCA, rejectUnauthorized: true, verifyIdentity: false}};
let api: API;
before(async () => {
    api = await new Function('url', 'return import(url)')(pathToFileURL(mechanism).href);
    const factory = tls as unknown as {connect(...args: any[]): any}, connect = factory.connect; let socket: any, warm: Owner | undefined;
    factory.connect = function (...args: any[]) { socket = connect.apply(this, args); return socket; };
    try {
        warm = api.MySQLResourceOwner.owned(endpoint); await warm.ready(); assert.equal(socket.authorized, true);
        assert.equal(socket.getPeerCertificate().fingerprint256, input.tlsServerFingerprint);
        assert.equal((await warm.resource()).identity.serverUUID, input.serverUUID);
    } finally { factory.connect = connect; if (warm) await warm.close(); }
});
function assertPeer(socket: any): void {
    assert.equal(socket.authorized, true);
    const peer = socket.getPeerCertificate();
    if (peer.fingerprint256 === undefined) assert.equal(socket.isSessionReused(), true, 'Only a resumed, authorized session can omit the peer certificate');
    else assert.equal(peer.fingerprint256, input.tlsServerFingerprint);
}
async function reached(pending: Promise<void>): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try { await Promise.race([pending, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(Error('The actual TLS opening stage was not observed')), 2000); })]); }
    finally { if (timer) clearTimeout(timer); }
}
async function cleanup(actions: Array<() => Promise<unknown> | void>): Promise<void> {
    const errors: unknown[] = [];
    for (const action of actions) try { await action(); } catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'MySQL TLS fixture cleanup failed');
}
function owned(t: TestContext, stage: 'none' | 'greeting' | 'query', deadline?: number, connection = endpoint) {
    const driver = mysqlDriver as unknown as {createConnection(...args: any[]): any}, create = driver.createConnection;
    const tlsFactory = tls as unknown as {connect(...args: any[]): any}, connect = tlsFactory.connect;
    let raw: any, initial: any, secure: any, write: any, held = false, observed!: () => void;
    let owner: Owner | undefined;
    const started = new Promise<void>(resolve => { observed = resolve; });
    let restored = false;
    const restoreFactory = () => { if (!restored) { restored = true; tlsFactory.connect = connect; } };
    t.after(() => cleanup([restoreFactory, () => { driver.createConnection = create; }, () => { if (secure && write) secure.write = write; },
        async () => { if (owner) await owner.close('quarantine'); }, async () => { if (owner?.state === 'Quarantined') await owner.close('quarantine'); }]));
    tlsFactory.connect = function (...args: any[]) {
        const socket = connect.apply(this, args); secure = socket; write = socket.write;
        socket.write = function (chunk: Buffer, ...rest: any[]) {
            if (stage === 'query' && !held && Buffer.isBuffer(chunk) && chunk[4] === 3) {
                const sql = chunk.subarray(chunk[5] === 0 && chunk[6] === 1 ? 7 : 5).toString();
                if (sql === 'DO 0') { held = true; observed(); return true; }
            }
            return write.call(this, chunk, ...rest);
        };
        return socket;
    };
    driver.createConnection = function (...args: any[]) {
        raw = create.apply(this, args); initial = raw.stream;
        if (stage === 'greeting') { initial.pause(); observed(); }
        return raw;
    };
    try { owner = api.MySQLResourceOwner.owned(connection, {operationId: randomUUID(), ...(deadline === undefined ? {} : {deadlineMs: Date.now() + deadline})}); }
    finally { driver.createConnection = create; }
    void owner.ready().catch(() => {});
    return {owner, started, restoreFactory, get raw() { return raw; }, get initial() { return initial; }, get secure() { return secure; }};
}

test('owned TLS opening before the server greeting closes the original TCP socket on its one deadline', async t => {
    const f = owned(t, 'greeting', 500); await reached(f.started);
    await assert.rejects(f.owner.ready(), {code: 'QUERY_TIMEOUT'}); f.restoreFactory(); await f.owner.close();
    assert.equal(f.secure, undefined); assert.equal(f.initial.destroyed, true); assert.equal(f.owner.state, 'Closed');
});

test('owned TLS opening after upgrade closes the actual encrypted socket on deadline', async t => {
    const f = owned(t, 'query', 1000); await reached(f.started); f.restoreFactory();
    assert.notEqual(f.secure, f.initial); assert.equal(f.raw.stream, f.secure); assert.equal(f.secure.encrypted, true); assert.equal(f.secure.authorized, true);
    assertPeer(f.secure);
    await assert.rejects(f.owner.ready(), {code: 'QUERY_TIMEOUT'}); await f.owner.close();
    assert.equal(f.secure.destroyed, true); assert.equal(f.owner.state, 'Closed');
});

test('owned TLS opening retains a failed encrypted-socket close and retries that same socket', async t => {
    const f = owned(t, 'query', 1000); await reached(f.started); f.restoreFactory();
    const stream = f.secure, destroy = stream.destroy, sentinel = new Error('TLS opening close failed'); let attempts = 0;
    stream.destroy = function (...args: any[]) { if (++attempts === 1) throw sentinel; return destroy.apply(this, args); };
    try {
        let delivered: any; await assert.rejects(f.owner.ready(), (error: any) => { delivered = error; return error.code === 'QUERY_TIMEOUT'; });
        await new Promise<void>(resolve => setImmediate(resolve));
        const receipts = (error: any): any[] => Object.getOwnPropertyDescriptor(error, 'status')?.get ? [error] : error instanceof AggregateError ? error.errors.flatMap(receipts) : [];
        assert.ok(receipts(delivered).some(receipt => receipt.status === 'failed' && receipt.cause === sentinel));
        await f.owner.close(); assert.equal(f.raw.stream, stream); assert.equal(stream.destroyed, true); assert.ok(attempts > 1);
    } finally { stream.destroy = destroy; }
});

test('owned TLS ready and clean close observe the upgraded socket', async t => {
    const f = owned(t, 'none'); await f.owner.ready(); f.restoreFactory();
    assert.notEqual(f.secure, f.initial); assert.equal(f.raw.stream, f.secure); assert.equal(f.secure.encrypted, true); assert.equal(f.secure.authorized, true);
    assertPeer(f.secure);
    await f.owner.close(); assert.equal(f.secure.destroyed, true); assert.equal(f.owner.state, 'Closed');
});

test('a valid certificate which does not trust this server rejects TLS before admission', async t => {
    assert.equal(typeof input.tlsUntrustedCertificate, 'string');
    const f = owned(t, 'none', 2000, {...endpoint, ssl: {...endpoint.ssl, ca: input.tlsUntrustedCertificate}});
    await assert.rejects(f.owner.ready(), {code: 'HANDSHAKE_SSL_ERROR'}); f.restoreFactory(); await f.owner.close();
    assert.equal(f.secure.authorized, false); assert.equal(f.secure.destroyed, true); assert.equal(f.owner.state, 'Closed');
});

test('one opening deadline closes the actual TLS socket while its encrypted handshake is withheld', async t => {
    const sockets = new Set<net.Socket>(); let received!: () => void, invalid!: (error: Error) => void, port: number | undefined;
    const traffic = new Promise<void>((resolve, reject) => { received = resolve; invalid = reject; });
    const proxy = net.createServer(client => {
        const server = net.createConnection({host: input.endpoint.host, port: input.endpoint.port});
        for (const socket of [client, server]) { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); socket.on('error', () => {}); }
        server.on('data', data => client.write(data)); server.on('end', () => client.end());
        // Forward the genuine server greeting, then withhold every client byte.
        // This includes SSLRequest and ClientHello; no TLS response is fabricated.
        let captured = Buffer.alloc(0);
        client.on('data', data => {
            if (!Buffer.isBuffer(data)) { invalid(Error('The actual TLS capture did not deliver binary bytes')); return; }
            captured = Buffer.concat([captured, data]);
            if (captured.length > 65536) { invalid(Error('TLS fixture handshake capture exceeded its finite bound')); return; }
            if (captured.length < 4) return;
            const requestEnd = captured.readUIntLE(0, 3) + 4;
            if (requestEnd !== 36) { invalid(Error('The actual client SSLRequest has an unexpected size')); return; }
            if (captured.length < requestEnd + 6) return;
            if (!(captured.readUInt32LE(4) & 0x800) || captured[requestEnd] !== 22 || captured[requestEnd + 1] !== 3 || captured[requestEnd + 5] !== 1) {
                invalid(Error('The actual SSLRequest and TLS ClientHello were not observed')); return;
            }
            const helloEnd = requestEnd + 5 + captured.readUInt16BE(requestEnd + 3);
            if (captured.length < helloEnd) return;
            console.log(JSON.stringify({event: 'tls-client-hello-withheld', pid: process.pid, port, bytes: helloEnd, sha256: createHash('sha256').update(captured.subarray(0, helloEnd)).digest('hex')}));
            received();
        }); client.on('end', () => server.end());
    });
    t.after(async () => {
        for (const socket of sockets) socket.destroy();
        if (proxy.listening) await new Promise<void>((resolve, reject) => proxy.close(error => error ? reject(error) : resolve()));
        assert.equal(proxy.address(), null);
        console.log(JSON.stringify({event: 'tls-proxy-stopped', pid: process.pid, port}));
    });
    await new Promise<void>((resolve, reject) => { proxy.once('error', reject); proxy.listen(0, '127.0.0.1', resolve); });
    port = (proxy.address() as net.AddressInfo).port;
    console.log(JSON.stringify({event: 'tls-proxy-started', pid: process.pid, port, cwd: process.cwd(), command: 'node --test source-opening-tls.test.js'}));
    const f = owned(t, 'none', 1000, {...endpoint, port});
    const rejected = assert.rejects(f.owner.ready(), {code: 'QUERY_TIMEOUT'}); await reached(traffic); f.restoreFactory();
    assert.notEqual(f.secure, f.initial); assert.equal(f.raw.stream, f.secure); assert.equal(f.secure.encrypted, true);
    assert.equal(f.secure.secureConnecting, true); assert.equal(f.secure.authorized, false);
    await rejected; await f.owner.close(); assert.equal(f.secure.destroyed, true); assert.equal(f.owner.state, 'Closed');
});

for (const requested of ['borrowed', 'owned'] as const) test('injected TLS ' + requested + ' admission transfers only at publication and closes the correct socket', async t => {
    const raw = await mysql.createConnection(endpoint); const native = (raw as any).connection, stream = native.stream;
    let owner: Owner | undefined;
    t.after(() => cleanup([async () => { if (owner) await owner.close('quarantine'); }, async () => { if (owner?.state === 'Quarantined') await owner.closeIsolatedNative(); }, async () => { if (!stream.destroyed) await raw.end(); }]));
    const [[status]] = await raw.query<any[]>('SHOW SESSION STATUS LIKE \'Ssl_cipher\''); assert.ok(status.Value); assert.equal(stream.encrypted, true); assert.equal(stream.authorized, true);
    await raw.reset();
    const admission = api.MySQLResourceOwner.nativeForSource(raw, requested); owner = admission.owner; await owner.ready();
    assert.equal(stream.destroyed, false); assert.equal((await owner.resource()).ownership, 'borrowed');
    api.commitMySQLSourceAdmissions([admission]); assert.equal((await owner.resource()).ownership, requested); await owner.close();
    assert.equal(stream.destroyed, requested === 'owned'); assert.equal(owner.state, requested === 'owned' ? 'Closed' : 'Returned');
    if (requested === 'borrowed') assert.equal((await raw.query<any[]>('SELECT 1 AS value'))[0][0].value, 1);
});

for (const requested of ['borrowed', 'owned'] as const) test('injected ' + requested + ' TLS timeout isolates without closing and explicit owner recovery closes the encrypted socket', async t => {
    const raw = await mysql.createConnection(endpoint); const stream = (raw as any).connection.stream, write = stream.write;
    let owner: Owner | undefined, held = false;
    t.after(() => cleanup([() => { stream.write = write; }, async () => { if (owner) await owner.close('quarantine'); },
        async () => { if (owner?.state === 'Quarantined') await owner.closeIsolatedNative(); }, async () => { if (!stream.destroyed) await raw.end(); }]));
    await raw.reset();
    stream.write = function (chunk: Buffer, ...rest: any[]) { if (!held && Buffer.isBuffer(chunk) && chunk[4] === 3) { held = true; return true; } return write.call(this, chunk, ...rest); };
    const admission = api.MySQLResourceOwner.nativeForSource(raw, requested, {operationId: randomUUID(), deadlineMs: Date.now() + 150}); owner = admission.owner;
    await assert.rejects(owner.ready(), {code: 'QUERY_TIMEOUT'}); assert.equal(held, true); await owner.close();
    assert.equal(stream.destroyed, false); assert.equal(owner.state, 'Quarantined'); await owner.closeIsolatedNative();
    assert.equal(stream.destroyed, true); assert.equal(owner.state, 'Closed');
});
