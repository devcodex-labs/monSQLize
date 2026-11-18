import { randomUUID, createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { createError } from '../../core/errors';
import type { SourceBinding } from '../../core/runtime/ports';
import { quoteIdentifier } from './compiler';
import { MySQLResourceOwner } from './owner';
import type { MySQLIdentity } from './gate-lazy';
import { approveWindowsLocalInstallation, windowsLocalApprovalRecord, reopenWindowsLocalApproval,
    type WindowsLocalInstallationApproval, type WindowsLocalApprovalRecord } from '../../core/platform/windows-local-peer';

export interface ApprovedInstallation { readonly profile: 'approved-local-windows' }

interface InstallationData {
    readonly database: string;
    readonly serverUUID: string;
    readonly dataDirectory: string;
    readonly anchor: string;
    readonly generation: string;
    readonly sourceTableId: string;
    readonly catalogTableId: string;
    readonly probeBody: string;
    readonly probeDefiner: string;
    readonly peerRecord: WindowsLocalApprovalRecord;
    readonly peerApproval: WindowsLocalInstallationApproval;
}

export interface CanonicalSourceReceipt { readonly kind: 'authenticated-mysql-source' }
interface CanonicalData {
    readonly owner: MySQLResourceOwner;
    readonly installation: ApprovedInstallation;
    readonly binding: SourceBinding;
    readonly identity: MySQLIdentity;
    used: boolean;
}

const installations = new WeakMap<ApprovedInstallation, InstallationData>();
const canonicalSources = new WeakMap<CanonicalSourceReceipt, CanonicalData>();
const decoder = new TextDecoder('utf-8', { fatal: true });

export function decodeText(value: unknown): string {
    if (typeof value === 'string') return value;
    if (value instanceof Uint8Array) {
        try { return decoder.decode(value); }
        catch (cause) { throw createError('VALUE_DECODE_FAILED', 'MySQL metadata has invalid UTF-8', undefined, cause as Error); }
    }
    throw createError('VALUE_DECODE_FAILED', 'MySQL metadata is not text');
}

function directoryAnchor(directory: string): string {
    const actual = statSync(realpathSync(directory), { bigint: true });
    if (!actual.isDirectory()) throw createError('CONNECTION_FAILED', 'Approved MySQL installation is not a directory');
    return actual.dev.toString() + ':' + actual.ino.toString();
}

function data(receipt: ApprovedInstallation): InstallationData {
    const value = installations.get(receipt);
    if (!value) throw createError('CONNECTION_FAILED', 'MySQL installation has no private approval receipt');
    return value;
}

function literal(value: string): string {
    return 'CONVERT(0x' + Buffer.from(value, 'utf8').toString('hex') + ' USING utf8mb4)';
}

function account(user: string): string {
    if (!user || user.includes('\0')) throw createError('MAPPING_INVALID', 'Invalid installation account');
    return "'" + user.replace(/'/g, "''") + "'@'127.0.0.1'";
}

function rows(value: unknown): readonly Record<string, unknown>[] {
    if (!Array.isArray(value) || !Array.isArray(value[0]) || value[0].some(row => !row || typeof row !== 'object')) {
        throw createError('VALUE_DECODE_FAILED', 'MySQL metadata result shape changed');
    }
    return value[0] as Record<string, unknown>[];
}

export function sourceDefinition(database: string, marker: string): string {
    return `CREATE TABLE ${quoteIdentifier(database)}.\`__msq_source\`(`
        + 'format INT NOT NULL PRIMARY KEY CHECK(format=1),'
        + 'server_uuid VARBINARY(64) NOT NULL,database_name VARBINARY(256) NOT NULL,'
        + 'installation_anchor VARBINARY(256) NOT NULL,source_generation VARBINARY(36) NOT NULL,'
        + `UNIQUE KEY ${quoteIdentifier(marker)}(source_generation)) ENGINE=InnoDB`;
}

export function catalogDefinition(database: string, marker: string): string {
    return `CREATE TABLE ${quoteIdentifier(database)}.\`__msq_catalog\`(`
        + 'object_generation VARBINARY(36) NOT NULL PRIMARY KEY,'
        + 'physical_name VARBINARY(256) NOT NULL,table_id DECIMAL(20,0) NOT NULL UNIQUE,'
        + 'aliases LONGBLOB NOT NULL,next_row BIGINT NOT NULL,codec_version INT NOT NULL,'
        + `UNIQUE KEY ${quoteIdentifier(marker)}(physical_name)) ENGINE=InnoDB`;
}

function probeBody(database: string): string {
    const db = literal(database);
    return 'RETURN CAST(JSON_OBJECT('
        + "'serverUUID',@@server_uuid,'database'," + db + ",'dataDirectory',@@datadir,'pidFile',@@pid_file,"
        + "'tableId',(SELECT CAST(MIN(i.TABLE_ID) AS CHAR) FROM information_schema.INNODB_INDEXES i WHERE BINARY i.NAME IN (SELECT BINARY s.INDEX_NAME FROM information_schema.STATISTICS s WHERE BINARY s.TABLE_SCHEMA=BINARY " + db + " AND BINARY s.TABLE_NAME=BINARY target_name AND LEFT(s.INDEX_NAME,13)='__msq_marker_') HAVING COUNT(*)=1),"
        + "'definition',(SELECT ROUTINE_DEFINITION FROM information_schema.ROUTINES WHERE BINARY ROUTINE_SCHEMA=BINARY " + db + " AND ROUTINE_NAME='__msq_probe' AND ROUTINE_TYPE='FUNCTION'),"
        + "'definer',(SELECT DEFINER FROM information_schema.ROUTINES WHERE BINARY ROUTINE_SCHEMA=BINARY " + db + " AND ROUTINE_NAME='__msq_probe' AND ROUTINE_TYPE='FUNCTION'),"
        + "'engine',(SELECT ENGINE FROM information_schema.TABLES WHERE BINARY TABLE_SCHEMA=BINARY " + db + ' AND BINARY TABLE_NAME=BINARY target_name),'
        + "'columns',(SELECT JSON_ARRAYAGG(JSON_ARRAY(ORDINAL_POSITION,COLUMN_NAME,COLUMN_TYPE,IS_NULLABLE,COLUMN_DEFAULT,EXTRA)) FROM information_schema.COLUMNS WHERE BINARY TABLE_SCHEMA=BINARY " + db + ' AND BINARY TABLE_NAME=BINARY target_name),'
        + "'triggers',(SELECT COUNT(*) FROM information_schema.TRIGGERS WHERE BINARY TRIGGER_SCHEMA=BINARY " + db + ' AND BINARY EVENT_OBJECT_TABLE=BINARY target_name),'
        + "'foreignKeys',(SELECT COUNT(*) FROM information_schema.TABLE_CONSTRAINTS WHERE BINARY TABLE_SCHEMA=BINARY " + db + " AND BINARY TABLE_NAME=BINARY target_name AND CONSTRAINT_TYPE='FOREIGN KEY')"
        + ') AS BINARY)';
}

export async function nativeProbe(owner: MySQLResourceOwner, database: string, target: string): Promise<Record<string, unknown>> {
    const lease = await owner.resource();
    const result = rows(await lease.query(`SELECT ${quoteIdentifier(database)}.\`__msq_probe\`(?) AS proof`, [target], {
        backend: 'mysql', style: 'positional', slots: [{ name: null, used: true }],
    }));
    try {
        const parsed: unknown = JSON.parse(decodeText(result[0]?.proof));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw Error('Invalid proof object');
        return parsed as Record<string, unknown>;
    } catch (cause) {
        throw createError('CONNECTION_FAILED', 'Installed MySQL source probe is invalid', undefined, cause as Error);
    }
}

function verifyProbe(proof: Record<string, unknown>, expected: InstallationData, tableId?: string): string {
    if (proof.serverUUID !== expected.serverUUID || proof.database !== expected.database
        || typeof proof.dataDirectory !== 'string' || directoryAnchor(proof.dataDirectory) !== expected.anchor
        || proof.definition !== expected.probeBody || proof.definer !== expected.probeDefiner
        || typeof proof.tableId !== 'string' || !/^\d+$/.test(proof.tableId)
        || tableId !== undefined && proof.tableId !== tableId) {
        throw createError('MAPPING_STALE', 'Installed MySQL source or native table identity changed');
    }
    return proof.tableId;
}

export function verifyColumns(proof: Record<string, unknown>, expected: readonly (readonly [string, string])[]): void {
    if (proof.engine !== 'InnoDB' || Number(proof.triggers) !== 0 || Number(proof.foreignKeys) !== 0 || !Array.isArray(proof.columns)) {
        throw createError('MAPPING_STALE', 'MySQL managed object storage or indirect effects changed');
    }
    const actual = [...proof.columns].sort((left: unknown, right: unknown) => Number((left as unknown[])[0]) - Number((right as unknown[])[0]));
    if (actual.length !== expected.length || actual.some((column, index) => !Array.isArray(column)
        || column[0] !== index + 1 || column[1] !== expected[index][0] || column[2] !== expected[index][1]
        || column[3] !== 'NO' || column[4] !== null || column[5] !== '')) {
        throw createError('MAPPING_STALE', 'MySQL managed object columns changed');
    }
}

/** Explicit internal installation. DDL outcomes are recorded as real nontransactional management work. */
export async function installLocalCatalog(owner: MySQLResourceOwner, approvedDirectory: string,
    approvedExecutable: string, manifestPath: string, businessUsers: readonly string[]): Promise<ApprovedInstallation> {
    const lease = await owner.resource();
    const observation = rows(await lease.query('SELECT @@server_uuid serverUUID,DATABASE() db,@@datadir dataDirectory,@@pid_file pidFile,CURRENT_USER() authenticatedUser'))[0];
    if (!observation || typeof observation.db !== 'string' || typeof observation.serverUUID !== 'string'
        || typeof observation.dataDirectory !== 'string' || typeof observation.pidFile !== 'string'
        || directoryAnchor(observation.dataDirectory) !== directoryAnchor(approvedDirectory)) {
        throw createError('CONNECTION_FAILED', 'Actual MySQL installation does not match approved directory');
    }
    const peerApproval = approveWindowsLocalInstallation(approvedDirectory, approvedExecutable);
    await lease.attestLocalPeer(peerApproval, { dataDirectory: observation.dataDirectory, pidFile: observation.pidFile });
    const database = observation.db;
    const reserved = rows(await lease.query('SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=? AND LEFT(TABLE_NAME,6)=\'__msq_\'', [database], {
        backend: 'mysql', style: 'positional', slots: [{ name: null, used: true }],
    }));
    const routines = rows(await lease.query('SELECT ROUTINE_NAME FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA=? AND LEFT(ROUTINE_NAME,6)=\'__msq_\'', [database], {
        backend: 'mysql', style: 'positional', slots: [{ name: null, used: true }],
    }));
    if (reserved.length || routines.length) throw createError('MAPPING_INVALID', 'Unregistered reserved MySQL objects already exist');
    const created: string[] = [];
    const generation = randomUUID();
    const body = probeBody(database);
    try {
        await lease.query(sourceDefinition(database, '__msq_marker_' + randomUUID().replace(/-/g, ''))); created.push('__msq_source');
        await lease.query(catalogDefinition(database, '__msq_marker_' + randomUUID().replace(/-/g, ''))); created.push('__msq_catalog');
        await lease.query(`CREATE FUNCTION ${quoteIdentifier(database)}.\`__msq_probe\`(target_name VARCHAR(64) CHARACTER SET utf8mb4) RETURNS LONGBLOB SQL SECURITY DEFINER READS SQL DATA ${body}`);
        created.push('__msq_probe');
        const source = await nativeProbe(owner, database, '__msq_source');
        const catalog = await nativeProbe(owner, database, '__msq_catalog');
        if (typeof source.tableId !== 'string' || typeof catalog.tableId !== 'string' || typeof source.definer !== 'string') {
            throw createError('CONNECTION_FAILED', 'Installed MySQL objects lack native identities');
        }
        const value: InstallationData = Object.freeze({
            database, serverUUID: observation.serverUUID, dataDirectory: realpathSync(approvedDirectory),
            anchor: directoryAnchor(approvedDirectory), generation, sourceTableId: source.tableId,
            catalogTableId: catalog.tableId, probeBody: body, probeDefiner: source.definer,
            peerApproval, peerRecord: windowsLocalApprovalRecord(peerApproval),
        });
        verifyProbe(source, value, value.sourceTableId);
        verifyProbe(catalog, value, value.catalogTableId);
        await lease.query(`INSERT INTO ${quoteIdentifier(database)}.\`__msq_source\` VALUES(1,?,?,?,?)`,
            [value.serverUUID, database, value.anchor, generation], {
                backend: 'mysql', style: 'positional', slots: Array.from({ length: 4 }, () => ({ name: null, used: true })),
            });
        for (const user of businessUsers) {
            await lease.query(`GRANT EXECUTE ON FUNCTION ${quoteIdentifier(database)}.\`__msq_probe\` TO ${account(user)}`);
            await lease.query(`GRANT SELECT ON ${quoteIdentifier(database)}.\`__msq_source\` TO ${account(user)}`);
            await lease.query(`GRANT SELECT ON ${quoteIdentifier(database)}.\`__msq_catalog\` TO ${account(user)}`);
        }
        writeFileSync(manifestPath, JSON.stringify({ version: 1, ...value, peerApproval: undefined }, null, 2), { flag: 'wx' });
        const receipt: ApprovedInstallation = Object.freeze({ profile: 'approved-local-windows' });
        installations.set(receipt, value);
        return receipt;
    } catch (cause) {
        writeFileSync(manifestPath + '.pending.json', JSON.stringify({ generation, database, created, outcome: 'partial-management', sourceBodyHash: createHash('sha256').update(body).digest('hex') }, null, 2));
        throw createError('CONNECTION_FAILED', 'MySQL installation has recorded partial management effects', { created }, cause as Error);
    }
}

/** Manifest input belongs to the approved internal installation lifecycle, never public config. */
export function reopenLocalInstallation(manifestPath: string): ApprovedInstallation {
    const parsed: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object') throw createError('CONNECTION_FAILED', 'Invalid MySQL installation manifest');
    const record = parsed as Record<string, unknown>;
    const keys = ['database', 'serverUUID', 'dataDirectory', 'anchor', 'generation', 'sourceTableId', 'catalogTableId', 'probeBody', 'probeDefiner'];
    if (record.version !== 1 || keys.some(key => typeof record[key] !== 'string') || directoryAnchor(record.dataDirectory as string) !== record.anchor) {
        throw createError('CONNECTION_FAILED', 'Approved MySQL installation anchor changed');
    }
    const peerApproval = reopenWindowsLocalApproval(record.peerRecord);
    const value = Object.freeze({ ...Object.fromEntries(keys.map(key => [key, record[key]])),
        peerRecord: windowsLocalApprovalRecord(peerApproval), peerApproval }) as unknown as InstallationData;
    const receipt: ApprovedInstallation = Object.freeze({ profile: 'approved-local-windows' });
    installations.set(receipt, value);
    return receipt;
}

export async function authenticateInstalledSource(owner: MySQLResourceOwner, installation: ApprovedInstallation): Promise<CanonicalSourceReceipt> {
    const expected = data(installation);
    const lease = await owner.resource();
    if (lease.identity.database !== expected.database || lease.identity.serverUUID !== expected.serverUUID) {
        throw createError('CONNECTION_FAILED', 'Actual MySQL session is outside the approved source');
    }
    const sourceProof = await nativeProbe(owner, expected.database, '__msq_source');
    verifyProbe(sourceProof, expected, expected.sourceTableId);
    if (typeof sourceProof.dataDirectory !== 'string' || typeof sourceProof.pidFile !== 'string') {
        throw createError('CONNECTION_FAILED', 'Installed MySQL source has no actual server path observation');
    }
    await lease.attestLocalPeer(expected.peerApproval, { dataDirectory: sourceProof.dataDirectory, pidFile: sourceProof.pidFile });
    verifyProbe(await nativeProbe(owner, expected.database, '__msq_catalog'), expected, expected.catalogTableId);
    const record = rows(await lease.query(`SELECT format,server_uuid,database_name,installation_anchor,source_generation FROM ${quoteIdentifier(expected.database)}.\`__msq_source\``));
    verifySourceRow(record.length === 1 ? Object.values(record[0]) : [], installation);
    const binding: SourceBinding = Object.freeze({
        physicalSourceId: JSON.stringify(['mysql', expected.serverUUID, expected.anchor, expected.database]),
        namespace: expected.database, proof: 'verified', generation: expected.generation, codecVersion: '1',
    });
    const receipt: CanonicalSourceReceipt = Object.freeze({ kind: 'authenticated-mysql-source' });
    canonicalSources.set(receipt, { owner, installation, binding, identity: lease.identity, used: false });
    return receipt;
}

export function canonicalBinding(owner: MySQLResourceOwner, receipt: CanonicalSourceReceipt): SourceBinding {
    const actual = canonicalSources.get(receipt);
    if (!actual || actual.owner !== owner) throw createError('CONNECTION_FAILED', 'MySQL source has no owner-bound canonical receipt');
    return actual.binding;
}

/** Actual attach consumes an owner/lease-bound receipt once, rather than a plain Binding. */
export async function consumeCanonicalBinding(owner: MySQLResourceOwner, receipt: CanonicalSourceReceipt): Promise<SourceBinding> {
    const actual = canonicalSources.get(receipt);
    if (!actual || actual.owner !== owner || actual.used) throw createError('CONNECTION_FAILED', 'MySQL canonical attachment receipt is unavailable');
    actual.used = true;
    if ((await owner.resource()).identity !== actual.identity) throw createError('CONNECTION_FAILED', 'MySQL canonical attachment lease changed');
    return actual.binding;
}

export function verifySourceRow(row: readonly unknown[], installation: ApprovedInstallation): void {
    const expected = data(installation);
    if (row.length !== 5 || String(row[0]) !== '1' || decodeText(row[1]) !== expected.serverUUID
        || decodeText(row[2]) !== expected.database || decodeText(row[3]) !== expected.anchor || decodeText(row[4]) !== expected.generation) {
        throw createError('MAPPING_STALE', 'Durable MySQL source registration changed');
    }
}

export function verifyInstalledProbe(proof: Record<string, unknown>, installation: ApprovedInstallation, tableId?: string): string {
    return verifyProbe(proof, data(installation), tableId);
}

export function verifyDirectoryProbe(proof: Record<string, unknown>, installation: ApprovedInstallation, name: '__msq_source' | '__msq_catalog'): string {
    const expected = data(installation);
    return verifyProbe(proof, expected, name === '__msq_source' ? expected.sourceTableId : expected.catalogTableId);
}

export function installationDatabase(installation: ApprovedInstallation): string {
    return data(installation).database;
}
