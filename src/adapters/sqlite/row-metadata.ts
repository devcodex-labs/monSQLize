import { createError } from '../../core/errors';
import { validateRowPresence, type RowPresence } from '../../core/runtime/row-presence';
import type { SqlExecutionContext, SqlUnitOfWork } from '../../core/runtime/sql-port';
import type { SQLiteRead } from './mapping';
import { decodeSQLiteDescriptor, type SQLiteDescriptorRecord } from './row-descriptor';

const definitions = Object.freeze({
    __msq_descriptors: 'CREATE TABLE __msq_descriptors(hash TEXT PRIMARY KEY NOT NULL,formatVersion INTEGER NOT NULL,payload TEXT NOT NULL)',
    __msq_object_descriptors: 'CREATE TABLE __msq_object_descriptors(objectUUID TEXT NOT NULL,descriptorHash TEXT NOT NULL,PRIMARY KEY(objectUUID,descriptorHash),FOREIGN KEY(descriptorHash) REFERENCES __msq_descriptors(hash))',
    __msq_presence: 'CREATE TABLE __msq_presence(objectUUID TEXT NOT NULL,identity TEXT NOT NULL,descriptorHash TEXT NOT NULL,formatVersion INTEGER NOT NULL,missingBits TEXT NOT NULL,undefinedBits TEXT NOT NULL,insertSeq INTEGER NOT NULL,allocatedLogicalBytes INTEGER NOT NULL,PRIMARY KEY(objectUUID,identity),FOREIGN KEY(objectUUID,descriptorHash) REFERENCES __msq_object_descriptors(objectUUID,descriptorHash))',
    __msq_sequences: 'CREATE TABLE __msq_sequences(singleton INTEGER PRIMARY KEY CHECK(singleton=1),insertSeq INTEGER NOT NULL)',
});

export interface SQLitePresenceRecord {
    readonly descriptor: SQLiteDescriptorRecord;
    readonly presence: RowPresence;
    readonly insertSeq: bigint;
    readonly allocatedLogicalBytes: bigint;
}

function stale(): never { throw createError('MAPPING_STALE', 'SQLite row metadata is malformed or incomplete'); }

function version(value: unknown): number {
    if (typeof value !== 'bigint' || value < 1n || value > BigInt(Number.MAX_SAFE_INTEGER)) stale();
    return Number(value);
}

function identifier(value: unknown): string {
    if (typeof value !== 'string' || !value || value.includes('\0')) stale();
    return value;
}

async function inspectSchema(read: SQLiteRead): Promise<boolean> {
    let count = 0;
    for (const [name, definition] of Object.entries(definitions)) {
        const rows = (await read('SELECT type,sql FROM main.sqlite_schema WHERE name=? COLLATE NOCASE LIMIT 2', [name])).rows;
        if (!rows.length) continue;
        if (rows.length !== 1 || rows[0][0] !== 'table' || rows[0][1] !== definition) stale();
        count++;
    }
    if (count !== 0 && count !== Object.keys(definitions).length) stale();
    return count > 0;
}

async function readDescriptor(read: SQLiteRead, objectUUID: string, hash: unknown): Promise<SQLiteDescriptorRecord> {
    identifier(objectUUID);
    const rows = (await read('SELECT d.formatVersion,d.payload FROM main.__msq_descriptors d JOIN main.__msq_object_descriptors o ON o.descriptorHash=d.hash WHERE o.objectUUID=? AND d.hash=? LIMIT 2', [objectUUID, hash])).rows;
    if (rows.length !== 1) stale();
    const formatVersion = version(rows[0][0]);
    if (formatVersion !== 1) throw createError('CODEC_VERSION_UNSUPPORTED', 'SQLite descriptor metadata version is unsupported');
    return decodeSQLiteDescriptor(rows[0][1], hash);
}

function decodePresence(row: readonly unknown[], descriptor: SQLiteDescriptorRecord): SQLitePresenceRecord {
    const presence = validateRowPresence(version(row[0]), row[1], row[2], descriptor.descriptor.columns.length);
    if (typeof row[3] !== 'bigint' || row[3] < 1n || typeof row[4] !== 'bigint' || row[4] < 0n) stale();
    descriptor.descriptor.columns.forEach((column, index) => {
        if ((!column.nullable || column.generated || descriptor.descriptor.rowid === index)
            && (presence.missing[index] !== '0' || presence.undefined[index] !== '0')) stale();
    });
    return Object.freeze({ descriptor, presence, insertSeq: row[3], allocatedLogicalBytes: row[4] });
}

/** Validate persisted structures before startup changes a persistent journal setting. */
export async function verifySQLiteRowMetadata(read: SQLiteRead): Promise<boolean> {
    if (!await inspectSchema(read)) return false;
    const sequence = (await read('SELECT singleton,insertSeq FROM main.__msq_sequences LIMIT 2')).rows;
    if (sequence.length !== 1 || sequence[0][0] !== 1n || typeof sequence[0][1] !== 'bigint' || sequence[0][1] < 0n) stale();
    let cursor: bigint | undefined;
    while (true) {
        const page: readonly (readonly unknown[])[] = (await read(`SELECT rowid,hash,formatVersion,payload FROM main.__msq_descriptors${cursor === undefined ? '' : ' WHERE rowid>?'} ORDER BY rowid LIMIT 64`, cursor === undefined ? [] : [cursor])).rows;
        for (const row of page) {
            if (typeof row[0] !== 'bigint') stale();
            const formatVersion = version(row[2]);
            if (formatVersion !== 1) throw createError('CODEC_VERSION_UNSUPPORTED', 'SQLite descriptor metadata version is unsupported');
            decodeSQLiteDescriptor(row[3], row[1]);
            cursor = row[0];
        }
        if (page.length < 64) break;
    }
    const dangling = await read('SELECT 1 FROM main.__msq_object_descriptors o LEFT JOIN main.__msq_descriptors d ON d.hash=o.descriptorHash WHERE d.hash IS NULL OR typeof(o.objectUUID)<>\'text\' OR length(o.objectUUID)=0 OR instr(o.objectUUID,char(0))>0 LIMIT 1');
    if (dangling.rows.length) stale();
    cursor = undefined;
    while (true) {
        const page: readonly (readonly unknown[])[] = (await read(`SELECT rowid,objectUUID,identity,descriptorHash,formatVersion,missingBits,undefinedBits,insertSeq,allocatedLogicalBytes FROM main.__msq_presence${cursor === undefined ? '' : ' WHERE rowid>?'} ORDER BY rowid LIMIT 64`, cursor === undefined ? [] : [cursor])).rows;
        for (const row of page) {
            if (typeof row[0] !== 'bigint') stale();
            const objectUUID = identifier(row[1]);
            identifier(row[2]);
            const descriptor = await readDescriptor(read, objectUUID, row[3]);
            decodePresence(row.slice(4), descriptor);
            cursor = row[0];
        }
        if (page.length < 64) return true;
    }
}

function physicalLayout(record: SQLiteDescriptorRecord): string {
    const descriptor = record.descriptor;
    return JSON.stringify([descriptor.physicalName, descriptor.columns, descriptor.kind, descriptor.keys.map(key => [key.ordinal, key.type])]);
}

/** All writes use the caller's actual active unit, so business and metadata share rollback. */
export class SQLiteRowMetadata {
    readonly #unit: SqlUnitOfWork;
    readonly #context: SqlExecutionContext;
    readonly #read: SQLiteRead;
    #available = false;

    constructor(unit: SqlUnitOfWork, context: SqlExecutionContext) {
        this.#unit = unit;
        this.#context = context;
        this.#read = (text, bindings = []) => unit.execute(context, { text, bindings });
    }

    async prepare(create: boolean): Promise<boolean> {
        this.assertActive();
        this.#available = await inspectSchema(this.#read);
        if (this.#available || !create) return this.#available;
        if (this.#context.readOnly) throw createError('SQLITE_READONLY', 'SQLite row metadata is read-only');
        for (const definition of Object.values(definitions)) await this.#read(definition.replace('CREATE TABLE ', 'CREATE TABLE main.'));
        await this.#read('INSERT INTO main.__msq_sequences VALUES(1,0)');
        this.#available = true;
        return true;
    }

    async putDescriptor(objectUUID: string, record: SQLiteDescriptorRecord): Promise<void> {
        this.assertWritable();
        identifier(objectUUID);
        decodeSQLiteDescriptor(record.payload, record.hash);
        await this.#read('INSERT INTO main.__msq_descriptors(hash,formatVersion,payload) VALUES(?,1,?) ON CONFLICT(hash) DO NOTHING', [record.hash, record.payload]);
        // Verify an existing content-addressed row instead of trusting an ignored conflict.
        const existing = (await this.#read('SELECT formatVersion,payload FROM main.__msq_descriptors WHERE hash=?', [record.hash])).rows[0];
        if (!existing || version(existing[0]) !== 1 || existing[1] !== record.payload) stale();
        await this.#read('INSERT INTO main.__msq_object_descriptors VALUES(?,?) ON CONFLICT DO NOTHING', [objectUUID, record.hash]);
    }

    async descriptor(objectUUID: string, hash: string): Promise<SQLiteDescriptorRecord> {
        this.assertActive();
        if (!this.#available) stale();
        return readDescriptor(this.#read, objectUUID, hash);
    }

    async presence(objectUUID: string, identity: string, expected: SQLiteDescriptorRecord): Promise<SQLitePresenceRecord | undefined> {
        this.assertActive();
        identifier(objectUUID); identifier(identity);
        if (!this.#available) return undefined;
        const row = (await this.#read('SELECT descriptorHash,formatVersion,missingBits,undefinedBits,insertSeq,allocatedLogicalBytes FROM main.__msq_presence WHERE objectUUID=? AND identity=?', [objectUUID, identity])).rows[0];
        if (!row) return undefined; // This format explicitly represents unregistered legacy/native rows as all-present.
        const stored = await readDescriptor(this.#read, objectUUID, row[0]);
        if (physicalLayout(stored) !== physicalLayout(expected)) stale();
        return decodePresence(row.slice(1), stored);
    }

    async putPresence(objectUUID: string, identity: string, descriptor: SQLiteDescriptorRecord, presence: RowPresence,
        allocation: { readonly insertSeq: bigint; readonly allocatedLogicalBytes: bigint }): Promise<void> {
        this.assertWritable();
        identifier(identity);
        const actual = await this.descriptor(objectUUID, descriptor.hash);
        const checked = validateRowPresence(presence.version, presence.missing, presence.undefined, actual.descriptor.columns.length);
        decodePresence([BigInt(checked.version), checked.missing, checked.undefined, allocation.insertSeq, allocation.allocatedLogicalBytes], actual);
        await this.#read('INSERT INTO main.__msq_presence VALUES(?,?,?,1,?,?,?,?) ON CONFLICT(objectUUID,identity) DO UPDATE SET descriptorHash=excluded.descriptorHash,formatVersion=excluded.formatVersion,missingBits=excluded.missingBits,undefinedBits=excluded.undefinedBits,insertSeq=excluded.insertSeq,allocatedLogicalBytes=excluded.allocatedLogicalBytes',
            [objectUUID, identity, descriptor.hash, presence.missing, presence.undefined, allocation.insertSeq, allocation.allocatedLogicalBytes]);
    }

    async allocateInsertSequence(): Promise<bigint> {
        this.assertWritable();
        const current = (await this.#read('SELECT singleton,insertSeq FROM main.__msq_sequences LIMIT 2')).rows;
        if (current.length !== 1 || current[0][0] !== 1n || typeof current[0][1] !== 'bigint' || current[0][1] < 0n) stale();
        if (current[0][1] === 9223372036854775807n) throw createError('RESOURCE_LIMIT', 'SQLite insert sequence is exhausted');
        const seq = (await this.#read('UPDATE main.__msq_sequences SET insertSeq=insertSeq+1 WHERE singleton=1 RETURNING insertSeq')).rows[0]?.[0];
        if (typeof seq !== 'bigint' || seq < 1n) stale();
        return seq;
    }

    private assertActive(): void {
        if (this.#unit.transactionState !== 'active') throw createError('INVALID_OPERATION', 'SQLite row metadata requires an active unit');
    }

    private assertWritable(): void {
        this.assertActive();
        if (this.#context.readOnly) throw createError('SQLITE_READONLY', 'SQLite row metadata is read-only');
        if (!this.#available) throw createError('INVALID_OPERATION', 'SQLite row metadata has not been prepared');
    }
}
