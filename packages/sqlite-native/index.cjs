'use strict';

const { createHash } = require('node:crypto');
const { addAbortListener } = require('node:events');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const engineBuildHash = require('./engine-build.cjs');
const manifest = require('./source-manifest.json');

let loadedBinding;

function bindingForHost() {
    if (loadedBinding) return loadedBinding;
    const folder = `${process.platform}-${process.arch}`;
    const prebuild = path.join(__dirname, 'prebuild', folder);
    const build = JSON.parse(readFileSync(path.join(prebuild, 'build.json'), 'utf8'));
    const expectedEngineHash = engineBuildHash(manifest);
    if (build.target !== folder || build.sqlite !== manifest.sqliteSourceId || build.napi !== manifest.napi || build.bridgeAbi !== manifest.bridgeAbi ||
        build.engineBuildHash !== expectedEngineHash ||
        !isDeepStrictEqual(build.patch, manifest.patch) || !isDeepStrictEqual(build.sqliteDefines, manifest.sqliteDefines) ||
        !isDeepStrictEqual(build.sqliteRuntimeOptions, manifest.sqliteRuntimeOptions) ||
        !(Number(process.versions.napi) >= manifest.napi)) {
        throw new Error('SQLite foundation build does not match its source manifest');
    }
    const bindingPath = path.join(prebuild, 'binding.node');
    const digest = createHash('sha256').update(readFileSync(bindingPath)).digest('hex');
    if (digest !== build.artifacts?.binding) {
        throw new Error('SQLite foundation native asset digest mismatch');
    }
    const native = require(bindingPath);
    const required = ['open', 'openNamed', 'execute', 'reserve', 'operationToken', 'finishReservation',
        'beginHandoff', 'inspectHandoff', 'acceptHandoff', 'abortHandoff', 'beginDrain', 'releaseLease', 'leaseView',
        'isClosed', 'interrupt', 'inspectSql', 'commitBefore', 'loadExtension', 'activateObserver', 'revokeObserver', 'close'];
    if (native.sourceId !== manifest.sqliteSourceId || native.engineBuildHash !== expectedEngineHash || native.bridgeAbi !== BigInt(manifest.bridgeAbi) ||
        !required.every(name => typeof native[name] === 'function') ||
        !manifest.sqliteRuntimeOptions.every(option => native.compileOptions?.includes(option))) {
        throw new Error('SQLite foundation build does not match its source manifest');
    }
    loadedBinding = native;
    return loadedBinding;
}

function abortError() {
    const error = new Error('SQLite operation was cancelled before it started');
    error.name = 'AbortError';
    return error;
}

function beforeDispatch(error) {
    if (!(error instanceof Error)) return error;
    let failure = error;
    if (!Object.isExtensible(error) || Object.hasOwn(error, 'beforeDispatch')) {
        const description = Object.getOwnPropertyDescriptor(error, 'message')?.value;
        failure = new Error(typeof description === 'string' ? description : 'SQLite execution arguments failed', { cause: error });
        for (const key of ['code', 'details', 'context', 'statementIndex', 'nativeCode']) {
            const descriptor = Object.getOwnPropertyDescriptor(error, key);
            if (descriptor && 'value' in descriptor) Object.defineProperty(failure, key, { value: descriptor.value });
        }
    }
    Object.defineProperty(failure, 'beforeDispatch', { value: true });
    return failure;
}

function observeAbort(signal, cancel) {
    if (!signal) return undefined;
    if (typeof addAbortListener === 'function' && typeof Symbol.dispose === 'symbol') {
        const listener = addAbortListener(signal, cancel);
        return () => listener[Symbol.dispose]();
    }
    // Early Node 18 releases do not offer listeners immune to stopped propagation.
    const polling = setInterval(() => {
        if (signal.aborted) {
            clearInterval(polling);
            cancel();
        }
    }, 5);
    polling.unref();
    return () => clearInterval(polling);
}

function connectionOperations(native, handle, lease) {
    const endpoint = lease ?? handle;
    let tail = Promise.resolve();
    let closing;

    function enqueue(operation) {
        const result = tail.then(operation);
        tail = result.catch(() => {});
        return result;
    }

    function admit(operation, kind, prepare = () => {}) {
        if (closing) return Promise.reject(new Error('SQLite connection is closing or closed'));
        let ticket;
        try {
            ticket = native.reserve(endpoint, kind);
        } catch (error) {
            return Promise.reject(error);
        }
        let preparationFailed = false;
        let preparationError;
        // Publish the admitted queue position before snapshot getters can reenter execute or close.
        const result = enqueue(async () => {
            try {
                if (preparationFailed) throw beforeDispatch(preparationError);
                return await operation(ticket);
            } finally {
                native.finishReservation(ticket);
            }
        });
        try { prepare(); }
        catch (error) { preparationFailed = true; preparationError = error; }
        return result;
    }

    return {
        get closed() { return native.isClosed(handle); },
        execute(text, bindings = [], options = {}) {
            let signal, parameters, deadline, maxRows, maxBytes;
            return admit(async ticket => {
                if (signal?.aborted) throw abortError();
                const token = native.operationToken(ticket);
                const cancel = () => {
                    if (signal.aborted) native.interrupt(ticket, token);
                };
                const dispose = observeAbort(signal, cancel);
                try {
                    let pending;
                    try { pending = native.execute(ticket, text, parameters, token, deadline ?? 0n, BigInt(maxRows ?? 0), BigInt(maxBytes ?? 0)); }
                    catch (error) { throw beforeDispatch(error); }
                    return await pending;
                } finally {
                    dispose?.();
                }
            }, 'execute', () => {
                if (typeof text !== 'string' || !Array.isArray(bindings) || options === null || typeof options !== 'object') {
                    throw new TypeError('invalid SQLite foundation execution arguments');
                }
                signal = options.signal;
                deadline = options.deadlineEpochMilliseconds;
                maxRows = options.maxRows;
                maxBytes = options.maxBytes;
                for (const limit of [maxRows, maxBytes]) {
                    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) throw new TypeError('invalid SQLite result budget');
                }
                if (signal !== undefined && !(signal instanceof globalThis.AbortSignal)) {
                    throw new TypeError('invalid SQLite foundation execution arguments');
                }
                if (deadline !== undefined && (typeof deadline !== 'bigint' || deadline <= 0n || deadline > 9223372036854775807n)) {
                    throw new TypeError('invalid SQLite operation deadline');
                }
                if (signal && deadline === undefined) deadline = 9223372036854775807n;
                // Native admission precedes any user getters and snapshots buffers before queueing.
                parameters = [];
                for (let index = 0; index < bindings.length; index++) {
                    const value = bindings[index];
                    parameters.push(value instanceof Uint8Array ? Buffer.from(value) : value);
                }
            });
        },
        inspectSql(text, options = {}) {
            let signal, deadline;
            return admit(async ticket => {
                if (signal?.aborted) throw abortError();
                const token = native.operationToken(ticket);
                const dispose = observeAbort(signal, () => {
                    if (signal.aborted) native.interrupt(ticket, token);
                });
                try {
                    let pending;
                    try { pending = native.inspectSql(ticket, text, token, deadline ?? 0n); }
                    catch (error) { throw beforeDispatch(error); }
                    return await pending;
                } finally { dispose?.(); }
            }, 'inspect-sql', () => {
                if (typeof text !== 'string' || text.includes('\0') || options === null || typeof options !== 'object') {
                    throw new TypeError('invalid SQLite compilation arguments');
                }
                signal = options.signal;
                deadline = options.deadlineEpochMilliseconds;
                if (signal !== undefined && !(signal instanceof globalThis.AbortSignal)) throw new TypeError('invalid SQLite compilation signal');
                if (deadline !== undefined && (typeof deadline !== 'bigint' || deadline <= 0n || deadline > 9223372036854775807n)) {
                    throw new TypeError('invalid SQLite compilation deadline');
                }
                if (signal && deadline === undefined) deadline = 9223372036854775807n;
            });
        },
        commitBefore(deadlineEpochMilliseconds) {
            return admit(ticket => native.commitBefore(ticket, deadlineEpochMilliseconds), 'commit', () => {
                if (typeof deadlineEpochMilliseconds !== 'bigint' || deadlineEpochMilliseconds <= 0n ||
                    deadlineEpochMilliseconds > 9223372036854775807n) throw new TypeError('invalid SQLite commit deadline');
            });
        },
        loadFixtureExtension(filename) {
            return admit(ticket => native.loadExtension(ticket, filename), 'extension', () => {
                if (typeof filename !== 'string' || !path.isAbsolute(filename)) {
                    throw new TypeError('SQLite foundation extension must use an absolute path');
                }
            });
        },
        activateObserver(programs) {
            let snapshot;
            return admit(ticket => native.activateObserver(ticket, snapshot), 'observer-activate', () => {
                if (!Array.isArray(programs) || programs.length === 0) throw new TypeError('invalid SQLite observer programs');
                snapshot = programs.map(program => {
                    if (!program || typeof program !== 'object') throw new TypeError('invalid SQLite observer program');
                    const fields = ['schema', 'table', 'trigger', 'sql', 'objectUUID', 'captureFingerprint'].map(key => {
                        const value = program[key];
                        if (typeof value !== 'string' || !value || value.includes('\0') || Buffer.from(value).toString() !== value) {
                            throw new TypeError('invalid SQLite observer text proof');
                        }
                        return value;
                    });
                    if (!/^[a-f0-9]{64}$/.test(fields[5]) || ![18, 23, 9].includes(program.operation)) {
                        throw new TypeError('invalid SQLite observer operation or fingerprint');
                    }
                    return [...fields, program.operation];
                });
            });
        },
        revokeObserver() {
            return admit(ticket => native.revokeObserver(ticket), 'observer-revoke');
        },
        close() {
            if (closing) return closing;
            if (native.isClosed(handle)) return Promise.resolve();
            if (lease) {
                try { native.beginDrain(lease); }
                catch (error) { return Promise.reject(error); }
                closing = enqueue(() => native.releaseLease(lease, 'clean'));
                return closing;
            }
            closing = admit(ticket => native.close(ticket), 'close').catch(error => {
                closing = undefined;
                throw error;
            });
            return closing;
        },
        ...(lease ? {
            quarantine() {
                if (closing) return closing;
                try { native.beginDrain(lease); }
                catch (error) { return Promise.reject(error); }
                closing = enqueue(() => native.releaseLease(lease, 'quarantine'));
                return closing;
            },
        } : {}),
    };
}

/** Opens a native connection without installing a managed catalog. */
async function openFoundation({ filename, memory = false, readonly = false, create = !readonly, busyTimeoutMS = 0 } = {}) {
    const file = typeof filename === 'string' && filename.length > 0 && filename !== ':memory:' && !filename.startsWith('file:');
    const named = memory !== null && typeof memory === 'object' && typeof memory.name === 'string' && memory.name.length > 0
        && !memory.name.includes('\0') && Object.keys(memory).length === 1;
    if ((!named && typeof memory !== 'boolean') || typeof readonly !== 'boolean' || typeof create !== 'boolean' ||
        (typeof filename !== 'undefined' && !file) || file === (memory === true || named) || (readonly && create) ||
        !Number.isInteger(busyTimeoutMS) || busyTimeoutMS < 0 || busyTimeoutMS > 300000) {
        throw new TypeError('invalid SQLite foundation open options');
    }
    const flags = readonly ? 1 : (create ? 2 | 4 : 2);
    const native = bindingForHost();
    const handle = named ? await native.openNamed(memory.name, flags, busyTimeoutMS)
        : await native.open(memory ? ':memory:' : filename, flags, busyTimeoutMS);
    return Object.freeze(Object.defineProperties(handle, Object.getOwnPropertyDescriptors(connectionOperations(native, handle))));
}

/** Companion protocol consumed by the SQL adapter. Identity and admission remain native-authoritative. */
async function claimConnection(connection, { ownership = 'borrowed', verify = () => {} } = {}, reservedView = false) {
    if (!['borrowed', 'owned'].includes(ownership) || typeof verify !== 'function') throw new TypeError('invalid SQLite handoff options');
    const native = bindingForHost();
    const handoff = native.beginHandoff(connection);
    let accepted;
    try {
        const snapshot = Object.freeze({ ...await native.inspectHandoff(handoff), engineBuildHash: native.engineBuildHash, bridgeAbi: native.bridgeAbi });
        if (!snapshot.clean) throw Object.assign(new Error('SQLite native connection has unfinished statements or a transaction'), { code: 'CONNECTION_IN_USE' });
        await verify(snapshot);
        const lease = native.acceptHandoff(handoff, ownership);
        accepted = lease;
        const descriptors = Object.getOwnPropertyDescriptors(connectionOperations(native, connection, lease));
        if (reservedView) {
            delete descriptors.quarantine;
            const view = Object.freeze(Object.defineProperties(native.leaseView(lease), descriptors));
            return Object.freeze({ connection: view, info: snapshot });
        }
        return Object.freeze(Object.defineProperties({ info: snapshot }, descriptors));
    } catch (error) {
        try {
            if (accepted) {
                native.beginDrain(accepted);
                await native.releaseLease(accepted, 'clean');
            } else native.abortHandoff(handoff);
        } catch (cleanupError) {
            throw new AggregateError([error, cleanupError], 'SQLite handoff failed and cleanup could not complete', { cause: error });
        }
        throw error;
    }
}

async function openReservedConnection(options, verify) {
    const connection = await openFoundation(options);
    try { return await claimConnection(connection, { ownership: 'owned', verify }, true); }
    catch (error) { await connection.close(); throw error; }
}

module.exports = { open: openFoundation, openFoundation, runtime: Object.freeze({ bridgeAbi: manifest.bridgeAbi, claimConnection, openReservedConnection }) };
