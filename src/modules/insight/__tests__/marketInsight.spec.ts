import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
    buildBaselineItem,
    buildConstraint,
    buildInsight,
    buildInvalidation,
    buildPhenomenon,
    buildPosition,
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
        phase: 'purging', drawdown: -0.2963, episodeId: 19, episodeDays: 90,
        eventKind: null, ...over,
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
    assert.ok(purging.includes('两融仍在出清'));
    assert.ok(purging.includes('第 19 个回合第 90 个交易日'));
    assert.ok(!purging.includes('完成信号'));
    assert.ok(buildConstraint(purge({ eventKind: 'complete' })).includes('出清完成信号'));
    assert.ok(buildConstraint(purge({ phase: 'easing' })).includes('出清回补中'));
});

test('失效条件：阈值由当日数值推，且有下限', () => {
    const lines = buildInvalidation(state());
    assert.deepEqual(lines, [
        '涨停家数回落到 101 家以下',     // round(504 × 0.2)
        '上涨占比跌破 66.5%',            // 96.52% − 30pp
        '出清回合结束（余额回到 -8% 以内）',
    ]);
    // 极小的涨停数不该给出「回落到 0 家以下」
    const calm = buildInvalidation(state({ limitUp: 10, upRatio: 0.42 }));
    assert.ok(calm[0].includes('100 家以下'));
    assert.ok(calm[1].includes('35.0%'));  // 42% − 30pp = 12% → 取下限 35%
});

test('基线一条一段话，不做综合分', () => {
    const item = buildBaselineItem(cell());
    assert.equal(item.cell, 'limit0/ew_all/h20');
    assert.equal(item.text, '涨跌停低位下，20 日全市场等权中位数 +1.41%，P(涨) 60.0%');
    assert.equal(item.n_eff, 109);
    // 区间图要数字，不能只给文案
    assert.deepEqual([item.p25, item.p50, item.p75, item.prob_up], [-0.0258, 0.0141, 0.0578, 0.6004]);
});

test('缺输入不阻断，但必须进 degraded 并在约束里说明', () => {
    const full = buildInsight({ state: state(), rarity, purge: purge(), baseline: [buildBaselineItem(cell())] });
    assert.deepEqual(full.degraded, []);
    assert.deepEqual(full.invalidation.length, 3);

    const empty = buildInsight({ state: state(), rarity: null, purge: null, baseline: [] });
    assert.deepEqual(empty.degraded, ['rarity', 'purge', 'baseline']);
    assert.ok(empty.constraint.startsWith('今日没有可引用的历史基线'));
    assert.ok(empty.constraint.includes('无出清数据'));
});
