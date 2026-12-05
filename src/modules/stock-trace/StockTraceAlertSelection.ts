import { z } from 'zod';
import pool from '../../core/db';
import { JOB_KIND } from './StockTraceJobService';

export const alertSelectionSchema = z.object({
    event_id: z.string().min(1).max(128).regex(/^[A-Za-z0-9_.:-]+$/),
    trigger_revision: z.number().int().positive().max(2147483647),
    analysis_version: z.string().min(1).max(32),
    snapshot_id: z.string().uuid(),
}).strict();

type Selection = z.infer<typeof alertSelectionSchema>;
type ShadowResult = { status: 'archived' | 'busy' | 'skipped' | 'failed'; reason: string; run_id?: string };

const responseSchema = z.object({
    status: z.enum(['archived', 'busy', 'skipped', 'failed']),
    reason: z.string(),
    run_id: z.string().optional(),
});

export async function triggerAlertShadow(selection: Selection): Promise<ShadowResult> {
    const token = process.env.INTERNAL_API_TOKEN || process.env.INTERNAL_TOKEN;
    const pythonUrl = process.env.PYTHON_AGENT_URL;
    if (!token || token === 'change-me-in-production' || !pythonUrl) {
        return { status: 'skipped', reason: 'shadow_relay_unconfigured' };
    }

    const { event_id, trigger_revision, analysis_version, snapshot_id } = selection;
    const matched = await pool.query<{ symbol: string }>(
        'SELECT s.trigger_event_json->>\'symbol\' AS symbol FROM stock_trace_snapshots s ' +
        'JOIN stock_trace_jobs j ON j.event_id = s.event_id AND j.trigger_revision = s.trigger_revision ' +
        'WHERE s.snapshot_id = $1 AND s.event_id = $2 AND s.trigger_revision = $3 ' +
        'AND j.analysis_version = $4 AND j.job_kind = $5 AND s.snapshot_stage = \'enriched\'',
        [snapshot_id, event_id, trigger_revision, analysis_version, JOB_KIND],
    );
    const symbol = matched.rows[0]?.symbol;
    if (!symbol || !/^\d{6}$/.test(symbol)) {
        return { status: 'skipped', reason: 'authoritative_job_or_snapshot_unavailable' };
    }

    try {
        const response = await fetch(pythonUrl.replace(/\/+$/, '') + '/api/agent/trace/stock/alert-shadow', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Internal-Token': token },
            body: JSON.stringify({
                symbol, snapshot_id, alert_event: { event_id, trigger_revision, analysis_version },
            }),
            signal: AbortSignal.timeout(75_000),
        });
        if (!response.ok) {
            return { status: 'failed', reason: 'shadow_relay_http_error' };
        }
        const parsed = responseSchema.safeParse(await response.json());
        return parsed.success ? parsed.data : { status: 'failed', reason: 'shadow_relay_invalid_response' };
    } catch {
        return { status: 'failed', reason: 'shadow_relay_unreachable' };
    }
}
