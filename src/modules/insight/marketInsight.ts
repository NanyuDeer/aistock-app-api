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

import { buildRowVersionId, formatShanghaiTime } from './rowVersion';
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
    /**
     * 该行的计算时间（Asia/Shanghai，保留微秒；来自同一次 loadStates 读取）。
     * 只做溯源用，不参与任何判定。缺省 null = 旧行为/旧数据。
     */
    computedAt?: string | null;
}

export interface RarityFacts {
    breadthRank: number;
    limitRank: number;
    windowDays: number;
}

export interface PurgeFacts {
    /** 这行数据的交易日。两融余额 T+1 发布，所以它通常比研判日早一天 */
    as_of: string;
    phase: 'none' | 'purging' | 'easing';
    drawdown: number | null;
    episodeId: number | null;
    episodeDays: number | null;
    eventKind: 'complete' | null;
    /** 余额较前一交易日变动（小数，如 0.004）；缺失为 null */
    balanceDeltaPct: number | null;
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
    /** 这一格样本的起止日：溯源用（「过去十年 42 次」具体是哪段十年） */
    date_min: string;
    date_max: string;
}

/** 基线溯源：每一条基线指回它所在的格子与样本窗口 */
export interface BaselineProvenance {
    cell: string;
    date_min: string;
    date_max: string;
    n_eff: number;
}

/**
 * 结论溯源（新链 §5.2：每条结论要能指回具体行）。
 *
 * 三块对应三条输入腿：状态（state_daily）/ 基线（forward_return_dist 格子）/ 出清
 * （margin_purge_daily）。缺腿时为 null，并在 `degraded` 里说缺什么——不留空壳对象，
 * 因为 `{phase: null}` 会被读成「有数据但没状态」。
 */
export interface InsightProvenance {
    state: {
        table: 'state_daily';
        trade_date: string;
        spec_version: string;
        /** 状态行版本（`state_daily_row:D@spec#computed_at`）；同一交易日重算会变 */
        row_version_id?: string | null;
        computed_at?: string | null;
    };
    claims: BaselineProvenance[];
    purge: {
        table: 'margin_purge_daily';
        trade_date: string;
        phase: PurgeFacts['phase'];
        episode_id: number | null;
        episode_days: number | null;
        event_kind: PurgeFacts['eventKind'];
    } | null;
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
    /** 与 invalidation 一一对应的观察窗口（交易日），供事后判命中 */
    invalidation_windows: string[];
    /** 局面：广度 × 杠杆，见 §10.1 */
    regime: { id: RegimeId; label: string; meaning: string; days: number };
    /** 与 5 个交易日前比的转强/转弱/结构变化；无法比较时为 null */
    shift: string | null;
    /** 基线方向与杠杆/局面打架时的提示；不打架为 null */
    conflict: string | null;
    /** 画格子图/区间图要的原始数字（文案可以概括，图不能） */
    metrics: {
        up_ratio: number;
        limit_up: number;
        limit_down: number;
        traded: number;
        ew_ret: number;
        purge_drawdown: number | null;
        purge_days: number | null;
        /** 三维档位（0/1/2），前端据此点亮格数 */
        buckets: { breadth: number | null; vol: number | null; margin: number | null };
    };
    /** 本次缺失的输入：rarity / purge / baseline。缺失不阻断，但必须说出来 */
    degraded: string[];
    spec_version: string;
    /**
     * 数据口径截止（= 状态行的交易日）。**不得**用系统当前时间替代：
     * 这张卡描述的是「截至 data_cutoff」的位置，不是「跑脚本那一刻」。
     */
    data_cutoff: string;
    /** 口径时间：收盘后口径恒为当日 15:00（+08:00），由 data_cutoff 派生，可复现 */
    as_of: string;
    /** 输入快照身份：state_daily 同一天同一 spec_version 才算同一份输入 */
    snapshot_id: string;
    /** 结论溯源：状态 / 基线格子 / 出清三块 */
    provenance: InsightProvenance;
    /**
     * 出清数据的实际交易日（两融 T+1，通常 = date 的前一交易日）。
     * 为什么单列：`degraded` 只该表达「缺」，不该把「本来就只能 T-1」当缺失；
     * 但读的人必须知道「约束」段说的是哪天的杠杆。
     */
    purge_as_of: string | null;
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
    // 「过去十年 42 次」必须能回答「哪十年、哪批格子」：匹配条件/标的/窗口/样本范围全部公开
    const scope = `匹配条件：${dim}=${bucket}；标的：${caliber}；窗口：${cell.horizon} 日；`
        + `样本 ${cell.nEff} 个独立块，${cell.dateMin}~${cell.dateMax}`;
    return {
        cell: `${cell.dim}${cell.bucket}/${cell.caliber}/h${cell.horizon}`,
        text: `${dim}${bucket}下，${cell.horizon} 日${caliber}中位数 ${pct(cell.p50, 2)}，P(涨) ${ratio(cell.probUp)}（${scope}）`,
        n_eff: cell.nEff,
        p25: cell.p25,
        p50: cell.p50,
        p75: cell.p75,
        prob_up: cell.probUp,
        date_min: cell.dateMin,
        date_max: cell.dateMax,
    };
}

/**
 * 约束：两段式——余额的**相对位置** 与 当日的**资金动向**，只有前者恒定存在。
 *
 * 分开的原因：`phase` 描述的是「余额距一年高点有多远、在不在回合里」，那是位置；
 * 当日余额比前一天多了还是少了，是另一件事。老实现把位置写成「两融仍在出清」，
 * 读的人很容易当成「今天融资盘还在卖」。资金变动缺失时整段省略——写「未知」
 * 会让人以为查过但没有，而事实是没取到。
 *
 * 第二段只陈述数字，禁止写「加仓 / 撤资 / 流入 / 流出」：那是解释，不是事实。
 */
export function buildConstraint(purge: PurgeFacts | null, targetDate?: string | null): string {
    if (purge === null) return '无出清数据（margin_purge_daily 尚无该日）';

    const dd = purge.drawdown === null ? '回撤未知' : `距一年高点 ${pct(purge.drawdown)}`;
    let position: string;
    if (purge.phase === 'none') {
        position = `余额位置：不在出清区间（${dd}）`;
    } else {
        const episode = purge.episodeId === null
            ? ''
            : `，第 ${purge.episodeId} 个回合${purge.episodeDays === null ? '' : `第 ${purge.episodeDays} 个交易日`}`;
        const phaseText = purge.phase === 'purging' ? '仍在出清' : '出清回补中';
        const event = purge.eventKind === 'complete'
            ? '；今日余额上穿 20 日均线，出现出清完成信号（历史样本不足 10，不作结论）'
            : '';
        position = `余额位置：${dd}${episode}，${phaseText}${event}`;
    }

    const lines = [position];
    if (purge.balanceDeltaPct !== null) {
        lines.push(`资金动向：余额较前一日 ${pct(purge.balanceDeltaPct, 2)}`);
    }
    // 两融 T+1：出清行天然早一天。不标出来，读的人会以为整段说的都是当日杠杆。
    if (targetDate && purge.as_of !== targetDate) lines.push(`（两融数据截至 ${purge.as_of}）`);
    return lines.join('\n');
}

export interface InvalidationDetail {
    invalidation: string[];
    /** 与 invalidation 一一对应的观察窗口，事后判命中用 */
    windows: string[];
    degraded: string[];
}

/**
 * 失效条件：只生成「当前尚未触发」的条件。
 *
 * 老实现用固定下限，12-04（涨停 44 家、上涨占比 8.25%）会写出「涨停回落到 100 家以下」
 * 「上涨占比跌破 35%」——出结论当天就已经成立，等于给了一句永真的话。
 * 现在逐条判触发：未触发写绝对式；已触发改相对式并带上今日基准值。
 *
 * 相对式是对「看多基线」的细粒度证伪：当日没有任何看多 claim 时它没有保护对象，
 * 直接丢弃（`buildInvalidation` 兼容入口拿不到 baseline，因此只出绝对式）。
 * 同理，相对目标若跌破 0（8.25% 再降 10 个百分点 = −1.75%）就永远不可能成立，
 * 写它比留空更糟，也丢弃。全部候选被丢弃时留空并标记 `no_valid_invalidator`。
 */
export function buildInvalidationDetail(
    state: StateFacts,
    purge: PurgeFacts | null,
    baseline: BaselineItem[],
): InvalidationDetail {
    const invalidation: string[] = [];
    const windows: string[] = [];
    const degraded: string[] = [];

    const protectsBullish = baseline.some((b) => b.p50 > 0);

    // 1 涨停回落
    const limitFloor = Math.max(LIMIT_FLOOR, Math.round(state.limitUp * 0.2));
    if (state.limitUp > limitFloor) {
        invalidation.push(`涨停家数回落到 ${limitFloor} 家以下`);
        windows.push('5 个交易日');
    } else if (protectsBullish) {
        // 整数舍入后没有下降空间（1 家 → 1 家）时条件永不成立，不写
        const target = Math.round(state.limitUp * 0.8);
        if (target < state.limitUp) {
            invalidation.push(`涨停家数较今日 ${state.limitUp} 家再减少 20%`);
            windows.push('5 个交易日');
        }
    }

    // 2 广度回落
    const breadthFloor = Math.max(BREADTH_FLOOR, state.upRatio - 0.3);
    if (state.upRatio > breadthFloor) {
        invalidation.push(`上涨占比跌破 ${ratio(breadthFloor, 1)}`);
        windows.push('5 个交易日');
    } else if (protectsBullish) {
        const target = state.upRatio - 0.1;
        if (target > 0) {
            invalidation.push(`上涨占比较今日 ${ratio(state.upRatio, 1)} 再降 10 个百分点`);
            windows.push('5 个交易日');
        }
    }

    // 3 出清回合结束：只在真的在出清时才有意义
    if (purge !== null && purge.phase !== 'none') {
        invalidation.push('出清回合结束（余额回到 -8% 以内）');
        windows.push('20 个交易日');
    }

    if (invalidation.length === 0) degraded.push('no_valid_invalidator');
    return { invalidation, windows, degraded };
}

/** 兼容入口：只取条件文本（旧调用方与测试不变） */
export function buildInvalidation(state: StateFacts): string[] {
    return buildInvalidationDetail(state, null, []).invalidation;
}

export type RegimeId =
    | 'euphoria' | 'mild_up' | 'deleverage_rally'
    | 'divergence'
    | 'contrarian_bid' | 'grind_down' | 'selloff_delever'
    | 'unknown';

export interface Regime {
    id: RegimeId;
    label: string;
    meaning: string;
}

const REGIMES: Record<RegimeId, Regime> = {
    euphoria: { id: 'euphoria', label: '亢奋普涨', meaning: '几乎都在涨，借钱的钱也在加' },
    mild_up: { id: 'mild_up', label: '温和普涨', meaning: '多数在涨，杠杆没怎么动' },
    deleverage_rally: { id: 'deleverage_rally', label: '缩杠杆反弹', meaning: '涨得多，但借钱的钱在往外撤' },
    divergence: { id: 'divergence', label: '分化震荡', meaning: '涨跌各半，方向不明' },
    contrarian_bid: { id: 'contrarian_bid', label: '逆势加仓', meaning: '多数在跌，却有人在加杠杆抄底' },
    grind_down: { id: 'grind_down', label: '阴跌', meaning: '多数在跌，杠杆没动，慢慢磨' },
    selloff_delever: { id: 'selloff_delever', label: '杀跌去杠杆', meaning: '多数在跌，借钱的钱也在撤，最难受的一种' },
    unknown: { id: 'unknown', label: '局面数据不足', meaning: '预热期，杠杆维度还没算出来' },
};

/**
 * 局面 = 广度 × 杠杆。只取这两维：七个组合里最少的也有 142 天，
 * 加上波动维度会切出十几个只出现几十次的碎片，读的人记不住，统计也没意义。
 */
export function classifyRegime(breadth: number | null, margin: number | null): Regime {
    if (breadth === null || margin === null) return REGIMES.unknown;
    if (breadth === 1) return REGIMES.divergence;
    if (breadth === 2) {
        if (margin === 2) return REGIMES.euphoria;
        if (margin === 1) return REGIMES.mild_up;
        return REGIMES.deleverage_rally;
    }
    if (margin === 2) return REGIMES.contrarian_bid;
    if (margin === 1) return REGIMES.grind_down;
    return REGIMES.selloff_delever;
}

export interface PrevBuckets {
    breadth: number | null;
    margin: number | null;
}

/**
 * 与 5 个交易日前比：只报转强/转弱/结构变化。
 * 不做"连续第几天转强"这类需要更多历史的分层说法。
 */
export function buildShift(
    current: Regime,
    currentBreadth: number | null,
    prev: PrevBuckets | null,
): string | null {
    if (prev === null) return null;
    const prevRegime = classifyRegime(prev.breadth, prev.margin);
    if (prevRegime.id === current.id) return null;

    const trend = currentBreadth === null || prev.breadth === null
        ? null
        : currentBreadth > prev.breadth ? '转强'
            : currentBreadth < prev.breadth ? '转弱' : null;

    if (trend === null) return `较一周前结构变化（${prevRegime.label} → ${current.label}）`;
    return `较一周前${trend}（${prevRegime.label} → ${current.label}）`;
}

/**
 * 矛盾：只在两种情况下写，其余返回 null —— 不硬凑。
 *
 * 【为什么第一条要加「今天是普跌」】
 *   出清可能持续几十天，如果只看"基线偏多 + 还在出清"，每天都会挂同一句话，
 *   那就成了墙纸。基线说的是"这种跌法之后"，所以只有**今天真的跌得广**时它才成立。
 */
export function buildConflict(
    baseline: BaselineItem[],
    regime: Regime,
    purge: PurgeFacts | null,
    breadth: number | null,
): string | null {
    const anyBull = baseline.some((b) => b.p50 > 0);
    const allBear = baseline.length > 0 && baseline.every((b) => b.p50 < 0);

    if (anyBull && breadth === 0 && purge !== null && purge.phase === 'purging') {
        return '历史上这种跌法之后多半反弹，但融资盘还在往外撤，两个信号不一致';
    }
    if (allBear && (regime.id === 'euphoria' || regime.id === 'mild_up' || regime.id === 'deleverage_rally')) {
        return '今天涨得多，但历史上同类位置后续偏弱';
    }
    return null;
}

export interface HistoryPoint {
    breadth: number | null;
    margin: number | null;
}

/** 当前局面连续了多少个交易日（history 升序，末位为当天） */
export function regimeStreak(history: HistoryPoint[]): number {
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

/** 若干个交易日前的档位；历史不足返回 null */
export function prevBucketsAt(history: HistoryPoint[], back = 5): PrevBuckets | null {
    const i = history.length - 1 - back;
    if (i < 0) return null;
    return { breadth: history[i].breadth, margin: history[i].margin };
}

export interface BuildInsightArgs {
    state: StateFacts;
    rarity: RarityFacts | null;
    purge: PurgeFacts | null;
    baseline: BaselineItem[];
    /** 当前局面连续天数（由脚本按历史算好传进来） */
    regimeDays: number;
    /** 5 个交易日前的广度/杠杆档位；历史不足时 null */
    prev: PrevBuckets | null;
}

/** 五段组装。缺什么进 `degraded`，不吞。 */
export function buildInsight(args: BuildInsightArgs): MarketInsightPayload {
    const { state, rarity, purge, baseline, regimeDays, prev } = args;
    const degraded: string[] = [];

    if (rarity === null || rarity.windowDays < MIN_RARITY_WINDOW) degraded.push('rarity');
    if (purge === null) degraded.push('purge');
    if (baseline.length === 0) degraded.push('baseline');

    const constraint = baseline.length === 0
        ? `今日没有可引用的历史基线（当日档位不在任何已结论格子里）；${buildConstraint(purge, state.date)}`
        : buildConstraint(purge, state.date);

    const breadth = state.buckets.breadth ?? null;
    const regime = classifyRegime(breadth, state.buckets.margin ?? null);
    const invalidation = buildInvalidationDetail(state, purge, baseline);

    return {
        date: state.date,
        phenomenon: buildPhenomenon(state, rarity),
        position: buildPosition(state.buckets),
        regime: { ...regime, days: regimeDays },
        shift: buildShift(regime, breadth, prev),
        conflict: buildConflict(baseline, regime, purge, breadth),
        metrics: {
            up_ratio: state.upRatio,
            limit_up: state.limitUp,
            limit_down: state.limitDown,
            traded: state.traded,
            ew_ret: state.ewRet,
            purge_drawdown: purge === null ? null : purge.drawdown,
            purge_days: purge === null ? null : purge.episodeDays,
            buckets: {
                breadth: state.buckets.breadth ?? null,
                vol: state.buckets.vol ?? null,
                margin: state.buckets.margin ?? null,
            },
        },
        baseline,
        constraint,
        invalidation: invalidation.invalidation,
        invalidation_windows: invalidation.windows,
        degraded: [...degraded, ...invalidation.degraded],
        spec_version: state.specVersion,
        data_cutoff: state.date,
        as_of: closeAsOf(state.date),
        snapshot_id: snapshotId(state),
        provenance: buildProvenance(state, purge, baseline),
        purge_as_of: purge === null ? null : purge.as_of,
    };
}

/**
 * 收盘口径时间：由 data_cutoff 派生，**不读系统时钟**。
 *
 * 为什么写死 15:00 而不是记「脚本跑完的时刻」：这张卡是收盘口径的结论（状态行的
 * 输入全是当日收盘数据），记运行时刻会让「同一天重跑两次」产生两个 as_of，
 * 而结论其实一模一样 —— 溯源字段必须可复现。
 */
export function closeAsOf(date: string): string {
    return `${date}T15:00:00+08:00`;
}

/** 输入快照身份：同一天 + 同一状态口径才算同一份输入（换 spec_version 就是换输入） */
export function snapshotId(state: StateFacts): string {
    return `state_daily:${state.date}@${state.specVersion}`;
}

/** 结论溯源：状态行 + 命中的基线格子 + 出清行；缺腿写 null，不造假对象 */
export function buildProvenance(
    state: StateFacts,
    purge: PurgeFacts | null,
    baseline: BaselineItem[],
): InsightProvenance {
    return {
        state: {
            table: 'state_daily',
            trade_date: state.date,
            spec_version: state.specVersion,
            row_version_id: buildRowVersionId({
                tradeDate: state.date,
                specVersion: state.specVersion,
                computedAt: state.computedAt ?? null,
            }),
            computed_at: formatShanghaiTime(state.computedAt),
        },
        claims: baseline.map((b) => ({
            cell: b.cell,
            date_min: b.date_min,
            date_max: b.date_max,
            n_eff: b.n_eff,
        })),
        purge: purge === null
            ? null
            : {
                table: 'margin_purge_daily',
                trade_date: purge.as_of,
                phase: purge.phase,
                episode_id: purge.episodeId,
                episode_days: purge.episodeDays,
                event_kind: purge.eventKind,
            },
    };
}
