import assert from 'node:assert/strict';

export async function verifyMongoScalarBoundary(database) {
    await assert.rejects(
        database.sql('SELECT value FROM items WHERE value = ?', [1]),
        { code: 'UNSUPPORTED_OPERATION' },
    );
}
