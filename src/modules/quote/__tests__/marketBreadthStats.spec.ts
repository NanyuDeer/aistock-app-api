import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { computeBreadthPctStats } from '../marketBreadthStats';

describe('computeBreadthPctStats', () => {
    it('按全量日线算等权平均与中位数', () => {
        const stats = computeBreadthPctStats([
            { pct_chg: -4.0 },
            { pct_chg: -2.0 },
            { pct_chg: 1.0 },
            { pct_chg: 3.0 },
        ]);

        assert.equal(stats.equal_weight_change_pct, -0.5);
        assert.equal(stats.median_change_pct, -0.5);
    });

    it('奇数样本的中位数取中间值', () => {
        const stats = computeBreadthPctStats([
            { pct_chg: -4.0 },
            { pct_chg: 0.0 },
            { pct_chg: 9.9 },
        ]);

        assert.equal(stats.equal_weight_change_pct, 1.9667);
        assert.equal(stats.median_change_pct, 0);
    });

    it('保留 4 位小数，避免浮点噪音进快照', () => {
        const stats = computeBreadthPctStats([
            { pct_chg: 0.123456 },
            { pct_chg: 0.123456 },
        ]);

        assert.equal(stats.equal_weight_change_pct, 0.1235);
        assert.equal(stats.median_change_pct, 0.1235);
    });

    it('过滤非有限值；空样本返回 0 而不是 NaN', () => {
        const stats = computeBreadthPctStats([
            { pct_chg: Number.NaN },
            { pct_chg: 2.0 },
        ]);
        assert.equal(stats.equal_weight_change_pct, 2);
        assert.equal(stats.median_change_pct, 2);

        const empty = computeBreadthPctStats([]);
        assert.equal(empty.equal_weight_change_pct, 0);
        assert.equal(empty.median_change_pct, 0);
    });
});
