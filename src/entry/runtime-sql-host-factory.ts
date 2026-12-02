import { randomUUID } from 'node:crypto';
import type { MonSQLizeOptions, DatabaseType, PostgreSQLOptions, MySQLOptions, SQLiteOptions } from '../../types/monsqlize';
import { createError } from '../core/errors';
import { RuntimeSqlOwner, type SqlRootHost } from './runtime-sql-owner';
import { normalizeSQLiteRootOptions } from './runtime-sqlite-slice';
import { SQLitePublicRootHost } from './runtime-sqlite-public';
import type { Logger } from '../core/logger';
import { normalizePostgreSQLConfig } from '../adapters/postgresql/config';
import { normalizeMySQLConfig } from '../adapters/mysql/config';
import { MySQLPublicRootHost } from './runtime-mysql-public';
import { createPostgreSQLHostFactory } from './runtime-postgresql-public';
import { PostgreSQLInstallationRegistry } from '../adapters/postgresql/installation-registry';
import { registerPostgreSQLAdministrativeTarget } from './runtime-administration';
export { bootstrapLocalInstallations } from './runtime-administration';
export { installLocalPostgreSQL,resumeLocalPostgreSQL } from '../adapters/postgresql/installation-manager';

export interface RuntimeSqlHostContext {
    /** Owner-facing capability only; never return the business driver handle. */
    readonly notifyIsolation: (notice: { readonly reason: string; ownerClose(): Promise<void> }) => void;
    readonly logger?: Pick<Logger, 'warn'>;
}
interface AdditionalFactories {
    postgresql?: (options: PostgreSQLOptions, runtimeId: string, generation: number, context?: RuntimeSqlHostContext) => SqlRootHost<'postgresql'>;
    mysql?: (options: MySQLOptions, runtimeId: string, generation: number, context?: RuntimeSqlHostContext) => SqlRootHost<'mysql'>;
}
let additional: AdditionalFactories = Object.freeze({});
/** Internal entry composition seam; not a new public SDK configuration field. */
export function registerRuntimeSqlHostFactories(factories: AdditionalFactories): void { additional = Object.freeze({ ...factories }); }

function isMongo(options: MonSQLizeOptions<DatabaseType>): options is MonSQLizeOptions<'mongodb'> {
    return options.type === 'mongodb';
}
export function requireMongoOptions(options: MonSQLizeOptions<DatabaseType>): MonSQLizeOptions<'mongodb'> {
    if (!isMongo(options)) throw createError('INVALID_OPERATION', 'This capability has no SQL host port in the isolated root candidate');
    return options;
}
function isSQLite(options: MonSQLizeOptions<DatabaseType>): options is SQLiteOptions {
    return options.type === 'sqlite' && options.config !== null && typeof options.config === 'object';
}
function isPostgreSQL(options: MonSQLizeOptions<DatabaseType>): options is PostgreSQLOptions {
    return options.type === 'postgresql' && options.config !== null && typeof options.config === 'object';
}
function isMySQL(options: MonSQLizeOptions<DatabaseType>): options is MySQLOptions {
    return options.type === 'mysql' && options.config !== null && typeof options.config === 'object';
}
export function createRuntimeSqlOwner<TRuntime extends { emit(event: string, payload: unknown): void }>(runtime: TRuntime, options: MonSQLizeOptions<DatabaseType>, logger?: Pick<Logger, 'warn'>): RuntimeSqlOwner<TRuntime> {
    let runtimeId: string | undefined;
    const identity = () => runtimeId ??= randomUUID();
    const eventScope = Object.freeze({ type: options.type, db: options.database ?? options.databaseName ?? 'default' });
    const onState = (state: 'connected' | 'closed') => runtime.emit(state, eventScope);
    const context: RuntimeSqlHostContext = Object.freeze({ logger,
        notifyIsolation: (notice: Parameters<RuntimeSqlHostContext['notifyIsolation']>[0]) => runtime.emit('nativeIsolation', notice),
    });
    if (isSQLite(options)) {
        const normalized = normalizeSQLiteRootOptions(options);
        return new RuntimeSqlOwner(runtime, generation => new SQLitePublicRootHost(normalized, identity(), generation, logger), onState);
    }
    if (isPostgreSQL(options)) {
        const normalized: PostgreSQLOptions = Object.freeze({ ...options, config: normalizePostgreSQLConfig(options.config, options.database ?? options.databaseName) });
        const approvals=new PostgreSQLInstallationRegistry();
        const lifecycle=registerPostgreSQLAdministrativeTarget(runtime,approvals);
        const selected = additional.postgresql ?? createPostgreSQLHostFactory(approvals);
        return new RuntimeSqlOwner(runtime, generation => {
            return selected(normalized, identity(), generation, context);
        }, onState,lifecycle);
    }
    if (isMySQL(options)) {
        const normalized: MySQLOptions = Object.freeze({ ...options, config: normalizeMySQLConfig(options.config, options.database ?? options.databaseName) });
        const selected = additional.mysql ?? ((config: MySQLOptions, id: string, generation: number) =>
            new MySQLPublicRootHost(config, id, generation, context));
        return new RuntimeSqlOwner(runtime, generation => selected(normalized, identity(), generation, context), onState);
    }
    throw createError('INVALID_CONFIG', 'Explicit SQL type requires its matching configuration');
}
