/**
 * PIT 基线格子：站在 cutoff 当天收盘，只用**当时窗口已实现**的样本，重算六维 × 三档的前瞻收益分布。
 *
 * 【为什么要有这一层】
 * 回填历史 claim 时不能拿今天重算的格子当"当时的基线"——那用了 cutoff 之后才发生的行情。
 * 基线必须逐日可重放：同一天重算两次、今天算与一个月后算，结果逐字段相同。
 *
 * 【无前视的代码表达只有一句：lastSampleIdx】
 * T 日样本的 h 日前瞻收益要读到 T+h 的收盘价。cutoff 及以前共 days.length 根净值，
 * 因此只有 `t <= days.length - 1 - horizon` 的窗口完整。**dateMax 必须取自这个边界**
 * （最后一个 `codes[t]===bucket && t<=lastSampleIdx` 的日期）：
 * 一旦换成 days 末日，基线的日期范围就伸进了 cutoff 之后，前视由此潜入。
 *
 * 【口径】
 * 分位与 n_eff 复用 forwardStats（与 live forward_return_dist 同一套实现），
 * 保证基线格子和库里格子可比。基线不给 bootstrap CI：回填逐日重抽样太贵，且这里只用于对照。
 *
 * 纯计算模块：不读库、不看时钟、不读环境变量。
 */

import type { FrdCell } from './claimEmission';
import { NEFF_MIN, blockRepresentatives, quantile } from './forwardStats';

export interface PitInputs {
    /** 每交易日的六维档位；维度缺失记 null（该日不参与该维任何 bucket） */
    states: Array<{ date: string; buckets: Record<string, number | null> }>;
    /** 每日指数收益（小数，非百分数），累计净值用来算前瞻收益 */
    indexPct: Array<{ date: string; pct: number }>;
}

/** 与 forward_return_dist 的维度顺序一致，输出顺序由它固定 */
const DIMS = ['breadth', 'limit', 'momentum', 'vol', 'margin', 'dispersion'] as const;

const CALIBER = 'ew_all';
const BUCKETS = [0, 1, 2] as const;

/**
 * cutoff 当天的 PIT 基线格子（六维 × 三档）。
 *
 * @param cutoff 信息截止日（含当天）：只看 `date <= cutoff` 的状态与净值
 * @param horizon 前瞻窗口（交易日数），默认 20
 */
export function cellsAt(inputs: PitInputs, cutoff: string, horizon = 20): FrdCell[] {
    // 只保留 cutoff 及以前，并按日期升序 —— 之后的日期一律不可见
    const days = inputs.states
        .filter((s) => s.date <= cutoff)
        .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

    const n = days.length;
    // 无前视边界：t 的 h 日窗口 [t+1, t+h] 完整，当且仅当 t <= n-1-h。
    // 从这里往后的日期，前瞻收益根本还没实现，不能进入样本。
    const lastSampleIdx = n - 1 - horizon;
    if (lastSampleIdx < 0) return [];

    const pctByDate = new Map(inputs.indexPct.map((r) => [r.date, r.pct]));
    // 累计净值：cum[0]=1，cum[i]=cum[i-1]*(1+days[i].pct)；
    // 样本 i 的 h 日收益 = cum[i+h]/cum[i]-1（用净值比，避免逐日连乘误差）
    const cum = new Float64Array(n);
    cum[0] = 1;
    for (let i = 1; i < n; i += 1) {
        cum[i] = cum[i - 1] * (1 + (pctByDate.get(days[i].date) ?? 0));
    }

    // 日期 → 当日各维档位，避免逐日线性扫 states
    const bucketsByDate = new Map(days.map((s) => [s.date, s.buckets]));

    const cells: FrdCell[] = [];
    for (const dim of DIMS) {
        // 档位编码成 Int8Array，缺失档位记 -1：不参与任何 bucket，也不被块代表法计入
        const codes = new Int8Array(n).fill(-1);
        for (let i = 0; i < n; i += 1) {
            const b = bucketsByDate.get(days[i].date)?.[dim];
            if (b === 0 || b === 1 || b === 2) codes[i] = b;
        }

        for (const bucket of BUCKETS) {
            // 样本区间 [0, lastSampleIdx]：越线日期的前瞻窗口不完整
            const values: number[] = [];
            let firstIdx = -1;
            let lastIdx = -1;
            for (let i = 0; i <= lastSampleIdx; i += 1) {
                if (codes[i] !== bucket) continue;
                if (firstIdx < 0) firstIdx = i;
                lastIdx = i;
                values.push(cum[i + horizon] / cum[i] - 1);
            }
            // 该档全区间无样本：分布无从谈起，不产格子
            if (firstIdx < 0) continue;

            const sorted = Float64Array.from(values).sort();
            // hi 传 lastSampleIdx（blockRepresentatives 的区间两端含），即最后一个窗口完整的样本日
            const nEff = blockRepresentatives(codes, 0, lastSampleIdx, horizon, bucket);
            let up = 0;
            for (const v of values) if (v > 0) up += 1;

            cells.push({
                dim,
                bucket,
                horizon,
                caliber: CALIBER,
                status: nEff >= NEFF_MIN ? 'ok' : 'insufficient',
                nEff,
                p25: quantile(sorted, 0.25),
                p50: quantile(sorted, 0.5),
                p75: quantile(sorted, 0.75),
                probUp: up / values.length,
                probUpLow: null,
                probUpHigh: null,
                ciLow: null,
                ciHigh: null,
                dateMin: days[firstIdx].date,
                dateMax: days[lastIdx].date,
            });
        }
    }

    return cells;
}

/**
 * 研判层基线选择器：只要「档位命中 + 分布可展示」，不要求 CI。
 *
 * 为什么不能复用 selectCells：那个是 claim 发射的闸门，额外要求中位数 CI 排除 0
 * （`hasDirectionalMedian`）—— 它回答"能不能对外记一条 claim"，不是"这张卡能不能写出
 * 当日同类位置的历史分布"。PIT 格子按设计不跑 bootstrap、CI 为 null，套用 claim 门槛
 * 会让回填基线恒空。两个消费者，两套门槛。
 *
 * 排序与 selectCells 同序（dim、caliber），保证输出稳定可比。
 */
export function selectBaselineCells(
    cells: FrdCell[],
    bucketByDim: Record<string, number | null>,
    horizon = 20,
): FrdCell[] {
    return cells
        .filter((c) => c.horizon === horizon
            && c.status === 'ok'
            && bucketByDim[c.dim] !== null
            && bucketByDim[c.dim] !== undefined
            && bucketByDim[c.dim] === c.bucket
            && Number.isFinite(c.p25)
            && Number.isFinite(c.p50)
            && Number.isFinite(c.p75)
            && Number.isFinite(c.probUp))
        .sort((a, b) => a.dim.localeCompare(b.dim) || a.caliber.localeCompare(b.caliber));
}
