import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import type { AddressInfo } from 'node:net'
import http from 'node:http'
import { calendarInternalRouter } from './internalRouter'
import { nthWeekday, listDeliveryDates } from './CalendarRuleService'
import { dedupHash, normalizeTitle, listEvents, upsertEvent } from './MarketCalendarEventService'
import pool from '../../core/db'
import * as TradingCalendarModule from '../../shared/utils/TradingCalendarService'

const ORIGINAL_QUERY = pool.query
function makeJsonRequest(port: number, method: string, path: string, body?: unknown) {
  return new Promise<{ status: number; json: any }>((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined
    const headers: Record<string, string> = { 'x-internal-token': 'test-token' }
    if (payload !== undefined) {
      headers['content-type'] = 'application/json'
      // 显式 Content-Length：Node http client 对 DELETE 不自动加 body 帧头（无 content-length / transfer-encoding），
      // 否则 body-parser 的 hasBody 判定无 body，DELETE 请求体会被静默丢弃。
      headers['content-length'] = String(Buffer.byteLength(payload))
    }
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      let data = ''
      res.on('data', (c) => (data += c))
      res.on('end', () => { try { resolve({ status: res.statusCode ?? 0, json: JSON.parse(data || '{}') }) } catch { resolve({ status: res.statusCode ?? 0, json: {} }) } })
    })
    req.on('error', reject)
    if (payload !== undefined) req.write(payload)
    req.end()
  })
}

before(async () => {
  process.env.INTERNAL_API_TOKEN = 'test-token'
  ;(pool as any).query = async (sql: string, params?: unknown[]) => {
    const s = String(sql)
    if (s.includes('FROM market_calendar_events')) return { rows: [], rowCount: 0 }
    if (s.includes('INSERT INTO market_calendar_events')) return { rows: [{ id: 1 }], rowCount: 1 }
    if (s.includes('FROM performance_reports')) return { rows: [], rowCount: 0 }
    return { rows: [], rowCount: 0 }
  }
})

after(async () => {
  ;(pool as any).query = ORIGINAL_QUERY
  delete process.env.INTERNAL_API_TOKEN
  await pool.end()
})

test('nthWeekday 每月第三个周五', () => {
  assert.equal(nthWeekday(2026, 9, 4, 3).toISOString().slice(0, 10), '2026-09-18') // 2026-09 第三个周五
})

test('listDeliveryDates 返回窗口内交割日并排序', () => {
  const events = listDeliveryDates('2026-08-01', '2026-09-30')
  assert.ok(events.length >= 2)
  assert.ok(events.every((e) => e.type === 'delivery' && e.source === 'L1' && e.importance === 'medium'))
  const dates = events.map((e) => e.date).sort()
  assert.deepEqual(events.map((e) => e.date), dates)
})

test('normalizeTitle/dedupHash 稳定且忽略空白标点', () => {
  assert.equal(normalizeTitle(' 英伟达  财报发布! '), '英伟达财报发布')
  assert.equal(dedupHash('2026-09-01', '英伟达财报'), dedupHash('2026-09-01', ' 英伟达 财报 '))
})

test('GET /internal/calendar/events 鉴权 + 参数校验 + 空数组', async () => {
  const app = express()
  app.use(express.json())
  app.use('/internal/calendar', calendarInternalRouter)
  const server = app.listen(0, '127.0.0.1')
  await new Promise((r) => server.on('listening', r))
  const port = (server.address() as AddressInfo).port
  try {
    const ok = await makeJsonRequest(port, 'GET', '/internal/calendar/events?dateFrom=2026-09-01&dateTo=2026-09-05')
    assert.equal(ok.status, 200)
    // C1 信封：成功必须 code===200（agent-py _request 仅接受 200），仅 HTTP 200 不够
    assert.equal(ok.json.code, 200)
    assert.ok(Array.isArray(ok.json.data.events))
    const bad = await makeJsonRequest(port, 'GET', '/internal/calendar/events?dateFrom=2026-09-01')
    assert.equal(bad.status, 400)
  } finally { server.close() }
})

test('POST /internal/calendar/events upsert 契约', async () => {
  const app = express()
  app.use(express.json())
  app.use('/internal/calendar', calendarInternalRouter)
  const server = app.listen(0, '127.0.0.1')
  await new Promise((r) => server.on('listening', r))
  const port = (server.address() as AddressInfo).port
  try {
    const res = await makeJsonRequest(port, 'POST', '/internal/calendar/events', { event_date: '2026-09-01', title: '测试事件', importance: 'high' })
    assert.equal(res.status, 200)
    assert.ok(res.json.data.id >= 0)
    const bad = await makeJsonRequest(port, 'POST', '/internal/calendar/events', { title: '缺日期' })
    assert.equal(bad.status, 400)
  } finally { server.close() }
})

test('US 隔夜事件 event_time>=15:00 顺延次一交易日（§4.5）', async () => {
  ;(pool as any).query = async (sql: string) => {
    if (String(sql).includes('FROM market_calendar_events')) {
      return { rows: [{ id: 1, event_date: '2026-09-02', title: '英伟达财报', importance: 'high', market: 'US_OVERNIGHT', event_time: '22:00', source: 'L3', detail: null, result: null }], rowCount: 1 }
    }
    return { rows: [], rowCount: 0 }
  }
  const app = express()
  app.use('/internal/calendar', calendarInternalRouter)
  const server = app.listen(0, '127.0.0.1')
  await new Promise((r) => server.on('listening', r))
  const port = (server.address() as AddressInfo).port
  try {
    const res = await makeJsonRequest(port, 'GET', '/internal/calendar/events?dateFrom=2026-09-01&dateTo=2026-09-05')
    assert.equal(res.json.code, 200)
    const overnight = res.json.data.events.find((e: any) => e.title.includes('英伟达'))
    assert.ok(overnight.date > '2026-09-02', '隔夜事件应顺延到次一交易日')
  } finally { server.close() }
})

test('listEvents 排序契约：event_date → event_time NULLS LAST → title', async () => {
  let sql = ''
  ;(pool as any).query = async (s: string) => { sql = String(s); return { rows: [], rowCount: 0 } }
  await listEvents('2026-09-01', '2026-09-05')
  assert.match(sql, /ORDER BY event_date ASC,\s*event_time ASC NULLS LAST,\s*title ASC/)
})

test('GET /events 下发顺序：router date 稳定排序保留 DB 三键次序', async () => {
  // L1 delivery 恒 medium 非 high，混入同日期行不改变 high 相对次序；
  // router L52 date 主键 + JS 稳定排序 → 同日期行保留 DB 三键次序（事件在下）
  ;(pool as any).query = async (sql: string) => {
    if (String(sql).includes('FROM market_calendar_events')) {
      return {
        rows: [
          { id: 2, event_date: '2026-09-03', title: 'Z 事件', importance: 'high', market: 'CN', event_time: '10:00', source: 'L3', detail: null, result: null },
          { id: 1, event_date: '2026-09-02', title: 'A 事件', importance: 'high', market: 'CN', event_time: null, source: 'L3', detail: null, result: null },
          { id: 3, event_date: '2026-09-03', title: 'B 事件', importance: 'high', market: 'CN', event_time: '10:00', source: 'L3', detail: null, result: null },
        ],
        rowCount: 3,
      }
    }
    return { rows: [], rowCount: 0 }
  }
  const app = express()
  app.use('/internal/calendar', calendarInternalRouter)
  const server = app.listen(0, '127.0.0.1')
  await new Promise((r) => server.on('listening', r))
  const port = (server.address() as AddressInfo).port
  try {
    const res = await makeJsonRequest(port, 'GET', '/internal/calendar/events?dateFrom=2026-09-01&dateTo=2026-09-05')
    const events = res.json.data.events
    const titles = events.filter((e: any) => e.source === 'L3').map((e: any) => e.title)
    // date 升序（09-02 在 09-03 前）+ 同日期稳定序（Z 在 B 前，保留 DB 行次序）
    assert.deepEqual(titles, ['A 事件', 'Z 事件', 'B 事件'])
  } finally { server.close() }
})

test('POST 接受 result_source/result_attempted_at（向后兼容）', async () => {
  ;(pool as any).query = async (sql: string) => {
    if (String(sql).includes('INSERT INTO market_calendar_events')) return { rows: [{ id: 1 }], rowCount: 1 }
    return { rows: [], rowCount: 0 }
  }
  const app = express()
  app.use(express.json())
  app.use('/internal/calendar', calendarInternalRouter)
  const server = app.listen(0, '127.0.0.1')
  await new Promise((r) => server.on('listening', r))
  const port = (server.address() as AddressInfo).port
  try {
    const res = await makeJsonRequest(port, 'POST', '/internal/calendar/events',
      { event_date: '2026-10-01', title: '测试事件', result: '超预期', result_source: 'auto', result_attempted_at: '2026-10-01T10:00:00Z' })
    assert.equal(res.status, 200)
    assert.equal(res.json.code, 0)
  } finally { server.close() }
})

test('DELETE /internal/calendar/events 按 (event_date,title) 删行', async () => {
  ;(pool as any).query = async (sql: string) => {
    if (String(sql).includes('DELETE FROM market_calendar_events')) return { rows: [], rowCount: 1 }
    return { rows: [], rowCount: 0 }
  }
  const app = express()
  app.use(express.json())
  app.use('/internal/calendar', calendarInternalRouter)
  const server = app.listen(0, '127.0.0.1')
  await new Promise((r) => server.on('listening', r))
  const port = (server.address() as AddressInfo).port
  try {
    const res = await makeJsonRequest(port, 'DELETE', '/internal/calendar/events', { event_date: '2026-10-01', title: '测试事件' })
    assert.equal(res.status, 200)
    assert.equal(res.json.data.deleted, true)
  } finally { server.close() }
})

test('DELETE 缺参 400', async () => {
  const app = express()
  app.use(express.json())
  app.use('/internal/calendar', calendarInternalRouter)
  const server = app.listen(0, '127.0.0.1')
  await new Promise((r) => server.on('listening', r))
  const port = (server.address() as AddressInfo).port
  try {
    const res = await makeJsonRequest(port, 'DELETE', '/internal/calendar/events', { event_date: '2026-10-01' })
    assert.equal(res.status, 400)
    assert.equal(res.json.code, 400)
  } finally { server.close() }
})

test('GET /events ?importance=high 只返回 high 行（终审 C2）', async () => {
  // 混合 importance；delivery(L1) 为 medium 恒被过滤
  ;(pool as any).query = async (sql: string) => {
    if (String(sql).includes('FROM market_calendar_events')) {
      return {
        rows: [
          { id: 1, event_date: '2026-09-03', title: '高事件', importance: 'high', market: 'CN', event_time: null, source: 'L3', detail: null, result: null },
          { id: 2, event_date: '2026-09-03', title: '中事件', importance: 'medium', market: 'CN', event_time: null, source: 'L3', detail: null, result: null },
        ],
        rowCount: 2,
      }
    }
    return { rows: [], rowCount: 0 }
  }
  const app = express()
  app.use('/internal/calendar', calendarInternalRouter)
  const server = app.listen(0, '127.0.0.1')
  await new Promise((r) => server.on('listening', r))
  const port = (server.address() as AddressInfo).port
  try {
    const res = await makeJsonRequest(port, 'GET', '/internal/calendar/events?dateFrom=2026-09-01&dateTo=2026-09-05&importance=high')
    assert.equal(res.json.code, 200)
    const events = res.json.data.events
    assert.ok(events.length >= 1)
    assert.ok(events.every((e: any) => e.importance === 'high'), 'importance=high 只应下放 high 行')
    // 非法 importance → 400
    const bad = await makeJsonRequest(port, 'GET', '/internal/calendar/events?dateFrom=2026-09-01&dateTo=2026-09-05&importance=bogus')
    assert.equal(bad.status, 400)
    assert.equal(bad.json.code, 400)
  } finally { server.close() }
})

test('GET /internal/calendar/economic 经济日历：信封 + 参数校验 + importanceMin 过滤', async () => {
  const app = express()
  app.use(express.json())
  app.use('/internal/calendar', calendarInternalRouter)
  const server = app.listen(0, '127.0.0.1')
  await new Promise((r) => server.on('listening', r))
  const port = (server.address() as AddressInfo).port
  const original = (pool as any).query
  try {
    ;(pool as any).query = async (sql: string, params?: unknown[]) => {
      if (!String(sql).includes('FROM economic_calendar')) return { rows: [], rowCount: 0 }
      const base = [
        { id: 1, event_key: 'US_CPI', title_raw: 'CPI（12月）', country: 'US', importance: 5, event_date: '2027-01-13', time_precision: 'day', event_time: null, timezone: 'America/New_York', source: 'jpm_2027' },
        { id: 2, event_key: 'US_PPI', title_raw: 'PPI（12月）', country: 'US', importance: 3, event_date: '2027-01-14', time_precision: 'day', event_time: null, timezone: 'America/New_York', source: 'jpm_2027' },
      ]
      // importanceMin 存在时 params=[dateFrom,dateTo,importanceMin]
      const min = params && params.length >= 3 ? Number(params[2]) : undefined
      return { rows: min === undefined ? base : base.filter((r) => r.importance >= min), rowCount: 2 }
    }
    const ok = await makeJsonRequest(port, 'GET', '/internal/calendar/economic?dateFrom=2027-01-01&dateTo=2027-01-31')
    assert.equal(ok.status, 200)
    assert.equal(ok.json.code, 200)
    assert.ok(Array.isArray(ok.json.data.events))
    assert.equal(ok.json.data.events.length, 2)
    assert.equal(ok.json.data.events[0].time_precision, 'day')
    assert.equal(ok.json.data.events[0].event_time, null)

    const filtered = await makeJsonRequest(port, 'GET', '/internal/calendar/economic?dateFrom=2027-01-01&dateTo=2027-01-31&importanceMin=4')
    assert.equal(filtered.json.code, 200)
    assert.ok(filtered.json.data.events.every((e: any) => e.importance >= 4))

    const badDate = await makeJsonRequest(port, 'GET', '/internal/calendar/economic?dateFrom=2027-01-01')
    assert.equal(badDate.status, 400)
    const badImp = await makeJsonRequest(port, 'GET', '/internal/calendar/economic?dateFrom=2027-01-01&dateTo=2027-01-31&importanceMin=9')
    assert.equal(badImp.status, 400)
    const badImp2 = await makeJsonRequest(port, 'GET', '/internal/calendar/economic?dateFrom=2027-01-01&dateTo=2027-01-31&importanceMin=abc')
    assert.equal(badImp2.status, 400)
  } finally {
    ;(pool as any).query = original
    server.close()
  }
})
