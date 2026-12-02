import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { after, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { MongoClient } from 'mongodb';
import { createMemoryServerBootstrap } from '../../bootstrap/memory-server';
import { createReplSetBootstrap } from '../../bootstrap/replset-server';

const { runPublicBusiness } = require('../../contracts/public-business.cjs');
const standalone = createMemoryServerBootstrap({ useEnvironmentUri: false });
const replSet = createReplSetBootstrap({ useEnvironmentUri: false });
after(async () => {
    const results = await Promise.allSettled([standalone.teardown(), replSet.teardown()]);
    const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (failures.length) throw new AggregateError(failures.map(result => result.reason), 'MongoDB public fixture cleanup failed');
});

for (const format of ['cjs', 'esm'] as const) {
    for (const caseId of ['public.document-roundtrip', 'public.transaction-abort', 'public.transaction-commit', 'public.with-transaction']) {
        test(format + ' default MongoDB entry: ' + caseId, async t => {
            const fixture = caseId === 'public.document-roundtrip' ? standalone : replSet;
            const { external, uri } = await fixture.setup();
            assert.equal(external, false);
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
            const result = await runPublicBusiness({ Constructor, caseId,
                config: { type: 'mongodb', databaseName, config: { uri } } });
            assert.equal(result.namespace.db, databaseName);
            const expected = caseId === 'public.transaction-abort' ? [] : [result.document];
            assert.deepEqual(await db.collection('w10_public_items').find({}).toArray(), expected);
        });
    }
}
