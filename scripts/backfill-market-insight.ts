/**
 * S10 回填：补齐最近 N 个交易日的研判结果。
 *
 * 用途：功能上线当天，前端按日期翻历史时得**有东西可看**；
 * 也用于改了口径后重算一段区间（幂等 upsert，重跑安全）。
 *
 * 用法：
 *   node --import tsx scripts/backfill-market-insight.ts                 # 最近 20 个交易日
 *   node --import tsx scripts/backfill-market-insight.ts --last 60
 *   node --import tsx scripts/backfill-market-insight.ts --start 2026-11-01 --end 2026-11-30
 *   node --import tsx scripts/backfill-market-insight.ts --last 5 --dry
 */

import pool from '../src/core/db';
import { selectCells, type FrdCell } from '../src/modules/insight/claimEmission';
import {
    buildBaselineItem,
    buildInsight,
    prevBucketsAt,
    regimeStreak,
} from '../src/modules/insight/marketInsight';
import {
    loadBucketSeries,
    loadCells,
    loadPurgeMap,
    loadRarityMap,
    loadStates,
    seriesUpTo,
} from '../src/modules/insight/marketInsightSource';

const HORIZON_DAYS = 20;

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

async function main(): Promise<void> {
    const dry = hasFlag('dry');
    const last = Number(arg('last') ?? '20');
    if (!Number.isInteger(last) || last <= 0) throw new Error('--last 必须是正整数');

    const dates = await resolveDates(last, arg('start'), arg('end'));
    if (dates.length === 0) {
        console.log('[回填] 区间内没有 state_daily，先跑状态构建');
        await pool.end();
        return;
    }

    const [states, rarityMap, purgeMap, series] = await Promise.all([
        loadStates(dates[0], dates[dates.length - 1]),
        loadRarityMap(dates),
        loadPurgeMap(dates),
        loadBucketSeries(dates[dates.length - 1]),
    ]);

    // spec 可能跨版本（例如 v1 重算前后），按版本各取一次格子
    const specs = [...new Set(states.map((s) => s.specVersion))];
    const cellsBySpec = new Map<string, FrdCell[]>();
    for (const spec of specs) cellsBySpec.set(spec, await loadCells(spec));

    console.log(`[回填] ${dates[0]} ~ ${dates[dates.length - 1]}  共 ${dates.length} 个交易日  spec=${specs.join(',')}${dry ? '  （--dry 不写库）' : ''}`);

    const rows: Array<{ date: string; payload: unknown; spec: string }> = [];
    for (const state of states) {
        const cells = cellsBySpec.get(state.specVersion) ?? [];
        const history = seriesUpTo(series, state.date);
        const baseline = selectCells(cells, state.buckets, HORIZON_DAYS).map(buildBaselineItem);
        const insight = buildInsight({
            state,
            rarity: rarityMap.get(state.date) ?? null,
            purge: purgeMap.get(state.date) ?? null,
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
