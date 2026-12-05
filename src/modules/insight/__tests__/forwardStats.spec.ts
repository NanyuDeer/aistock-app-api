/**
 * forwardStats 金标一致性测试
 *
 * 断言依据是 `scripts/build-forward-dist.ts` 搬迁前的实现（本文件里的 ref* 为逐字副本）。
 * 金标来源：`eeed29d^:scripts/build-forward-dist.ts`（即 refactor 提交的父版本）。
 * 这些口径一旦漂移，已入库的 forward_return_dist 与回填重算的格子就不可比，
 * 所以既断言手算的固定样例，也用随机扫描比对「新模块 == 原脚本」。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
    NEFF_MIN,
    NEFF_MIN_SEGMENT,
    blockRepresentatives,
    quantile,
} from '../forwardStats';

// ---------------------------------------------------------------------------
// 原脚本实现副本（搬迁前的小时点快照，勿改；它就是金标）
// ---------------------------------------------------------------------------

function refQuantile(sorted: Float64Array | number[], p: number): number {
    const n = sorted.length;
    if (n === 0) return NaN;
    if (n === 1) return sorted[0];
    const pos = (n - 1) * p;
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    if (lo === hi) return sorted[lo];
    return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

function refBlockRepresentatives(codes: Int8Array, lo: number, hi: number, h: number, target: number): number {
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

// 金标常量：搬迁前 scripts/build-forward-dist.ts 里的 MIN_N_EFF_POOLED / MIN_N_EFF_SEGMENT
const REF_NEFF_MIN = 30;
const REF_NEFF_MIN_SEGMENT = 10;

/** 确定性伪随机（测试要不依赖平台/顺序） */
function lcg(seed: number): () => number {
    let s = seed >>> 0;
    return () => {
        s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
        return s / 4294967296;
    };
}

// ---------------------------------------------------------------------------
// 分位数
// ---------------------------------------------------------------------------

test('quantile 用线性插值（percentile_cont 口径）', () => {
    const sorted = [0.01, 0.02, 0.03, 0.04, 0.05];
    // pos=(5-1)*p，落在整点直接取元素
    assert.equal(quantile(sorted, 0.5), 0.03);
    assert.equal(quantile(sorted, 0.25), 0.02);
    assert.equal(quantile(sorted, 0), 0.01);
    assert.equal(quantile(sorted, 1), 0.05);
    // 落在两点之间：pos=1.5 → 2.5
    assert.equal(quantile([1, 2, 3, 4], 0.5), 2.5);
});

test('quantile 空数组返回 NaN、单元素原样返回', () => {
    assert.ok(Number.isNaN(quantile([], 0.5)));
    assert.ok(Number.isNaN(quantile(new Float64Array(0), 0.9)));
    assert.equal(quantile([0.07], 0.1), 0.07);
    assert.equal(quantile([0.07], 0.9), 0.07);
});

test('quantile 与脚本原实现逐点一致（含 Float64Array 入参）', () => {
    const rand = lcg(20261205);
    for (let i = 0; i < 200; i += 1) {
        const n = 1 + Math.floor(rand() * 60);
        const arr = Array.from({ length: n }, () => (rand() - 0.5) * 0.4);
        arr.sort((a, b) => a - b);
        const f64 = Float64Array.from(arr);
        for (const q of [0, 0.025, 0.1, 0.25, 0.5, 0.75, 0.9, 0.975, 1]) {
            assert.equal(quantile(arr, q), refQuantile(arr, q), `n=${n} q=${q}`);
            assert.equal(quantile(f64, q), refQuantile(f64, q), `n=${n} q=${q}`);
        }
    }
});

// ---------------------------------------------------------------------------
// 块代表法 / n_eff
// ---------------------------------------------------------------------------

test('blockRepresentatives 块内众数定档，按目标档统计命中块数', () => {
    // 两块：[0,0] → 档 0，[1,1] → 档 1
    const codes = Int8Array.from([0, 0, 1, 1]);
    assert.equal(blockRepresentatives(codes, 0, 3, 2, 0), 1);
    assert.equal(blockRepresentatives(codes, 0, 3, 2, 1), 1);
    assert.equal(blockRepresentatives(codes, 0, 3, 2, 2), 0);
    // 各档 n_eff 之和 = 有档的块数
    const sum = [0, 1, 2].reduce((acc, b) => acc + blockRepresentatives(codes, 0, 3, 2, b), 0);
    assert.equal(sum, 2);
});

test('blockRepresentatives 并列时取靠近块末日者', () => {
    // [0,1]：各 1 次，档 1 更靠块末 → 定为档 1
    assert.equal(blockRepresentatives(Int8Array.from([0, 1]), 0, 1, 2, 1), 1);
    assert.equal(blockRepresentatives(Int8Array.from([0, 1]), 0, 1, 2, 0), 0);
    // [1,0]：各 1 次，档 0 更靠块末 → 定为档 0
    assert.equal(blockRepresentatives(Int8Array.from([1, 0]), 0, 1, 2, 0), 1);
    assert.equal(blockRepresentatives(Int8Array.from([1, 0]), 0, 1, 2, 1), 0);
});

test('blockRepresentatives 忽略预热期无档日（-1），整块无档则不定档', () => {
    const codes = Int8Array.from([-1, -1, 2, 2]);
    assert.equal(blockRepresentatives(codes, 0, 3, 2, 2), 1);
    assert.equal(blockRepresentatives(codes, 0, 3, 2, 0), 0);
    // 半块有档仍按有档日计众数
    assert.equal(blockRepresentatives(Int8Array.from([-1, 1]), 0, 1, 2, 1), 1);
});

test('blockRepresentatives 尾部落单的残块被丢弃（块数取 floor）', () => {
    // span=5, h=2 → 只切 2 块，最后一天不参与
    const codes = Int8Array.from([0, 0, 0, 0, 1]);
    assert.equal(blockRepresentatives(codes, 0, 4, 2, 0), 2);
    assert.equal(blockRepresentatives(codes, 0, 4, 2, 1), 0);
});

test('blockRepresentatives 与脚本原实现逐例一致', () => {
    const rand = lcg(20261125);
    for (let i = 0; i < 300; i += 1) {
        const n = 1 + Math.floor(rand() * 40);
        // -1（预热期无档）..2
        const codes = Int8Array.from({ length: n }, () => Math.floor(rand() * 4) - 1);
        const lo = Math.floor(rand() * n);
        const hi = lo + Math.floor(rand() * (n - lo));
        const h = 1 + Math.floor(rand() * 6);
        for (const target of [0, 1, 2]) {
            assert.equal(
                blockRepresentatives(codes, lo, hi, h, target),
                refBlockRepresentatives(codes, lo, hi, h, target),
                `n=${n} lo=${lo} hi=${hi} h=${h} target=${target}`,
            );
        }
    }
});

test('blockRepresentatives 拒绝非正块长（h<=0 会死循环或静默返回 0）', () => {
    // 回填会直接复用这个函数，非法块长必须早失败而不是算出假 n_eff
    assert.throws(() => blockRepresentatives(new Int8Array([0, 0]), 0, 2, 0, 0), /h 必须/);
    assert.throws(() => blockRepresentatives(new Int8Array([0, 0]), 0, 1, -1, 0), /h 必须/);
});

test('n_eff 门槛常量与脚本一致', () => {
    assert.equal(NEFF_MIN, REF_NEFF_MIN);
    assert.equal(NEFF_MIN_SEGMENT, REF_NEFF_MIN_SEGMENT);
    assert.equal(NEFF_MIN, 30);
    assert.equal(NEFF_MIN_SEGMENT, 10);
});
