/**
 * QuantForge Phase 1B — AiStock 只读行情接口契约验收（脱敏 HTTP fixture 测试）
 *
 * 运行：
 *   node --import tsx --test quantforge-handoff/tests/quantforge-readonly-contract.test.ts
 *
 * 说明：
 * - 本测试不连接生产、不读数据库、不调用外部行情，全部使用 fixtures/ 下的脱敏样例。
 * - 内置一个按契约语义实现的 in-process HTTP fixture server，验证：
 *   鉴权、幂等、水位不推进、未覆盖日期明确不可用、缺失/停牌不伪装成正常行情、
 *   修订版本可区分、错误响应不泄露凭据与内部路径。
 * - 另对静态 fixture 做完整性校验：sourceVersion 可按契约规范化算法复算。
 */
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import test, { after, before } from 'node:test'

const FIXTURE_DIR = path.resolve(__dirname, '../fixtures')
const calendarFixture = JSON.parse(
    fs.readFileSync(path.join(FIXTURE_DIR, 'quantforge-calendar-2026.json'), 'utf8'),
)
const dailyFixture = JSON.parse(
    fs.readFileSync(path.join(FIXTURE_DIR, 'quantforge-daily-2026-12-14.json'), 'utf8'),
)
const missingRevisionFixture = JSON.parse(
    fs.readFileSync(path.join(FIXTURE_DIR, 'quantforge-missing-and-revision.json'), 'utf8'),
)

type CaseEntry = {
    name: string
    synthetic: boolean
    request: Record<string, unknown>
    httpStatus: number
    response: unknown
}
const cases: CaseEntry[] = missingRevisionFixture.cases
const caseByName = new Map<string, CaseEntry>(cases.map((c) => [c.name, c]))

const TEST_TOKEN = 'fixture-test-token-not-a-real-credential'
const AVAILABLE_THROUGH = '2026-12-18'

/** 契约指定的规范化 JSON：对象键按字典序排序、无空白、数组保持顺序、数值用 ECMAScript JSON 序列化。 */
function canonicalJson(value: unknown): string {
    if (value === null || typeof value !== 'object') return JSON.stringify(value)
    if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']'
    const obj = value as Record<string, unknown>
    const keys = Object.keys(obj)
        .filter((k) => obj[k] !== undefined)
        .sort()
    return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(obj[k])).join(',') + '}'
}

function computeSourceVersion(data: Record<string, unknown>): string {
    const copy: Record<string, unknown> = { ...data }
    delete copy.sourceVersion
    return 'sha256:' + crypto.createHash('sha256').update(canonicalJson(copy), 'utf8').digest('hex')
}

function assertNoSensitiveLeak(body: unknown, label: string): void {
    const text = JSON.stringify(body)
    const banned: Array<[string, RegExp]> = [
        ['test token', new RegExp(TEST_TOKEN)],
        ['internal token field', /X-Internal-Token/i],
        ['tushare token', /TUSHARE_TOKEN/i],
        ['bearer', /\bBearer\b/i],
        ['cookie', /set-cookie|cookie/i],
        ['password', /password/i],
        ['private ipv4', /\b(?:10|127|172\.(?:1[6-9]|2\d|3[01])|192\.168)\.\d{1,3}\.\d{1,3}\b/],
        ['linux home path', /\/home\/|\/etc\/|\/var\/|\/root\//],
        ['windows path', /[A-Za-z]:\\\\/],
        ['stack frame', /\bat\s+[\w$.<]+\s*\(|\.ts:\d+:\d+/],
    ]
    for (const [name, re] of banned) {
        assert.equal(re.test(text), false, `${label} leaked ${name}: ${text.slice(0, 200)}`)
    }
}

// ---------------------------------------------------------------------------
// 静态 fixture 校验
// ---------------------------------------------------------------------------

test('fixtures: 2026 日历完整分割全年且 sourceVersion 可复算', () => {
    const res = calendarFixture
    assert.equal(res.code, 200)
    const d = res.data
    assert.equal(d.source, 'aistock')
    assert.equal(d.exchange, 'SSE')
    assert.equal(d.year, 2026)
    assert.equal(d.calendarComplete, true)
    assert.deepEqual(d.gaps, [])
    assert.equal(typeof d.evidenceRef, 'string')
    assert.ok(d.evidenceRef.length > 0)
    assert.equal(d.availableThrough, AVAILABLE_THROUGH)

    const tradingDays: string[] = d.tradingDays
    const holidays: string[] = d.holidays
    assert.equal(tradingDays.length, 242)
    assert.equal(holidays.length, 123)
    assert.equal(tradingDays.length + holidays.length, 365)
    for (const [i, day] of [...tradingDays, ...holidays].entries()) {
        if (i > 0) {
            // 排序与去重在各自列表内校验
        }
        assert.match(day, /^\d{4}-\d{2}-\d{2}$/)
    }
    for (let i = 1; i < tradingDays.length; i += 1) assert.ok(tradingDays[i - 1] < tradingDays[i])
    for (let i = 1; i < holidays.length; i += 1) assert.ok(holidays[i - 1] < holidays[i])
    const all = new Set([...tradingDays, ...holidays])
    assert.equal(all.size, 365, 'tradingDays 与 holidays 不能重叠')
    assert.ok(tradingDays.includes('2026-12-14'))
    assert.ok(tradingDays.includes(AVAILABLE_THROUGH))
    assert.ok(holidays.includes('2026-12-12'))
    assert.ok(holidays.includes('2026-12-13'))
    assert.equal(d.sourceVersion, computeSourceVersion(d))
})

test('fixtures: 正常交易日 2026-12-14 字段、单位与 sourceVersion 正确', () => {
    const res = dailyFixture
    assert.equal(res.code, 200)
    const d = res.data
    assert.equal(d.source, 'aistock')
    assert.equal(d.exchange, 'SSE')
    assert.equal(d.date, '2026-12-14')
    assert.equal(d.availableThrough, AVAILABLE_THROUGH)
    assert.deepEqual(d.missingSymbols, [])
    assert.equal(typeof d.evidenceRef, 'string')
    assert.ok(d.evidenceRef.length > 0)
    assert.equal(d.sourceVersion, computeSourceVersion(d))

    assert.equal(d.sessions.length, 1)
    const s = d.sessions[0]
    assert.equal(s.symbol, '600519.SH')
    assert.equal(s.status, 'trading')
    assert.equal(s.bar.open, 1535.0)
    assert.equal(s.bar.high, 1549.89)
    assert.equal(s.bar.low, 1533.01)
    assert.equal(s.bar.close, 1539.8)
    assert.equal(s.bar.volumeShares, 2760865)
    assert.equal(Number.isSafeInteger(s.bar.volumeShares), true)
    // 手 -> 股：27608.65 手 × 100；千元 -> 元：4262662.515 千元 × 1000
    assert.equal(s.bar.volumeShares, Math.round(27608.65 * 100))
    assert.ok(Math.abs(s.bar.turnoverYuan - 4262662.515 * 1000) < 1e-3)
    assert.equal(s.previousClose, 1542.0)
    assert.equal(s.upperLimit, 1696.2)
    assert.equal(s.lowerLimit, 1387.8)
    assert.equal(s.lotSize, 100)
    assert.equal(s.priceTick, 0.01)
    assert.equal(s.corporateAction, 'none')
    assert.equal(typeof s.evidenceRef, 'string')
    assert.ok(s.evidenceRef.length > 0)

    assert.equal(d.benchmarkBars.length, 1)
    const b = d.benchmarkBars[0]
    assert.equal(b.symbol, '000300.SH')
    assert.equal(b.close, 3998.2548)
    assert.equal(typeof b.evidenceRef, 'string')
    assert.ok(b.evidenceRef.length > 0)
})

test('fixtures: 覆盖必需场景、修订可区分、样例不含敏感信息', () => {
    for (const required of [
        'non_trading_day_empty',
        'suspended_day',
        'missing_security_daily',
        'missing_benchmark',
        'corporate_action_unknown',
        'revision_before',
        'revision_after',
        'available_through_not_covered',
        'calendar_missing_or_gap',
        'error_invalid_request',
        'error_upstream_unavailable',
    ]) {
        assert.ok(caseByName.has(required), `缺少场景 ${required}`)
    }

    const before = caseByName.get('revision_before')!.response as any
    const afterCase = caseByName.get('revision_after')!.response as any
    assert.notEqual(before.data.sourceVersion, afterCase.data.sourceVersion)
    assert.notEqual(before.data.evidenceRef, afterCase.data.evidenceRef)
    assert.notEqual(before.data.sessions[0].evidenceRef, afterCase.data.sessions[0].evidenceRef)
    assert.notEqual(before.data.sessions[0].bar.close, afterCase.data.sessions[0].bar.close)
    assert.equal(before.data.availableThrough, afterCase.data.availableThrough)

    for (const c of cases) {
        if (c.httpStatus === 200) {
            const data = (c.response as any).data
            assert.equal(data.sourceVersion, computeSourceVersion(data), `${c.name} sourceVersion 不可复算`)
            assert.equal(typeof data.availableThrough, 'string')
            assert.ok(data.availableThrough.length > 0)
            assert.equal(typeof data.evidenceRef, 'string')
            assert.ok(data.evidenceRef.length > 0)
        }
    }

    const rawFixtures = ['quantforge-calendar-2026.json', 'quantforge-daily-2026-12-14.json', 'quantforge-missing-and-revision.json']
        .map((name) => fs.readFileSync(path.join(FIXTURE_DIR, name), 'utf8'))
        .join('\n')
    for (const text of ['600519.SH', '000300.SH', 'SSE', 'volumeShares', 'turnoverYuan', 'previousClose', 'upperLimit', 'lowerLimit', 'evidenceRef', 'sourceVersion', 'availableThrough']) {
        assert.ok(rawFixtures.includes(text), `fixture 未覆盖 ${text}`)
    }
    // 脱敏断言：fixture 中不得出现真实 Token / Cookie / 密码 / 内网地址 / 本机路径
    const leaks: Array<[string, RegExp]> = [
        ['token', /token/i],
        ['cookie', /cookie/i],
        ['password', /password|passwd/i],
        ['bearer', /bearer/i],
        ['private ipv4', /\b(?:10|127|172\.(?:1[6-9]|2\d|3[01])|192\.168)\.\d{1,3}\.\d{1,3}\b/],
        ['http url', /https?:\/\//i],
        ['windows path', /[A-Za-z]:\\\\/],
        ['linux home path', /\/home\//],
    ]
    for (const [name, re] of leaks) {
        assert.equal(re.test(rawFixtures), false, `fixture 泄露 ${name}`)
    }
})

// ---------------------------------------------------------------------------
// 脱敏 HTTP fixture server
// ---------------------------------------------------------------------------

type FixtureServerState = {
    watermark: string
    revision: 'before' | 'after'
    requests: number
    disabled: boolean
}

let server: http.Server
let baseUrl = ''
const state: FixtureServerState = { watermark: AVAILABLE_THROUGH, revision: 'before', requests: 0, disabled: false }

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
    const payload = JSON.stringify(body)
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
    res.end(payload)
}

function handleRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
    state.requests += 1
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const token = req.headers['x-internal-token']
    if (token !== TEST_TOKEN) {
        sendJson(res, 403, { code: 403, message: 'Forbidden — invalid internal token' })
        return
    }
    if (state.disabled) {
        sendJson(res, 502, { code: 502, error: 'upstream_unavailable', message: 'Upstream market data is temporarily unavailable' })
        return
    }
    if (url.pathname === '/internal/quantforge/v1/calendar') {
        const exchange = url.searchParams.get('exchange')
        const year = url.searchParams.get('year')
        if (exchange !== 'SSE' || !year) {
            sendJson(res, 400, { code: 400, error: 'invalid_request', message: 'Invalid query parameters' })
            return
        }
        if (year === '2026') {
            sendJson(res, 200, calendarFixture)
            return
        }
        if (year === '2027') {
            const gap = caseByName.get('calendar_missing_or_gap')!
            sendJson(res, gap.httpStatus, gap.response)
            return
        }
        sendJson(res, 400, { code: 400, error: 'invalid_request', message: 'Unsupported year' })
        return
    }
    if (url.pathname === '/internal/quantforge/v1/daily') {
        const exchange = url.searchParams.get('exchange')
        const date = url.searchParams.get('date')
        const symbols = (url.searchParams.get('symbols') ?? '').split(',').filter(Boolean)
        const benchmark = url.searchParams.get('benchmark')
        if (
            exchange !== 'SSE' ||
            !date ||
            !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
            !symbols.length ||
            symbols.some((s) => !/^\d{6}\.(SH|SZ|BJ)$/.test(s)) ||
            !benchmark ||
            !/^\d{6}\.(SH|SZ|BJ)$/.test(benchmark)
        ) {
            sendJson(res, 400, caseByName.get('error_invalid_request')!.response)
            return
        }
        if (date > state.watermark) {
            sendJson(res, 409, {
                code: 409,
                error: 'date_after_available_through',
                message: 'Requested date is later than availableThrough',
                data: { exchange, date, availableThrough: state.watermark },
            })
            return
        }
        if (date === '2026-12-14') {
            sendJson(res, 200, dailyFixture)
            return
        }
        if (date === '2026-12-07') {
            const entry = caseByName.get(`revision_${state.revision}`)!
            sendJson(res, 200, entry.response)
            return
        }
        if (date === '2026-12-11') {
            sendJson(res, 502, caseByName.get('error_upstream_unavailable')!.response)
            return
        }
        const byDate: Record<string, string> = {
            '2026-12-12': 'non_trading_day_empty',
            '2026-12-01': 'suspended_day',
            '2026-12-02': 'missing_security_daily',
            '2026-12-03': 'missing_benchmark',
            '2026-12-04': 'corporate_action_unknown',
        }
        const name = byDate[date]
        if (name) {
            const entry = caseByName.get(name)!
            sendJson(res, entry.httpStatus, entry.response)
            return
        }
        sendJson(res, 404, { code: 404, message: 'Not Found' })
        return
    }
    sendJson(res, 404, { code: 404, message: 'Not Found' })
}

before(async () => {
    server = http.createServer(handleRequest)
    server.listen(0, '127.0.0.1')
    await new Promise<void>((resolve) => server.once('listening', () => resolve()))
    const addr = server.address() as AddressInfo
    baseUrl = `http://127.0.0.1:${addr.port}`
})

after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
})

async function httpGet(pathAndQuery: string, token: string | null = TEST_TOKEN): Promise<{ status: number; body: any }> {
    const headers: Record<string, string> = {}
    if (token !== null) headers['X-Internal-Token'] = token
    const res = await fetch(baseUrl + pathAndQuery, { headers, redirect: 'error' })
    const body = await res.json()
    return { status: res.status, body }
}

const dailyPath = (date: string) =>
    `/internal/quantforge/v1/daily?exchange=SSE&date=${date}&symbols=600519.SH&benchmark=000300.SH`

// ---------------------------------------------------------------------------
// HTTP 契约验收
// ---------------------------------------------------------------------------

test('鉴权：缺少/错误 token 返回 403 且不泄露凭据', async () => {
    for (const token of [null, 'wrong-token']) {
        const r = await httpGet(
            '/internal/quantforge/v1/calendar?exchange=SSE&year=2026',
            token,
        )
        assert.equal(r.status, 403)
        assert.equal(r.body.code, 403)
        assertNoSensitiveLeak(r.body, '403 response')
    }
})

test('正常请求返回完整字段，重复请求结果一致（幂等）', async () => {
    const first = await httpGet(dailyPath('2026-12-14'))
    const second = await httpGet(dailyPath('2026-12-14'))
    assert.equal(first.status, 200)
    assert.equal(second.status, 200)
    assert.deepEqual(first.body, second.body)
    const d = first.body.data
    for (const key of [
        'source',
        'sourceVersion',
        'availableThrough',
        'exchange',
        'date',
        'evidenceRef',
        'sessions',
        'missingSymbols',
        'benchmarkBars',
    ]) {
        assert.ok(key in d, `响应缺少字段 ${key}`)
    }
    assert.equal(d.sessions[0].bar.volumeShares, 2760865)
    assert.equal(d.sessions[0].bar.turnoverYuan, 4262662514.9999995)

    const cal1 = await httpGet('/internal/quantforge/v1/calendar?exchange=SSE&year=2026')
    const cal2 = await httpGet('/internal/quantforge/v1/calendar?exchange=SSE&year=2026')
    assert.equal(cal1.status, 200)
    assert.deepEqual(cal1.body, cal2.body)
    assert.equal(cal1.body.data.tradingDays.length, 242)
})

test('请求已覆盖日期不会重复推进水位（GET 无副作用）', async () => {
    const watermarkBefore = state.watermark
    const r1 = await httpGet(dailyPath('2026-12-14'))
    const r2 = await httpGet(dailyPath('2026-12-14'))
    const r3 = await httpGet(dailyPath('2026-12-02'))
    assert.equal(r1.body.data.availableThrough, watermarkBefore)
    assert.equal(r2.body.data.availableThrough, watermarkBefore)
    assert.equal(r3.body.data.availableThrough, watermarkBefore)
    assert.equal(state.watermark, watermarkBefore)
})

test('请求未覆盖日期明确返回不可用（409），不返回伪造行情', async () => {
    const r = await httpGet(dailyPath('2026-12-31'))
    assert.equal(r.status, 409)
    assert.equal(r.body.code, 409)
    assert.equal(r.body.error, 'date_after_available_through')
    assert.equal(r.body.data.availableThrough, AVAILABLE_THROUGH)
    assert.equal('sessions' in r.body, false)
    assertNoSensitiveLeak(r.body, '409 response')
})

test('非交易日返回空响应，不伪装成缺失或正常交易日', async () => {
    const r = await httpGet(dailyPath('2026-12-12'))
    assert.equal(r.status, 200)
    assert.deepEqual(r.body.data.sessions, [])
    assert.deepEqual(r.body.data.missingSymbols, [])
    assert.deepEqual(r.body.data.benchmarkBars, [])
})

test('缺失行情不会被伪装成正常交易日（unknown + missingSymbols + bar=null）', async () => {
    const r = await httpGet(dailyPath('2026-12-02'))
    assert.equal(r.status, 200)
    const d = r.body.data
    assert.ok(d.missingSymbols.includes('600519.SH'))
    assert.equal(d.sessions.length, 1)
    const s = d.sessions[0]
    assert.equal(s.status, 'unknown')
    assert.equal(s.bar, null)
    assert.equal(s.corporateAction, 'unknown')
    assert.equal(s.upperLimit, null)
    assert.equal(s.lowerLimit, null)
    // 明确不是零成交的正常交易日
    assert.notEqual(s.status, 'trading')
})

test('停牌记录不会被伪装成零成交行情（suspended + bar=null）', async () => {
    const r = await httpGet(dailyPath('2026-12-01'))
    assert.equal(r.status, 200)
    const s = r.body.data.sessions[0]
    assert.equal(s.status, 'suspended')
    assert.equal(s.bar, null)
    assert.equal(s.bar === null || typeof s.bar !== 'object', true, '停牌不得返回 bar 对象')
    assert.equal(s.upperLimit, null)
    assert.equal(s.lowerLimit, null)
    assert.ok(s.previousClose > 0)
    assert.equal(s.corporateAction, 'none')
})

test('基准缺失与公司行为不确定都有明确表达', async () => {
    const mb = await httpGet(dailyPath('2026-12-03'))
    assert.equal(mb.status, 200)
    assert.deepEqual(mb.body.data.benchmarkBars, [])
    assert.equal(mb.body.data.sessions[0].status, 'trading')

    const ca = await httpGet(dailyPath('2026-12-04'))
    assert.equal(ca.status, 200)
    assert.equal(ca.body.data.sessions[0].corporateAction, 'unknown')
})

test('数据修订可通过 sourceVersion / evidenceRef 区分，水位不变', async () => {
    state.revision = 'before'
    const before = await httpGet(dailyPath('2026-12-07'))
    const beforeRepeat = await httpGet(dailyPath('2026-12-07'))
    assert.deepEqual(before.body, beforeRepeat.body)
    state.revision = 'after'
    const after = await httpGet(dailyPath('2026-12-07'))
    const afterRepeat = await httpGet(dailyPath('2026-12-07'))
    assert.deepEqual(after.body, afterRepeat.body)

    assert.equal(before.status, 200)
    assert.equal(after.status, 200)
    assert.notEqual(before.body.data.sourceVersion, after.body.data.sourceVersion)
    assert.notEqual(before.body.data.evidenceRef, after.body.data.evidenceRef)
    assert.notEqual(before.body.data.sessions[0].evidenceRef, after.body.data.sessions[0].evidenceRef)
    assert.equal(before.body.data.availableThrough, after.body.data.availableThrough)
    assert.equal(state.watermark, AVAILABLE_THROUGH)
})

test('日历缺失/不连续响应明确报错，不用周一至周五降级填充', async () => {
    const r = await httpGet('/internal/quantforge/v1/calendar?exchange=SSE&year=2027')
    assert.equal(r.status, 503)
    assert.equal(r.body.code, 503)
    assert.equal(r.body.error, 'calendar_incomplete')
    assert.equal(r.body.data.calendarComplete, false)
    assert.ok(r.body.data.gaps.length > 0)
    assert.equal('tradingDays' in r.body.data, false, '不完整日历不得返回伪完整 tradingDays')
    assertNoSensitiveLeak(r.body, '503 response')
})

test('错误响应不泄露凭据、内部路径与堆栈', async () => {
    const bad = await httpGet(dailyPath('2026-12-14').replace('600519.SH', '600519'))
    assert.equal(bad.status, 400)
    assertNoSensitiveLeak(bad.body, '400 response')

    const upstream = await httpGet(dailyPath('2026-12-11'))
    assert.equal(upstream.status, 502)
    assert.equal(upstream.body.error, 'upstream_unavailable')
    assertNoSensitiveLeak(upstream.body, '502 response')
    assert.equal(JSON.stringify(upstream.body).includes('Tushare'), false)
})
