/**
 * 市场洞见研判层 v1 —— 规则化五段，**不调 LLM、不做方向预测**。
 *
 * 设计：docs/superpowers/specs/2026-11-30-market-insight-judgment-design.md
 *
 * 它回答的是「现在处在什么位置、历史上同类位置怎么走、有什么在压着、什么情况下这话作废」，
 * 不回答「明天涨还是跌」。分布不是预测，用错一次就没人信了。
 *
 * 缺 rarity / 缺出清 / 当日无基线，都不让整条洞察失败，但必须在 `degraded` 里说清缺了什么——
 * 静默降级等于让读的人以为这就是全部事实。
 */

import {
    BUCKET_LABELS,
    CALIBER_LABELS,
    DIM_LABELS,
    type FrdCell,
} from './claimEmission';

export interface StateFacts {
    date: string;
    traded: number;
    upRatio: number;
    medianPct: number;
    limitUp: number;
    limitDown: number;
    ewRet: number;
    buckets: Record<string, number | null>;
    specVersion: string;
}

export interface RarityFacts {
    breadthRank: number;
    limitRank: number;
    windowDays: number;
}

export interface PurgeFacts {
    phase: 'none' | 'purging' | 'easing';
    drawdown: number | null;
    episodeId: number | null;
    episodeDays: number | null;
    eventKind: 'complete' | null;
}

export interface BaselineItem {
    cell: string;
    text: string;
    n_eff: number;
    /** 数值字段供前端画区间图（文案可以概括，图不能） */
    p25: number;
    p50: number;
    p75: number;
    prob_up: number;
}

export interface MarketInsightPayload {
    date: string;
    phenomenon: string;
    position: {
        breadth: string;
        vol: string;
        margin: string;
        summary: string;
    };
    baseline: BaselineItem[];
    constraint: string;
    invalidation: string[];
    /** 本次缺失的输入：rarity / purge / baseline。缺失不阻断，但必须说出来 */
    degraded: string[];
    spec_version: string;
}

const BREADTH_WORDS = ['窄', '中性', '极宽'];
const VOL_WORDS = ['低波动', '中波动', '高波动'];
const MARGIN_WORDS = ['低杠杆', '中杠杆', '高杠杆'];

const MIN_RARITY_WINDOW = 250;
/** 失效条件的下限，避免涨跌幅极小时给出「涨停回落到 0 家以下」这种废话 */
const LIMIT_FLOOR = 100;
const BREADTH_FLOOR = 0.35;

function word(words: string[], bucket: number | null, fallback: string): string {
    if (bucket === null || bucket < 0 || bucket >= words.length) return fallback;
    return words[bucket];
}

function pct(v: number, digits = 1): string {
    const x = v * 100;
    return `${x >= 0 ? '+' : ''}${x.toFixed(digits)}%`;
}

function ratio(v: number, digits = 1): string {
    return `${(v * 100).toFixed(digits)}%`;
}

/** 现象：只陈述当日事实，不解释 */
export function buildPhenomenon(state: StateFacts, rarity: RarityFacts | null): string {
    const rank = rarity !== null && rarity.windowDays >= MIN_RARITY_WINDOW
        ? `${rarity.breadthRank.toFixed(3)}`
        : '缺失';
    return [
        `全市场 ${state.traded.toLocaleString('en-US')} 只有成交`,
        `上涨占比 ${ratio(state.upRatio, 2)}（近三年分位 ${rank}）`,
        `涨停 ${state.limitUp} 家、跌停 ${state.limitDown} 家`,
        `等权 ${pct(state.ewRet, 2)}`,
    ].join('，');
}

/** 位置：只取三个维度拼一句，六个维度堆一起没人读得下去 */
export function buildPosition(buckets: Record<string, number | null>): MarketInsightPayload['position'] {
    const breadth = word(BREADTH_WORDS, buckets.breadth ?? null, '广度未知');
    const vol = word(VOL_WORDS, buckets.vol ?? null, '波动未知');
    const margin = word(MARGIN_WORDS, buckets.margin ?? null, '杠杆未知');
    return { breadth, vol, margin, summary: `${breadth} + ${vol} + ${margin}` };
}

/** 基线：一条 claim 一段话，不合并、不加权、不排序成综合分 */
export function buildBaselineItem(cell: FrdCell): BaselineItem {
    const dim = DIM_LABELS[cell.dim] ?? cell.dim;
    const bucket = BUCKET_LABELS[cell.bucket] ?? `第 ${cell.bucket} 档`;
    const caliber = CALIBER_LABELS[cell.caliber] ?? cell.caliber;
    return {
        cell: `${cell.dim}${cell.bucket}/${cell.caliber}/h${cell.horizon}`,
        text: `${dim}${bucket}下，${cell.horizon} 日${caliber}中位数 ${pct(cell.p50, 2)}，P(涨) ${ratio(cell.probUp)}`,
        n_eff: cell.nEff,
        p25: cell.p25,
        p50: cell.p50,
        p75: cell.p75,
        prob_up: cell.probUp,
    };
}

/** 约束：出清状态；缺数据就明说 */
export function buildConstraint(purge: PurgeFacts | null): string {
    if (purge === null) return '无出清数据（margin_purge_daily 尚无该日）';

    const dd = purge.drawdown === null ? '回撤未知' : `距一年高点 ${pct(purge.drawdown)}`;
    if (purge.phase === 'none') return `杠杆不在出清区间（${dd}）`;

    const episode = purge.episodeId === null
        ? ''
        : `，第 ${purge.episodeId} 个回合${purge.episodeDays === null ? '' : `第 ${purge.episodeDays} 个交易日`}`;
    const head = purge.phase === 'purging' ? '两融仍在出清' : '出清回补中';
    const event = purge.eventKind === 'complete'
        ? '；今日余额上穿 20 日均线，出现出清完成信号（历史样本不足 10，不作结论）'
        : '';
    return `${head}：${dd}${episode}${event}`;
}

/**
 * 失效条件：三条固定规则，阈值由当日数值推。
 * 写死三条、不动态生成——它的作用是「事后能判对错」，不是「显得周全」。
 */
export function buildInvalidation(state: StateFacts): string[] {
    const limitFloor = Math.max(LIMIT_FLOOR, Math.round(state.limitUp * 0.2));
    const breadthFloor = Math.max(BREADTH_FLOOR, state.upRatio - 0.3);
    return [
        `涨停家数回落到 ${limitFloor} 家以下`,
        `上涨占比跌破 ${ratio(breadthFloor, 1)}`,
        '出清回合结束（余额回到 -8% 以内）',
    ];
}

export interface BuildInsightArgs {
    state: StateFacts;
    rarity: RarityFacts | null;
    purge: PurgeFacts | null;
    baseline: BaselineItem[];
}

/** 五段组装。缺什么进 `degraded`，不吞。 */
export function buildInsight(args: BuildInsightArgs): MarketInsightPayload {
    const { state, rarity, purge, baseline } = args;
    const degraded: string[] = [];

    if (rarity === null || rarity.windowDays < MIN_RARITY_WINDOW) degraded.push('rarity');
    if (purge === null) degraded.push('purge');
    if (baseline.length === 0) degraded.push('baseline');

    const constraint = baseline.length === 0
        ? `今日没有可引用的历史基线（当日档位不在任何已结论格子里）；${buildConstraint(purge)}`
        : buildConstraint(purge);

    return {
        date: state.date,
        phenomenon: buildPhenomenon(state, rarity),
        position: buildPosition(state.buckets),
        baseline,
        constraint,
        invalidation: buildInvalidation(state),
        degraded,
        spec_version: state.specVersion,
    };
}
