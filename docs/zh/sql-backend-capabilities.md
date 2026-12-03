# SQL 后端能力检查

本页描述 next 候选版本。能力检查会报告本次候选构建的验证状态。

<!-- capability R13-B-SQL01-mongodb next -->

## MongoDB 上的标量 SQL

<!-- limitation mongodb-rejects-before-dispatch -->
标量重载 `sql(text, bindings)` 在派发任何 MongoDB 命令前以 `UNSUPPORTED_OPERATION` 拒绝。查询该后端时使用 MongoDB 集合 API。调用示例函数时传入已连接的 MongoDB `database`。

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
