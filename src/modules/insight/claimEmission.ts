/**
 * 账本扩面 —— 从 `forward_return_dist` 里挑出"今天该发 claim"的格子。
 *
 * 纯判断，无 IO：挑选规则（status / 档位 / 中位数 CI）与文案都在这里，
 * 脚本只负责读库、拼 INSERT。
 *
 * 【为什么不写死格子清单】
 *   `forward_return_dist` 每次重算都可能让某格从 ok 变成 void（三段反向）。
 *   写死清单会在格子失效之后继续发 claim —— 那是拿旧结论冒充当前基线。
 */

export interface FrdCell {
    dim: string;
    bucket: number;
    horizon: number;
    caliber: string;
    status: string;
    nEff: number;
    p25: number;
    p50: number;
    p75: number;
    probUp: number;
    probUpLow: number | null;
    probUpHigh: number | null;
    ciLow: number | null;
    ciHigh: number | null;
    dateMin: string;
    dateMax: string;
}

export const DIM_LABELS: Record<string, string> = {
    breadth: '广度',
    limit: '涨跌停',
    momentum: '动量',
    vol: '波动',
    margin: '杠杆',
    dispersion: '分化',
};

export const CALIBER_LABELS: Record<string, string> = {
    ew_all: '全市场等权',
    hs300: '沪深300',
};

export const BUCKET_LABELS = ['低位', '中位', '高位'];

/** 中位数的 bootstrap CI 是否排除 0 —— 排除才算"有方向" */
export function hasDirectionalMedian(cell: FrdCell): boolean {
    return cell.ciLow !== null && cell.ciHigh !== null && (cell.ciLow > 0 || cell.ciHigh < 0);
}

/**
 * 可发布的三条门槛：
 *  1. `status='ok'`：三段可判定、同向、无显著反向（由 build-forward-dist 判定）
 *  2. 分位与概率齐全
 *  3. **中位数 CI 排除 0**：`status='ok'` 并不保证这条，CI 跨 0 的格子记成 claim
 *     会让之后算命中率时分母掺水（往 50% 回归），那不是验证，是注水。
 */
export function isEmittable(cell: FrdCell): boolean {
    return cell.status === 'ok'
        && Number.isFinite(cell.p25)
        && Number.isFinite(cell.p50)
        && Number.isFinite(cell.p75)
        && Number.isFinite(cell.probUp)
        && hasDirectionalMedian(cell);
}

/** 当日该 dim 的档位与格子一致，且通过门槛。按 dim/caliber 排序保证输出稳定。 */
export function selectCells(
    cells: FrdCell[],
    bucketByDim: Record<string, number | null>,
    horizon = 20,
): FrdCell[] {
    return cells
        .filter((c) => c.horizon === horizon
            && isEmittable(c)
            && bucketByDim[c.dim] !== null
            && bucketByDim[c.dim] !== undefined
            && bucketByDim[c.dim] === c.bucket)
        .sort((a, b) => a.dim.localeCompare(b.dim) || a.caliber.localeCompare(b.caliber));
}

export function buildClaimId(date: string, cell: FrdCell): string {
    return `cl_${date.replace(/-/g, '')}_ALL_${cell.dim}${cell.bucket}_${cell.caliber}_h${cell.horizon}`;
}

/**
 * confidence = prob_up 钳到自身 bootstrap CI 内，保留 3 位（与 NUMERIC(4,3) 对齐）。
 * 超出 CI 说明 bootstrap 出了问题，调用方应告警。
 */
export function anchorConfidence(cell: FrdCell): { value: number; clamped: boolean } {
    const raw = cell.probUp;
    let v = raw;
    let clamped = false;
    if (cell.probUpLow !== null && v < cell.probUpLow) { v = cell.probUpLow; clamped = true; }
    if (cell.probUpHigh !== null && v > cell.probUpHigh) { v = cell.probUpHigh; clamped = true; }
    return { value: Math.round(v * 1000) / 1000, clamped };
}

/** 小数 → 带符号百分数：0.0134 → '+1.34%' */
function pct(v: number, digits = 2): string {
    const x = v * 100;
    return `${x >= 0 ? '+' : ''}${x.toFixed(digits)}%`;
}

/** 比率 → 百分数：0.596 → '59.6%' */
function ratio(v: number, digits = 1): string {
    return `${(v * 100).toFixed(digits)}%`;
}

/**
 * 文案：只陈述分布，不写"左尾较厚"这类解释。
 * 原因：解释只对正偏分布成立，扩面后会有中位数为负的格子，留着会自相矛盾。
 */
export function buildStatement(cell: FrdCell): string {
    const dim = DIM_LABELS[cell.dim] ?? cell.dim;
    const bucket = BUCKET_LABELS[cell.bucket] ?? `第 ${cell.bucket} 档`;
    const caliber = CALIBER_LABELS[cell.caliber] ?? cell.caliber;
    const sign = cell.p50 > 0 ? '为正' : cell.p50 < 0 ? '为负' : '为零';

    return [
        `${dim}${bucket}下，未来 ${cell.horizon} 日${caliber}收益中位数${sign}`,
        `历史中位数 ${pct(cell.p50)}，P25 ${pct(cell.p25)}，P75 ${pct(cell.p75)}`,
        `P(涨) ${ratio(cell.probUp)}`,
        `有效样本 n_eff=${cell.nEff}（${cell.dateMin.slice(0, 7)} ~ ${cell.dateMax.slice(0, 7)}，三段均未发现反向证据）`,
    ].join('；') + '。';
}
