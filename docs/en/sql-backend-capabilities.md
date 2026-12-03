# SQL backend capability checks

This page describes the next candidate. The verification status is reported by the capability checks for the candidate build.

<!-- capability R13-B-SQL01-mongodb next -->

## Scalar SQL on MongoDB

<!-- limitation mongodb-rejects-before-dispatch -->
The scalar `sql(text, bindings)` overload rejects with `UNSUPPORTED_OPERATION` before dispatching any MongoDB command. Use the MongoDB collection API for queries on this backend. Pass a connected MongoDB `database` to the example function.

<!-- snippet mongodb-scalar-sql-boundary R13-B-SQL01-mongodb next -->
```js
import assert from 'node:assert/strict';

export async function verifyMongoScalarBoundary(database) {
    await assert.rejects(
        database.sql('SELECT value FROM items WHERE value = ?', [1]),
        { code: 'UNSUPPORTED_OPERATION' },
    );
}
```
