import pool from '../../core/db';
import { shanghaiDay, prepareSnapshots, saveSnapshots, SNAPSHOT_SUPPLIER, isValidCalendarDate } from './macroSnapshotService';

const DAY = 86_400_000;
export { shanghaiDay };

export function snapshotWindow(start: string) {
    if (!isValidCalendarDate(start)) throw new Error('invalid calendar day');
    return { start, end: new Date(Date.parse(start) + 8 * DAY).toISOString().slice(0, 10) };
}

/** 加载与保存均可能失败。零条有效观测也要重试，但 forecast 为空的观测是有效行。 */
export async function runSnapshotJob(
    day = shanghaiDay(),
    isBackfill = false,
    prepare = prepareSnapshots,
    wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)),
    save = saveSnapshots,
) {
    const window = snapshotWindow(day);
    let batch: Awaited<ReturnType<typeof prepareSnapshots>> | undefined;
    for (let attempt = 1; attempt <= 4; attempt++) {
        try {
            if (!batch) {
                const response = await prepare({ ...window, isBackfill });
                if (response.rows.length === 0) throw new Error('窗口内没有有效观测');
                batch = response;
            }
            const { rows, ...metadata } = batch;
            const result = { ...metadata, written: await save(rows) };
            console.log(`[MacroSnapshot] day=${day} backfill=${rows[0].isBackfill} attempt=${attempt} batch=${result.batchId} observed_at=${result.observedAt} rows=${result.candidateRows} written=${result.written}`);
            return result;
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            console.error(`[MacroSnapshot] day=${day} attempt=${attempt}/4 ${message}`);
            if (attempt < 4) await wait(5 * 60_000);
        }
    }
    console.error(`[ALERT] [MacroSnapshot] day=${day} backfill=${isBackfill} 抓取或写入连续失败，重试已耗尽`);
    return null;
}

/** 独立于采集回调，可由外部监控单独执行。不能用补跑或旧表行掩盖漏跑。 */
export async function checkSnapshotDay(day = shanghaiDay()): Promise<boolean> {
    try {
        const { rows } = await pool.query<{ total: number }>(
            `SELECT count(*)::int AS total FROM macro_expectation_snapshots
              WHERE supplier = $1 AND NOT is_backfill
                AND observed_at >= ($2::date::timestamp AT TIME ZONE 'Asia/Shanghai')
                AND observed_at < (($2::date + 1)::timestamp AT TIME ZONE 'Asia/Shanghai')`,
            [SNAPSHOT_SUPPLIER, day],
        );
        if (!(rows[0]?.total > 0)) throw new Error('当日常规快照为 0，可能漏跑');
        console.log(`[MacroSnapshot] day=${day} regular_rows=${rows[0].total}`);
        return true;
    } catch (error) {
        console.error(`[ALERT] [MacroSnapshot] day=${day} 巡检失败`, error);
        return false;
    }
}

/** 只统计已结束的 SSE 交易日。LEFT JOIN 使漏跑日也保留在报告中。 */
export async function snapshotReport(before = shanghaiDay()) {
    const { rows } = await pool.query<{ day: string; regular: number; forecasts: number; backfills: number }>(
        `WITH days AS (
            SELECT cal_date FROM trading_calendar
             WHERE exchange = 'SSE' AND is_open AND cal_date < $1::date
             ORDER BY cal_date DESC LIMIT 5
        )
        SELECT to_char(d.cal_date, 'YYYY-MM-DD') AS day,
               count(s.id) FILTER (WHERE NOT s.is_backfill)::int AS regular,
               count(s.forecast_value) FILTER (WHERE NOT s.is_backfill)::int AS forecasts,
               count(s.id) FILTER (WHERE s.is_backfill)::int AS backfills
          FROM days d LEFT JOIN macro_expectation_snapshots s
            ON s.supplier = $2
           AND s.observed_at >= (d.cal_date::timestamp AT TIME ZONE 'Asia/Shanghai')
           AND s.observed_at < ((d.cal_date + 1)::timestamp AT TIME ZONE 'Asia/Shanghai')
         WHERE (SELECT count(*) FROM trading_calendar
                 WHERE exchange = 'SSE' AND cal_date >= (SELECT min(cal_date) FROM days)
                   AND cal_date < $1::date) = $1::date - (SELECT min(cal_date) FROM days)
         GROUP BY d.cal_date ORDER BY d.cal_date`,
        [before, SNAPSHOT_SUPPLIER],
    );
    return { before, rows, passed: rows.length === 5 && rows.every(row => row.regular > 0) };
}
