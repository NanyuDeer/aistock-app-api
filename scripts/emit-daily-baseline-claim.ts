/**
 * S5/S9：把当日状态与基线结论写进账本（state → evidence → claim）
 *
 * 设计：
 *   - S5 接线：docs/superpowers/specs/2026-11-25-baseline-claim-wiring-design.md
 *   - S9 扩面：docs/superpowers/specs/2026-11-30-claim-coverage-expansion-design.md
 * 前置：035（horizon）+ 038（margin_purge，仅日链顺序依赖）/ state_daily / forward_return_dist
 *
 * 【为什么从"只接一格"扩到"按规则挑格子"】
 *   S5 只接 `breadth 低档 × 20 日 × ew_all` 是为了先跑通链路，不是为了永远只记一句话。
 *   S7 的验证闭环上线后，瓶颈变成"样本攒得太慢"（1/3 的交易日才产一条，30 条要两年多）。
 *   现在按规则挑：ALL 段、20 日、status='ok'、且中位数的 bootstrap CI 排除 0 的格子，
 *   当日档位命中哪几个就发哪几条。
 *
 * 【为什么必须剔除 CI 跨 0 的格子】
 *   status='ok' 只保证三段可判定、同向、无显著反向，**不保证中位数本身异于 0**。
 *   把 CI 跨 0 的格子记成 claim，等于记一条"没有方向"的判断；之后算命中率时它会进分母，
 *   让命中率往 50% 回归 —— 那不是验证，是注水。
 *
 * 【三条硬约束（沿用 S5）】
 *   1. **evidence 每天都写，claim 有条件才写。** 状态是事实，结论是推断。
 *   2. **source 固定 `internal_state`。** 与行情快照同源，不是独立来源，别拿它凑"两个独立来源"。
 *   3. **confidence 必须落在 prob_up 的 bootstrap CI 内**，超出就 clamp 并告警。
 *
 * 用法：
 *   node --import tsx scripts/emit-daily-baseline-claim.ts
 *   node --import tsx scripts/emit-daily-baseline-claim.ts --date 2026-11-20
 *   node --import tsx scripts/emit-daily-baseline-claim.ts --dry
 */

import pool from '../src/core/db';
import {
    anchorConfidence,
    buildClaimId,
    buildStatement,
    isEmittable,
    selectCells,
    type FrdCell,
} from '../src/modules/insight/claimEmission';
import { buildSourceRef } from '../src/modules/insight/claimVerification';

// ---------------------------------------------------------------------------
// 配置
// ---------------------------------------------------------------------------

const PRODUCER = 's3_baseline@v1';
/** 本批只接 20 个交易日（mid）；5/10 日留给以后，避免报告混算三套节奏 */
const HORIZON_DAYS = 20;
/** 20 个交易日 → PredictionHorizonType 的 mid（035 的白名单只认 short/mid/long） */
const HORIZON_KEY = 'mid';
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

// ---------------------------------------------------------------------------
// 格式化
// ---------------------------------------------------------------------------

const num = (v: unknown): number | null => {
    if (v === null || v === undefined) return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
};

/** 小数 → 百分数文本，带符号：0.0134 → '+1.34%' */
function pct(v: number | null, digits = 2): string {
    if (v === null) return '—';
    const x = v * 100;
    return `${x >= 0 ? '+' : ''}${x.toFixed(digits)}%`;
}

/** 比率 → 百分数文本，不带符号：0.0562 → '5.62%' */
function ratio(v: number | null, digits = 2): string {
    if (v === null) return '—';
    return `${(v * 100).toFixed(digits)}%`;
}

/** 绝对值 → 百分数文本，不带符号：-0.0257 → '2.57%' */
function pctAbs(v: number | null, digits = 2): string {
    if (v === null) return '—';
    return `${(Math.abs(v) * 100).toFixed(digits)}%`;
}

function dec(v: number | null, digits = 3): string {
    if (v === null) return '—';
    return v.toFixed(digits);
}

const ymd = (d: string): string => d.replace(/-/g, '');

// ---------------------------------------------------------------------------
// 数据
// ---------------------------------------------------------------------------

interface StateRow {
    d: string;
    traded: number;
    upRatio: number;
    medianPct: number;
    lu: number;
    ld: number;
    ewRet: number;
    buckets: Record<string, number | null>;
    specVersion: string;
    limitApprox: boolean;
}

async function loadState(date: string): Promise<StateRow | null> {
    const r = await pool.query(
        `SELECT trade_date::text AS d, traded_count, breadth_up_ratio, breadth_median_pct,
                limit_up_count, limit_down_count, ew_ret,
                bucket_breadth, bucket_limit, bucket_momentum, bucket_vol, bucket_margin, bucket_dispersion,
                spec_version, limit_approx
           FROM state_daily WHERE trade_date = $1::date`,
        [date],
    );
    if (r.rowCount === 0) return null;
    const x = r.rows[0];
    const bucket = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
    return {
        d: x.d,
        traded: Number(x.traded_count),
        upRatio: Number(x.breadth_up_ratio),
        medianPct: Number(x.breadth_median_pct),
        lu: Number(x.limit_up_count),
        ld: Number(x.limit_down_count),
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
        limitApprox: Boolean(x.limit_approx),
    };
}

interface RarityRow {
    breadthRank: number; limitRank: number; windowDays: number;
}

async function loadRarity(date: string): Promise<RarityRow | null> {
    const r = await pool.query(
        `SELECT breadth_rank, limit_rank, window_days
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

// ---------------------------------------------------------------------------
// 写账本
// ---------------------------------------------------------------------------

interface EvidenceDraft {
    id: string;
    statement: string;
    quality: 'ok' | 'partial';
    payload: Record<string, unknown>;
}

/** 纯函数：dry 与真实写入共用，避免两处文案各写一遍后漂移 */
function buildEvidence(state: StateRow, rarity: RarityRow | null): EvidenceDraft {
    const id = `ev_${ymd(state.d)}_state`;
    // rarity 缺失时 statement 里会出现 "—"（分位拿不到），那是降级，必须标 partial。
    const rarityUsable = rarity !== null && rarity.windowDays >= MIN_RARITY_WINDOW;
    const quality: 'ok' | 'partial' = state.limitApprox || !rarityUsable ? 'partial' : 'ok';

    const statement = [
        `全市场 ${state.traded.toLocaleString('en-US')} 只有成交`,
        `上涨占比 ${ratio(state.upRatio, 2)}（近 3 年分位 ${dec(rarity?.breadthRank ?? null)}）`,
        `中位数 ${state.medianPct >= 0 ? '+' : ''}${state.medianPct.toFixed(2)}%`,
        `跌停 ${state.ld} 家（分位 ${dec(rarity?.limitRank ?? null)}）`,
        `涨停 ${state.lu} 家`,
        `等权 ${pct(state.ewRet, 2)}`,
    ].join('，');

    const payload = {
        state_date: state.d,
        spec_version: state.specVersion,
        bucket_breadth: state.buckets.breadth,
        values: {
            traded_count: state.traded,
            breadth_up_ratio: state.upRatio,
            breadth_median_pct: state.medianPct,
            limit_up_count: state.lu,
            limit_down_count: state.ld,
            ew_ret: state.ewRet,
        },
        rarity: rarity === null ? null : {
            breadth_rank: rarity.breadthRank,
            limit_rank: rarity.limitRank,
            window_days: rarity.windowDays,
        },
    };

    return { id, statement, quality, payload };
}

async function writeEvidence(draft: EvidenceDraft, date: string): Promise<void> {
    await pool.query(
        `INSERT INTO evidence_ledger
            (evidence_id, kind, subject_type, subject_code, statement, source, source_type,
             published_at, fetched_at, quality, weight, payload)
         VALUES ($1, 'market', 'market', 'ALL', $2, 'internal_state', 'data',
                 $3::timestamptz, now(), $4, NULL, $5::jsonb)
         ON CONFLICT (evidence_id) DO NOTHING`,
        [draft.id, draft.statement, `${date}T15:00:00+08:00`, draft.quality, JSON.stringify(draft.payload)],
    );
}

interface WrittenClaim {
    id: string;
    confidence: number;
    statement: string;
}

async function writeClaim(state: StateRow, cell: FrdCell, evidenceId: string): Promise<WrittenClaim | null> {
    const id = buildClaimId(state.d, cell);
    const { value: confidence, clamped } = anchorConfidence(cell);
    if (clamped) {
        console.warn(
            `[S9] ${cell.dim}|${cell.bucket}|${cell.caliber} 的 prob_up=${cell.probUp} ` +
            `落在自身 CI [${cell.probUpLow}, ${cell.probUpHigh}] 之外，已钳制。` +
            ' 这通常说明 bootstrap 出了问题，应检查而不是静默接受。',
        );
    }

    const statement = buildStatement(cell);
    const sourceRef = buildSourceRef({
        dim: cell.dim,
        bucket: cell.bucket,
        horizon: cell.horizon,
        segment: SEGMENT,
        caliber: cell.caliber,
        specVersion: state.specVersion,
    });

    const res = await pool.query(
        `INSERT INTO claim_ledger
            (claim_id, subject_type, subject_code, kind, capability, statement,
             evidence_ids, confidence, invalidated_by, produced_by, as_of,
             horizon, horizon_days, source_ref)
         VALUES ($1, 'market', 'ALL', 'trend', 'trend', $2, ARRAY[$3]::text[], $4, '{}', $5,
                 $6::timestamptz, $7, $8, $9)
         ON CONFLICT (claim_id) DO NOTHING`,
        [id, statement, evidenceId, confidence, PRODUCER, `${state.d}T15:00:00+08:00`,
         HORIZON_KEY, cell.horizon, sourceRef],
    );
    if (res.rowCount === 0) return null;
    return { id, confidence, statement };
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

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

    const rarity = await loadRarity(date as string);
    const cells = await loadCells(state.specVersion);
    const selected = selectCells(cells, state.buckets, HORIZON_DAYS);

    console.log(`[S9] ${state.d}  spec=${state.specVersion}  档位 ${JSON.stringify(state.buckets)}`);
    const eligible = cells.filter(isEmittable).length;
    console.log(`[S9] 载入 ${cells.length} 格（ALL/${HORIZON_DAYS}日/2 口径），可发 ${eligible} 格，当日命中 ${selected.length} 格`);

    if (dry) {
        const ev = buildEvidence(state, rarity);
        console.log('\n--dry 不写库\n');
        console.log('evidence:', ev.id);
        console.log('  ', ev.statement);
        console.log('   quality =', ev.quality);
        for (const c of selected) {
            const { value } = anchorConfidence(c);
            console.log(`claim ${buildClaimId(state.d, c)}  confidence=${value}`);
            console.log('  ', buildStatement(c));
        }
        if (selected.length === 0) console.log('claim: 当日无可发格子');
        await pool.end();
        return;
    }

    const ev = buildEvidence(state, rarity);
    await writeEvidence(ev, state.d);
    console.log(`[S9] evidence ${ev.id}（quality=${ev.quality}）`);
    console.log('     ', ev.statement);

    if (selected.length === 0) {
        console.log('[S9] 当日没有命中且可发的格子，不产出 claim');
        await pool.end();
        return;
    }

    let written = 0;
    for (const cell of selected) {
        const claim = await writeClaim(state, cell, ev.id);
        if (!claim) {
            console.log(`[S9] ${buildClaimId(state.d, cell)} 已存在，跳过（append-only，要改结论请换序号）`);
            continue;
        }
        written += 1;
        console.log(`[S9] claim ${claim.id}  confidence=${claim.confidence}`);
        console.log('     ', claim.statement);
    }
    console.log(`[S9] 本次写入 ${written} 条 claim`);
    await pool.end();
}

main().catch(async (e) => {
    console.error('[S9] 失败：', e instanceof Error ? e.message : e);
    await pool.end().catch(() => undefined);
    process.exit(1);
});
