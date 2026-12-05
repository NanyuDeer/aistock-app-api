import assert from 'node:assert/strict';
import test from 'node:test';
import pool from '../../../core/db';
import { alertSelectionSchema, triggerAlertShadow } from '../StockTraceAlertSelection';

const selection = {
    event_id: 'mv:600519:2026-12-05:1:up',
    trigger_revision: 2,
    analysis_version: 'llm-stock-trace-v1',
    snapshot_id: '781a97e0-f4fa-481a-a56c-2dc6c467b535',
};

test('a legacy trace ID cannot stand in for an authoritative selection', () => {
    assert.equal(alertSelectionSchema.safeParse({ symbol: '600519', trace_id: 'stock-info:123' }).success, false);
});

test('relays only the exact job and enriched snapshot, with identity from storage', async (t) => {
    const original = { token: process.env.INTERNAL_API_TOKEN, url: process.env.PYTHON_AGENT_URL };
    process.env.INTERNAL_API_TOKEN = 'test-internal-token';
    process.env.PYTHON_AGENT_URL = 'http://127.0.0.1:8000/';
    t.after(() => {
        if (original.token === undefined) delete process.env.INTERNAL_API_TOKEN;
        else process.env.INTERNAL_API_TOKEN = original.token;
        if (original.url === undefined) delete process.env.PYTHON_AGENT_URL;
        else process.env.PYTHON_AGENT_URL = original.url;
    });

    const rows: Array<{ symbol: string }> = [];
    const lookup = t.mock.method(pool, 'query', async () => ({ rows }));
    const send = t.mock.method(globalThis, 'fetch', async () =>
        new Response(JSON.stringify({ status: 'archived', reason: 'completed', run_id: 'pilot' })),
    );
    assert.equal((await triggerAlertShadow(selection)).reason, 'authoritative_job_or_snapshot_unavailable');
    assert.equal(send.mock.callCount(), 0);
    assert.deepEqual(lookup.mock.calls[0].arguments[1], [
        selection.snapshot_id, selection.event_id, 2, selection.analysis_version, 'analyze',
    ]);
    rows.push({ symbol: '600519' });
    assert.equal((await triggerAlertShadow(selection)).status, 'archived');
    const [url, options] = send.mock.calls[0].arguments;
    assert.equal(url, 'http://127.0.0.1:8000/api/agent/trace/stock/alert-shadow');
    assert.deepEqual(JSON.parse(String((options as RequestInit).body)), {
        symbol: '600519',
        snapshot_id: selection.snapshot_id,
        alert_event: {
            event_id: selection.event_id,
            trigger_revision: 2,
            analysis_version: selection.analysis_version,
        },
    });
});
