/**
 * S10：市场洞见研判层 —— 每天把「状态 + 基线 + 约束」组装成一条结构化洞察。
 *
 * 设计：docs/superpowers/specs/2026-11-30-market-insight-judgment-design.md
 *
 * 它不产生新事实，只做组装与措辞：输入全是 S 线已经算好的东西。
 * 不调 LLM、不做方向预测——可回放、可审计。
 *
 * 取数在 marketInsightSource（与回填脚本共用），判断在 marketInsight（纯函数）。
 *
 * 用法：
 *   node --import tsx scripts/build-market-insight.ts
 *   node --import tsx scripts/build-market-insight.ts --date 2026-11-30
 *   node --import tsx scripts/build-market-insight.ts --date 2026-11-30 --dry
 */

import pool from '../src/core/db';
import { selectCells } from '../src/modules/insight/claimEmission';
import { writeMarketInsightAndArchive } from '../src/modules/insight/m4Archive';
import {
    buildBaselineItem,
    buildInsight,
    prevBucketsAt,
    regimeStreak,
} from '../src/modules/insight/marketInsight';
import {
    loadBucketSeries,
    loadCells,
    loadLatestPurgeOnOrBefore,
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

async function main(): Promise<void> {
    const dry = hasFlag('dry');
    let date = arg('date');

    if (!date) {
        const r = await pool.query('SELECT max(trade_date)::text AS d FROM state_daily');
        date = r.rows[0]?.d;
        if (!date) throw new Error('state_daily 为空，先跑 build-state-daily.ts');
    }

    const [state] = await loadStates(date as string, date as string);
    if (!state) throw new Error(`${date} 的 state_daily 不存在，先跑状态构建`);

    const [rarityMap, purge, cells, series] = await Promise.all([
        loadRarityMap([state.date]),
        // 两融 T+1：取 ≤ 当日的最近一条，别用精确匹配（否则每天 degraded=['purge']）
        loadLatestPurgeOnOrBefore(state.date),
        loadCells(state.specVersion),
        loadBucketSeries(state.date),
    ]);

    const history = seriesUpTo(series, state.date);
    const baseline = selectCells(cells, state.buckets, HORIZON_DAYS).map(buildBaselineItem);
    const insight = buildInsight({
        state,
        rarity: rarityMap.get(state.date) ?? null,
        purge,
        baseline,
        regimeDays: regimeStreak(history),
        prev: prevBucketsAt(history),
    });

    console.log(`[研判] ${insight.date}  ${insight.regime.label}（第 ${insight.regime.days} 天）  ${insight.position.summary}`);
    if (insight.shift) console.log(`[研判] ${insight.shift}`);
    if (insight.conflict) console.log(`[研判] ⚠ ${insight.conflict}`);
    console.log(`[研判] 基线 ${insight.baseline.length} 条，缺失 ${insight.degraded.length ? insight.degraded.join('/') : '无'}`);

    if (dry) {
        console.log(JSON.stringify(insight, null, 2));
        await pool.end();
        return;
    }

    // 主链写入 + M4 自动留档共用同一个 PostgreSQL client；写入成功后归档失败不阻断主链
    const client = await pool.connect();
    try {
        await writeMarketInsightAndArchive(client, {
            tradeDate: insight.date,
            payload: insight as unknown as Record<string, unknown>,
            specVersion: insight.spec_version,
        });
    } finally {
        client.release();
    }

    console.log(`[研判] 现象：${insight.phenomenon}`);
    console.log(`[研判] 约束：${insight.constraint}`);
    console.log(`[研判] 失效：${insight.invalidation.join(' / ')}`);
    await pool.end();
}

main().catch(async (e) => {
    console.error('[研判] 失败：', e instanceof Error ? e.message : e);
    await pool.end().catch(() => undefined);
    process.exit(1);
});
