import assert from 'node:assert/strict';
import {test} from 'node:test';
import {randomUUID} from 'node:crypto';
import {decodeMySQLCatalogManifest as decode, encodeMySQLCatalogManifest as encode} from '../../../src/adapters/mysql/catalog-manifest';

const scope = {serverUUID: randomUUID(), database: 'app'};
const limits = {maxBytes: 65536, maxRows: 100};
const fixture = () => ({format: 1, generation: randomUUID(), ...scope, objects: [{generation: randomUUID(), physicalName: 'items', codecVersion: 1,
    aliases: [{context: 'mapping-a', database: 'logical-a', collection: 'items'}]}]});
const bytes = (value: unknown) => Buffer.from(JSON.stringify(value), 'utf8');

test('a complete fixed-row catalog round-trips detached aliases without inventing strong identity', () => {
    const original = fixture(); original.objects[0]!.aliases.push({context: 'mapping-b', database: 'logical-b', collection: '\u9879\u76ee`\u6570\u636e'});
    const manifest = decode(bytes(original), scope, limits); assert.deepEqual(JSON.parse(Buffer.from(encode(manifest, limits)).toString()), original);
    assert.ok(Object.isFrozen(manifest)); assert.ok(Object.isFrozen(manifest.objects[0]!.aliases[1]));
    assert.equal('tableId' in manifest.objects[0]!, false); assert.equal('nextRow' in manifest.objects[0]!, false);
    assert.throws(() => encode({...manifest}, limits), {code: 'INVALID_OPERATION'});
});

test('duplicate logical ownership is rejected within one object and across different objects', () => {
    for (const across of [false, true]) {
        const source = fixture();
        if (across) source.objects.push({...source.objects[0]!, generation: randomUUID(), physicalName: 'other'});
        else source.objects[0]!.aliases.push({...source.objects[0]!.aliases[0]!});
        assert.throws(() => decode(bytes(source), scope, limits), {code: 'MAPPING_STALE'});
    }
});

test('same collection text in different logical mappings remains distinct', () => {
    const source = fixture(); source.objects.push({...source.objects[0]!, generation: randomUUID(), physicalName: 'other', aliases: [{context: 'mapping-b', database: 'logical-a', collection: 'items'}]});
    assert.equal(decode(bytes(source), scope, limits).objects.length, 2);
});

test('foreign database or server UUID and malformed source generation are refused', () => {
    const source = fixture();
    for (const changed of [{...source, database: 'other'}, {...source, serverUUID: randomUUID()}, {...source, generation: 'not-a-generation'}]) {
        assert.throws(() => decode(bytes(changed), scope, limits), {code: 'MAPPING_STALE'});
    }
});

test('ambiguous physical objects, generations, extra fields and incompatible versions are refused', () => {
    for (const change of [(source: any) => { source.objects.push({...source.objects[0], generation: randomUUID()}); },
        (source: any) => { source.objects.push({...source.objects[0], physicalName: 'other'}); },
        (source: any) => { source.objects[0].tableId = '123'; }, (source: any) => { source.format = 2; },
        (source: any) => { source.objects[0].codecVersion = 2; }]) {
        const source = fixture(); change(source); assert.throws(() => decode(bytes(source), scope, limits), {code: 'MAPPING_STALE'});
    }
});

test('malformed binary UTF-8 and JSON are rejected before any fallback interpretation', () => {
    for (const value of [Buffer.from([0xc0, 0x80]), Buffer.from('{'), '{}', null]) assert.throws(() => decode(value, scope, limits), {code: 'MAPPING_STALE'});
});

test('manifest rows count aliases cumulatively and byte limits apply before parsing', () => {
    const input = bytes(fixture()); assert.throws(() => decode(input, scope, {...limits, maxBytes: input.length - 1}), {code: 'RESOURCE_LIMIT'});
    assert.throws(() => decode(input, scope, {...limits, maxRows: 2}), {code: 'RESOURCE_LIMIT'});
    assert.equal(decode(input, scope, {...limits, maxBytes: input.length, maxRows: 3}).objects.length, 1);
    assert.throws(() => encode(decode(input, scope, limits), {...limits, maxRows: 2}), {code: 'RESOURCE_LIMIT'});
});

test('smaller encode allowances reject before serialization and exact escaped UTF-8 size remains reversible', () => {
    const source = fixture(); source.objects[0]!.aliases[0]!.context = 'ctx\n"\u0001\\𠮷\ud800X\udfff';
    const manifest = decode(bytes(source), scope, limits), expected = bytes(source), stringify = JSON.stringify; let calls = 0;
    JSON.stringify = ((value: unknown, ...args: unknown[]) => {
        if (value === manifest) calls++;
        return (stringify as (...values: unknown[]) => string)(value, ...args);
    }) as typeof JSON.stringify;
    try {
        assert.throws(() => encode(manifest, {...limits, maxBytes: expected.length - 1}), {code: 'RESOURCE_LIMIT'});
        assert.equal(calls, 0);
        assert.deepEqual(encode(manifest, {...limits, maxBytes: expected.length}), expected); assert.equal(calls, 1);
    } finally { JSON.stringify = stringify; }
});

test('JSON value roundtrip does not pretend that normalized bytes are the original wire representation', () => {
    const source = fixture(), input = Buffer.from(' \n' + JSON.stringify({objects: source.objects, database: source.database, serverUUID: source.serverUUID, generation: source.generation, format: 1}) + '\n');
    const manifest = decode(input, scope, limits), encoded = encode(manifest, limits);
    assert.deepEqual(JSON.parse(Buffer.from(encoded).toString()), source); assert.notDeepEqual(encoded, input);
});
