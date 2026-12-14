/**
 * S10 回填：补齐最近 N 个交易日的研判结果。
 *
 * 用途：功能上线当天，前端按日期翻历史时得**有东西可看**；
 * 也用于改了口径后重算一段区间（幂等 upsert，重跑安全）。
 *
 * S12/M2：基线不再读 `forward_return_dist`（那是"今天"的分布）；
 * 改为逐日 `cellsAt` 现场重算 PIT 格子 —— 12-01 的结论只能看到 12-01 及以前
 * 已实现的样本，否则就是用未来行情解释过去。
 *
 * M4 正式样本边界：本脚本只做历史回填，**不生成正式 M4 样本**。
 * 它不写 case.json/slot.json/manifest.json，也不调用 m4Archive / 读取
 * AISTOCK_M4_ARCHIVE_ROOT——回填发生在事后，无法证明某行版本在 cutoff 前可读，
 * 不能作为正式准入样本；正式样本只来自 build-market-insight.ts 的当日写入留档。
 *
 * 用法：
 *   node --import tsx scripts/backfill-market-insight.ts                 # 最近 20 个交易日
 *   node --import tsx scripts/backfill-market-insight.ts --last 60
 *   node --import tsx scripts/backfill-market-insight.ts --start 2026-11-01 --end 2026-11-30
 *   node --import tsx scripts/backfill-market-insight.ts --last 5 --dry
 */

import pool from '../src/core/db';
import { assertBackfillWindow, assertIndexCoverage } from '../src/modules/insight/backfillGuard';
import {
    buildBaselineItem,
    buildInsight,
    prevBucketsAt,
    regimeStreak,
    type PurgeFacts,
} from '../src/modules/insight/marketInsight';
import {
    loadAllPurge,
    loadAllStates,
    loadBucketSeries,
    loadIndexDaily,
    loadRarityMap,
    loadStates,
    seriesUpTo,
} from '../src/modules/insight/marketInsightSource';
import { cellsAt, selectBaselineCells, type PitInputs } from '../src/modules/insight/pitBaseline';

const HORIZON_DAYS = 20;
/** 回填窗口上限：超过就不是"补几天"，而是"重算历史"，应走独立工单 */
const MAX_BACKFILL_DAYS = 60;

function arg(n: string): string | null {
    const i = process.argv.indexOf(`--${n}`);
    if (i < 0) return null;
    const v = process.argv[i + 1];
    return v && !v.startsWith('--') ? v : null;
}

const hasFlag = (n: string): boolean => process.argv.includes(`--${n}`);

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

async function resolveDates(last: number, start: string | null, end: string | null): Promise<string[]> {
    if (start !== null || end !== null) {
        if (start === null || end === null) throw new Error('--start 与 --end 必须同时给');
        if (!DATE_RE.test(start) || !DATE_RE.test(end)) throw new Error('--start/--end 必须是 YYYY-MM-DD');
        const r = await pool.query(
            `SELECT trade_date::text AS d FROM state_daily
              WHERE trade_date BETWEEN $1::date AND $2::date ORDER BY trade_date ASC`,
            [start, end],
        );
        return r.rows.map((x) => x.d);
    }
    const r = await pool.query(
        `SELECT trade_date::text AS d FROM state_daily ORDER BY trade_date DESC LIMIT $1`,
        [last],
    );
    return r.rows.map((x) => x.d).reverse();
}

/**
 * 取 ≤ date 的最近一条出清，口径与 loadLatestPurgeOnOrBefore 一致：
 * 两融 T+1，出清行天然早一天；超过 maxLagDays 个自然日仍无行按缺失处理。
 * 批量回填已把全表读进 Map，这里是内存回看，不逐日发 SQL（避免 N+1）。
 */
function purgeOnOrBefore(
    byDate: Map<string, PurgeFacts>,
    date: string,
    maxLagDays = 7,
): PurgeFacts | null {
    const base = Date.parse(`${date}T00:00:00Z`);
    for (let lag = 0; lag <= maxLagDays; lag += 1) {
        const key = new Date(base - lag * 86400000).toISOString().slice(0, 10);
        const hit = byDate.get(key);
        if (hit) return hit;
    }
    return null;
}

async function main(): Promise<void> {
    const dry = hasFlag('dry');
    const last = Number(arg('last') ?? '20');
    if (!Number.isInteger(last) || last <= 0) throw new Error('--last 必须是正整数');

    const dates = await resolveDates(last, arg('start'), arg('end'));
    // 超窗一次要跑几小时且会改写一大段历史，必须在读库/写库之前拒绝
    assertBackfillWindow(dates, MAX_BACKFILL_DAYS);

    if (dates.length === 0) {
        console.log('[回填] 区间内没有 state_daily，先跑状态构建');
        await pool.end();
        return;
    }

    // PIT 需要全序列（cutoff 之前的历史都是样本），区间状态另取一份带完整字段的行
    const [states, rarityMap, purgeByDate, series, allStates, indexPct] = await Promise.all([
        loadStates(dates[0], dates[dates.length - 1]),
        loadRarityMap(dates),
        loadAllPurge(),
        loadBucketSeries(dates[dates.length - 1]),
        loadAllStates(),
        loadIndexDaily(),
    ]);

    // 缺指数日直接失败：cellsAt 对取不到的日期会按 pct=0 处理，那会把缺日当平盘样本
    assertIndexCoverage(allStates, indexPct);
    const pit: PitInputs = { states: allStates, indexPct };

    console.log(
        `[回填] ${dates[0]} ~ ${dates[dates.length - 1]}  共 ${dates.length} 个交易日` +
        `${dry ? '  （--dry 不写库）' : ''}`,
    );

    const rows: Array<{ date: string; payload: unknown; spec: string }> = [];
    for (const state of states) {
        // PIT：只用 ≤ state.date 且 h 日窗口完整的样本重算当日基线
        const cells = cellsAt(pit, state.date, HORIZON_DAYS);
        const history = seriesUpTo(series, state.date);
        // 研判层专用选择器：PIT 格子 CI 恒 null，不能套 claim 发射的 CI 门槛
        const baseline = selectBaselineCells(cells, state.buckets, HORIZON_DAYS).map(buildBaselineItem);
        const insight = buildInsight({
            state,
            rarity: rarityMap.get(state.date) ?? null,
            purge: purgeOnOrBefore(purgeByDate, state.date),
            baseline,
            regimeDays: regimeStreak(history),
            prev: prevBucketsAt(history),
        });
        rows.push({ date: insight.date, payload: insight, spec: insight.spec_version });
        console.log(
            `  ${insight.date}  ${insight.regime.label}（第 ${insight.regime.days} 天）` +
            `  基线 ${insight.baseline.length} 条` +
            `${insight.conflict ? '  ⚠ 有矛盾' : ''}` +
            `${insight.degraded.length ? `  缺 ${insight.degraded.join('/')}` : ''}`,
        );
    }

    if (dry) {
        console.log(`[回填] 干跑完成：将写 ${rows.length} 行`);
        await pool.end();
        return;
    }

    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        for (const row of rows) {
            await client.query(
                `INSERT INTO market_insight_daily (trade_date, payload, spec_version)
                 VALUES ($1::date, $2::jsonb, $3)
                 ON CONFLICT (trade_date) DO UPDATE
                    SET payload = EXCLUDED.payload,
                        spec_version = EXCLUDED.spec_version,
                        computed_at = now()`,
                [row.date, JSON.stringify(row.payload), row.spec],
            );
        }
        await client.query('COMMIT');
    } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
    } finally {
        client.release();
    }

    console.log(`[回填] 写入 ${rows.length} 行（幂等，可重跑）`);
    await pool.end();
}

main().catch(async (e) => {
    console.error('[回填] 失败：', e instanceof Error ? e.message : e);
    await pool.end().catch(() => undefined);
    process.exit(1);
});
