import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { MySQLExecutionControl } from '../../../src/adapters/mysql/execution-control';

test('MySQL commit still obeys the work deadline while queued for native dispatch', async () => {
    const controller = new MySQLExecutionControl(() => assert.fail('An undispatched commit must not isolate the connection'));
    const context = { operationId: 'queued', commitDeadlineMs: Date.now() + 100 };
    const work = controller.run(context, () => controller.dispatch('COMMIT', async () => {
        await delay(110);
        controller.captureCommand('COMMIT').start('Query');
    }), 'commit');
    await assert.rejects(work, error => {
        const proof = controller.failure(error, context);
        return proof?.code === 'QUERY_TIMEOUT' && proof.outcome === 'not-started' && !proof.unusable;
    });
});

test('MySQL work timing stops when the physical commit starts', async () => {
    const controller = new MySQLExecutionControl(() => assert.fail('The work timer must not isolate an already dispatched commit'));
    const context = { operationId: 'sent', commitDeadlineMs: Date.now() + 100 };
    await controller.run(context, () => controller.dispatch('COMMIT', async () => {
        controller.captureCommand('COMMIT').start('Query');
        await delay(110);
        controller.check();
        controller.settle('COMMIT', [{ serverStatus: 2 }]);
    }), 'commit');
});
