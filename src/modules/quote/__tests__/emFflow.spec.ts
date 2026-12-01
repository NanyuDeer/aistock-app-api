import test from 'node:test'
import assert from 'node:assert/strict'

import { combineFflowSeries } from '../EmSnapshotService'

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
