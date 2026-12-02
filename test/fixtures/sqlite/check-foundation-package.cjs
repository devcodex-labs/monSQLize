'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

async function checkPackage() {
    const [directory, incompatibleBinding] = process.argv.slice(2);
    assert.ok(directory, 'provide the root of an independent package install');
    const load = createRequire(path.resolve(directory, 'package.json'));
    const packageEntry = load.resolve('@monsqlize/sqlite-native');
    const { openFoundation, runtime } = load('@monsqlize/sqlite-native');
    execFileSync(process.execPath, ['--input-type=module', '-e', `
        import foundation from '@monsqlize/sqlite-native';
        const db = await foundation.openFoundation({ memory: true });
        await db.close();
    `], { cwd: path.resolve(directory), timeout: 8000 });
    const target = `${process.platform}-${process.arch}`;
    const assets = path.join(path.dirname(packageEntry), 'prebuild', target);
    const extensionNames = { win32: 'probe.dll', linux: 'probe.so', darwin: 'probe.dylib' };
    const extension = path.join(assets, extensionNames[process.platform]);
    const bindingPath = path.join(assets, 'binding.node');
    const shell = path.join(assets, process.platform === 'win32' ? 'sqlite3.exe' : 'sqlite3');
    const build = JSON.parse(fs.readFileSync(path.join(assets, 'build.json'), 'utf8'));
    const digest = filename => createHash('sha256').update(fs.readFileSync(filename)).digest('hex');
    assert.equal(build.target, target);
    assert.equal(digest(bindingPath), build.artifacts.binding);
    assert.equal(digest(extension), build.artifacts.extension);
    assert.equal(digest(shell), build.artifacts.shell);
    const native = require(bindingPath);
    assert.equal(native.bridgeAbi, BigInt(build.bridgeAbi));
    assert.ok(build.sqliteRuntimeOptions.every(option => native.compileOptions.includes(option)));
    assert.match(build.engineBuildHash, /^[a-f0-9]{64}$/);
    assert.equal(native.engineBuildHash, build.engineBuildHash);

    function runShell(filename, sql) {
        const flags = filename === ':memory:' ? [] : ['-readonly'];
        return execFileSync(shell, ['-batch', '-bail', '-init', os.devNull, '-noheader', ...flags, filename, sql], {
            cwd: path.resolve(directory), encoding: 'utf8', timeout: 8000,
        }).trim();
    }

    assert.equal(runShell(':memory:', 'SELECT monsqlize_engine_build_hash(), sqlite_source_id()'),
        `${native.engineBuildHash}|${native.sourceId}`);

    assert.throws(() => native.execute({}, 'SELECT 1', [], 1n), /invalid SQLite native connection/);
    await assert.rejects(openFoundation({ memory: true, filename: 'file.db' }), /invalid SQLite foundation open/);
    const root = fs.realpathSync(os.tmpdir());
    const scratch = fs.mkdtempSync(path.join(root, 'monsqlize-w03-package-'));
    const file = path.join(scratch, '\u57fa\u7840 🌿.sqlite');
    let writer;
    let reader;
    let control;
    let pending;
    let controller;
    const longInsert = `
        INSERT INTO cancelled_rows
        WITH RECURSIVE numbers(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM numbers WHERE n < 5000000)
        SELECT n FROM numbers
    `;
    try {
        const alteredPackage = path.join(scratch, 'altered-package');
        const alteredAssets = path.join(alteredPackage, 'prebuild', target);
        fs.mkdirSync(alteredAssets, { recursive: true });
        const alteredEntry = path.join(alteredPackage, 'index.cjs');
        fs.copyFileSync(packageEntry, alteredEntry);
        fs.copyFileSync(path.join(path.dirname(packageEntry), 'engine-build.cjs'), path.join(alteredPackage, 'engine-build.cjs'));
        fs.copyFileSync(path.join(path.dirname(packageEntry), 'source-manifest.json'), path.join(alteredPackage, 'source-manifest.json'));
        const alteredBuild = path.join(alteredAssets, 'build.json');
        fs.writeFileSync(alteredBuild, JSON.stringify({ ...build, target: 'wrong-target' }));
        fs.writeFileSync(path.join(alteredAssets, 'binding.node'), 'fixture for a mismatched build digest');
        const { openFoundation: openAltered } = require(alteredEntry);
        const rejectedFile = path.join(scratch, 'rejected.sqlite');
        await assert.rejects(openAltered({ filename: rejectedFile }), /does not match its source manifest/);
        fs.writeFileSync(alteredBuild, JSON.stringify({ ...build, engineBuildHash: '0'.repeat(64) }));
        await assert.rejects(openAltered({ filename: rejectedFile }), /does not match its source manifest/);
        fs.writeFileSync(alteredBuild, JSON.stringify(build));
        await assert.rejects(openAltered({ filename: rejectedFile }), /native asset digest mismatch/);
        if (incompatibleBinding) {
            const alteredBinding = path.join(alteredAssets, 'binding.node');
            fs.copyFileSync(incompatibleBinding, alteredBinding);
            fs.writeFileSync(alteredBuild, JSON.stringify({
                ...build, artifacts: { ...build.artifacts, binding: digest(alteredBinding) },
            }));
            // Run the DLL load in a child process so Windows releases it before cleanup.
            execFileSync(process.execPath, ['-e', `
                const assert = require('node:assert/strict');
                const [entry, binding, file, expectedHash, sourceId] = process.argv.slice(1);
                const control = require(binding);
                assert.equal(control.sourceId, sourceId);
                assert.notEqual(control.engineBuildHash, expectedHash);
                assert.rejects(require(entry).openFoundation({ filename: file }), /does not match its source manifest/)
                    .catch(error => { console.error(error); process.exitCode = 1; });
            `, alteredEntry, alteredBinding, rejectedFile, build.engineBuildHash, build.sqlite], { timeout: 8000 });
        }
        assert.equal(fs.existsSync(rejectedFile), false);

        writer = await openFoundation({ filename: file });
        assert.equal(native.validateConnection(writer), writer, 'the public connection must carry the real native identity');
        assert.throws(() => native.validateConnection({ ...writer }), /invalid SQLite native connection/);
        assert.throws(() => native.validateConnection(Object.create(writer)), /invalid SQLite native connection/);
        let proxyReads = 0;
        const proxy = new Proxy(writer, { get() { proxyReads++; throw new Error('host getter must not run'); } });
        assert.throws(() => native.validateConnection(proxy), /invalid SQLite native connection/);
        assert.equal(proxyReads, 0);
        const foreignPath = path.resolve(directory, 'foreign-binding.node');
        fs.copyFileSync(bindingPath, foreignPath);
        const foreign = require(foreignPath);
        assert.throws(() => foreign.validateConnection(writer), /another authority|invalid SQLite native connection/);
        const foreignControl = await foreign.open(':memory:', 6, 0);
        try {
            assert.throws(() => native.validateConnection(foreignControl), /another authority|invalid SQLite native connection/);
            const localMemory = await native.open(':memory:', 6, 0);
            try {
                const localHandoff = native.beginHandoff(localMemory);
                const foreignHandoff = foreign.beginHandoff(foreignControl);
                try {
                    assert.notEqual((await native.inspectHandoff(localHandoff)).identity,
                        (await foreign.inspectHandoff(foreignHandoff)).identity);
                } finally {
                    native.abortHandoff(localHandoff);
                    foreign.abortHandoff(foreignHandoff);
                }
            } finally { await native.close(localMemory); }
        } finally {
            await foreign.close(foreignControl);
        }
        assert.equal(native.validateConnection(writer), writer);
        const admittedRead = writer.execute('SELECT 101');
        assert.throws(() => native.beginHandoff(writer), { code: 'CONNECTION_IN_USE' });
        assert.throws(() => native.execute(writer, 'PRAGMA user_version=911', [], 9999n), /admitted work/);
        assert.deepEqual((await admittedRead).rows, [[101n]]);
        assert.deepEqual((await writer.execute('PRAGMA user_version')).rows, [[0n]]);
        const handoff = native.beginHandoff(writer);
        await assert.rejects(writer.execute('SELECT 105'), { code: 'CONNECTION_IN_USE' });
        await assert.rejects(writer.close(), { code: 'CONNECTION_IN_USE' });
        const snapshot = await native.inspectHandoff(handoff);
        assert.equal(snapshot.clean, true);
        assert.equal(snapshot.readonly, false);
        assert.equal(snapshot.foreignKeys, false);
        assert.equal(snapshot.synchronous, 2n);
        assert.equal(snapshot.busyTimeoutMS, 0n);
        assert.equal(path.basename(snapshot.filename), path.basename(file));
        assert.equal(snapshot.sourceKind, 'file');
        if (process.platform === 'win32') assert.match(snapshot.identity, /^win32:\d+:[a-f0-9]{32}$/);
        native.abortHandoff(handoff);
        native.abortHandoff(handoff);
        assert.throws(() => native.inspectHandoff(handoff), { code: 'CONNECTION_IN_USE' });
        assert.equal(writer.closed, false);
        await writer.execute('BEGIN');
        const dirtyHandoff = native.beginHandoff(writer);
        assert.deepEqual(await native.inspectHandoff(dirtyHandoff), { clean: false });
        native.abortHandoff(dirtyHandoff);
        await writer.execute('COMMIT');
        assert.deepEqual((await writer.execute('SELECT 106')).rows, [[106n]]);
        const rejectedHandoff = Object.assign(new Error('deliberate snapshot mismatch'), { code: 'CONNECTION_FAILED' });
        await assert.rejects(runtime.claimConnection(writer, { ownership: 'owned', verify() { throw rejectedHandoff; } }),
            error => error === rejectedHandoff);
        assert.equal(writer.closed, false);
        assert.deepEqual((await writer.execute('SELECT 107')).rows, [[107n]]);
        const publicLease = await runtime.claimConnection(writer);
        let bindingGetterCalls = 0;
        const guardedBindings = [];
        Object.defineProperty(guardedBindings, 0, { get() { ++bindingGetterCalls; return 1; } });
        guardedBindings.length = 1;
        await assert.rejects(writer.execute('SELECT ?', guardedBindings), { code: 'CONNECTION_IN_USE' });
        assert.equal(bindingGetterCalls, 0);
        const acceptedBeforeDrain = publicLease.execute('SELECT 108');
        const publicRelease = publicLease.close();
        assert.equal(publicLease.close(), publicRelease);
        await assert.rejects(publicLease.execute('SELECT 109'), /closing or closed/);
        assert.deepEqual((await acceptedBeforeDrain).rows, [[108n]]);
        await publicRelease;
        assert.equal(writer.closed, false);
        assert.deepEqual((await writer.execute('SELECT 110')).rows, [[110n]]);
        for (const claimed of [false, true]) {
            for (const reentrantClose of [false, true]) {
                const reentrantHost = await openFoundation({ memory: true });
                const endpoint = claimed ? await runtime.claimConnection(reentrantHost) : reentrantHost;
                try {
                    let nested;
                    const bindings = [];
                    Object.defineProperty(bindings, 0, { get() {
                        nested = reentrantClose ? endpoint.close() : endpoint.execute('SELECT 402');
                        return 401;
                    } });
                    bindings.length = 1;
                    assert.deepEqual((await endpoint.execute('SELECT ?', bindings)).rows, [[401]]);
                    if (reentrantClose) await nested;
                    else assert.deepEqual((await nested).rows, [[402n]]);
                } finally {
                    await endpoint.close();
                    await reentrantHost.close();
                }
            }
        }
        const firstNamed = await openFoundation({ memory: { name: '\u5171\u4eab?& 🌿' } });
        const secondNamed = await openFoundation({ memory: { name: '\u5171\u4eab?& 🌿' }, create: false });
        let namedIdentity;
        try {
            await firstNamed.execute('CREATE TABLE named_rows(n INTEGER)');
            await firstNamed.execute('INSERT INTO named_rows VALUES (51)');
            assert.deepEqual((await secondNamed.execute('SELECT n FROM named_rows')).rows, [[51n]]);
            const firstLease = await runtime.claimConnection(firstNamed);
            const secondLease = await runtime.claimConnection(secondNamed);
            assert.equal(firstLease.info.sourceKind, 'named-memory');
            assert.equal(firstLease.info.identity, secondLease.info.identity);
            namedIdentity = firstLease.info.identity;
            await firstLease.close();
            await secondLease.close();
            await firstNamed.close();
            assert.deepEqual((await secondNamed.execute('SELECT n FROM named_rows')).rows, [[51n]]);
        } finally {
            await firstNamed.close();
            await secondNamed.close();
        }
        const reopenedNamed = await openFoundation({ memory: { name: '\u5171\u4eab?& 🌿' } });
        try {
            const reopenedLease = await runtime.claimConnection(reopenedNamed);
            assert.notEqual(reopenedLease.info.identity, namedIdentity);
            assert.deepEqual((await reopenedLease.execute("SELECT name FROM sqlite_schema WHERE name='named_rows'")).rows, []);
            await reopenedLease.close();
        } finally { await reopenedNamed.close(); }
        const privateMemory = await openFoundation({ memory: true });
        const otherPrivate = await openFoundation({ memory: true });
        try {
            const firstLease = await runtime.claimConnection(privateMemory);
            const secondLease = await runtime.claimConnection(otherPrivate);
            assert.notEqual(firstLease.info.identity, secondLease.info.identity);
            await firstLease.close();
            await secondLease.close();
        } finally { await privateMemory.close(); await otherPrivate.close(); }
        const leasedControl = await native.open(':memory:', 6, 0);
        const leaseHandoff = native.beginHandoff(leasedControl);
        assert.throws(() => native.acceptHandoff(leaseHandoff, 'owned'), { code: 'CONNECTION_FAILED' });
        assert.equal((await native.inspectHandoff(leaseHandoff)).clean, true);
        const borrowedLease = native.acceptHandoff(leaseHandoff, 'borrowed');
        native.abortHandoff(leaseHandoff);
        assert.throws(() => native.reserve(leasedControl, 'execute'), { code: 'CONNECTION_IN_USE' });
        assert.throws(() => native.close(leasedControl), { code: 'CONNECTION_IN_USE' });
        const leasedTicket = native.reserve(borrowedLease, 'execute');
        const leasedToken = native.operationToken(leasedTicket);
        native.beginDrain(borrowedLease);
        native.beginDrain(borrowedLease);
        assert.throws(() => native.reserve(borrowedLease, 'execute'), { code: 'CONNECTION_IN_USE' });
        assert.throws(() => native.releaseLease(borrowedLease, 'clean'), { code: 'CONNECTION_IN_USE' });
        assert.deepEqual((await native.execute(leasedTicket, 'SELECT 301', [], leasedToken)).rows, [[301n]]);
        assert.throws(() => native.releaseLease(borrowedLease, 'clean'), { code: 'CONNECTION_IN_USE' });
        native.finishReservation(leasedTicket);
        await native.releaseLease(borrowedLease, 'clean');
        assert.throws(() => native.reserve(borrowedLease, 'execute'), { code: 'CONNECTION_IN_USE' });
        assert.equal(native.interrupt(leasedTicket, leasedToken), false);
        assert.equal(native.isClosed(leasedControl), false);
        const returnedTicket = native.reserve(leasedControl, 'execute');
        assert.ok(native.operationToken(returnedTicket) > leasedToken);
        assert.deepEqual((await native.execute(returnedTicket, 'SELECT 302', [], native.operationToken(returnedTicket))).rows, [[302n]]);
        native.finishReservation(returnedTicket);
        const ownedHandoff = native.beginHandoff(leasedControl);
        await native.inspectHandoff(ownedHandoff);
        const ownedLease = native.acceptHandoff(ownedHandoff, 'owned');
        native.beginDrain(ownedLease);
        await native.releaseLease(ownedLease, 'clean');
        assert.equal(native.isClosed(leasedControl), true);
        const quarantinedControl = await native.open(':memory:', 6, 0);
        const quarantineHandoff = native.beginHandoff(quarantinedControl);
        await native.inspectHandoff(quarantineHandoff);
        const quarantinedLease = native.acceptHandoff(quarantineHandoff, 'borrowed');
        const dirtyTicket = native.reserve(quarantinedLease, 'execute');
        await native.execute(dirtyTicket, 'BEGIN', [], native.operationToken(dirtyTicket));
        native.finishReservation(dirtyTicket);
        native.beginDrain(quarantinedLease);
        await assert.rejects(native.releaseLease(quarantinedLease, 'clean'), error => error.code === 21 && /quarantined/.test(error.message));
        assert.equal(native.isClosed(quarantinedControl), false);
        assert.throws(() => native.reserve(quarantinedControl, 'execute'), { code: 'CONNECTION_IN_USE' });
        assert.throws(() => native.beginHandoff(quarantinedControl), { code: 'CONNECTION_IN_USE' });
        await native.close(quarantinedControl);
        assert.equal(native.isClosed(quarantinedControl), true);
        const changedHost = await openFoundation({ memory: true });
        const changedLease = await runtime.claimConnection(changedHost);
        await changedLease.execute('PRAGMA foreign_keys=ON');
        await assert.rejects(changedLease.close(), /configuration changed.*quarantined/);
        await assert.rejects(changedHost.execute('SELECT 1'), { code: 'CONNECTION_IN_USE' });
        await changedHost.close();
        assert.equal(changedHost.closed, true);
        const ownedUnknownHost = await openFoundation({ memory: true });
        const ownedUnknown = await runtime.claimConnection(ownedUnknownHost, { ownership: 'owned' });
        await ownedUnknown.quarantine();
        assert.equal(ownedUnknownHost.closed, true);
        const reservedControl = await native.open(':memory:', 6, 0);
        try {
            const ticket = native.reserve(reservedControl, 'execute');
            const token = native.operationToken(ticket);
            assert.deepEqual((await native.execute(ticket, 'SELECT 201', [], token)).rows, [[201n]]);
            assert.throws(() => native.execute(reservedControl, 'SELECT 202', [], token + 1n), /admitted work/);
            native.finishReservation(ticket);
            native.finishReservation(ticket);
            assert.equal(native.interrupt(ticket, token), false);
            assert.throws(() => native.execute(ticket, 'SELECT 203', [], token), /not dispatchable/);
            assert.deepEqual((await native.execute(reservedControl, 'SELECT 204', [], token + 1n)).rows, [[204n]]);
            const successor = native.reserve(reservedControl, 'execute');
            assert.ok(native.operationToken(successor) > token + 1n);
            native.finishReservation(successor);
            const cancelReservation = native.reserve(reservedControl, 'execute');
            const cancelToken = native.operationToken(cancelReservation);
            const running = native.execute(cancelReservation,
                'WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<100000000) SELECT sum(x) FROM n', [], cancelToken);
            const stopped = assert.rejects(running, error => error.code === 9);
            stopped.catch(() => {});
            try {
                const deadline = Date.now() + 5000;
                while (!native.hasProgressed(reservedControl) && Date.now() < deadline) await delay(2);
                assert.ok(native.hasProgressed(reservedControl));
                assert.equal(native.interrupt(reservedControl, cancelToken), false, 'legacy control cannot cancel a reserved operation');
                assert.equal(native.interrupt(cancelReservation, cancelToken), true);
                await stopped;
            } finally {
                await running.catch(() => {});
                native.finishReservation(cancelReservation);
            }
        } finally {
            await native.close(reservedControl);
        }
        await writer.execute('CREATE TABLE entries (id INTEGER PRIMARY KEY, payload BLOB, label TEXT)');
        const id = 9223372036854775807n;
        const blob = Buffer.from([0, 255, 32]);
        const insert = writer.execute('INSERT INTO entries VALUES (?, ?, ?)', [id, blob, '\u521d\u59cb']);
        blob[0] = 42;
        assert.equal((await insert).totalChanges, 1n);
        reader = await openFoundation({ filename: file, readonly: true });
        const observed = await reader.execute('SELECT id, payload, label FROM entries');
        assert.deepEqual(observed.columns, ['id', 'payload', 'label']);
        assert.deepEqual(observed.rows, [[id, Buffer.from([0, 255, 32]), '\u521d\u59cb']]);
        assert.equal(runShell(file, 'SELECT id, hex(payload) FROM entries'), `${id}|00FF20`);
        assert.equal((await writer.execute('UPDATE entries SET label=? WHERE id=?', ['\u66f4\u65b0', id])).totalChanges, 1n);
        assert.deepEqual((await reader.execute('SELECT label FROM entries')).rows, [['\u66f4\u65b0']]);
        assert.equal((await writer.execute('DELETE FROM entries WHERE id=?', [id])).totalChanges, 1n);
        assert.deepEqual((await reader.execute('SELECT id FROM entries')).rows, []);
        assert.deepEqual((await writer.execute('SELECT typeof(?), ?', [Buffer.alloc(0), Buffer.alloc(0)])).rows,
            [['blob', Buffer.alloc(0)]]);
        await assert.rejects(writer.execute("INSERT INTO entries VALUES (1, NULL, 'forbidden'); SELECT 1"), /expected one/);
        assert.deepEqual((await reader.execute('SELECT id FROM entries')).rows, []);
        await writer.execute('PRAGMA foreign_keys=OFF');
        await assert.rejects(writer.execute('PRAGMA foreign_keys=ON; SELECT 1'), /expected one/);
        assert.deepEqual((await writer.execute('PRAGMA foreign_keys')).rows, [[0n]]);
        const timeoutBefore = (await writer.execute('PRAGMA busy_timeout')).rows;
        await assert.rejects(writer.execute("PRAGMA busy_timeout='42;--'; SELECT 1"), /expected one/);
        assert.deepEqual((await writer.execute('PRAGMA busy_timeout')).rows, timeoutBefore);
        assert.deepEqual((await writer.execute("SELECT ';' AS literal; -- trailing comment")).rows, [[';']]);
        await writer.execute('CREATE TABLE audit (event TEXT)');
        await writer.execute(`
            CREATE TRIGGER record_entry AFTER INSERT ON entries BEGIN
                INSERT INTO audit VALUES ('first;');
                INSERT INTO audit VALUES ('second');
            END;
        `);
        const triggered = await writer.execute("INSERT INTO entries VALUES (1, NULL, 'trigger')");
        assert.equal(triggered.changes, 1n);
        assert.equal(triggered.totalChanges, 3n);
        assert.equal(triggered.lastInsertRowid, 1n);
        assert.deepEqual((await reader.execute('SELECT event FROM audit ORDER BY rowid')).rows, [['first;'], ['second']]);
        const readCounters = await writer.execute('SELECT id FROM entries');
        assert.equal(readCounters.changes, 0n); assert.equal(readCounters.lastInsertRowid, null);
        const sameValue = await writer.execute("UPDATE entries SET label='trigger' WHERE id=1");
        assert.equal(sameValue.changes, 1n); assert.equal(sameValue.lastInsertRowid, null);
        const upserted = await writer.execute("INSERT INTO entries VALUES (1,NULL,'upsert') ON CONFLICT(id) DO UPDATE SET label=excluded.label");
        assert.equal(upserted.changes, 1n); assert.equal(upserted.lastInsertRowid, null);
        const ignored = await writer.execute("INSERT OR IGNORE INTO entries VALUES (1,NULL,'ignored')");
        assert.equal(ignored.changes, 0n); assert.equal(ignored.lastInsertRowid, null);
        const returned = await writer.execute("WITH c(n) AS (SELECT 2) INSERT INTO entries SELECT n,NULL,'returned' FROM c RETURNING id");
        assert.deepEqual(returned.rows, [[2n]]); assert.equal(returned.changes, 1n); assert.equal(returned.lastInsertRowid, 2n);
        await writer.execute('CREATE TABLE without_rowid (k TEXT PRIMARY KEY) WITHOUT ROWID');
        const withoutRowid = await writer.execute("INSERT INTO without_rowid VALUES ('key') RETURNING k");
        assert.deepEqual(withoutRowid.rows, [['key']]); assert.equal(withoutRowid.changes, 1n); assert.equal(withoutRowid.lastInsertRowid, null);
        const copied = await writer.execute('CREATE TABLE copied_entries AS SELECT * FROM entries');
        assert.equal(copied.changes, 0n); assert.equal(copied.lastInsertRowid, null);
        await writer.execute('CREATE VIEW entries_view AS SELECT * FROM entries');
        await writer.execute('CREATE TRIGGER insert_view INSTEAD OF INSERT ON entries_view BEGIN INSERT INTO entries VALUES(NEW.id,NEW.payload,NEW.label); END');
        const viewInsert = await writer.execute("INSERT INTO entries_view VALUES (3,NULL,'view')");
        assert.equal(viewInsert.changes, 0n); assert.equal(viewInsert.lastInsertRowid, null);
        assert.deepEqual((await reader.execute('SELECT id FROM entries ORDER BY id')).rows, [[1n], [2n], [3n]]);
        await writer.execute('PRAGMA foreign_keys=ON');
        await writer.execute('CREATE TABLE parent_counts(id INTEGER PRIMARY KEY)');
        await writer.execute('CREATE TABLE child_counts(id INTEGER PRIMARY KEY,parent INTEGER REFERENCES parent_counts(id) ON DELETE CASCADE)');
        await writer.execute('INSERT INTO parent_counts VALUES (1)');
        await writer.execute('INSERT INTO child_counts VALUES (10,1),(11,1)');
        const cascaded = await writer.execute('DELETE FROM parent_counts WHERE id=1');
        assert.equal(cascaded.changes, 1n); assert.equal(cascaded.totalChanges, 3n); assert.equal(cascaded.lastInsertRowid, null);
        await writer.execute('INSERT INTO parent_counts VALUES (1)');
        await writer.execute('INSERT INTO child_counts VALUES (12,1)');
        const replacedCascade = await writer.execute('INSERT OR REPLACE INTO parent_counts VALUES (1) RETURNING id');
        assert.deepEqual(replacedCascade.rows, [[1n]]);
        assert.equal(replacedCascade.changes, 1n); assert.equal(replacedCascade.totalChanges, 2n); assert.equal(replacedCascade.lastInsertRowid, 1n);
        assert.deepEqual((await reader.execute('SELECT id FROM child_counts')).rows, []);
        await writer.execute('CREATE TABLE nullable_child(id INTEGER PRIMARY KEY,parent INTEGER REFERENCES parent_counts(id) ON DELETE SET NULL)');
        await writer.execute('INSERT INTO nullable_child VALUES (13,1)');
        const replacedNull = await writer.execute('INSERT OR REPLACE INTO parent_counts VALUES (1) RETURNING id');
        assert.equal(replacedNull.changes, 1n); assert.equal(replacedNull.totalChanges, 2n); assert.equal(replacedNull.lastInsertRowid, 1n);
        assert.deepEqual((await reader.execute('SELECT parent FROM nullable_child')).rows, [[null]]);
        await writer.execute('CREATE TABLE pragma_table_list(value TEXT)');
        await writer.execute('CREATE TEMP TABLE pragma_table_list(value TEXT)');
        await writer.execute('CREATE TABLE unshadowed_insert(id INTEGER PRIMARY KEY)');
        const unshadowed = await writer.execute('INSERT INTO unshadowed_insert VALUES (9)');
        assert.equal(unshadowed.changes, 1n); assert.equal(unshadowed.lastInsertRowid, 9n);
        const reservedRaw = await runtime.openReservedConnection({ memory: true });
        try {
            assert.equal(native.validateConnection(reservedRaw.connection), reservedRaw.connection);
            assert.equal(Object.prototype.hasOwnProperty.call(reservedRaw.connection, 'info'), false);
            await reservedRaw.connection.execute('CREATE TABLE owned_raw(n INTEGER)');
            await reservedRaw.connection.execute('INSERT INTO owned_raw VALUES (73)');
            await assert.rejects(runtime.claimConnection(reservedRaw.connection), { code: 'CONNECTION_IN_USE' });
            assert.deepEqual((await reservedRaw.connection.execute('SELECT n FROM owned_raw')).rows, [[73n]]);
        } finally { await reservedRaw.connection.close(); }
        assert.equal(reservedRaw.connection.closed, true);
        await assert.rejects(reader.execute("INSERT INTO entries VALUES (1, NULL, 'readonly')"),
            error => error.code === 8 && error.extendedCode === 8);

        await writer.loadFixtureExtension(extension);
        assert.deepEqual((await writer.execute('SELECT b01_probe_value()')).rows, [[54n]]);
        await assert.rejects(writer.execute('SELECT load_extension(?)', [extension]), /not authorized/);

        await writer.execute('CREATE TABLE lease_effects (id INTEGER PRIMARY KEY)');
        await writer.execute('CREATE TABLE lease_receipts (id INTEGER PRIMARY KEY)');
        const timeSql = "SELECT CAST(unixepoch('subsec') * 1000 AS INTEGER)";
        const databaseTime = async () => (await writer.execute(timeSql)).rows[0][0];
        await assert.rejects(writer.commitBefore(0n), /invalid SQLite commit deadline/);
        await assert.rejects(writer.commitBefore(await databaseTime() + 5000n), /requires an active main database write transaction/);
        const expires = await databaseTime() + 1000n;
        await writer.execute('BEGIN IMMEDIATE');
        await writer.execute('INSERT INTO lease_effects VALUES (1)');
        await writer.execute('INSERT INTO lease_receipts VALUES (1)');
        assert.ok(await databaseTime() < expires, 'admission occurs before the deadline');
        const waitUntil = process.hrtime.bigint() + 4_000_000_000n;
        while (await databaseTime() < expires) {
            assert.ok(process.hrtime.bigint() < waitUntil, 'the database VFS clock must reach expiry');
            await delay(20);
        }
        await assert.rejects(writer.commitBefore(expires), error => error.code === 19 && error.extendedCode === 531);
        assert.deepEqual((await reader.execute('SELECT id FROM lease_effects')).rows, []);
        assert.deepEqual((await reader.execute('SELECT id FROM lease_receipts')).rows, []);
        await writer.execute('BEGIN IMMEDIATE');
        await writer.execute('INSERT INTO lease_effects VALUES (2)');
        await writer.execute('INSERT INTO lease_receipts VALUES (2)');
        await writer.commitBefore(await databaseTime() + 30000n);
        await writer.execute('BEGIN IMMEDIATE');
        await writer.execute('INSERT INTO lease_effects VALUES (3)');
        await writer.execute('COMMIT');
        assert.deepEqual((await reader.execute('SELECT id FROM lease_effects ORDER BY id')).rows, [[2n], [3n]]);
        assert.deepEqual((await reader.execute('SELECT id FROM lease_receipts')).rows, [[2n]]);

        const cancelledBeforeAdmission = globalThis.AbortSignal.abort();
        await assert.rejects(writer.execute('SELECT 1', [], { signal: cancelledBeforeAdmission }), { name: 'AbortError' });
        control = await native.open(file, 2, 0);
        await native.execute(control, 'CREATE TABLE cancelled_rows (n INTEGER)', [], 1n);
        pending = native.execute(control, longInsert, [], 2n);
        const interrupted = assert.rejects(pending, error => error.code === 9 && error.extendedCode === 9);
        interrupted.catch(() => {});
        const deadline = Date.now() + 2000;
        while (!native.hasProgressed(control) && Date.now() < deadline) await delay(2);
        assert.ok(native.hasProgressed(control), 'SQLite must have executed before cancellation');
        assert.equal(native.interrupt(control, 1n), false, 'a settled operation token must not cancel the active successor');
        assert.equal(native.interrupt(control, 2n), true);
        await interrupted;
        assert.equal(native.interrupt(control, 2n), false);
        assert.deepEqual((await reader.execute('SELECT count(*) FROM cancelled_rows')).rows, [[0n]]);
        assert.deepEqual((await native.execute(control, 'SELECT 7', [], 3n)).rows, [[7n]]);
        await native.close(control);
        control = undefined;
        pending = undefined;

        const deadlineStart = Date.now();
        await assert.rejects(writer.execute(longInsert, [], { deadlineEpochMilliseconds: BigInt(deadlineStart + 30) }), error =>
            error.code === 9 && error.nativeState?.deadlineExpired === true && error.nativeState?.autocommit === true);
        assert.ok(Date.now() - deadlineStart < 2000);
        assert.deepEqual((await reader.execute('SELECT count(*) FROM cancelled_rows')).rows, [[0n]]);

        assert.deepEqual((await writer.execute('PRAGMA journal_mode=DELETE')).rows, [['delete']]);
        const journal = `${file}-journal`;
        assert.equal(fs.existsSync(journal), false);
        controller = new globalThis.AbortController();
        controller.signal.addEventListener('abort', event => event.stopImmediatePropagation());
        const throughPackage = writer.execute(longInsert, [], { signal: controller.signal });
        const packageInterrupt = assert.rejects(throughPackage, error => error.code === 9);
        packageInterrupt.catch(() => {});
        const journalDeadline = Date.now() + 3500;
        while (!fs.existsSync(journal) && Date.now() < journalDeadline) await delay(2);
        assert.ok(fs.existsSync(journal), 'SQLite must have started its rollback journal before package cancellation');
        controller.abort();
        await packageInterrupt;
        assert.deepEqual((await reader.execute('SELECT count(*) FROM cancelled_rows')).rows, [[0n]]);

        const readBeforeClose = writer.execute('SELECT 34');
        const closed = writer.close();
        assert.equal(writer.close(), closed);
        await assert.rejects(writer.execute('SELECT 1'), /closing or closed/);
        assert.deepEqual((await readBeforeClose).rows, [[34n]]);
        await closed;
        assert.equal(writer.closed, true);
        console.log(JSON.stringify({
            package: '@monsqlize/sqlite-native', kind: 'W03 foundation package', host: target, node: process.version,
            sqliteSource: native.sourceId, installedTarball: true, crud: true, inFlightInterrupt: true,
            installedBindingSha256: build.artifacts.binding,
            installedShellSha256: build.artifacts.shell, engineBuildHash: build.engineBuildHash,
            independentShellRead: true,
            nativeLeaseCommitDeadline: true,
            incompatibleRuntimeRejectedBeforeOpen: Boolean(incompatibleBinding),
            runtimeCompileOptionsMatched: true, mismatchedAssetRejectedBeforeOpen: true,
            interruptedStatementLeftZeroRows: true, idleCancelDoesNotCarry: true, closeAfterSettlement: true,
            rejectedMultipleStatementsBeforePragmaSideEffects: true,
            staleTokenRejectedDuringSuccessor: true, packageSignalCancelsDespiteStoppedPropagation: true,
            realExtensionLoaded: true, opaqueNativeControl: true,
            opaquePublicNativeControl: true, foreignNativeAuthorityRejected: true,
            prequeueAdmissionVisible: true, settlementBarrierRequired: true, reservedTicketReplayRejected: true,
            legacyControlCannotCancelReservedOperation: true,
            temporaryHandoffBlocksHost: true, handoffRejectsPrequeuedWork: true, dirtyHandoffLeavesHostTransaction: true,
            formalLeaseBlocksHost: true, drainSettlesAdmittedWork: true, borrowedLeaseReturnsClean: true,
            ownedLeaseClosesConnection: true, dirtyBorrowedLeaseQuarantined: true,
            publicLeaseDrainsBeforeReturn: true, rejectedOwnershipTransferPreservesHost: true, claimedHostSkipsBindingGetters: true,
            namedMemorySharesLiveGeneration: true, lastMemoryOwnerDropsGeneration: true, privateMemoryIdentityIsolated: true,
            openFileHandleIdentityVerified: true,
            quarantinedOwnerCanExplicitlyClose: true, changedBorrowedConfigurationQuarantined: true, ownedQuarantineClosesResource: true,
            foreignNativeMemoryIdentityIsolated: true,
            reentrantBindingPreservesAdmissionOrder: true,
            statementScopedChangesAndRowid: true,
            reservedRawCannotBeReclaimed: true, nativeDeadlineStopsWithoutJsTimer: true,
        }));
    } finally {
        controller?.abort();
        if (control) {
            if (pending) {
                native.interrupt(control, 2n);
                await pending.catch(() => {});
            }
            await native.close(control);
        }
        if (reader) await reader.close();
        if (writer) await writer.close();
        assert.equal(path.dirname(scratch), root);
        fs.rmSync(scratch, { recursive: true, force: true });
    }
}

checkPackage().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
