import assert from 'node:assert/strict';
import test from 'node:test';
import { StockTraceAlertOrchestrator } from '../StockTraceAlertOrchestrator';
import type { MovementViewV2 } from '../types';

const setting = 'STOCK_TRACE_MAJOR_CAUSE_NOTIFY_FROM';
const cutoff = '2026-12-11T12:00:00+08:00';
const movement: MovementViewV2 = {
    schemaVersion: 'movement-view-v2',
    eventId: 'event-1',
    artifactId: 'artifact-1',
    artifactVersion: 1,
    status: 'confirmed',
    alternatives: [],
    unresolvedQuestions: [],
    suggestedActions: [],
    evidenceCount: 1,
    generatedAt: '2026-12-11T13:00:00+08:00',
};

test('major-cause notification uses event time, including on historical replays', async (t) => {
    const previous = process.env[setting];
    t.after(() => {
        if (previous === undefined) delete process.env[setting];
        else process.env[setting] = previous;
    });

    const orchestrator = StockTraceAlertOrchestrator as unknown as {
        getEventContext: () => Promise<{ symbol: string; stockName: string; triggeredAt: Date } | null>;
        pushSecondary: (...args: unknown[]) => Promise<void>;
    };
    let eventTime: string | null = '2026-11-30T10:00:00+08:00';
    t.mock.method(orchestrator, 'getEventContext', async () =>
        eventTime === null ? null : { symbol: '003031', stockName: 'sample', triggeredAt: new Date(eventTime) },
    );
    const push = t.mock.method(orchestrator, 'pushSecondary', async (..._args: unknown[]) => {});
    const publish = () => StockTraceAlertOrchestrator.pushConfirmedMajorCause('event-1', 'artifact-1', movement);

    process.env[setting] = cutoff;
    await publish();
    await publish();
    assert.equal(push.mock.callCount(), 0);

    eventTime = cutoff;
    await publish();
    assert.equal(push.mock.callCount(), 1);
    assert.equal(push.mock.calls[0].arguments[1], 'a_grade_major_cause');

    eventTime = null;
    await publish();
    process.env[setting] = '2026-12-11T12:00:00';
    eventTime = '2026-12-11T13:00:00+08:00';
    await publish();
    assert.equal(push.mock.callCount(), 1);

    delete process.env[setting];
    eventTime = '2026-11-30T10:00:00+08:00';
    await publish();
    assert.equal(push.mock.callCount(), 2);
});
