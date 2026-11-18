'use strict';

const { createHash } = require('node:crypto');

function engineBuildHash(manifest) {
    // The hash identifies the engine inputs; binary digests are target-specific.
    const inputs = [manifest.sha256['sqlite3.c'], manifest.patch, manifest.sqliteDefines];
    if (manifest.codec) inputs.push(manifest.codec);
    if (manifest.textValidation) inputs.push(manifest.textValidation);
    return createHash('sha256').update(JSON.stringify(inputs)).digest('hex');
}

module.exports = engineBuildHash;
