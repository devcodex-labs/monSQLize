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
        if (type === 'test:diagnostic') {
            const actual = /^monsqlize-native-mongo (cjs|esm) (\d+\.\d+\.\d+) (\d+\.\d+\.\d+) ([1-9]\d{0,9}) ([1-9]\d{0,4})$/.exec(data.message);
            if (actual) {
                const [, format, server, driver, pid, port] = actual;
                yield JSON.stringify({ name: format + ' default MongoDB entry: mongodb-native-sql-boundary',
                    type: 'native:mongo', server, driver, pid: Number(pid), port: Number(port) }) + '\n';
            }
            const sqlite = /^monsqlize-native-sqlite(?: (result|prepared-script|governance))? (cjs|esm) (\d+\.\d+\.\d+) ([1-9]\d{0,5}) ([a-f0-9]{64}) ([a-f0-9]{64}) ([a-f0-9]{64})$/.exec(data.message);
            if (sqlite) {
                const [, variant, format, version, abi, wrapperHash, bindingHash, engineHash] = sqlite;
                yield JSON.stringify({ name: format + ' default SQLite entry: sqlite-native-sql-' + (variant ?? 'scalar'),
                    type: 'native:sqlite', version, abi: Number(abi), wrapperHash, bindingHash, engineHash }) + '\n';
            }
        }
    }
};
