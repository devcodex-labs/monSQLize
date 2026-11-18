import { createHash } from 'node:crypto';
import { createError } from '../../core/errors';
import { attachFailureContext } from '../../core/errors/cleanup';
import type { MonSQLizeError } from '../../../types/base';
import type { SqlCompilation, SqlExecutionContext, SqlUnitOfWork } from '../../core/runtime/sql-port';
import type { SingleSqlLexResult, SqlToken } from '../../core/query/sql-lex/sql-lex';
import { inspectSQLiteRegistration } from './catalog-metadata';
import { validateSQLiteSqlColumns } from './sql-result';
import { lexical, layout, type CapturedStatement, type Options } from './sql-input';

export interface SQLiteSqlRule { readonly context: string; readonly database: string; readonly collection: string;
    readonly write: 'allow' | 'warn' | 'throw'; readonly management: boolean }
export interface SQLiteSqlPolicyPort {
    assertCompilation?(compilation: SqlCompilation): void;
    assertTarget(target: string, aliases: readonly { context:string; database:string; collection:string }[], management:boolean, write:boolean): void;
}
export interface SQLiteSqlPlan {
    readonly text: string; readonly lex: SingleSqlLexResult; readonly compilation: SqlCompilation;
    readonly policyEpoch: number; readonly dependencies: string; readonly durableObjects: boolean;
}
const plans = new WeakMap<SQLiteSqlPlan, { unit: SqlUnitOfWork; context: SqlExecutionContext; consumed: boolean }>();
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value, (_key, item) => typeof item === 'bigint' ? { sqlInteger: item.toString() } : item)).digest('hex');
const fold = (value: string) => value.replace(/[A-Z]/g, character => character.toLowerCase());
function name(token: SqlToken): string {
    const raw = token.raw;
    if (token.kind !== 'quoted-identifier') return raw;
    return raw[0] === '[' ? raw.slice(1,-1) : raw.slice(1,-1).split(raw[0]+raw[0]).join(raw[0]);
}
function code(lex: SingleSqlLexResult): readonly SqlToken[] { return lex.lex.tokens.filter(token => token.channel === 'code' && token.kind !== 'semicolon'); }
const syntaxParens = new Set(['VALUES','IN','EXISTS','AS','CHECK','UNIQUE','KEY','CONSTRAINT','DEFAULT','OVER','PARTITION','FILTER','INTEGER','TEXT','BLOB','REAL','NUMERIC','DECIMAL','VARCHAR']);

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
    async compile(unit: SqlUnitOfWork, context: SqlExecutionContext, text: string, format: Options): Promise<SQLiteSqlPlan> {
        const lex = lexical(text), tokens = this.precheck(lex);
        const read = (sql: string, bindings: readonly unknown[] = []) => unit.execute(context, { text: sql, bindings, limits: { maxRows: 10000, maxBytes: 16*1024*1024 } });
        const directory = await read('SELECT name,type,rootpage,sql,tbl_name FROM main.sqlite_schema ORDER BY name');
        const tableKinds = await read('PRAGMA main.table_list');
        const special = tableKinds.rows.filter(row => row[2] === 'virtual' || row[2] === 'shadow' || row[2] === 'view').map(row => fold(String(row[1])));
        const mentionsSpecial = (items: readonly SqlToken[]) => items.some(token => ['word','quoted-identifier','string'].includes(token.kind)
            && special.includes(fold(token.kind === 'string' ? token.raw.slice(1,-1).replace(/''/g,"'") : name(token))));
        if (mentionsSpecial(tokens)) {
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
                if (mentionsSpecial(trigger)) throw createError('SQL_POLICY_UNRESOLVED', 'Trigger virtual/view dependency requires a full semantic producer');
                for (const token of trigger) if (['word','quoted-identifier','string'].includes(token.kind)) reachable.add(fold(token.kind === 'string' ? token.raw.slice(1,-1).replace(/''/g,"'") : name(token)));
            }
        }
        const compilation = await unit.inspect(context, text);
        layout(lex, compilation.parameters.map(parameter => parameter.name));
        validateSQLiteSqlColumns(compilation.columns.map(column => column.name), format.rowMode);
        const ddl = compilation.actions.some(action => [1,2,10,11,26].includes(Number(action.action)));
        this.policy?.assertCompilation?.(compilation);
        const writes = new Set<string>(); const targets = new Set<string>();
        for (const action of compilation.actions) {
            const kind = Number(action.action);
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
        for (const target of targets) {
            const actual = directory.rows.find(row => fold(String(row[0])) === fold(target));
            if (actual && actual[1] !== 'table') throw createError('SQL_POLICY_UNRESOLVED', 'View/indirect object proof is pending');
            const registration = await inspectSQLiteRegistration(read, target);
            const aliases = registration?.aliases ?? [{ context: this.mappingContext, database: this.database, collection: target }];
            this.rule(target, aliases, ddl && writes.has(target), writes.has(target));
            durableObjects &&= registration !== undefined;
            dependencies.push([target, actual?.slice(0,4) ?? null, registration ?? null]);
        }
        const plan: SQLiteSqlPlan = Object.freeze({ text, lex, compilation, policyEpoch: this.#epoch, dependencies: hash(dependencies), durableObjects });
        plans.set(plan, { unit, context, consumed: false }); return plan;
    }
    consume(plan: SQLiteSqlPlan, unit: SqlUnitOfWork, context: SqlExecutionContext): void {
        const proof = plans.get(plan);
        if (!proof || proof.consumed || proof.unit !== unit || proof.context !== context || plan.policyEpoch !== this.#epoch) throw createError('SQL_POLICY_UNRESOLVED', 'SQL plan has no current same-unit private proof');
        proof.consumed = true;
    }
    compare(previous: SQLiteSqlPlan, current: SQLiteSqlPlan): void {
        if (JSON.stringify(previous.compilation.columns) !== JSON.stringify(current.compilation.columns)
            || JSON.stringify(previous.compilation.parameters) !== JSON.stringify(current.compilation.parameters)) throw createError('STATEMENT_STALE', 'SQL output or bindings changed');
        if (previous.dependencies !== current.dependencies) throw createError('MAPPING_STALE', 'SQL dependency identity or mapping changed');
        if (previous.compilation.schemaVersion !== current.compilation.schemaVersion && current.dependencies !== hash([])) throw createError('STATEMENT_STALE', 'Safe schema recovery still requires the complete object/key/capture proof owner');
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
