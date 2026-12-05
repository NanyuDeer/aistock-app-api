/**
 * 前瞻分布（forward_return_dist）的共享统计口径：分位数、块代表法 / n_eff 门槛。
 *
 * 【为什么单独成模块】
 * 回填要按日重算格子 —— 若把算法复制一份，两条路径迟早分位插值/块代表/n_eff 门槛漂移，
 * 而它们必须给出可比的数：同一个格子由两条路径算出来不一样，CI 与 status 就失去意义。
 *
 * 【约束】
 * 纯计算模块：不读库、不读环境变量、不看时钟。所有入参显式传入，便于测试与复用。
 * 这些常量与函数的数值口径来自 scripts/build-forward-dist.ts（S3），改动必须升 SPEC_VERSION。
 */

/**
 * 合并样本的 n_eff 门槛（原脚本 MIN_N_EFF_POOLED）。
 *
 * 为什么卡 n_eff 不卡 n_obs：相邻交易日的 h 日未来收益高度重叠，2,646 个交易日
 * 只有约 132 个独立观测；按天数算样本会系统性高估可信度。
 */
export const NEFF_MIN = 30;

/** 分段样本的 n_eff 门槛（原脚本 MIN_N_EFF_SEGMENT）。段内样本更少，独立定档 */
export const NEFF_MIN_SEGMENT = 10;

/** 线性插值分位（与 PG 的 percentile_cont 同口径）。入参必须已升序 */
export function quantile(sorted: Float64Array | number[], q: number): number {
    const n = sorted.length;
    if (n === 0) return NaN;
    if (n === 1) return sorted[0];
    const pos = (n - 1) * q;
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    if (lo === hi) return sorted[lo];
    return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

/**
 * 块代表法：把有效区间 [lo, hi] 切成不重叠块（块长 = h），块内取众数档位。
 * 返回**该档命中的块数**，即 n_eff（不重叠观测数）。
 *
 * 并列时取**靠近块末日**者（状态是"块末已成立的事实"，且规则固定可复现）。
 * 块内无有效档（codes < 0，预热期）的块不归属任何档；尾部落单不足一块的交易日丢弃。
 * 各档命中数之和 = 有档的块数，因此可横向比较。
 *
 * `lo` / `hi` 是 `codes` 的下标，**两端含**；分块从 `lo` 起切 —— `lo` 一变，分块对齐即变，
 * 所以不同区间（如合并样本与分段）的 n_eff 只在同一 `lo` 语义下才可比。
 *
 * @param h 块长，必须 > 0（h=0 会使块数为 Infinity 而死循环，h<0 会静默返回 0）
 */
export function blockRepresentatives(codes: Int8Array, lo: number, hi: number, h: number, target: number): number {
    if (!(h > 0)) throw new Error('blockRepresentatives: h 必须为正整数，收到 ' + h);
    let hit = 0;
    const span = hi - lo + 1;
    const blocks = Math.floor(span / h);
    const cnt = [0, 0, 0, 0]; // index0 不用，1..3 对应档 0..2
    const last = [-1, -1, -1, -1];
    for (let b = 0; b < blocks; b += 1) {
        const start = lo + b * h;
        const end = start + h - 1;
        cnt[1] = 0; cnt[2] = 0; cnt[3] = 0;
        last[1] = -1; last[2] = -1; last[3] = -1;
        for (let t = start; t <= end; t += 1) {
            const c = codes[t];
            if (c < 0) continue;
            cnt[c + 1] += 1;
            last[c + 1] = t;
        }
        let best = -1;
        let bestC = 0;
        let bestLast = -1;
        for (let k = 1; k <= 3; k += 1) {
            if (cnt[k] > bestC || (cnt[k] === bestC && cnt[k] > 0 && last[k] > bestLast)) {
                best = k - 1; bestC = cnt[k]; bestLast = last[k];
            }
        }
        if (best === target) hit += 1;
    }
    return hit;
}
