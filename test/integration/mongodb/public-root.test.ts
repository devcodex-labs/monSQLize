import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { MongoClient } from 'mongodb';
import { createMemoryServerBootstrap } from '../../bootstrap/memory-server';

const { runPublicBusiness } = require('../../contracts/public-business.cjs');
const fixture = createMemoryServerBootstrap({ useEnvironmentUri: false });
let uri: string;

before(async () => {
    const context = await fixture.setup();
    assert.equal(context.external, false);
    uri = context.uri;
});
after(async () => { await fixture.teardown(); });

for (const format of ['cjs', 'esm'] as const) {
    test(format + ' default MongoDB entry: public.document-roundtrip', async t => {
        const Constructor = format === 'cjs' ? require('../../../dist/cjs/index.cjs')
            : (await import(pathToFileURL(resolve(__dirname, '../../../dist/esm/index.mjs')).href)).default;
        const databaseName = 'b02_business_' + randomUUID().replaceAll('-', '');
        const oracle = new MongoClient(uri);
        const db = oracle.db(databaseName);
        let connected = false;
        t.after(async () => {
            try { if (connected) await db.dropDatabase(); } finally { await oracle.close(); }
        });
        await oracle.connect();
        connected = true;
        const result = await runPublicBusiness({ Constructor, caseId: 'public.document-roundtrip',
            config: { type: 'mongodb', databaseName, config: { uri } } });
        assert.equal(result.namespace.db, databaseName);
        assert.deepEqual(await db.collection('w10_public_items').find({}).toArray(), [result.document]);
    });
}
