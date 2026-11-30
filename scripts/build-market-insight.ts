/**
 * S10：市场洞见研判层 v1 —— 每天把「状态 + 基线 + 约束」组装成一条结构化洞察。
 *
 * 设计：docs/superpowers/specs/2026-11-30-market-insight-judgment-design.md
 *
 * 它不产生新事实，只做组装与措辞：输入全是 S 线已经算好的东西
 * （state_daily / forward_return_dist / margin_purge_daily / state_rarity_daily）。
 * 不调 LLM、不做方向预测——可回放、可审计。
 *
 * 用法：
 *   node --import tsx scripts/build-market-insight.ts
 *   node --import tsx scripts/build-market-insight.ts --date 2026-11-30
 *   node --import tsx scripts/build-market-insight.ts --date 2026-11-30 --dry
 */

import pool from '../src/core/db';
import { selectCells, type FrdCell } from '../src/modules/insight/claimEmission';
import {
    buildBaselineItem,
    buildInsight,
    classifyRegime,
    type PrevBuckets,
    type PurgeFacts,
    type RarityFacts,
    type StateFacts,
} from '../src/modules/insight/marketInsight';

const HORIZON_DAYS = 20;
const SEGMENT = 'ALL';
const CALIBERS = ['ew_all', 'hs300'];
const MIN_RARITY_WINDOW = 250;

function arg(n: string): string | null {
    const i = process.argv.indexOf(`--${n}`);
    if (i < 0) return null;
    const v = process.argv[i + 1];
    return v && !v.startsWith('--') ? v : null;
}

const hasFlag = (n: string): boolean => process.argv.includes(`--${n}`);

const num = (v: unknown): number | null => {
    if (v === null || v === undefined) return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
};

async function loadState(date: string): Promise<StateFacts | null> {
    const r = await pool.query(
        `SELECT trade_date::text AS d, traded_count, breadth_up_ratio, breadth_median_pct,
                limit_up_count, limit_down_count, ew_ret,
                bucket_breadth, bucket_limit, bucket_momentum, bucket_vol, bucket_margin, bucket_dispersion,
                spec_version
           FROM state_daily WHERE trade_date = $1::date`,
        [date],
    );
    if (r.rowCount === 0) return null;
    const x = r.rows[0];
    const bucket = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
    return {
        date: x.d,
        traded: Number(x.traded_count),
        upRatio: Number(x.breadth_up_ratio),
        medianPct: Number(x.breadth_median_pct),
        limitUp: Number(x.limit_up_count),
        limitDown: Number(x.limit_down_count),
        ewRet: Number(x.ew_ret),
        buckets: {
            breadth: bucket(x.bucket_breadth),
            limit: bucket(x.bucket_limit),
            momentum: bucket(x.bucket_momentum),
            vol: bucket(x.bucket_vol),
            margin: bucket(x.bucket_margin),
            dispersion: bucket(x.bucket_dispersion),
        },
        specVersion: String(x.spec_version),
    };
}

async function loadRarity(date: string): Promise<RarityFacts | null> {
    const r = await pool.query(
        `SELECT breadth_rank::float8 AS breadth_rank, limit_rank::float8 AS limit_rank, window_days
           FROM state_rarity_daily WHERE trade_date = $1::date`,
        [date],
    );
    if (r.rowCount === 0) return null;
    const x = r.rows[0];
    return {
        breadthRank: Number(x.breadth_rank),
        limitRank: Number(x.limit_rank),
        windowDays: Number(x.window_days),
    };
}

async function loadPurge(date: string): Promise<PurgeFacts | null> {
    const r = await pool.query(
        `SELECT phase, drawdown::float8 AS drawdown, episode_id, episode_days, event_kind
           FROM margin_purge_daily WHERE trade_date = $1::date`,
        [date],
    );
    if (r.rowCount === 0) return null;
    const x = r.rows[0];
    return {
        phase: String(x.phase) as PurgeFacts['phase'],
        drawdown: num(x.drawdown),
        episodeId: num(x.episode_id),
        episodeDays: num(x.episode_days),
        eventKind: (x.event_kind ?? null) as PurgeFacts['eventKind'],
    };
}

interface HistoryRow { breadth: number | null; margin: number | null }

/** 取最近 60 个交易日（升序），用于算局面持续天数与一周前对比 */
async function loadHistory(date: string): Promise<HistoryRow[]> {
    const r = await pool.query(
        `SELECT bucket_breadth, bucket_margin
           FROM state_daily WHERE trade_date <= $1::date
          ORDER BY trade_date DESC LIMIT 60`,
        [date],
    );
    return r.rows.reverse().map((x) => ({
        breadth: x.bucket_breadth === null || x.bucket_breadth === undefined ? null : Number(x.bucket_breadth),
        margin: x.bucket_margin === null || x.bucket_margin === undefined ? null : Number(x.bucket_margin),
    }));
}

/** 当前局面连续了多少个交易日（含今天） */
export function regimeStreak(history: HistoryRow[]): number {
    if (history.length === 0) return 0;
    const last = history[history.length - 1];
    const current = classifyRegime(last.breadth, last.margin).id;
    let days = 0;
    for (let i = history.length - 1; i >= 0; i -= 1) {
        if (classifyRegime(history[i].breadth, history[i].margin).id !== current) break;
        days += 1;
    }
    return days;
}

/** 5 个交易日前的档位；不足 6 天返回 null */
function prevOf(history: HistoryRow[], back = 5): PrevBuckets | null {
    const i = history.length - 1 - back;
    if (i < 0) return null;
    return { breadth: history[i].breadth, margin: history[i].margin };
}

async function loadCells(specVersion: string): Promise<FrdCell[]> {
    const r = await pool.query(
        `SELECT dim, bucket, horizon, caliber, status, n_eff,
                p25::float8 AS p25, p50::float8 AS p50, p75::float8 AS p75,
                prob_up::float8 AS prob_up,
                prob_up_low::float8 AS prob_up_low, prob_up_high::float8 AS prob_up_high,
                ci_low::float8 AS ci_low, ci_high::float8 AS ci_high,
                date_min::text AS date_min, date_max::text AS date_max
           FROM forward_return_dist
          WHERE segment = $1 AND horizon = $2
            AND caliber = ANY($3::text[])
            AND spec_version = $4`,
        [SEGMENT, HORIZON_DAYS, CALIBERS, specVersion],
    );
    return r.rows.map((x) => ({
        dim: String(x.dim),
        bucket: Number(x.bucket),
        horizon: Number(x.horizon),
        caliber: String(x.caliber),
        status: String(x.status),
        nEff: Number(x.n_eff),
        p25: Number(x.p25),
        p50: Number(x.p50),
        p75: Number(x.p75),
        probUp: Number(x.prob_up),
        probUpLow: num(x.prob_up_low),
        probUpHigh: num(x.prob_up_high),
        ciLow: num(x.ci_low),
        ciHigh: num(x.ci_high),
        dateMin: String(x.date_min),
        dateMax: String(x.date_max),
    }));
}

async function main(): Promise<void> {
    const dry = hasFlag('dry');
    let date = arg('date');

    if (!date) {
        const r = await pool.query('SELECT max(trade_date)::text AS d FROM state_daily');
        date = r.rows[0]?.d;
        if (!date) throw new Error('state_daily 为空，先跑 build-state-daily.ts');
    }

    const state = await loadState(date as string);
    if (!state) throw new Error(`${date} 的 state_daily 不存在，先跑状态构建`);

    const [rarity, purge, cells, history] = await Promise.all([
        loadRarity(date as string),
        loadPurge(date as string),
        loadCells(state.specVersion),
        loadHistory(date as string),
    ]);

    const baseline = selectCells(cells, state.buckets, HORIZON_DAYS).map(buildBaselineItem);
    const insight = buildInsight({
        state, rarity, purge, baseline,
        regimeDays: regimeStreak(history),
        prev: prevOf(history),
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

    await pool.query(
        `INSERT INTO market_insight_daily (trade_date, payload, spec_version)
         VALUES ($1::date, $2::jsonb, $3)
         ON CONFLICT (trade_date) DO UPDATE
            SET payload = EXCLUDED.payload,
                spec_version = EXCLUDED.spec_version,
                computed_at = now()`,
        [insight.date, JSON.stringify(insight), insight.spec_version],
    );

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
