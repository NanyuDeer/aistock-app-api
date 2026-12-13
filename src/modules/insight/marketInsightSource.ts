/**
 * 研判层的取数（日链脚本与回填脚本共用）。
 *
 * 抽出来的原因：日链每天取一天、回填一次取几十天，如果各写一套 SQL，
 * 两边对「缺数据怎么算」「spec_version 怎么选」迟早会漂。这里只负责读，判断全在 marketInsight.ts。
 */
import pool from '../../core/db';
import type { FrdCell } from './claimEmission';
import type { PurgeFacts, RarityFacts, StateFacts } from './marketInsight';

const num = (v: unknown): number | null => {
    if (v === null || v === undefined) return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
};

const bucket = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

/**
 * 按 date 去重（同 date 只留第一条）。
 *
 * 同一天出现两行会让该交易日变成两个样本：前瞻收益被重复计入、块代表法多算一块。
 * 表上 trade_date 本应是主键，这里是读侧兜底——宁可少一个伪样本，不可多。
 */
function dedupeByDate<T extends { date: string }>(rows: T[]): T[] {
    const seen = new Set<string>();
    const out: T[] = [];
    for (const r of rows) {
        if (seen.has(r.date)) continue;
        seen.add(r.date);
        out.push(r);
    }
    return out;
}

/** 区间内的状态（升序）；from/to 为 YYYY-MM-DD，闭区间 */
export async function loadStates(from: string, to: string): Promise<StateFacts[]> {
    const r = await pool.query(
        `SELECT trade_date::text AS d, traded_count, breadth_up_ratio, breadth_median_pct,
                limit_up_count, limit_down_count, ew_ret,
                bucket_breadth, bucket_limit, bucket_momentum, bucket_vol, bucket_margin, bucket_dispersion,
                spec_version,
                -- 行版本溯源：同一次读取取原值，保留微秒（PG 文本直出，不经 JS Date）
                computed_at::text AS computed_at
           FROM state_daily
          WHERE trade_date BETWEEN $1::date AND $2::date
          ORDER BY trade_date ASC`,
        [from, to],
    );
    return r.rows.map((x) => ({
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
        computedAt: x.computed_at === null ? null : String(x.computed_at),
    }));
}

/**
 * 全量状态档位（升序，按 date 去重）——PIT 基线重算的输入。
 *
 * PIT 要求「cutoff 之前的所有样本」，所以不能只读回填区间：区间外的历史同样是
 * cutoff 当天能看到的样本。一次性读回内存，逐日 `cellsAt` 只做切片。
 */
export async function loadAllStates(): Promise<Array<{ date: string; buckets: Record<string, number | null> }>> {
    const r = await pool.query(
        `SELECT trade_date::text AS d, bucket_breadth, bucket_limit, bucket_momentum,
                bucket_vol, bucket_margin, bucket_dispersion
           FROM state_daily
          ORDER BY trade_date ASC`,
    );
    return dedupeByDate(r.rows.map((x) => ({
        date: String(x.d),
        buckets: {
            breadth: bucket(x.bucket_breadth),
            limit: bucket(x.bucket_limit),
            momentum: bucket(x.bucket_momentum),
            vol: bucket(x.bucket_vol),
            margin: bucket(x.bucket_margin),
            dispersion: bucket(x.bucket_dispersion),
        },
    })));
}

/**
 * 沪深300 全量日收益（小数，升序，按 date 去重）——PIT 基线的前瞻收益来源。
 *
 * `pct_chg` 是百分数（1.23 表示 +1.23%），这里统一除以 100 转小数。
 * pct_chg 为 NULL 的行按缺失处理（不进序列），由 `assertIndexCoverage` 兜底报错；
 * 不能 `Number(null)=0` 当平盘，那会把缺日伪装成 0 涨跌。
 */
export async function loadIndexDaily(): Promise<Array<{ date: string; pct: number }>> {
    const r = await pool.query(
        `SELECT trade_date::text AS d, (pct_chg / 100.0)::float8 AS pct
           FROM index_daily
          WHERE ts_code = '000300.SH'
          ORDER BY trade_date ASC`,
    );
    const rows: Array<{ date: string; pct: number }> = [];
    for (const x of r.rows) {
        const pct = num(x.pct);
        if (pct === null) continue;
        rows.push({ date: String(x.d), pct });
    }
    return dedupeByDate(rows);
}

export async function loadRarityMap(dates: string[]): Promise<Map<string, RarityFacts>> {
    const out = new Map<string, RarityFacts>();
    if (dates.length === 0) return out;
    const r = await pool.query(
        `SELECT trade_date::text AS d, breadth_rank::float8 AS breadth_rank,
                limit_rank::float8 AS limit_rank, window_days
           FROM state_rarity_daily
          WHERE trade_date = ANY($1::date[])`,
        [dates],
    );
    for (const x of r.rows) {
        out.set(x.d, {
            breadthRank: Number(x.breadth_rank),
            limitRank: Number(x.limit_rank),
            windowDays: Number(x.window_days),
        });
    }
    return out;
}

/** 两融口径与 build-margin-purge.ts 一致：只取沪深两市，融资融券余额 */
const MARGIN_EXCHANGES = ['SSE', 'SZSE'];

/**
 * 两融余额逐日变动：sum(rzrqye) 当日 / 前一交易日 − 1。
 *
 * 与出清状态机读同一条余额序列（SSE+SZSE），保证「余额位置」的回撤与「资金动向」
 * 的变动说的是同一件东西。LAG 必须覆盖全表再筛日期——若先按 dates 过滤，
 * 区间的第一天会拿不到前一交易日，变动被误判为缺失。
 * 缺前值（最早一行 / rzrqye 为 NULL）给 null，**不填 0**：0 会被读成「没动」。
 */
async function loadBalanceDeltaMap(dates: string[] | null): Promise<Map<string, number | null>> {
    const r = await pool.query(
        `WITH bal AS (
             SELECT trade_date, sum(rzrqye)::float8 AS b
               FROM margin_daily
              WHERE exchange_id = ANY($2::text[])
              GROUP BY trade_date
         ), delta AS (
             SELECT trade_date,
                    b / NULLIF(LAG(b) OVER (ORDER BY trade_date), 0) - 1 AS delta
               FROM bal
         )
         SELECT trade_date::text AS d, delta
           FROM delta
          WHERE $1::date[] IS NULL OR trade_date = ANY($1::date[])`,
        [dates, MARGIN_EXCHANGES],
    );
    const out = new Map<string, number | null>();
    for (const x of r.rows) out.set(String(x.d), num(x.delta));
    return out;
}

export async function loadPurgeMap(dates: string[]): Promise<Map<string, PurgeFacts>> {
    const out = new Map<string, PurgeFacts>();
    if (dates.length === 0) return out;
    const [r, deltas] = await Promise.all([
        pool.query(
            `SELECT trade_date::text AS d, phase, drawdown::float8 AS drawdown,
                    episode_id, episode_days, event_kind
               FROM margin_purge_daily
              WHERE trade_date = ANY($1::date[])`,
            [dates],
        ),
        loadBalanceDeltaMap(dates),
    ]);
    for (const x of r.rows) {
        out.set(x.d, {
            as_of: String(x.d),
            phase: String(x.phase) as PurgeFacts['phase'],
            drawdown: num(x.drawdown),
            episodeId: num(x.episode_id),
            episodeDays: num(x.episode_days),
            eventKind: (x.event_kind ?? null) as PurgeFacts['eventKind'],
            balanceDeltaPct: deltas.get(String(x.d)) ?? null,
        });
    }
    return out;
}

/**
 * 取 ≤ date 的最近一条出清（两融 T+1 的正式读法）。
 *
 * 为什么不能精确匹配当日：`margin_daily` 由交易所 T+1 发布，日链跑在当日收盘后，
 * 所以 `margin_purge_daily` **永远比 state_daily 晚一天**。精确匹配会让研判每天
 * 都 `degraded=['purge']`，把「两融本来就是 T-1」误报成「数据缺失」——
 * 2026-12-01~04 连续四天就是这么报的。
 *
 * 超过 maxLagDays 仍没有行才算真缺（返回 null，由上层进 degraded）。
 */
export async function loadLatestPurgeOnOrBefore(
    date: string,
    maxLagDays = 7,
): Promise<PurgeFacts | null> {
    const r = await pool.query(
        `SELECT trade_date::text AS d, phase, drawdown::float8 AS drawdown,
                episode_id, episode_days, event_kind
           FROM margin_purge_daily
          WHERE trade_date <= $1::date
          ORDER BY trade_date DESC
          LIMIT 1`,
        [date],
    );
    const x = r.rows[0];
    if (!x) return null;
    const lagMs = Date.parse(`${date}T00:00:00Z`) - Date.parse(`${x.d}T00:00:00Z`);
    if (lagMs > maxLagDays * 86400000) return null;
    const deltas = await loadBalanceDeltaMap([String(x.d)]);
    return {
        as_of: String(x.d),
        phase: String(x.phase) as PurgeFacts['phase'],
        drawdown: num(x.drawdown),
        episodeId: num(x.episode_id),
        episodeDays: num(x.episode_days),
        eventKind: (x.event_kind ?? null) as PurgeFacts['eventKind'],
        balanceDeltaPct: deltas.get(String(x.d)) ?? null,
    };
}

/**
 * 全量出清行（升序）按日期建 Map。
 *
 * 批量回填要「≤ 当日最近一条」：逐日调 `loadLatestPurgeOnOrBefore` 是 N 次 SQL，
 * 一次读全表在内存里回看即可（见脚本的 purgeOnOrBefore）。
 */
export async function loadAllPurge(): Promise<Map<string, PurgeFacts>> {
    const [r, deltas] = await Promise.all([
        pool.query(
            `SELECT trade_date::text AS d, phase, drawdown::float8 AS drawdown,
                    episode_id, episode_days, event_kind
               FROM margin_purge_daily
              ORDER BY trade_date ASC`,
        ),
        loadBalanceDeltaMap(null),
    ]);
    const out = new Map<string, PurgeFacts>();
    for (const x of r.rows) {
        out.set(String(x.d), {
            as_of: String(x.d),
            phase: String(x.phase) as PurgeFacts['phase'],
            drawdown: num(x.drawdown),
            episodeId: num(x.episode_id),
            episodeDays: num(x.episode_days),
            eventKind: (x.event_kind ?? null) as PurgeFacts['eventKind'],
            balanceDeltaPct: deltas.get(String(x.d)) ?? null,
        });
    }
    return out;
}

/** ALL 段的候选格子（不筛 status/CI，筛在 marketInsight 侧规则里） */
export async function loadCells(specVersion: string): Promise<FrdCell[]> {
    const r = await pool.query(
        `SELECT dim, bucket, horizon, caliber, status, n_eff,
                p25::float8 AS p25, p50::float8 AS p50, p75::float8 AS p75,
                prob_up::float8 AS prob_up,
                prob_up_low::float8 AS prob_up_low, prob_up_high::float8 AS prob_up_high,
                ci_low::float8 AS ci_low, ci_high::float8 AS ci_high,
                date_min::text AS date_min, date_max::text AS date_max
           FROM forward_return_dist
          WHERE segment = 'ALL' AND horizon = 20 AND caliber = ANY($1::text[])
            AND spec_version = $2
          ORDER BY dim, bucket, caliber`,
        [['ew_all', 'hs300'], specVersion],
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

export interface BucketRow { date: string; breadth: number | null; margin: number | null }

/** 截至 untilDate 的全部档位序列（升序）——只为算「连续几天」和「一周前」 */
export async function loadBucketSeries(untilDate: string): Promise<BucketRow[]> {
    const r = await pool.query(
        `SELECT trade_date::text AS d, bucket_breadth, bucket_margin
           FROM state_daily WHERE trade_date <= $1::date
          ORDER BY trade_date ASC`,
        [untilDate],
    );
    return r.rows.map((x) => ({
        date: x.d,
        breadth: bucket(x.bucket_breadth),
        margin: bucket(x.bucket_margin),
    }));
}

/** 把序列截到某一天（含），只留最近 window 条 */
export function seriesUpTo(series: BucketRow[], date: string, window = 61): Array<{ breadth: number | null; margin: number | null }> {
    let end = series.length - 1;
    while (end >= 0 && series[end].date > date) end -= 1;
    if (end < 0) return [];
    const start = Math.max(0, end - window + 1);
    return series.slice(start, end + 1).map((p) => ({ breadth: p.breadth, margin: p.margin }));
}
