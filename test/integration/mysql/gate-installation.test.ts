import assert from 'node:assert/strict';
import {test} from 'node:test';
import {dirname, join} from 'node:path';
import {pathToFileURL} from 'node:url';
import mysql from 'mysql2';

type API = typeof import('../../../src/adapters/mysql/owner');
const mechanism = process.env.MONSQLIZE_TEST_MYSQL_MECHANISM;
const config = process.env.MONSQLIZE_TEST_MYSQL_CONFIG;
assert.ok(mechanism, 'Fresh paired mechanism assets are required'); assert.ok(config, 'A dedicated real MySQL fixture is required');
const input = JSON.parse(config);
async function load(file: string): Promise<API> { return new Function('url', 'return import(url)')(pathToFileURL(file).href); }

test('a partial first installation restores the real native prototype and admits a later clean attempt', async () => {
    const api = await load(mechanism), prototype = Object.getPrototypeOf((mysql as any).Connection.prototype);
    const before = Object.getOwnPropertyDescriptors(prototype), packet = before.handlePacket!;
    assert.equal(packet.writable, true);
    Object.defineProperty(prototype, 'handlePacket', {...packet, writable: false});
    const rejected = api.MySQLResourceOwner.owned(input.endpoint);
    try {
        await assert.rejects(rejected.ready(), {code: 'MYSQL_DRIVER_UNAVAILABLE'});
        const expected = {...before, handlePacket: {...packet, writable: false}};
        assert.deepEqual(Object.getOwnPropertyDescriptors(prototype), expected);
    } finally {
        try { await rejected.close('quarantine'); }
        finally { Object.defineProperty(prototype, 'handlePacket', packet); }
    }
    const other = await load(join(dirname(mechanism), mechanism.endsWith('.mjs') ? 'mechanism.cjs' : 'mechanism.mjs'));
    for (const selected of [api, other, api]) {
        const owner = selected.MySQLResourceOwner.owned(input.endpoint);
        try { await owner.ready(); assert.equal((await owner.resource()).identity.serverUUID, input.serverUUID); }
        finally { await owner.close(); }
    }
});
