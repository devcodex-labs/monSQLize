import { createError } from '../../core/errors';
import type { SQLiteRead } from './mapping';
import { claimLogicalAliases, logicalAliasKey, validateLogicalAlias, type LogicalAlias } from '../../core/runtime/logical-alias';

export const sqliteDirectoryDefinition = 'CREATE TABLE __msq_catalog(objectUUID TEXT PRIMARY KEY NOT NULL,logicalAliases TEXT NOT NULL,physicalName TEXT NOT NULL UNIQUE,mode TEXT NOT NULL,mappingFingerprint TEXT NOT NULL,schemaFingerprint TEXT NOT NULL,captureFingerprint TEXT)';

export type SQLiteLogicalAlias = LogicalAlias;

interface SQLiteRegistration {
    readonly objectUUID: string;
    readonly physicalName: string;
    readonly mode: 'document' | 'table';
    readonly mappingFingerprint: string;
    readonly schemaFingerprint: string;
    readonly captureFingerprint: string | null;
    readonly aliases: SQLiteLogicalAlias[];
}

const registrationColumns = 'objectUUID,physicalName,mode,mappingFingerprint,schemaFingerprint,captureFingerprint,logicalAliases';

export async function inspectSQLiteDirectory(read: SQLiteRead): Promise<boolean> {
    const matches = (await read("SELECT type,sql FROM main.sqlite_schema WHERE name='__msq_catalog' COLLATE NOCASE LIMIT 2")).rows;
    if (matches.length > 1) throw createError('MAPPING_STALE', 'SQLite object directory is ambiguous');
    const directory = matches[0];
    if (directory && (directory[0] !== 'table' || directory[1] !== sqliteDirectoryDefinition)) {
        throw createError('MAPPING_STALE', 'SQLite object directory is invalid');
    }
    return directory !== undefined;
}

function decodeRegistration(record: readonly unknown[]): SQLiteRegistration {
    if (typeof record[0] !== 'string' || !record[0] || record[0].includes('\0')
        || typeof record[1] !== 'string' || !record[1] || record[1].includes('\0') || record[1].toLowerCase().startsWith('__msq_')
        || (record[2] !== 'document' && record[2] !== 'table')
        || typeof record[3] !== 'string' || !/^[a-f0-9]{64}$/.test(record[3])
        || typeof record[4] !== 'string' || !/^[a-f0-9]{64}$/.test(record[4])
        || (record[5] !== null && (typeof record[5] !== 'string' || !/^[a-f0-9]{64}$/.test(record[5])))
        || typeof record[6] !== 'string') {
        throw createError('MAPPING_STALE', 'SQLite object directory record is malformed');
    }
    let aliases: SQLiteLogicalAlias[];
    try { aliases = JSON.parse(record[6]); }
    catch { throw createError('MAPPING_STALE', 'SQLite object aliases are malformed'); }
    if (!Array.isArray(aliases)) {
        throw createError('MAPPING_STALE', 'SQLite object aliases are malformed');
    }
    for (const alias of aliases) validateLogicalAlias(alias);
    claimLogicalAliases(aliases, new Set());
    return { objectUUID: record[0], physicalName: record[1], mode: record[2] as 'document' | 'table',
        mappingFingerprint: record[3], schemaFingerprint: record[4], captureFingerprint: record[5] as string | null, aliases };
}

export async function inspectSQLiteRegistration(read: SQLiteRead, table: string, prospectiveAlias?: LogicalAlias): Promise<SQLiteRegistration | undefined> {
    if (prospectiveAlias) validateLogicalAlias(prospectiveAlias);
    if (!await inspectSQLiteDirectory(read)) return undefined;
    // Raw writers can alter aliases without a schema-cookie change. Recheck the
    // persistent ownership relation inside the same operation's physical unit.
    const ownership = await verifySQLiteDirectoryRecords(read);
    if (prospectiveAlias) {
        const owner = ownership.get(logicalAliasKey(prospectiveAlias));
        // SQLite folds ASCII letters in identifiers, without Unicode case folding.
        const identifier = (value: string) => value.replace(/[A-Z]/g, letter => letter.toLowerCase());
        if (owner !== undefined && identifier(owner) !== identifier(table)) throw createError('MAPPING_INVALID', 'Logical scope already belongs to another SQLite physical object');
    }
    const records = (await read(`SELECT ${registrationColumns} FROM main.__msq_catalog WHERE physicalName=? COLLATE NOCASE LIMIT 2`, [table])).rows;
    if (records.length > 1) throw createError('MAPPING_STALE', 'SQLite object directory contains ambiguous physical aliases');
    return records[0] ? decodeRegistration(records[0]) : undefined;
}

/** Prove persistent format before changing any connection-owned persistent PRAGMA. */
export async function verifySQLiteDirectoryRecords(read: SQLiteRead): Promise<ReadonlyMap<string, string>> {
    const ownership = new Map<string, string>();
    if (!await inspectSQLiteDirectory(read)) return ownership;
    const duplicates = await read('SELECT 1 FROM main.__msq_catalog GROUP BY physicalName COLLATE NOCASE HAVING count(*)>1 LIMIT 1');
    if (duplicates.rows.length) throw createError('MAPPING_STALE', 'SQLite object directory contains ambiguous physical aliases');
    let cursor: bigint | undefined;
    const aliases = new Set<string>();
    while (true) {
        const page = await read(`SELECT rowid,${registrationColumns} FROM main.__msq_catalog${cursor === undefined ? '' : ' WHERE rowid>?'} ORDER BY rowid LIMIT 64`, cursor === undefined ? [] : [cursor]);
        for (const row of page.rows) {
            if (typeof row[0] !== 'bigint') throw createError('MAPPING_STALE', 'SQLite object directory identity is malformed');
            const registration = decodeRegistration(row.slice(1));
            claimLogicalAliases(registration.aliases, aliases);
            for (const alias of registration.aliases) ownership.set(logicalAliasKey(alias), registration.physicalName);
            cursor = row[0];
        }
        if (page.rows.length < 64) return ownership;
    }
}
