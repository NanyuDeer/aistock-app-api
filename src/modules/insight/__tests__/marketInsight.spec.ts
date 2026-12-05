import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
    buildBaselineItem,
    buildConflict,
    buildConstraint,
    buildInsight,
    buildInvalidation,
    buildInvalidationDetail,
    buildPhenomenon,
    buildPosition,
    buildShift,
    classifyRegime,
    prevBucketsAt,
    regimeStreak,
    type PurgeFacts,
    type StateFacts,
} from '../marketInsight';
import type { FrdCell } from '../claimEmission';

function state(over: Partial<StateFacts> = {}): StateFacts {
    return {
        date: '2026-11-30',
        traded: 5572,
        upRatio: 0.9652,
        medianPct: 6.91,
        limitUp: 504,
        limitDown: 4,
        ewRet: 0.0732,
        buckets: { breadth: 2, limit: 0, momentum: 1, vol: 2, margin: 0, dispersion: 2 },
        specVersion: 'v1',
        ...over,
    };
}

const rarity = { breadthRank: 0.998, limitRank: 0.998, windowDays: 499 };

function cell(over: Partial<FrdCell> = {}): FrdCell {
    return {
        dim: 'limit', bucket: 0, horizon: 20, caliber: 'ew_all', status: 'ok',
        nEff: 109, p25: -0.0258, p50: 0.0141, p75: 0.0578,
        probUp: 0.6004, probUpLow: 0.5395, probUpHigh: 0.6661,
        ciLow: 0.0049, ciHigh: 0.0249,
        dateMin: '2016-01-04', dateMax: '2026-10-31',
        ...over,
    };
}

function purge(over: Partial<PurgeFacts> = {}): PurgeFacts {
    return {
        as_of: '2026-11-30', phase: 'purging', drawdown: -0.2963, episodeId: 19,
        episodeDays: 90, eventKind: null, balanceDeltaPct: 0.004, ...over,
    };
}

test('位置只取三个维度，缺档位时说未知', () => {
    assert.deepEqual(buildPosition(state().buckets), {
        breadth: '极宽', vol: '高波动', margin: '低杠杆',
        summary: '极宽 + 高波动 + 低杠杆',
    });
    const missing = buildPosition({ breadth: null, vol: 1, margin: 2 });
    assert.equal(missing.breadth, '广度未知');
    assert.equal(missing.vol, '中波动');
});

test('现象有分位就用分位，没有就写缺失', () => {
    assert.ok(buildPhenomenon(state(), rarity).includes('近三年分位 0.998'));
    assert.ok(buildPhenomenon(state(), null).includes('近三年分位 缺失'));
});

test('约束按出清阶段生成，完成信号只在事件日出现', () => {
    assert.equal(buildConstraint(null), '无出清数据（margin_purge_daily 尚无该日）');
    assert.ok(buildConstraint(purge({ phase: 'none' })).includes('不在出清区间'));
    const purging = buildConstraint(purge());
    assert.ok(purging.includes('仍在出清'));
    assert.ok(purging.includes('第 19 个回合第 90 个交易日'));
    assert.ok(!purging.includes('完成信号'));
    assert.ok(buildConstraint(purge({ eventKind: 'complete' })).includes('出清完成信号'));
    assert.ok(buildConstraint(purge({ phase: 'easing' })).includes('出清回补中'));
});

test('约束段分开余额位置与资金动向，不用解释性动词', () => {
    const text = buildConstraint(purge({ balanceDeltaPct: 0.004 }));
    assert.ok(text.includes('余额位置'), text);
    assert.ok(text.includes('资金动向：余额较前一日 +0.40%'), text);
    for (const word of ['加仓', '撤资', '流入', '流出']) {
        assert.ok(!text.includes(word), `「${word}」不应出现在约束段：${text}`);
    }
});

test('余额变动缺失时只写余额位置，不写资金动向也不写未知', () => {
    const text = buildConstraint(purge({ balanceDeltaPct: null }));
    assert.ok(text.includes('余额位置'), text);
    assert.ok(!text.includes('资金动向'), text);
    assert.ok(!text.includes('未知'), text);
});

test('失效条件：未触发写绝对式，阈值由当日数值推且有下限', () => {
    const inv = buildInvalidationDetail(state(), purge(), [buildBaselineItem(cell())]);
    assert.deepEqual(inv.invalidation, [
        '涨停家数回落到 101 家以下',     // round(504 × 0.2)
        '上涨占比跌破 66.5%',            // 96.52% − 30pp
        '出清回合结束（余额回到 -8% 以内）',
    ]);
    assert.deepEqual(inv.windows, ['5 个交易日', '5 个交易日', '20 个交易日']);
    assert.deepEqual(inv.degraded, []);
});

test('绝对式当天已成立时改相对式，且必须带今日基准值', () => {
    const inv = buildInvalidationDetail(
        state({ limitUp: 10, upRatio: 0.42 }),
        purge(),
        [buildBaselineItem(cell())],
    );
    assert.deepEqual(inv.invalidation, [
        // 10 家 < 100 下限：写「回落到 100 家以下」等于当天就成立
        '涨停家数较今日 10 家再减少 20%',
        // 42% − 30pp = 12% → 取下限 35%；42% 仍在 35% 上方，绝对式未触发
        '上涨占比跌破 35.0%',
        '出清回合结束（余额回到 -8% 以内）',
    ]);
    assert.equal(inv.windows.length, inv.invalidation.length);
});

test('12-04 型极端日不再写出当天已成立的失效条件', () => {
    const s = state({ date: '2026-12-04', upRatio: 0.0825, limitUp: 44, limitDown: 104 });
    const { invalidation, windows, degraded } = buildInvalidationDetail(s, purge(), []);
    // 44 家 < 100、8.25% < 35%：两条绝对式当天都已成立，必须消失
    assert.ok(!invalidation.some((x) => x.includes('涨停家数回落到 100 家以下')));
    assert.ok(!invalidation.some((x) => x.includes('上涨占比跌破 35')));
    assert.equal(windows.length, invalidation.length);
    assert.ok(!degraded.includes('no_valid_invalidator') || invalidation.length === 0);
});

test('极端日有看多基线时给带基准的相对式；跌破 0 的条件不可构造则丢弃', () => {
    const s = state({ date: '2026-12-04', upRatio: 0.0825, limitUp: 44, limitDown: 104 });
    const { invalidation } = buildInvalidationDetail(s, purge(), [buildBaselineItem(cell())]);
    assert.ok(invalidation.includes('涨停家数较今日 44 家再减少 20%'));
    // 8.25% 再降 10 个百分点 = −1.75%，永远不成立 —— 写它比留空更糟
    assert.ok(!invalidation.some((x) => x.includes('再降 10 个百分点')));
});

test('兼容入口 buildInvalidation 只返回条件文本（无出清上下文）', () => {
    // 旧入口拿不到 purge / baseline：只保留两条未触发的绝对式，不编造出清条件
    assert.deepEqual(buildInvalidation(state()), [
        '涨停家数回落到 101 家以下',
        '上涨占比跌破 66.5%',
    ]);
});

test('全废 → 空数组 + 标记', () => {
    const s = state({ upRatio: 0.30, limitUp: 5, limitDown: 120 });
    const { invalidation, windows, degraded } = buildInvalidationDetail(
        s,
        purge({ phase: 'none', drawdown: -0.05 }),
        [],
    );
    assert.deepEqual(invalidation, []);
    assert.deepEqual(windows, []);
    assert.ok(degraded.includes('no_valid_invalidator'));
});

test('buildInsight 的失效条件与观察窗口一一对应，全废时进 degraded', () => {
    const full = buildInsight({
        state: state(), rarity, purge: purge(), baseline: [buildBaselineItem(cell())],
        regimeDays: 6, prev: null,
    });
    assert.deepEqual(full.invalidation_windows, ['5 个交易日', '5 个交易日', '20 个交易日']);
    assert.equal(full.invalidation_windows.length, full.invalidation.length);
    assert.ok(!full.degraded.includes('no_valid_invalidator'));

    const dead = buildInsight({
        state: state({ upRatio: 0.30, limitUp: 5, limitDown: 120 }),
        rarity, purge: purge({ phase: 'none', drawdown: -0.05 }), baseline: [],
        regimeDays: 1, prev: null,
    });
    assert.deepEqual(dead.invalidation, []);
    assert.deepEqual(dead.invalidation_windows, []);
    assert.ok(dead.degraded.includes('no_valid_invalidator'));
});

test('基线一条一段话，不做综合分', () => {
    const item = buildBaselineItem(cell());
    assert.equal(item.cell, 'limit0/ew_all/h20');
    assert.equal(
        item.text,
        '涨跌停低位下，20 日全市场等权中位数 +1.41%，P(涨) 60.0%'
        + '（匹配条件：涨跌停=低位；标的：全市场等权；窗口：20 日；样本 109 个独立块，2016-01-04~2026-10-31）',
    );
    assert.equal(item.n_eff, 109);
    // 区间图要数字，不能只给文案
    assert.deepEqual([item.p25, item.p50, item.p75, item.prob_up], [-0.0258, 0.0141, 0.0578, 0.6004]);
});

test('基线公开匹配条件、标的、窗口与样本范围', () => {
    const { text } = buildBaselineItem(cell());
    assert.ok(text.includes('匹配条件：涨跌停=低位'), text);
    assert.ok(text.includes('标的：全市场等权'), text);
    assert.ok(text.includes('窗口：20 日'), text);
    assert.ok(text.includes('样本 109 个独立块，2016-01-04~2026-10-31'), text);
});

test('缺输入不阻断，但必须进 degraded 并在约束里说明', () => {
    const full = buildInsight({
        state: state(), rarity, purge: purge(), baseline: [buildBaselineItem(cell())],
        regimeDays: 6, prev: null,
    });
    assert.deepEqual(full.degraded, []);
    assert.deepEqual(full.invalidation.length, 3);

    const empty = buildInsight({
        state: state(), rarity: null, purge: null, baseline: [],
        regimeDays: 1, prev: null,
    });
    assert.deepEqual(empty.degraded, ['rarity', 'purge', 'baseline']);
    assert.ok(empty.constraint.startsWith('今日没有可引用的历史基线'));
    assert.ok(empty.constraint.includes('无出清数据'));
});

test('局面：广度 × 杠杆的七个组合，缺档位为未知', () => {
    const cases: Array<[number | null, number | null, string]> = [
        [2, 2, '亢奋普涨'],
        [2, 1, '温和普涨'],
        [2, 0, '缩杠杆反弹'],
        [1, 0, '分化震荡'],
        [1, 2, '分化震荡'],
        [0, 2, '逆势加仓'],
        [0, 1, '阴跌'],
        [0, 0, '杀跌去杠杆'],
        [null, 0, '局面数据不足'],
    ];
    for (const [b, m, label] of cases) {
        assert.equal(classifyRegime(b, m).label, label, `b=${b} m=${m}`);
    }
});

test('变化：局面变了才报，转强转弱由广度决定', () => {
    const cur = classifyRegime(0, 2);   // 逆势加仓
    // 一周前是杀跌去杠杆（广度 0，杠杆 0）：广度没变 → 结构变化
    assert.equal(buildShift(cur, 0, { breadth: 0, margin: 0 }), '较一周前结构变化（杀跌去杠杆 → 逆势加仓）');
    // 一周前是分化（广度 1）→ 转弱
    assert.equal(buildShift(cur, 0, { breadth: 1, margin: 1 }), '较一周前转弱（分化震荡 → 逆势加仓）');
    // 一周前同样是逆势加仓 → 不报
    assert.equal(buildShift(cur, 0, { breadth: 0, margin: 2 }), null);
    // 没有历史 → 不报
    assert.equal(buildShift(cur, 0, null), null);
});

test('矛盾：只在两种情况下出现，其余不硬凑', () => {
    const bull = buildBaselineItem(cell({ p50: 0.0141 }));
    const bear = buildBaselineItem(cell({ p50: -0.0092, probUp: 0.42 }));
    const divergence = classifyRegime(1, 0);
    const euphoria = classifyRegime(2, 2);

    // 基线偏多 + 今天普跌 + 出清中 → 矛盾
    assert.ok(buildConflict([bull], divergence, purge(), 0)!.includes('两个信号不一致'));
    // 出清结束（none）→ 不矛盾
    assert.equal(buildConflict([bull], divergence, purge({ phase: 'none' }), 0), null);
    // 基线偏多但今天不是普跌 → 不挂这句（否则出清几十天里每天都挂）
    assert.equal(buildConflict([bull], divergence, purge(), 1), null);
    assert.equal(buildConflict([bull], divergence, purge(), 2), null);
    // 普涨 + 基线全负 → 矛盾
    assert.ok(buildConflict([bear], euphoria, purge({ phase: 'none' }), 2)!.includes('后续偏弱'));
    // 无基线 → 不矛盾
    assert.equal(buildConflict([], euphoria, purge(), 0), null);
});

test('buildInsight 带上局面与持续天数', () => {
    const payload = buildInsight({
        state: state(), rarity, purge: purge(), baseline: [buildBaselineItem(cell())],
        regimeDays: 6, prev: { breadth: 2, margin: 1 },
    });
    // 默认 state(): 广度 2 + 杠杆 0 → 缩杠杆反弹
    assert.equal(payload.regime.label, '缩杠杆反弹');
    assert.equal(payload.shift, '较一周前结构变化（温和普涨 → 缩杠杆反弹）');
    assert.equal(payload.regime.days, 6);
    // 图要数字
    assert.equal(payload.metrics.up_ratio, 0.9652);
    assert.equal(payload.metrics.purge_drawdown, -0.2963);
});

test('连续天数与一周前档位', () => {
    const h = [
        { breadth: 2, margin: 1 }, { breadth: 2, margin: 1 },
        { breadth: 0, margin: 0 }, { breadth: 0, margin: 0 },
        { breadth: 0, margin: 0 }, { breadth: 0, margin: 0 },
    ];
    assert.equal(regimeStreak(h), 4);
    assert.deepEqual(prevBucketsAt(h, 5), { breadth: 2, margin: 1 });
    assert.equal(prevBucketsAt(h.slice(0, 3), 5), null);
    assert.equal(regimeStreak([]), 0);
});

// ---------------------------------------------------------------- 溯源（I0 契约冻结）

function fullInsight() {
    return buildInsight({
        state: state(),
        rarity,
        purge: purge(),
        baseline: [buildBaselineItem(cell())],
        regimeDays: 6,
        prev: { breadth: 1, margin: 0 },
    });
}

test('溯源四件套：data_cutoff / as_of / snapshot_id / provenance 都在', () => {
    const insight = fullInsight();
    assert.equal(insight.data_cutoff, '2026-11-30');
    // as_of 由 data_cutoff 派生，不读系统时钟 —— 同一天重跑必须逐字相同
    assert.equal(insight.as_of, '2026-11-30T15:00:00+08:00');
    assert.equal(insight.snapshot_id, 'state_daily:2026-11-30@v1');
    assert.equal(insight.provenance.state.table, 'state_daily');
    assert.equal(insight.provenance.state.spec_version, 'v1');
});

test('溯源可复现：buildInsight 不依赖运行时刻', () => {
    const a = fullInsight();
    const b = fullInsight();
    assert.deepEqual(a, b);
});

test('每条基线指回格子与样本窗口（「过去十年」到底是哪十年）', () => {
    const insight = fullInsight();
    assert.equal(insight.baseline.length, 1);
    assert.deepEqual(insight.provenance.claims, [
        {
            cell: insight.baseline[0].cell,
            date_min: '2016-01-04',
            date_max: '2026-10-31',
            n_eff: 109,
        },
    ]);
    // 窗口必须从 cell 透传到 baseline 条目上，而不是只留在 provenance 里
    assert.equal(insight.baseline[0].date_min, '2016-01-04');
    assert.equal(insight.baseline[0].date_max, '2026-10-31');
});

test('出清缺失：provenance.purge 为 null 且 degraded 里说明', () => {
    const insight = buildInsight({
        state: state(),
        rarity,
        purge: null,
        baseline: [buildBaselineItem(cell())],
        regimeDays: 3,
        prev: null,
    });
    assert.equal(insight.provenance.purge, null);
    assert.ok(insight.degraded.includes('purge'));
});

test('出清存在：provenance.purge 带回合与事件类型', () => {
    const insight = fullInsight();
    assert.deepEqual(insight.provenance.purge, {
        table: 'margin_purge_daily',
        trade_date: '2026-11-30',
        phase: 'purging',
        episode_id: 19,
        episode_days: 90,
        event_kind: null,
    });
});

test('无基线：claims 为空数组，不造假条目', () => {
    const insight = buildInsight({
        state: state(),
        rarity,
        purge: purge(),
        baseline: [],
        regimeDays: 1,
        prev: null,
    });
    assert.deepEqual(insight.provenance.claims, []);
    assert.ok(insight.degraded.includes('baseline'));
});

// ---------------------------------------------------------------- 出清 T+1（2026-12-04）

test('purge_as_of 透传实际行日期，且 provenance 用它而不是研判日', () => {
    // 两融 T+1：研判日 12-04，出清行只能到 12-03
    const insight = buildInsight({
        state: state({ date: '2026-12-04' }),
        rarity,
        purge: purge({ as_of: '2026-12-03' }),
        baseline: [buildBaselineItem(cell())],
        regimeDays: 2,
        prev: null,
    });
    assert.equal(insight.purge_as_of, '2026-12-03');
    assert.equal(insight.provenance.purge?.trade_date, '2026-12-03');
    // 关键：T-1 不是「缺失」，degraded 不该挂 purge
    assert.ok(!insight.degraded.includes('purge'));
});

test('T-1 出清在「约束」段里标出数据日期，避免被读成当日杠杆', () => {
    const text = buildConstraint(purge({ as_of: '2026-12-03' }), '2026-12-04');
    assert.ok(text.includes('两融数据截至 2026-12-03'), text);
});

test('出清日期与研判日一致时不加滞后说明', () => {
    const text = buildConstraint(purge({ as_of: '2026-12-04' }), '2026-12-04');
    assert.ok(!text.includes('两融数据截至'), text);
});

test('出清真缺失：purge_as_of 为 null 且 degraded 报 purge', () => {
    const insight = buildInsight({
        state: state({ date: '2026-12-04' }),
        rarity,
        purge: null,
        baseline: [buildBaselineItem(cell())],
        regimeDays: 1,
        prev: null,
    });
    assert.equal(insight.purge_as_of, null);
    assert.ok(insight.degraded.includes('purge'));
});
