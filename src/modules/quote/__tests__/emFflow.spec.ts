import test from 'node:test'
import assert from 'node:assert/strict'

import { buildFflowUrl, combineFflowSeries, parseFflowKlines } from '../EmSnapshotService'

test('combineFflowSeries 按日期对齐求和，缺失日跳过', () => {
    const sh = { '2026-11-28': -100e8, '2026-11-29': 50e8, '2026-12-01': -232e8 }
    const sz = { '2026-11-28': -200e8, '2026-12-01': -324e8 }
    const rows = combineFflowSeries(sh, sz)
    assert.deepEqual(rows, [
        { date: '2026-11-28', netYuan: -300e8 },
        { date: '2026-12-01', netYuan: -556e8 },
    ])
})

test('combineFflowSeries 空输入返回空数组', () => {
    assert.deepEqual(combineFflowSeries({}, {}), [])
})

test('parseFflowKlines 丢弃缺失净额的行，不把空串解析成 0', () => {
    // "2026-12-01,"（f52 缺失带尾逗号）若走 Number() 会得到 0，
    // 往 20 日 z 里塞伪 0 = 伪造「资金中性」，必须整行丢弃。
    const parsed = parseFflowKlines(['2026-12-01,-23200000000', '2026-12-01,', 'bad'])
    assert.deepEqual(parsed, { '2026-12-01': -23200000000 })
})

test('buildFflowUrl fields2 只带 f51,f52（多带 f53~f56 接口只回 1 条）', () => {
    const url = buildFflowUrl('1.000001', 30)
    assert.strictEqual(url.searchParams.get('fields2'), 'f51,f52')
    assert.strictEqual(url.searchParams.get('secid'), '1.000001')
    assert.strictEqual(url.searchParams.get('klt'), '101')
    assert.strictEqual(url.searchParams.get('lmt'), '30')
})
