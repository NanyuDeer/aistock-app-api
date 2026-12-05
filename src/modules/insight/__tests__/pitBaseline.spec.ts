/**
 * PIT 基线格子（pitBaseline.cellsAt）测试。
 *
 * 基线格子回答的问题是：「站在 cutoff 当天收盘，按当时能看到的样本，六维各档的前瞻收益分布是什么样」。
 * 回填日度 claim 要用它，所以三条约束必须先钉死：
 *   1. 无前视：样本的 h 日窗口必须完整落在 cutoff 之前（dateMax 不越过边界日）
 *   2. 确定性：同输入同 cutoff 两次调用逐字段相等
 *   3. 单调性：cutoff 提前 → 样本区间变短 → 总 n_eff 不增
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { FrdCell } from '../claimEmission';
import { cellsAt, type PitInputs } from '../pitBaseline';

const DAY_MS = 86400000;
const START_UTC = Date.UTC(2026, 9, 1); // 2026-10-01

/**
 * 60 个连续自然日（函数只比较日期串先后，不认交易日历）。
 *
 * 用真实日期算术，而不是 `String((i % 28) + 1)` 之类的手拼：手拼会跨月回绕，
 * 日期串排序与构造顺序不再等价，后面按 indexOf 取的索引就不可信。
 */
function buildInputs(): { inputs: PitInputs; dates: string[] } {
    const dates = Array.from({ length: 60 }, (_, i) =>
        new Date(START_UTC + i * DAY_MS).toISOString().slice(0, 10));
    const states = dates.map((date, i) => ({
        date,
        buckets: {
            breadth: i % 2, // 0/1 交替：边界上最后一个样本落在哪一档可精确预测
            limit: 1,
            momentum: 2,
            vol: 0,
            margin: 1,
            dispersion: 2,
        },
    }));
    const indexPct = dates.map((date) => ({ date, pct: 0.005 }));
    return { inputs: { states, indexPct }, dates };
}

test('无前视：dateMax 不晚于 cutoff 前第 horizon 个样本日', () => {
    const { inputs, dates } = buildInputs();
    const cutoff = '2026-10-28';
    const horizon = 5;
    const cells = cellsAt(inputs, cutoff, horizon);

    // 排序后再取索引：断言锚点必须与实现读到的升序序列是同一套下标
    const sorted = [...dates].sort();
    const cutoffIdx = sorted.indexOf(cutoff);
    assert.ok(cutoffIdx > horizon, 'fixture: cutoff 之前应留出完整窗口');
    // 最后一个 h 日窗口完整的样本日：cutoffIdx - horizon（两端含）
    const boundaryIdx = cutoffIdx - horizon;
    const boundaryDate = sorted[boundaryIdx];

    assert.ok(cells.length > 0);
    for (const cell of cells) {
        assert.ok(
            cell.dateMax <= boundaryDate,
            `${cell.dim}/${cell.bucket} 的 dateMax=${cell.dateMax} 越过边界 ${boundaryDate}`,
        );
        assert.ok(cell.dateMin <= cell.dateMax);
        assert.equal(cell.horizon, horizon);
        assert.equal(cell.caliber, 'ew_all');
    }

    // breadth 按日期下标奇偶交替 → 档 0/1 的 dateMax 必须正好是边界内最后一个同奇偶日
    const breadth0 = cells.find((c) => c.dim === 'breadth' && c.bucket === 0);
    const breadth1 = cells.find((c) => c.dim === 'breadth' && c.bucket === 1);
    assert.ok(breadth0 && breadth1);
    const lastEven = boundaryIdx - (boundaryIdx % 2);
    const lastOdd = boundaryIdx - ((boundaryIdx + 1) % 2);
    assert.equal(breadth0.dateMax, sorted[lastEven]);
    assert.equal(breadth1.dateMax, sorted[lastOdd]);

    // indexPct 每日 +0.005（等比）→ h 日前瞻收益恒为 1.005^h - 1：概率 1，分位同值
    const fwd = 1.005 ** horizon - 1;
    assert.equal(breadth0.probUp, 1);
    assert.ok(Math.abs(breadth0.p50 - fwd) < 1e-12);
});

test('确定性：同输入同 cutoff 两次调用 deepEqual', () => {
    const { inputs } = buildInputs();
    const a = cellsAt(inputs, '2026-11-10', 5);
    const b = cellsAt(inputs, '2026-11-10', 5);
    assert.ok(a.length > 0);
    assert.deepEqual(a, b);
});

test('cutoff 提前，总 n_eff 不增', () => {
    const { inputs } = buildInputs();
    const total = (cells: FrdCell[]) => cells.reduce((sum, c) => sum + c.nEff, 0);

    const late = total(cellsAt(inputs, '2026-11-20', 5));
    const early = total(cellsAt(inputs, '2026-10-28', 5));

    assert.ok(late > 0, '晚 cutoff 应有有效观测');
    assert.ok(early <= late, `早 cutoff 总 n_eff=${early} 应不大于晚 cutoff=${late}`);
    // 本 fixture 块数随时长线性增长：严格小于可同时抓出「cutoff 未过滤、算了未来样本」
    assert.ok(early < late);
});

test('基线格子不给 CI：四个区间字段全为 null', () => {
    const { inputs } = buildInputs();
    const cells = cellsAt(inputs, '2026-11-20'); // 默认 horizon = 20

    assert.ok(cells.length > 0);
    for (const cell of cells) {
        assert.equal(cell.horizon, 20);
        assert.equal(cell.ciLow, null);
        assert.equal(cell.ciHigh, null);
        assert.equal(cell.probUpLow, null);
        assert.equal(cell.probUpHigh, null);
    }
});
