/**
 * 回填守卫测试：窗口上限与指数覆盖。
 *
 * 两条都是"入口拒绝"策略，测试要钉住**边界**：
 *   - 等于上限允许、超过一天就拒绝；
 *   - 缺任何一个指数日都拒绝（不允许静默按 pct=0 补）。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { assertBackfillWindow, assertIndexCoverage } from '../backfillGuard';

test('超过 60 个交易日直接拒绝', () => {
    const dates = Array.from({ length: 61 }, (_, i) => `d${i}`);
    assert.throws(() => assertBackfillWindow(dates, 60), /超过 60 个交易日上限/);
});

test('等于上限允许', () => {
    const dates = Array.from({ length: 60 }, (_, i) => `d${i}`);
    assert.doesNotThrow(() => assertBackfillWindow(dates, 60));
});

test('assertIndexCoverage：全覆盖不抛', () => {
    const states = [{ date: '2026-10-01' }, { date: '2026-10-02' }];
    const indexPct = [
        { date: '2026-10-01', pct: 0.01 },
        { date: '2026-10-02', pct: -0.02 },
    ];
    assert.doesNotThrow(() => assertIndexCoverage(states, indexPct));
});

test('assertIndexCoverage：缺一天就抛错，消息点名缺日', () => {
    const states = [{ date: '2026-10-01' }, { date: '2026-10-02' }, { date: '2026-10-03' }];
    const indexPct = [
        { date: '2026-10-01', pct: 0.01 },
        { date: '2026-10-03', pct: -0.02 },
    ];
    // 不能用 pct=0 静默补：消息里必须能看到具体缺的是哪一天
    assert.throws(() => assertIndexCoverage(states, indexPct), /2026-10-02/);
});
