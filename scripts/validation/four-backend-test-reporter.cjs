'use strict';

function identifier(value) {
    return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(value) ? value : undefined;
}

module.exports = async function* reportTests(events) {
    for await (const { type, data } of events) {
        if (type === 'test:pass' || type === 'test:fail') {
            const error = data.details?.error;
            yield JSON.stringify({ name: data.name, type, skip: Boolean(data.skip), todo: Boolean(data.todo),
                failure: error && { type: identifier(error.failureType), code: identifier(error.code), cause: identifier(error.cause?.code) },
            }) + '\n';
        }
    }
};
