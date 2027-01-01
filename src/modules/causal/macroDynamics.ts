import pool from '../../core/db';
import { MACRO_SERIES } from './macroIndicators';
import { SNAPSHOT_SUPPLIER, toPitRow, type PitRow, type SnapshotDbRow } from './macroSnapshotService';
import type { MacroExpectationView } from './macroExpectationService';

const round = (n: number) => Number(n.toFixed(4));

/** 同一供应商，按 observed_at、id 倒序。空值、换期、换单位都不能跨过。 */
export function deriveDynamics(rows: PitRow[], n = 3) {
    const current = rows[0];
    const gap = current && current.actual !== null && current.forecast !== null
        ? round(current.actual - current.forecast) : null;
    const comparable = (row: PitRow) =>
        row.itemId === current.itemId && row.indicator === current.indicator &&
        row.seriesKey === current.seriesKey && row.period === current.period &&
        row.unit === current.unit && row.forecast !== null && !row.isBackfill;
    const delta = rows.length >= 2 && rows.slice(0, 2).every(comparable)
        ? round(current.forecast! - rows[1].forecast!) : null;
    const revision = delta === null ? 'insufficient' : delta > 0 ? 'up' : delta < 0 ? 'down' : 'flat';
    // 最小二乘斜率，横轴为从旧到新的观测序号，单位为指标单位/次。
    let slope: number | null = null;
    if (n >= 2 && rows.length >= n && rows.slice(0, n).every(comparable)) {
        const center = (n - 1) / 2;
        const numerator = rows.slice(0, n).reduce((sum, row, i) => sum + (center - i) * row.forecast!, 0);
        slope = Number((numerator * 12 / (n * (n * n - 1))).toFixed(8));
    }
    return { gap, delta, revision, slope };
}

/** 不从小时缓存回放。先按 cutoff 和来源过滤，再选统计期，避免补采旧月份顶掉新月份。 */
export async function readMacroDynamics(cutoff: Date, n = 3, live = false) {
    if (!Number.isInteger(n) || n < 2 || n > 30) throw new Error('invalid sample size');
    const result = await pool.query<SnapshotDbRow & { selected: string; importance: number | null }>(
        `WITH latest AS (
            SELECT DISTINCT ON (indicator) indicator, item_id, is_backfill
              FROM macro_expectation_snapshots
             WHERE supplier = $1 AND observed_at <= $2 AND indicator = ANY($3::text[])
               AND ($4::boolean OR NOT is_backfill)
             -- 八天内可能有两次周报。公布当天优先展示本周，避免被下周空预期遮住。
             ORDER BY indicator,
                      CASE WHEN indicator = 'US_JOBLESS'
                        AND (public_date AT TIME ZONE 'Asia/Shanghai')::date >=
                            ($2::timestamptz AT TIME ZONE 'Asia/Shanghai')::date
                        THEN public_date END ASC NULLS LAST,
                      period DESC, observed_at DESC, id DESC
        )
        SELECT l.indicator AS selected, s.id, s.item_id, s.series_key, s.indicator, s.period,
               s.observed_at, s.public_date, s.forecast_value, s.actual_value, s.revised_value,
               s.previous_value, s.unit, s.source_ref, s.is_backfill, s.importance
          FROM latest l
          CROSS JOIN LATERAL (
             SELECT * FROM macro_expectation_snapshots
              WHERE supplier = $1 AND item_id = l.item_id AND observed_at <= $2
                AND is_backfill = l.is_backfill
              ORDER BY observed_at DESC, id DESC LIMIT $5
          ) s
         ORDER BY l.indicator, s.observed_at DESC, s.id DESC`,
        [SNAPSHOT_SUPPLIER, cutoff.toISOString(), MACRO_SERIES.map(([, key]) => key), live, n],
    );
    const items = MACRO_SERIES.flatMap(([, indicator, name]) => {
        const entries = result.rows.filter(row => row.selected === indicator);
        const rows = entries.map(toPitRow);
        const latest = rows[0];
        if (!latest || latest.indicator !== indicator) return [];
        return [{
            indicator, name, period: latest.period, unit: latest.unit, previous: latest.previous,
            forecast: latest.forecast, actual: latest.actual, importance: entries[0].importance,
            publicDate: latest.publicDate?.toISOString() ?? null,
            observedAt: latest.observedAt.toISOString(), isBackfill: latest.isBackfill === true,
            ...deriveDynamics(rows, n),
        }];
    });
    return { cutoff: cutoff.toISOString(), sampleSize: n, items };
}

/** 归因接口保持原有输出形状，所有派生值来自截止时刻前的常规观测。 */
export async function querySnapshotExpectations(at: Date): Promise<Record<string, MacroExpectationView>> {
    const { items } = await readMacroDynamics(at);
    const output: Record<string, MacroExpectationView> = {};
    for (const { indicator, period, forecast, previous, actual, gap, importance, observedAt } of items) {
        if (importance === null || importance < 3) continue;
        output[indicator] = {
            period, previous, forecast, actual, gap, importance, asOf: observedAt,
            gapPct: gap !== null && forecast !== null && forecast !== 0 ? round(gap / Math.abs(forecast)) : null,
            basis: forecast === null ? 'previous_only' : 'forecast',
        };
    }
    return output;
}
