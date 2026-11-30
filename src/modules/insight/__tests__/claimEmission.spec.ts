import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
    anchorConfidence,
    buildClaimId,
    buildStatement,
    isEmittable,
    selectCells,
    type FrdCell,
} from '../claimEmission';

function cell(over: Partial<FrdCell> = {}): FrdCell {
    return {
        dim: 'limit',
        bucket: 0,
        horizon: 20,
        caliber: 'ew_all',
        status: 'ok',
        nEff: 109,
        p25: -0.0258,
        p50: 0.0141,
        p75: 0.0578,
        probUp: 0.6004,
        probUpLow: 0.5395,
        probUpHigh: 0.6661,
        ciLow: 0.0049,
        ciHigh: 0.0249,
        dateMin: '2016-01-04',
        dateMax: '2026-10-31',
        ...over,
    };
}

test('只有 ok 且中位数 CI 排除 0 的格子可发布', () => {
    assert.equal(isEmittable(cell()), true);
    // CI 跨 0：没有方向，记成 claim 会让命中率往 50% 回归
    assert.equal(isEmittable(cell({ ciLow: -0.02, ciHigh: 0.0049 })), false);
    assert.equal(isEmittable(cell({ status: 'segment_limited' })), false);
    assert.equal(isEmittable(cell({ status: 'void' })), false);
    assert.equal(isEmittable(cell({ ciLow: null, ciHigh: null })), false);
});

test('负向且 CI 排除 0 的格子也可发布', () => {
    const c = cell({ dim: 'margin', bucket: 0, caliber: 'hs300', p50: -0.0092, ciLow: -0.0200, ciHigh: -0.0021 });
    assert.equal(isEmittable(c), true);
    assert.ok(buildStatement(c).includes('中位数为负'));
});

test('selectCells 按当日档位与窗口筛选，并稳定排序', () => {
    const cells = [
        cell({ dim: 'momentum', bucket: 2 }),
        cell({ dim: 'limit', bucket: 0 }),
        cell({ dim: 'breadth', bucket: 0 }),
        cell({ dim: 'breadth', bucket: 1 }),
        cell({ dim: 'limit', bucket: 0, horizon: 5 }),
        cell({ dim: 'vol', bucket: 2, caliber: 'hs300', ciLow: -0.01, ciHigh: 0.01 }),
    ];
    const picked = selectCells(cells, { breadth: 0, limit: 0, momentum: 1, vol: 2 });
    assert.deepEqual(
        picked.map((c) => `${c.dim}${c.bucket}_${c.caliber}_h${c.horizon}`),
        ['breadth0_ew_all_h20', 'limit0_ew_all_h20'],
    );
});

test('buildClaimId 可读且含档位与口径', () => {
    assert.equal(
        buildClaimId('2026-11-30', cell()),
        'cl_20261130_ALL_limit0_ew_all_h20',
    );
});

test('anchorConfidence 钳到自身 CI 并保留 3 位', () => {
    assert.deepEqual(anchorConfidence(cell({ probUp: 0.6004 })), { value: 0.6, clamped: false });
    // 超出上界 → 钳回并标记
    const high = anchorConfidence(cell({ probUp: 0.72, probUpLow: 0.5395, probUpHigh: 0.6661 }));
    assert.deepEqual(high, { value: 0.666, clamped: true });
    const low = anchorConfidence(cell({ probUp: 0.40, probUpLow: 0.5395, probUpHigh: 0.6661 }));
    assert.deepEqual(low, { value: 0.54, clamped: true });
});

test('buildStatement：中文档位、口径、正负号与样本量', () => {
    const s = buildStatement(cell());
    assert.ok(s.includes('涨跌停低位下'));
    assert.ok(s.includes('全市场等权'));
    assert.ok(s.includes('中位数为正'));
    assert.ok(s.includes('+1.41%'));
    assert.ok(s.includes('P(涨) 60.0%'));
    assert.ok(s.includes('n_eff=109'));
    assert.ok(s.includes('2016-01 ~ 2026-10'));
    // 不再出现 S5 那句只对正偏分布成立的解释
    assert.ok(!s.includes('左尾'));
});
