import MonSQLize from '../../types/monsqlize';
import type { DatabaseOptions, MonSQLizeOptions, SQLiteOptions } from '../../types/monsqlize';

interface LegacyOptions extends MonSQLizeOptions {
    applicationName?: string;
}

const legacy: LegacyOptions = { type: 'mongodb', config: { uri: 'mongodb://localhost' } };
const uri: string | undefined = legacy.config?.uri;
new MonSQLize(legacy);
void uri;

const sqlite = { type: 'sqlite', config: { source: { memory: true } } } satisfies SQLiteOptions;
new MonSQLize(sqlite);
new MonSQLize({ type: 'postgresql', config: { source: { endpoint: { host: 'localhost', database: 'shop', user: 'app' } } } });
new MonSQLize({ type: 'mysql', config: { source: { endpoint: { host: 'localhost', database: 'shop', user: 'app' } } } });

function connectWithSelectedBackend(options: DatabaseOptions) {
    return new MonSQLize(options);
}
connectWithSelectedBackend(sqlite);

// @ts-expect-error SQL source configuration requires its exact database discriminator.
new MonSQLize({ config: { source: { memory: true } } });
// @ts-expect-error The SQLite branch cannot accept a MongoDB connection URI.
new MonSQLize({ type: 'sqlite', config: { uri: 'mongodb://localhost' } });
// @ts-expect-error SQLite configuration is required on the SQLite branch.
new MonSQLize({ type: 'sqlite' });
// @ts-expect-error MySQL cannot receive PostgreSQL schema configuration.
new MonSQLize({ type: 'mysql', config: { source: { endpoint: { host: 'localhost', database: 'shop', user: 'app' } }, schema: 'public' } });
// @ts-expect-error SQL pools must match the root backend.
new MonSQLize({ type: 'sqlite', config: { source: { memory: true } }, pools: [{ name: 'other', type: 'mysql', config: { source: { connection: {} } } }] });

declare const independentUnions: MonSQLizeOptions<'mongodb' | 'sqlite'>;
// @ts-expect-error An independent union of type/config cannot replace the correlated DatabaseOptions union.
new MonSQLize(independentUnions);
