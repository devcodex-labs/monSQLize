import { types } from 'node:util';
import type { BackendCollection, BackendDbAccessor } from '../../types/backend-accessors';

type Reject = (method: string) => never;
type Method = (...args: never[]) => unknown;

function asynchronous<K extends string>(methods: readonly K[], reject: Reject): Record<K, () => Promise<never>> {
    return Object.fromEntries(methods.map(method => [method, async () => reject(method)])) as Record<K, () => Promise<never>>;
}

// Interim explicit rejections for declared methods whose backend producers have
// not landed. The exhaustive return types prevent a new declaration falling
// through to a JavaScript "is not a function" error.
export function mysqlPendingCollection(reject: Reject): Record<
    Exclude<keyof BackendCollection<unknown, 'mysql'>, 'getNamespace' | 'raw' | 'insertOne' | 'findOne'>, Method
> {
    return {
        ...asynchronous([
            'findOneById', 'findByIds', 'findAndCount', 'explain', 'count',
            'insertMany', 'updateOne', 'updateMany', 'replaceOne', 'findOneAndReplace', 'findOneAndUpdate',
            'findOneAndDelete', 'upsertOne', 'deleteOne', 'deleteMany', 'insertBatch', 'updateBatch',
            'deleteBatch', 'incrementOne', 'createIndex', 'createIndexes', 'listIndexes', 'dropIndex',
            'dropIndexes', 'prewarmBookmarks', 'listBookmarks', 'clearBookmarks', 'distinct', 'vectorSearch',
            'invalidate', 'dropCollection', 'createCollection', 'createView', 'indexStats', 'setValidator',
            'setValidationLevel', 'setValidationAction', 'getValidator', 'stats', 'renameCollection',
            'collMod', 'convertToCapped', 'createSearchIndex', 'createSearchIndexes', 'listSearchIndexes',
            'getSearchIndex', 'updateSearchIndex', 'dropSearchIndex', 'waitForSearchIndex',
        ], reject),
        find: () => reject('find'),
        stream: () => reject('stream'),
        aggregate: () => reject('aggregate'),
        watch: () => reject('watch'),
        findPage: (options?: unknown) => {
            const stream = options !== null && typeof options === 'object' && !types.isProxy(options)
                ? Object.getOwnPropertyDescriptor(options, 'stream') : undefined;
            if (stream && 'value' in stream && stream.value === true) return reject('findPage');
            return Promise.resolve().then(() => reject('findPage'));
        },
    };
}

export function mysqlPendingDatabase(reject: Reject): Record<
    Exclude<keyof BackendDbAccessor<'mysql'>, 'collection' | 'raw' | 'sql' | 'prepare'>, Method
> {
    return {
        ...asynchronous(['listDatabases', 'dropDatabase', 'listCollections', 'runCommand'], reject),
        admin: () => reject('admin'),
    };
}
