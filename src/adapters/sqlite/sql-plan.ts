import { createHash } from 'node:crypto';
import { createError } from '../../core/errors';
import { attachFailureContext } from '../../core/errors/cleanup';
import type { MonSQLizeError } from '../../../types/base';
import type { SqlCompilation, SqlExecutionContext, SqlUnitOfWork } from '../../core/runtime/sql-port';
import type { SingleSqlLexResult, SqlToken } from '../../core/query/sql-lex/sql-lex';
import { inspectSQLiteRegistration, type SQLiteLogicalAlias } from './catalog-metadata';
import { quoteSQLiteIdentifier, type SQLiteRead } from './mapping';
import { validateSQLiteSqlColumns } from './sql-result';
import { lexical, layout, type CapturedStatement, type Options } from './sql-input';

export interface SQLiteSqlRule { readonly context: string; readonly database: string; readonly collection: string;
    readonly write: 'allow' | 'warn' | 'throw'; readonly management: boolean }
export interface SQLiteSqlPolicyPort {
    assertCompilation?(compilation: SqlCompilation): void;
    assertTarget(target: string, aliases: readonly { context:string; database:string; collection:string }[], management:boolean, write:boolean): void;
    mappedColumns?(target: string, aliases: readonly SQLiteLogicalAlias[]): readonly string[] | undefined;
}
export interface SQLiteSqlPlan {
    readonly text: string; readonly lex: SingleSqlLexResult; readonly compilation: SqlCompilation;
    readonly policyEpoch: number; readonly dependencies: string; readonly durableObjects: boolean;
}
const plans = new WeakMap<SQLiteSqlPlan, { unit: SqlUnitOfWork; context: SqlExecutionContext; consumed: boolean }>();
interface SchemaObject {
    readonly identity: string;
    readonly name: string;
    readonly table: string;
    readonly kind: string;
    readonly ordinaryIndex: boolean;
    readonly independent: boolean;
    readonly implicit: boolean;
    readonly automaticSequence: boolean;
    readonly autoIncrement: boolean;
    readonly ordinaryTable: boolean;
}
type SchemaProof = ReadonlyMap<string, SchemaObject>;
const schemaProofs = new WeakMap<SQLiteSqlPlan, SchemaProof>();
const schemaForeignKeys = new WeakMap<SchemaProof, ReadonlyMap<string, ReadonlySet<string>>>();
type CatalogRows = readonly (readonly unknown[])[];
interface TableShape {
    readonly rootPage: unknown;
    readonly columns: CatalogRows;
    readonly protectedColumns: readonly string[];
    readonly registration: Awaited<ReturnType<typeof inspectSQLiteRegistration>>;
}
const tableShapes = new WeakMap<SQLiteSqlPlan, ReadonlyMap<string, TableShape>>();
const staleTargets = new WeakMap<Error, {
    readonly tables: ReadonlySet<string>;
    readonly observedCookie?: string | bigint;
    readonly observedSchema?: SchemaProof;
}>();
export function sharesStaleDependency(statement: SQLiteSqlPlan, rejected: SQLiteSqlPlan, error: Error): boolean {
    if (statement === rejected) return true;
    const affected = staleTargets.get(error);
    const cookie = statement.compilation.schemaVersion, oldCookie = rejected.compilation.schemaVersion;
    const observed = affected?.observedCookie;
    if (typeof cookie === 'bigint' && typeof oldCookie === 'bigint' && typeof observed === 'bigint' && cookie > oldCookie) {
        const before = schemaProofs.get(statement), after = affected?.observedSchema;
        if (before && after && (cookie === observed ? changedCatalogEntries(before, after).length === 0
            : safeSchemaChange(before, after, observed - cookie, undefined, [...tableShapes.get(statement)?.keys() ?? []]))) return false;
    }
    const tables = tableShapes.get(statement);
    const old = tableShapes.get(rejected);
    const targets = affected?.tables.size ? affected.tables : old;
    return targets !== undefined && tables !== undefined && old !== undefined && [...targets.keys()].some(target => {
        const known = old.get(target), held = tables.get(target);
        return held !== undefined && known !== undefined && hash(known.registration ?? null) === hash(held.registration ?? null);
    });
}
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value, (_key, item) => typeof item === 'bigint' ? { sqlInteger: item.toString() } : item)).digest('hex');
const fold = (value: string) => value.replace(/[A-Z]/g, character => character.toLowerCase());
function name(token: SqlToken): string {
    const raw = token.raw;
    if (token.kind !== 'quoted-identifier') return raw;
    return raw[0] === '[' ? raw.slice(1,-1) : raw.slice(1,-1).split(raw[0]+raw[0]).join(raw[0]);
}
function code(lex: SingleSqlLexResult): readonly SqlToken[] { return lex.lex.tokens.filter(token => token.channel === 'code' && token.kind !== 'semicolon'); }
const syntaxParens = new Set(['VALUES','IN','EXISTS','AS','CHECK','UNIQUE','KEY','CONSTRAINT','DEFAULT','OVER','PARTITION','FILTER','INTEGER','TEXT','BLOB','REAL','NUMERIC','DECIMAL','VARCHAR']);
const tokenName = (token: SqlToken) => fold(token.kind === 'string' ? token.raw.slice(1,-1).replace(/''/g,"'") : name(token));

function mappingStale(message: string, targets: Iterable<string>, cause?: Error, observedCookie?: string | bigint, observedSchema?: SchemaProof): Error {
    const error = createError('MAPPING_STALE', message, undefined, cause);
    const affected = new Set(targets);
    if (affected.size || observedCookie !== undefined) staleTargets.set(error, { tables: affected, observedCookie, observedSchema });
    return error;
}

function projectionChanged(before: TableShape, after: TableShape): boolean {
    if (before.rootPage !== after.rootPage || before.registration?.mode === 'document'
        || hash(before.registration ?? null) !== hash(after.registration ?? null)
        || hash(before.protectedColumns) !== hash(after.protectedColumns)) return false;
    const columns = (shape: TableShape) => new Map(shape.columns.map(row => [fold(String(row[1])), row.slice(1)]));
    const old = columns(before), current = columns(after);
    const oldKeys = before.columns.filter(row => Number(row[5]) > 0).map(row => fold(String(row[1])));
    const newKeys = after.columns.filter(row => Number(row[5]) > 0).map(row => fold(String(row[1])));
    if (hash(oldKeys) !== hash(newKeys)) return false;
    for (const column of [...before.protectedColumns, ...oldKeys]) {
        if (!old.has(column) || !current.has(column) || hash(old.get(column)) !== hash(current.get(column))) return false;
    }
    for (const [column, definition] of old) {
        if (current.has(column) && hash(definition) !== hash(current.get(column))) return false;
    }
    return [...old.keys()].some(column => !current.has(column)) || [...current.keys()].some(column => !old.has(column));
}

function changedCatalogEntries(before: SchemaProof, after: SchemaProof): readonly string[] {
    return [...new Set([...before.keys(), ...after.keys()])].filter(key => before.get(key)?.identity !== after.get(key)?.identity);
}

const internal = (name: string) => name.startsWith('__msq_') || name.startsWith('sqlite_');
function relatedTables(edges: ReadonlyMap<string, ReadonlySet<string>> | undefined, targets: readonly string[]): ReadonlySet<string> {
    const linked = new Set(targets);
    const queue = [...linked];
    for (const name of queue) {
        for (const other of edges?.get(name) ?? []) {
            if (!linked.has(other)) { linked.add(other); queue.push(other); }
        }
    }
    return linked;
}
function independentObject(object: SchemaObject, linked: ReadonlySet<string>): boolean {
    const unrelated = (value: string) => !internal(value) && !linked.has(value);
    return (object.kind === 'index' ? !internal(object.table) : unrelated(object.name)) && (object.kind === 'view'
        || ['table', 'trigger', 'index'].includes(object.kind) && unrelated(object.table) && object.ordinaryTable);
}

function safeSchemaChange(before: SchemaProof, after: SchemaProof, delta: bigint, projections: ReadonlySet<string> = new Set(),
    ownTargets?: readonly string[]): boolean {
    if (delta < 1n) return false;
    const changes = new Set<string>();
    const entries = changedCatalogEntries(before, after);
    const oldLinks = ownTargets && relatedTables(schemaForeignKeys.get(before), ownTargets);
    const newLinks = ownTargets && relatedTables(schemaForeignKeys.get(after), ownTargets);
    const independent = (object: SchemaObject | undefined, links?: ReadonlySet<string>) =>
        !!object && (links ? independentObject(object, links) : object.independent);
    const createdAllocator = entries.some(key => !before.has(key) && after.get(key)?.autoIncrement && independent(after.get(key), newLinks));
    for (const key of entries) {
        const old = before.get(key), current = after.get(key);
        if (!old && current?.automaticSequence && createdAllocator) continue;
        if (old && current) {
            if (!projections.has(key)) return false;
            changes.add(key);
            continue;
        }
        const object = (old ?? current)!;
        const from = old ? before : after;
        const other = old ? after : before;
        const links = old ? oldLinks : newLinks;
        const table = 'table:' + object.table;
        if (object.kind !== 'table' && independent(from.get(table), links) && !other.has(table)
            && (object.kind === 'index' && (old || object.implicit) || object.kind === 'trigger' && old)) {
            changes.add(table);
            continue;
        }
        if (!independent(object, links) && !object.ordinaryIndex) return false;
        changes.add(key);
    }
    // Each witnessed catalog event accounts for one schema cookie increment.
    // A drop/recreate hidden by identical catalog bytes cannot account for its increments.
    return BigInt(changes.size) === delta;
}

/** Real metadata policy producer for ordinary main-schema tables. Dynamic
 * functions, virtual objects and unproved DDL remain pending, never allowAll.
 */
export class SQLiteSqlPlanOwner {
    #epoch = 1; #rules: readonly SQLiteSqlRule[];
    constructor(readonly database: string, readonly mappingContext: string, rules: readonly SQLiteSqlRule[], private readonly warn: (message: string) => void = () => {}, private readonly policy?: SQLiteSqlPolicyPort) {
        this.#rules = Object.freeze(rules.map(rule => Object.freeze({ ...rule })));
    }
    get epoch(): number { return this.#epoch; }
    replaceRules(rules: readonly SQLiteSqlRule[]): void { this.#rules = Object.freeze(rules.map(rule => Object.freeze({ ...rule }))); this.#epoch++; }
    private rule(target: string, aliases: readonly { context: string; database: string; collection: string }[], management: boolean, write: boolean): void {
        if (this.policy) { this.policy.assertTarget(target, aliases, management, write); return; }
        for (const alias of aliases) {
            const rule = this.#rules.find(item => item.context === alias.context && item.database === alias.database && item.collection === alias.collection);
            if (!rule) throw createError('SQL_POLICY_UNRESOLVED', 'SQL target has no complete registered policy', { database: alias.database, collection: alias.collection });
            if ((write && rule.write === 'throw') || (management && !rule.management)) throw createError('INVALID_OPERATION', 'SQL target policy refuses the operation', { reason: management ? 'MAPPING_DDL_GUARD' : 'WRITE_PATH_POLICY', collection: alias.collection });
            if (write && rule.write === 'warn') this.warn(`SQL write policy warning for ${alias.database}.${alias.collection}`);
        }
    }
    private precheck(lex: SingleSqlLexResult): readonly SqlToken[] {
        const tokens = code(lex), words = tokens.map(token => token.raw.toUpperCase());
        if (['ATTACH','DETACH','BEGIN','COMMIT','END','ROLLBACK','SAVEPOINT','RELEASE','VACUUM'].includes(words[0])) throw createError('SQL_OPERATION_FORBIDDEN', 'SQL control statements use the runtime control owner');
        if (words[0] === 'CREATE' && words.includes('VIRTUAL')) throw createError('SQL_POLICY_UNRESOLVED', 'Virtual-table transactional/policy proof is pending');
        if (words.some(word => ['LOAD_EXTENSION','READFILE','WRITEFILE'].includes(word))) throw createError('SQL_OPERATION_FORBIDDEN', 'SQL cannot call file or extension control functions');
        for (let i=0;words[0] !== 'PRAGMA' && i<tokens.length-1;i++) {
            if ((tokens[i].kind === 'word' || tokens[i].kind === 'quoted-identifier') && tokens[i+1].raw === '(' && !syntaxParens.has(words[i])) {
                const previous = words[i-1];
                if (!['TABLE','INTO','INDEX'].includes(previous)) throw createError('SQL_POLICY_UNRESOLVED', 'Function/compound grammar requires a registered semantic producer');
            }
        }
        return tokens;
    }
    async compile(unit: SqlUnitOfWork, context: SqlExecutionContext, text: string, format: Options, prepared?: true | SQLiteSqlPlan): Promise<SQLiteSqlPlan> {
        const lex = lexical(text), tokens = this.precheck(lex);
        const read = (sql: string, bindings: readonly unknown[] = []) => unit.execute(context, { text: sql, bindings, limits: { maxRows: 10000, maxBytes: 16*1024*1024 } });
        const directory = await read('SELECT name,type,rootpage,sql,tbl_name FROM main.sqlite_schema ORDER BY name');
        const tableKinds = await read('PRAGMA main.table_list');
        const prior = prepared === true || prepared === undefined ? undefined : prepared;
        const verifiedRegistrations = new Map<string, Awaited<ReturnType<typeof inspectSQLiteRegistration>>>();
        if (prior) {
            const changed: string[] = [];
            for (const [target, expected] of tableShapes.get(prior) ?? []) {
                const actual = tableKinds.rows.find(row => row[0] === 'main' && row[2] === 'table' && fold(String(row[1])) === target);
                if (!actual) { changed.push(target); continue; }
                const registration = await inspectSQLiteRegistration(read, String(actual[1]));
                if (hash(expected.registration ?? null) !== hash(registration ?? null)) changed.push(target);
                verifiedRegistrations.set(target, registration);
            }
            if (changed.length) throw mappingStale('Prepared SQLite table or registration changed', changed);
        }
        const views = new Set(tableKinds.rows.filter(row => row[2] === 'view').map(row => fold(String(row[1]))));
        const virtual = new Set(tableKinds.rows.filter(row => row[2] === 'virtual' || row[2] === 'shadow').map(row => fold(String(row[1]))));
        // The native compiler may have to connect a virtual table while
        // resolving a view. Keep that family outside this ordinary-file lane.
        const mentionsVirtual = (items: readonly SqlToken[]) => virtual.size > 0
            && items.some(token => ['word','quoted-identifier','string'].includes(token.kind)
                && (virtual.has(tokenName(token)) || views.has(tokenName(token))));
        if (mentionsVirtual(tokens)) {
            throw createError('SQL_POLICY_UNRESOLVED', 'Virtual-table prepare/execute proof is pending');
        }
        if (!['SELECT','PRAGMA'].includes(tokens[0]?.raw.toUpperCase())) {
            const first = tokens[0]?.raw.toUpperCase(), second = tokens[1]?.raw.toUpperCase();
            const index = (first === 'INSERT' || first === 'REPLACE') && second === 'INTO' ? 2 : first === 'UPDATE' ? 1 : first === 'DELETE' && second === 'FROM' ? 2 : -1;
            const target = index < 0 ? undefined : tokens[index+1]?.raw === '.' ? tokens[index+2] : tokens[index];
            const reachable = new Set(target ? [fold(name(target))] : directory.rows.filter(row => row[1] === 'table').map(row => fold(String(row[0]))));
            const seen = new Set<readonly unknown[]>();
            for (;;) {
                const row = directory.rows.find(row => row[1] === 'trigger' && typeof row[3] === 'string' && reachable.has(fold(String(row[4]))) && !seen.has(row));
                if (!row) break;
                seen.add(row); const trigger = this.precheck(lexical(row[3]));
                if (mentionsVirtual(trigger)) throw createError('SQL_POLICY_UNRESOLVED', 'Trigger virtual/view dependency requires a full semantic producer');
                for (const token of trigger) if (['word','quoted-identifier','string'].includes(token.kind)) reachable.add(fold(token.kind === 'string' ? token.raw.slice(1,-1).replace(/''/g,"'") : name(token)));
            }
        }
        let compilation: SqlCompilation;
        try { compilation = await unit.inspect(context, text); }
        catch (error) {
            const nativeCode = (error as MonSQLizeError).context?.nativeCode;
            if (prior && nativeCode === 1 && error instanceof Error) {
                await this.throwPrepareStaleness(prior, read, directory.rows, tableKinds.rows, error);
            }
            throw error;
        }
        layout(lex, compilation.parameters.map(parameter => parameter.name));
        if (!prior) validateSQLiteSqlColumns(compilation.columns.map(column => column.name), format.rowMode);
        const ddl = compilation.actions.some(action => [1,2,10,11,26].includes(Number(action.action)));
        this.policy?.assertCompilation?.(compilation);
        const writes = new Set<string>(); const targets = new Set<string>();
        for (const action of compilation.actions) {
            const kind = Number(action.action);
            if (action.origin !== null && views.has(fold(action.origin))
                || [9,18,20,23].includes(kind) && action.object !== null && views.has(fold(action.object))) {
                throw createError('SQL_POLICY_UNRESOLVED', 'View dependency requires a full semantic producer');
            }
            if ([22,24,25,32].includes(kind)) throw createError('SQL_OPERATION_FORBIDDEN', 'SQL cannot control runtime transaction/source state');
            if ([3,4,5,6,7,8,12,13,14,15,16,17,27,28,29,30,31].includes(kind)) throw createError('SQL_POLICY_UNRESOLVED', 'SQL dependency/function/DDL semantic proof is pending', { action: kind });
            if (action.namespace !== null && action.namespace !== 'main') throw createError('SQL_OPERATION_FORBIDDEN', 'SQL dependency belongs to another namespace');
            if (kind === 19) {
                if (!['table_info','table_xinfo','index_list','index_info','foreign_key_list','compile_options'].includes(action.object ?? '')) throw createError('SQL_OPERATION_FORBIDDEN', 'PRAGMA is not registered');
                if (action.member && action.object !== 'compile_options') targets.add(action.member);
                continue;
            }
            let target = kind === 1 || kind === 10 ? action.member : action.object;
            if (kind === 26) target = action.member;
            if (![1,2,9,10,11,18,20,23,26].includes(kind) || !target) continue;
            if (fold(target).startsWith('__msq_')) throw createError(action.origin === null ? 'SQL_OPERATION_FORBIDDEN' : 'SQL_POLICY_UNRESOLVED', 'SQL internal/capture dependency requires its authenticated owner');
            if (['sqlite_master','sqlite_schema'].includes(fold(target))) {
                if (!ddl) throw createError('SQL_OPERATION_FORBIDDEN', 'SQL cannot directly access schema control objects');
                continue;
            }
            targets.add(target); if ([1,2,9,10,11,18,23,26].includes(kind)) writes.add(target);
        }
        if (!compilation.readonly && format.cache > 0) throw createError('INVALID_ARGUMENT', 'Writes cannot be cached');
        if (format.cache > 0) throw createError('SQL_POLICY_UNRESOLVED', 'SQL cache owner and dependency publication are pending');
        if (!compilation.readonly && context.readOnly) throw createError('INVALID_OPERATION', 'SQL source or transaction is readonly', { reason: 'READ_ONLY_SOURCE' });
        const dependencies: unknown[] = []; let durableObjects = true;
        const shapes = new Map<string, TableShape>();
        for (const target of targets) {
            const actual = directory.rows.find(row => fold(String(row[0])) === fold(target));
            if (actual && actual[1] !== 'table') throw createError('SQL_POLICY_UNRESOLVED', 'View/indirect object proof is pending');
            const key = fold(target);
            const registration = verifiedRegistrations.has(key) ? verifiedRegistrations.get(key) : await inspectSQLiteRegistration(read, target);
            const aliases = registration?.aliases ?? [{ context: this.mappingContext, database: this.database, collection: target }];
            this.rule(target, aliases, ddl && writes.has(target), writes.has(target));
            durableObjects &&= registration !== undefined;
            dependencies.push([target, actual?.slice(0,4) ?? null, registration ?? null]);
            if (prepared && actual) shapes.set(fold(target), await this.readTableShape(read, actual, registration));
        }
        const plan: SQLiteSqlPlan = Object.freeze({ text, lex, compilation, policyEpoch: this.#epoch, dependencies: hash(dependencies), durableObjects });
        if (prepared && targets.size) {
            tableShapes.set(plan, shapes);
            schemaProofs.set(plan, await this.readSchemaProof(read, directory.rows, tableKinds.rows, [...targets].map(fold)));
        }
        plans.set(plan, { unit, context, consumed: false }); return plan;
    }
    private async readTableShape(read: SQLiteRead, row: readonly unknown[], registration: Awaited<ReturnType<typeof inspectSQLiteRegistration>>): Promise<TableShape> {
        const target = String(row[0]);
        const { rows: columns } = await read(`PRAGMA main.table_xinfo(${quoteSQLiteIdentifier(target)})`);
        const mapped = this.policy?.mappedColumns?.(target, registration?.aliases ?? []);
        const protectedColumns = mapped ?? (this.policy?.mappedColumns ? columns.map(column => String(column[1])) : []);
        return { rootPage: row[2], columns, protectedColumns: [...new Set(protectedColumns.map(fold))].sort(), registration };
    }
    private async readSchemaProof(read: SQLiteRead, directory: CatalogRows, tableKinds: CatalogRows, targets: readonly string[]): Promise<SchemaProof> {
        const indexKinds = await read(`SELECT idx.name,idx.origin,idx."unique",idx.partial FROM main.sqlite_schema AS tab
            CROSS JOIN pragma_index_list(tab.name,'main') AS idx WHERE tab.type='table'`);
        const expressionIndexes = await read(`SELECT idx.name FROM main.sqlite_schema AS idx
            CROSS JOIN pragma_index_xinfo(idx.name,'main') AS col WHERE idx.type='index' AND col."key"=1 AND col.cid<0`);
        const references = await read(`SELECT tab.name,fk."table" FROM main.sqlite_schema AS tab
            CROSS JOIN pragma_foreign_key_list(tab.name,'main') AS fk WHERE tab.type='table'`);
        const expressions = new Set(expressionIndexes.rows.map(row => fold(String(row[0]))));
        const indexes = new Map(indexKinds.rows.map(row => [fold(String(row[0])), row]));
        const edges = new Map<string, Set<string>>();
        for (const [left, right] of references.rows) {
            const pair = [fold(String(left)), fold(String(right))];
            for (const [from, to] of [pair, [...pair].reverse()]) {
                const adjacent = edges.get(from) ?? new Set<string>();
                adjacent.add(to);
                edges.set(from, adjacent);
            }
        }
        const linked = relatedTables(edges, targets);
        const ordinaryTables = new Set(tableKinds.filter(row => row[0] === 'main' && row[2] === 'table').map(row => fold(String(row[1]))));
        const schema = new Map<string, SchemaObject>();
        for (const row of directory) {
            const object = fold(String(row[0])), kind = String(row[1]), table = fold(String(row[4]));
            const index = indexes.get(object);
            const ordinaryIndex = kind === 'index' && !internal(object) && !internal(table)
                && index?.[1] === 'c' && index[2] === 0n && index[3] === 0n && !expressions.has(object);
            const metadata: SchemaObject = { identity: hash(row), name: object, table, kind, ordinaryIndex, independent: false,
                ordinaryTable: ordinaryTables.has(table),
                implicit: kind === 'index' && row[3] === null,
                automaticSequence: kind === 'table' && object === 'sqlite_sequence' && row[3] === 'CREATE TABLE sqlite_sequence(name,seq)',
                autoIncrement: kind === 'table' && !internal(object) && ordinaryTables.has(table) && typeof row[3] === 'string'
                    && /\bAUTOINCREMENT\b/i.test(row[3])
                    && code(lexical(row[3])).some(token => token.kind === 'word' && token.raw.toUpperCase() === 'AUTOINCREMENT') };
            schema.set(kind + ':' + object, { ...metadata, independent: independentObject(metadata, linked) });
        }
        schemaForeignKeys.set(schema, edges);
        return schema;
    }
    private async throwPrepareStaleness(previous: SQLiteSqlPlan, read: SQLiteRead, directory: CatalogRows,
        tableKinds: CatalogRows, cause: Error): Promise<void> {
        const original = tableShapes.get(previous), before = schemaProofs.get(previous);
        if (!original || !before || typeof previous.compilation.schemaVersion !== 'bigint') return;
        const cookie = (await read('PRAGMA main.schema_version')).rows[0]?.[0];
        if (typeof cookie !== 'bigint' || cookie === previous.compilation.schemaVersion) return;
        const after = await this.readSchemaProof(read, directory, tableKinds, [...original.keys()]);
        const changes = new Set(changedCatalogEntries(before, after));
        const projections = new Set<string>();
        const invalidated = new Set<string>();
        for (const [target, expected] of original) {
            const row = directory.find(item => item[1] === 'table' && fold(String(item[0])) === target);
            if (!row) { invalidated.add(target); continue; }
            const actual = await this.readTableShape(read, row, await inspectSQLiteRegistration(read, String(row[0])));
            const key = 'table:' + target;
            if (!changes.has(key)) continue;
            if (projectionChanged(expected, actual)) projections.add(key);
            else invalidated.add(target);
        }
        if (invalidated.size) throw mappingStale('Prepared SQLite table identity or mapping changed', invalidated, cause, cookie, after);
        if (!safeSchemaChange(before, after, cookie - previous.compilation.schemaVersion, projections)) {
            throw mappingStale('Prepared SQLite schema changes do not preserve object identity', this.changedTargets(previous, before, after), cause, cookie, after);
        }
        throw createError('STATEMENT_STALE', 'Prepared SQLite statement cannot be compiled after the schema change', undefined, cause);
    }
    consume(plan: SQLiteSqlPlan, unit: SqlUnitOfWork, context: SqlExecutionContext): void {
        const proof = plans.get(plan);
        if (!proof || proof.consumed || proof.unit !== unit || proof.context !== context || plan.policyEpoch !== this.#epoch) throw createError('SQL_POLICY_UNRESOLVED', 'SQL plan has no current same-unit private proof');
        proof.consumed = true;
    }
    private changedTargets(prior: SQLiteSqlPlan, before: SchemaProof, after: SchemaProof): readonly string[] {
        const known = tableShapes.get(prior);
        return changedCatalogEntries(before, after).flatMap(key => {
            const table = (before.get(key) ?? after.get(key))?.table;
            return table !== undefined && known?.has(table) ? [table] : [];
        });
    }
    compare(previous: SQLiteSqlPlan, current: SQLiteSqlPlan): void {
        const signatureChanged = hash(previous.compilation.columns) !== hash(current.compilation.columns)
            || hash(previous.compilation.parameters) !== hash(current.compilation.parameters);
        const before = schemaProofs.get(previous), after = schemaProofs.get(current);
        const oldCookie = previous.compilation.schemaVersion, cookie = current.compilation.schemaVersion;
        if (previous.dependencies !== current.dependencies) {
            if (before && after && typeof cookie === 'bigint' && typeof oldCookie === 'bigint') {
                const projections = new Set<string>();
                for (const key of changedCatalogEntries(before, after)) {
                    if (!key.startsWith('table:')) continue;
                    const target = key.slice('table:'.length);
                    const old = tableShapes.get(previous)?.get(target), next = tableShapes.get(current)?.get(target);
                    if (old && next && projectionChanged(old, next)) projections.add(key);
                }
                if (projections.size && safeSchemaChange(before, after, cookie - oldCookie, projections)) {
                    throw createError('STATEMENT_STALE', 'Prepared SQLite column layout changed');
                }
            }
            const oldShapes = tableShapes.get(previous), newShapes = tableShapes.get(current);
            const affected = [...oldShapes?.keys() ?? []].filter(target => {
                const old = oldShapes?.get(target), next = newShapes?.get(target);
                return !next || hash(old) !== hash(next);
            });
            throw mappingStale('SQL dependency identity or mapping changed', affected, undefined, cookie, after);
        }
        const actionsChanged = previous.compilation.readonly !== current.compilation.readonly
            || hash(previous.compilation.actions) !== hash(current.compilation.actions);
        if (oldCookie === cookie && before && after && (actionsChanged || changedCatalogEntries(before, after).length !== 0)) {
            throw mappingStale('SQL schema or dependencies changed without a new schema version', this.changedTargets(previous, before, after), undefined, cookie, after);
        }
        if (oldCookie !== cookie && current.dependencies !== hash([])) {
            if (!before || !after || typeof oldCookie !== 'bigint' || typeof cookie !== 'bigint'
                || actionsChanged
                || !safeSchemaChange(before, after, cookie - oldCookie)) {
                throw mappingStale('SQL schema changes do not prove the same objects, keys and capture programs',
                    before && after ? this.changedTargets(previous, before, after) : [], undefined, cookie, after);
            }
        }
        if (signatureChanged) throw createError('STATEMENT_STALE', 'SQL output or bindings changed');
    }
    /** Complete atomic category preflight, with a finite deferred grammar for a
     * freshly-created ordinary table. Never authorize the deferred statement:
     * it must acquire a real Native inspect proof after CREATE before dispatch.
     */
    async atomicPreflight(unit: SqlUnitOfWork, context: SqlExecutionContext, items: readonly CapturedStatement[], format: Options): Promise<void> {
        const future = new Set<string>();
        for (const [statementIndex,item] of items.entries()) {
          try {
            const lex = lexical(item.text), tokens = this.precheck(lex), words = tokens.map(token => token.raw.toUpperCase());
            if (words[0] === 'PRAGMA' || words[0] === 'EXPLAIN') throw createError('SQL_POLICY_UNRESOLVED', 'Atomic script control/PRAGMA category is not proved');
            if (words[0] === 'CREATE' && words[1] === 'TABLE' && words.some(word => ['REFERENCES','FOREIGN','GENERATED'].includes(word))) throw createError('SQL_POLICY_UNRESOLVED', 'Deferred atomic table dependencies require a complete schema producer');
            try { await this.compile(unit, context, item.text, format); }
            catch (error) {
                const family = words[0];
                const targetIndex = family === 'INSERT' || family === 'REPLACE' ? (words[1] === 'INTO' ? 2 : -1)
                    : family === 'UPDATE' ? 1 : family === 'DELETE' && words[1] === 'FROM' ? 2 : -1;
                const target = targetIndex >= 0 && tokens[targetIndex] ? name(tokens[targetIndex]) : '';
                if (!future.has(fold(target)) || (error as { code?: string }).code !== 'DATABASE_ERROR') throw error;
                if (tokens[targetIndex+1]?.raw === '.' || tokens.some(token => token.raw.toUpperCase() === 'SELECT')) throw createError('SQL_POLICY_UNRESOLVED', 'Deferred atomic grammar needs a full dependency producer');
                this.rule(target, [{ context: this.mappingContext, database: this.database, collection: target }], false, true);
            }
            if (words[0] === 'CREATE' && words[1] === 'TABLE' && tokens[2] && tokens[3]?.raw === '(') future.add(fold(name(tokens[2])));
          } catch(error) {
            if(error instanceof Error) throw attachFailureContext(error,{...(error as MonSQLizeError).context,backend:'sqlite',phase:'validate',outcome:'not-started',operationId:context.operationId,statementIndex,
                ...(context.transactionId===undefined?{}:{transactionId:context.transactionId})});
            throw error;
          }
        }
    }
}
