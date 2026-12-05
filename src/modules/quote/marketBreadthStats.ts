/**
 * 当日全量日线的等权 / 中位涨跌幅聚合（S13 F1）。
 *
 * 为什么单独放这里：收盘快照的 `breadth` 只给涨跌家数，不给「等权涨了多少」。
 * F1 要用「指数 − 等权」判断权重是否在拖累/拉抬大盘，必须把这个数冻进快照。
 * 数据来自同一份 `currentDaily.rows`，不引入新数据源、不回填。
 *
 * 口径：等权 = 当日有成交的全部 A 股 `pct_chg` 算术平均；中位 = 同一批股票的中位数。
 * 中位数不替代均值做分类，只用于暴露新股/极端值把均值拉歪的情况。
 */

export interface BreadthPctStats {
    /** 等权平均涨跌幅（%），保留 4 位小数。 */
    equal_weight_change_pct: number;
    /** 中位涨跌幅（%），保留 4 位小数。 */
    median_change_pct: number;
}

function round4(value: number): number {
    return Number(value.toFixed(4));
}

export function computeBreadthPctStats(
    rows: readonly { pct_chg: number }[],
): BreadthPctStats {
    const values = rows
        .map(row => row.pct_chg)
        .filter(value => Number.isFinite(value));
    if (values.length === 0) {
        return { equal_weight_change_pct: 0, median_change_pct: 0 };
    }

    const sum = values.reduce((acc, value) => acc + value, 0);
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    const median = sorted.length % 2 === 1
        ? sorted[mid]
        : (sorted[mid - 1] + sorted[mid]) / 2;

    return {
        equal_weight_change_pct: round4(sum / values.length),
        median_change_pct: round4(median),
    };
}
