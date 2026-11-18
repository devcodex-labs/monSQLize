import type { Collection, DbAccessor } from './collection';
import type { DatabaseType } from './monsqlize';
import type { SQLiteNativeConnection } from './sqlite-native';
import type { PostgreSQLNativeConnection, MySQLNativeConnection } from './sql-server';
import type { BackendDbSQLSurface } from './sql';

export interface SqlNativeMap {
    sqlite: SQLiteNativeConnection;
    postgresql: PostgreSQLNativeConnection;
    mysql: MySQLNativeConnection;
}
/** Preserve the complete frozen method/overload surface; only native-dependent fields differ. */
export type BackendCollection<TSchema = any, Backend extends DatabaseType = 'mongodb'> =
    Backend extends 'mongodb' ? Collection<TSchema> :
    Backend extends keyof SqlNativeMap ? Omit<Collection<TSchema, Backend>, 'raw' | 'getNamespace'> & {
        raw(): SqlNativeMap[Backend];
        getNamespace(): { iid: string; type: Backend; db: string; collection: string; pool?: string };
    } : never;

export type BackendDbAccessor<Backend extends DatabaseType = 'mongodb'> =
    Backend extends 'mongodb' ? DbAccessor :
    Backend extends keyof SqlNativeMap ? Omit<DbAccessor, 'raw' | 'collection' | 'sql' | 'prepare'> & BackendDbSQLSurface<Backend> & {
        raw(): SqlNativeMap[Backend];
        collection<TSchema = any>(name: string): BackendCollection<TSchema, Backend>;
    } : never;
