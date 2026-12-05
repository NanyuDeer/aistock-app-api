/**
 * 回填的两条硬守卫：窗口上限 + 状态/指数覆盖对齐。
 *
 * 【为什么必须抛错而不是降级】
 * 回填写的是历史 claim。窗口过长会把"补几天"变成"重算历史"（耗时不可控）；
 * 状态日与指数收益缺日则会让前瞻收益在缺日处断链——若静默按 pct=0 补，
 * 每个跨缺日的样本都被算成平盘一天，分布随之失真，而已落库的 payload 里看不出来。
 * 这类错误事后无法从 JSON 辨别，只能在入口拒绝。
 *
 * 纯函数模块：不读库、不看时钟，便于直接单测。
 */

/** 回填窗口上限：超过就不是"补几天"，而是"重算历史"，应走独立工单 */
export function assertBackfillWindow(dates: string[], max: number): void {
    if (dates.length > max) {
        throw new Error(
            `回填区间含 ${dates.length} 个交易日，超过 ${max} 个交易日上限；请分次回填或另开重算工单`,
        );
    }
}

/**
 * 状态每一天都必须在指数序列里有收益。
 *
 * 缺一天就抛错，绝不把缺日当 pct=0：PIT 基线的前瞻收益按累计净值算，
 * 缺口平盘会污染**所有跨该日的 h 日窗口**，不只是缺日当天的样本。
 */
export function assertIndexCoverage(
    states: ReadonlyArray<{ date: string }>,
    indexPct: ReadonlyArray<{ date: string }>,
): void {
    const have = new Set(indexPct.map((r) => r.date));
    const missing: string[] = [];
    for (const s of states) if (!have.has(s.date)) missing.push(s.date);
    if (missing.length === 0) return;

    const preview = missing.slice(0, 10).join(', ');
    const more = missing.length > 10 ? ` 等 ${missing.length} 天` : '';
    throw new Error(
        `指数日线（000300.SH）缺 ${missing.length} 个交易日（state_daily 有、index_daily 无）：${preview}${more}；`
        + '不能按 pct=0 补齐——缺日会污染所有跨该日的前瞻收益',
    );
}
