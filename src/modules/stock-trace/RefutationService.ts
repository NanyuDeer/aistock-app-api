import pool from '../../core/db';
import { bindReport, submission } from './refutation';
import { StockTraceResultService } from './StockTraceResultService';
import { StockTraceSnapshotService } from './StockTraceSnapshotService';

export async function saveReview(input: unknown): Promise<boolean> {
    const parsed = submission.safeParse(input);
    if (!parsed.success) return false;
    const d = parsed.data;
    const original = await StockTraceResultService.getById(d.result_id);
    if (!original || original.validationStatus !== 'passed' || original.eventId !== d.event_id ||
        original.snapshotId !== d.snapshot_id || original.resultId !== d.result_id) return false;
    let report = null;
    if (d.result) {
        const snapshot = await StockTraceSnapshotService.getSnapshot(d.snapshot_id);
        if (!snapshot || snapshot.event_id !== d.event_id) return false;
        const event = snapshot.trigger_event_json as {triggeredAt: string};
        try {
            report = bindReport(d.result, snapshot.source_records as Parameters<typeof bindReport>[1],
                new Date(snapshot.captured_at as Date),
                new Date(event.triggeredAt),original.candidates,
                original.chains.find(x => x.chainId === original.primaryChainId)?.candidateId);
        } catch { return false; }
    }
    const saved = await pool.query(`
        INSERT INTO stock_trace_refutations(run_id,result_id,engine_version,model,report)
        VALUES ($1,$2,$3,$4,$5)
        ON CONFLICT (run_id) DO UPDATE SET report = COALESCE(stock_trace_refutations.report, EXCLUDED.report)
        WHERE stock_trace_refutations.result_id = EXCLUDED.result_id
        RETURNING run_id`,[d.run_id,d.result_id,d.engine_version,d.model,report]);
    return saved.rowCount === 1;
}

export async function readReviews(resultId: string) {
    const history = await pool.query(`
        SELECT run_id,created_at,report FROM stock_trace_refutations
        WHERE result_id = $1 ORDER BY created_at DESC LIMIT 20`,[resultId]);
    return history.rows;
}
