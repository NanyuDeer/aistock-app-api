/**
 * M2 板块验证: GET /internal/ths/index-map 路由测试（Task 1）
 *
 * 组装方式对齐 internal.index-kline.test.ts：随机端口监听 + x-internal-token；
 * monkey-patch ThsBoardService.__indexMapDeps（不触达真实 Tushare）。
 *
 * 相对 brief 的四处一致性微调（详见 task-1-report.md）：
 * 1. 挂载 '/internal' 前缀（仓库既有惯例；brief 示例裸挂载 + /internal/... 请求路径会 404）
 * 2. mock 按 type 区分 N=概念 / I=行业 各返回 1 条 → 全表合并后 ts_codes.length === 2（与断言一致）
 * 3. 每个用例前 __resetIndexMapCache()：用例 1 会填充进程缓存，不重置则用例 2 命中缓存返回 200 而非 502
 * 4. 拆解改用 redis.disconnect()（对齐 internal.index-kline.test.ts 惯例；
 *    拆解期 CacheService 降级 WARN 为本机 Redis 环境噪音，不影响断言）
 */

import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import test, { after, afterEach, before } from 'node:test'
import express from 'express'
import internalRouter from './internal'
import * as ThsBoardService from '../../modules/quote/ThsBoardService'
import pool from '../db'
import redis from '../redis'
import { closeAllAgents } from '../../shared/utils/httpAgent'

const INTERNAL_TOKEN = process.env.INTERNAL_API_TOKEN || process.env.INTERNAL_TOKEN || 'change-me-in-production'
interface HttpResponse { status: number; body: unknown }
function makeGetRequest(port: number, path: string, token?: string): Promise<HttpResponse> {
    return new Promise((resolve, reject) => {
        const headers: Record<string, string> = {}
        if (token !== undefined) headers['x-internal-token'] = token
        const req = http.get({ hostname: '127.0.0.1', port, path, headers }, (res) => {
            let data = ''
            res.on('data', (c: Buffer) => (data += c.toString()))
            res.on('end', () => {
                try { resolve({ status: res.statusCode || 0, body: JSON.parse(data) }) }
                catch { resolve({ status: res.statusCode || 0, body: data }) }
            })
        })
        req.on('error', reject)
    })
}

let server: http.Server
let port: number
before(async () => {
    const app = express()
    app.use('/internal', internalRouter)
    server = app.listen(0)
    await new Promise<void>((r) => server.once('listening', r))
    port = (server.address() as AddressInfo).port
})
after(async () => {
    server?.close()
    await pool.end().catch(() => {})
    redis.disconnect()
    await closeAllAgents()
})

/** monkey-patch 注入：tsx ESM 下 namespace 绑定只读（getter），按仓库惯例（__marketEventHandlers）
 * 只替换 __indexMapDeps 对象的 getThsIndex 属性，不重绑命名空间本身。 */
function patchGetThsIndex(impl: ThsBoardService.ThsBoardDeps['getThsIndex']): void {
    ThsBoardService.__indexMapDeps.getThsIndex = impl
}

test('GET /internal/ths/index-map -> 200 返回全表 + updated_at', async () => {
    // monkey-patch 真实取数层（N=概念 / I=行业 各 1 条 → 全表 2 条）
    patchGetThsIndex(async (type: string) => (type === 'N'
        ? [{ ts_code: '885525.TI', name: '白酒概念', count: 20, exchange: 'A', list_date: '20140415', type: 'N' }]
        : [{ ts_code: '881121.TI', name: '半导体', count: 100, exchange: 'A', list_date: '20070101', type: 'I' }]))
    ThsBoardService.__resetIndexMapCache()
    const res = await makeGetRequest(port, '/internal/ths/index-map', INTERNAL_TOKEN)
    assert.equal(res.status, 200)
    const body = res.body as { code: number; data: { ts_codes: unknown[]; updated_at: string } }
    assert.equal(body.code, 200)
    assert.equal(body.data.ts_codes.length, 2)
    assert.ok(body.data.updated_at)
})

test('GET /internal/ths/index-map -> 取数失败 502', async () => {
    patchGetThsIndex(async () => { throw new Error('boom') })
    ThsBoardService.__resetIndexMapCache()
    const res = await makeGetRequest(port, '/internal/ths/index-map', INTERNAL_TOKEN)
    assert.equal(res.status, 502)
    assert.equal((res.body as { code: number }).code, 502)
})

// ============ Task 2: GET /internal/ths/resolve（三级匹配） ============
// 与 Task 1 同款约定：resolveBoardName 内部走 getIndexMap()（进程缓存 + 6h TTL），
// 故每个用例先 patchGetThsIndex 注入 mock，再 __resetIndexMapCache() 隔离缓存，
// 避免命中上一用例的缓存（不用 brief 的 namespace 赋值——ESM/tsx 下会抛只读绑定错误）。

test('GET /internal/ths/resolve?name=白酒板块 -> 归一化精确命中', async () => {
    patchGetThsIndex(async () => [
        { ts_code: '885525.TI', name: '白酒概念', count: 20, exchange: 'A', list_date: '20140415', type: 'N' },
    ])
    ThsBoardService.__resetIndexMapCache()
    const res = await makeGetRequest(port, '/internal/ths/resolve?name=' + encodeURIComponent('白酒板块'), INTERNAL_TOKEN)
    assert.equal(res.status, 200)
    const body = res.body as { code: number; data: { matched: { ts_code: string; name: string } | null } }
    assert.equal(body.code, 200)
    const matched = body.data.matched
    assert.equal(matched?.ts_code, '885525.TI')
    assert.equal(matched?.name, '白酒概念')
})

test('GET /internal/ths/resolve?name=不存在的板块 -> matched null', async () => {
    patchGetThsIndex(async () => [
        { ts_code: '885525.TI', name: '白酒概念', count: 20, exchange: 'A', list_date: '20140415', type: 'N' },
    ])
    ThsBoardService.__resetIndexMapCache()
    const res = await makeGetRequest(port, '/internal/ths/resolve?name=' + encodeURIComponent('不存在板块'), INTERNAL_TOKEN)
    assert.equal(res.status, 200)
    const body = res.body as { code: number; data: { matched: { ts_code: string; name: string } | null } }
    assert.equal(body.code, 200)
    assert.equal(body.data.matched, null)
})

test('GET /internal/ths/resolve?name=白酒龙头 -> 归一化包含命中（ns.includes(n) 分支）', async () => {
    patchGetThsIndex(async () => [
        { ts_code: '885525.TI', name: '白酒概念', count: 20, exchange: 'A', list_date: '20140415', type: 'N' },
    ])
    ThsBoardService.__resetIndexMapCache()
    // 白酒龙头 归一化后不精确命中「白酒概念」（normName 剥概念后缀得「白酒」），走
    // n.includes(ns) || ns.includes(n) 包含分支（Task 1/2 评审补覆盖：该分支此前从未命中）
    const res = await makeGetRequest(port, '/internal/ths/resolve?name=' + encodeURIComponent('白酒龙头'), INTERNAL_TOKEN)
    assert.equal(res.status, 200)
    const body = res.body as { code: number; data: { matched: { ts_code: string; name: string } | null } }
    assert.equal(body.code, 200)
    assert.equal(body.data.matched?.ts_code, '885525.TI')
    assert.equal(body.data.matched?.name, '白酒概念')
})

test('GET /internal/ths/resolve 缺 name -> 400', async () => {
    const res = await makeGetRequest(port, '/internal/ths/resolve', INTERNAL_TOKEN)
    assert.equal(res.status, 400)
    assert.equal((res.body as { code: number }).code, 400)
})

// ============ Task 3: GET /internal/ths/:code/daily（区间日 K） ============
// 与 Task 1 同款约定：__dailyDeps 属性注入（tsx ESM 下 namespace 绑定只读，只能替换对象属性），
// 不触达真实 Tushare。契约键 pct_change → pct_chg（H7：Tushare 缺失保行为 null，不静默丢行）；
// Task 9 加性透传 close/vol/amount（condition_met 技术位判定数据源）。

function patchGetThsDaily(impl: ThsBoardService.ThsDailyDeps['getThsDaily']): void {
    ThsBoardService.__dailyDeps.getThsDaily = impl
}

// 2026-12-10 方案 A：daily 路由在收盘后追加当日实时 bar。
// 依赖全部注入（now/交易日/前一交易日/当日快照），用例不打真实 Tushare/同花顺。
const BASE_DAILY_DEPS = { ...ThsBoardService.__dailyDeps }
function patchDailyDeps(overrides: Partial<ThsBoardService.ThsDailyDeps>): void {
    Object.assign(ThsBoardService.__dailyDeps, overrides)
}
afterEach(() => {
    Object.assign(ThsBoardService.__dailyDeps, BASE_DAILY_DEPS)
    ThsBoardService.__resetBoardTodayQuoteCache()
    delete process.env.THS_DAILY_APPEND_TODAY
})

test('GET /internal/ths/885525.TI/daily?start=20250101&end=20251231 -> 200 rows', async () => {
    patchGetThsDaily(async () => [
        { ts_code: '885525.TI', trade_date: '20250102', pct_change: 1.23 },
        { ts_code: '885525.TI', trade_date: '20250103', pct_change: -0.5 },
    ])
    const res = await makeGetRequest(port, '/internal/ths/885525.TI/daily?start=20250101&end=20251231', INTERNAL_TOKEN)
    assert.equal(res.status, 200)
    const body = res.body as { code: number; data: { ts_code: string; days: number; rows: ThsBoardService.ThsBoardDailyRow[] } }
    assert.equal(body.code, 200)
    assert.equal(body.data.ts_code, '885525.TI')
    assert.equal(body.data.days, 2)
    const rows = body.data.rows
    assert.equal(rows.length, 2)
    assert.equal(rows[0].pct_chg, 1.23) // pct_change -> pct_chg 契约键
    assert.equal(rows[0].trade_date, '20250102') // 升序
    assert.equal(rows[1].pct_chg, -0.5)
})

test('GET /internal/ths/885525.TI/daily -> 透传 close/vol/amount/open/high/low（含缺值保 null 与中文键兜底）', async () => {
    patchGetThsDaily(async () => [
        // 全字段直通行
        { ts_code: '885525.TI', trade_date: '20250102', pct_change: 1.23, close: 1664.75, vol: 13224.26, amount: 98765.4, open: 1650.0, high: 1670.5, low: 1645.2 },
        // 缺值行：close/vol/amount/open/high/low 保 null（不静默丢行，H7），且键必须存在（非 undefined）
        { ts_code: '885525.TI', trade_date: '20250103', pct_change: -0.5 },
        // 中文键行（潜在直通/换源路径）：容错映射兜底
        { ts_code: '885525.TI', trade_date: '20250104', pct_change: 0.2, '收盘价': 1600, '成交量': 100, '成交额': 5000, '开盘价': 1590, '最高价': 1610, '最低价': 1585 },
    ])
    const res = await makeGetRequest(port, '/internal/ths/885525.TI/daily?start=20250101&end=20251231', INTERNAL_TOKEN)
    assert.equal(res.status, 200)
    const body = res.body as { code: number; data: { days: number; rows: ThsBoardService.ThsBoardDailyRow[] } }
    assert.equal(body.data.days, 3) // 缺值行不丢
    const [full, missing, cn] = body.data.rows
    assert.equal(full.close, 1664.75)
    assert.equal(full.vol, 13224.26)
    assert.equal(full.amount, 98765.4)
    assert.equal(full.open, 1650.0)
    assert.equal(full.high, 1670.5)
    assert.equal(full.low, 1645.2)
    assert.equal(missing.close, null)
    assert.equal(missing.vol, null)
    assert.equal(missing.amount, null)
    assert.equal(missing.open, null)
    assert.equal(missing.high, null)
    assert.equal(missing.low, null)
    assert.ok(Object.prototype.hasOwnProperty.call(missing, 'close'), 'close 缺值时键仍须存在（保 null 而非省略）')
    assert.ok(Object.prototype.hasOwnProperty.call(missing, 'high'), 'high 缺值时键仍须存在（保 null 而非省略）')
    assert.equal(cn.close, 1600)
    assert.equal(cn.vol, 100)
    assert.equal(cn.amount, 5000)
    assert.equal(cn.open, 1590)
    assert.equal(cn.high, 1610)
    assert.equal(cn.low, 1585)
})

test('GET /internal/ths/xxx/daily 非法 code -> 400', async () => {
    const res = await makeGetRequest(port, '/internal/ths/abc/daily?start=20250101&end=20251231', INTERNAL_TOKEN)
    assert.equal(res.status, 400)
    assert.equal((res.body as { code: number }).code, 400)
})

test('GET /internal/ths/885525.TI/daily 缺 start/end -> 400', async () => {
    const res = await makeGetRequest(port, '/internal/ths/885525.TI/daily', INTERNAL_TOKEN)
    assert.equal(res.status, 400)
    assert.equal((res.body as { code: number }).code, 400)
})

// ============ X1（2026-09-19）：跨语言日期契约 ============
// Python 侧曾传 ISO 连字符（2026-05-11）→ 命中 ^\d{8}$ 校验 → 恒 400 → 主线候选取数全败。
// 约定：本路由同时接受 YYYYMMDD 与 YYYY-MM-DD，并统一规范化为 YYYYMMDD 后再取数。

test('GET /internal/ths/:code/daily 接受 ISO 日期并规范化为 YYYYMMDD（X1）', async () => {
    const seen: string[] = []
    patchGetThsDaily(async (tsCode, startDate, endDate) => {
        seen.push(`${tsCode}|${startDate}|${endDate}`)
        return []
    })
    const res = await makeGetRequest(port, '/internal/ths/885525.TI/daily?start=2026-05-11&end=2026-09-18', INTERNAL_TOKEN)
    assert.equal(res.status, 200)
    assert.deepEqual(seen, ['885525.TI|20260511|20260918'])
})

test('GET /internal/ths/:code/daily 紧凑格式行为不变（回归护栏）', async () => {
    const seen: string[] = []
    patchGetThsDaily(async (tsCode, startDate, endDate) => {
        seen.push(`${tsCode}|${startDate}|${endDate}`)
        return []
    })
    const res = await makeGetRequest(port, '/internal/ths/885525.TI/daily?start=20260511&end=20260918', INTERNAL_TOKEN)
    assert.equal(res.status, 200)
    assert.deepEqual(seen, ['885525.TI|20260511|20260918'])
})

test('GET /internal/ths/:code/daily 非法日期格式仍 400（位数不足）', async () => {
    const res = await makeGetRequest(port, '/internal/ths/885525.TI/daily?start=2026051&end=20260918', INTERNAL_TOKEN)
    assert.equal(res.status, 400)
})

// ============ 2026-12-10 方案 A：收盘后追加当日实时 bar ============
// 背景：Tushare ths_daily 每日 19:20/21:00 才更新，rhythm 收盘卡 17:30 取不到当日行。
// 口径：同花顺 today.js 现价 / Tushare 最后一根 close - 1（与 ths_daily 同源，实测误差 ≤0.005 pct）。

const TUSHARE_ROWS = [
    { ts_code: '885525.TI', trade_date: '20261208', pct_change: 1, close: 100 },
    { ts_code: '885525.TI', trade_date: '20261209', pct_change: 1, close: 110 },
]

/** 收盘后就绪的依赖：16:00、交易日、前一交易日 20261209、当日快照 121 点。 */
function patchAfterClose(overrides: Partial<ThsBoardService.ThsDailyDeps> = {}): void {
    patchDailyDeps({
        now: () => new Date('2026-12-10T16:00:00+08:00'),
        isTradingDay: () => true,
        previousTradingDay: () => '20261209',
        getTodayQuote: async () => ({ date: '20261210', price: 121, open: 115, high: 122, low: 114 }),
        ...overrides,
    })
}

type DailyBody = { code: number; data: { days: number; rows: ThsBoardService.ThsBoardDailyRow[] } }

test('daily 收盘后追加当日 bar：pct_chg=121/110-1，close/open/high/low 来自 today.js', async () => {
    patchGetThsDaily(async () => TUSHARE_ROWS)
    patchAfterClose()
    const res = await makeGetRequest(port, '/internal/ths/885525.TI/daily?start=20261201&end=20261210', INTERNAL_TOKEN)
    assert.equal(res.status, 200)
    const body = res.body as DailyBody
    assert.equal(body.data.days, 3)
    const last = body.data.rows[2]
    assert.equal(last.trade_date, '20261210')
    assert.equal(last.close, 121)
    assert.equal(last.open, 115)
    assert.equal(last.high, 122)
    assert.equal(last.low, 114)
    assert.equal(last.vol, null)
    assert.equal(last.amount, null)
    assert.ok(Math.abs((last.pct_chg as number) - 10) < 1e-9, `pct_chg=${last.pct_chg}`)
})

test('daily 收盘前（15:05 前）不追加当日 bar', async () => {
    patchGetThsDaily(async () => TUSHARE_ROWS)
    patchAfterClose({ now: () => new Date('2026-12-10T14:59:00+08:00') })
    const res = await makeGetRequest(port, '/internal/ths/885525.TI/daily?start=20261201&end=20261210', INTERNAL_TOKEN)
    const body = res.body as DailyBody
    assert.equal(body.data.days, 2)
    assert.equal(body.data.rows[1].trade_date, '20261209')
})

test('daily 非交易日不追加当日 bar', async () => {
    patchGetThsDaily(async () => TUSHARE_ROWS)
    patchAfterClose({ isTradingDay: () => false })
    const res = await makeGetRequest(port, '/internal/ths/885525.TI/daily?start=20261201&end=20261210', INTERNAL_TOKEN)
    assert.equal((res.body as DailyBody).data.days, 2)
})

test('daily 请求 end 早于今日时不追加（basis 滞后场景）', async () => {
    patchGetThsDaily(async () => TUSHARE_ROWS)
    patchAfterClose()
    const res = await makeGetRequest(port, '/internal/ths/885525.TI/daily?start=20261201&end=20261209', INTERNAL_TOKEN)
    assert.equal((res.body as DailyBody).data.days, 2)
})

test('daily Tushare 末根与前一交易日不连续（有缺口）时不追加', async () => {
    patchGetThsDaily(async () => [TUSHARE_ROWS[0]])
    patchAfterClose()
    const res = await makeGetRequest(port, '/internal/ths/885525.TI/daily?start=20261201&end=20261210', INTERNAL_TOKEN)
    assert.equal((res.body as DailyBody).data.days, 1)
})

test('daily Tushare 已含当日行时不重复追加', async () => {
    patchGetThsDaily(async () => [...TUSHARE_ROWS, { ts_code: '885525.TI', trade_date: '20261210', pct_change: 9, close: 120 }])
    patchAfterClose()
    const res = await makeGetRequest(port, '/internal/ths/885525.TI/daily?start=20261201&end=20261210', INTERNAL_TOKEN)
    const rows = (res.body as DailyBody).data.rows
    assert.equal(rows.length, 3)
    assert.equal(rows[2].pct_chg, 9)
})

test('daily 当日快照失败/日期不符时不追加（降级为原行为）', async () => {
    patchGetThsDaily(async () => TUSHARE_ROWS)
    patchAfterClose({ getTodayQuote: async () => null })
    let res = await makeGetRequest(port, '/internal/ths/885525.TI/daily?start=20261201&end=20261210', INTERNAL_TOKEN)
    assert.equal((res.body as DailyBody).data.days, 2)

    patchAfterClose({ getTodayQuote: async () => ({ date: '20261209', price: 121, open: null, high: null, low: null }) })
    res = await makeGetRequest(port, '/internal/ths/885525.TI/daily?start=20261201&end=20261210', INTERNAL_TOKEN)
    assert.equal((res.body as DailyBody).data.days, 2)
})

test('daily 开关 THS_DAILY_APPEND_TODAY=0 时关闭追加以便回滚', async () => {
    patchGetThsDaily(async () => TUSHARE_ROWS)
    patchAfterClose()
    process.env.THS_DAILY_APPEND_TODAY = '0'
    const res = await makeGetRequest(port, '/internal/ths/885525.TI/daily?start=20261201&end=20261210', INTERNAL_TOKEN)
    assert.equal((res.body as DailyBody).data.days, 2)
})
