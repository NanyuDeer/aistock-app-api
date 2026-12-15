/**
 * 同花顺（ths）板块指数服务 — 885/886 全表 + 进程缓存
 *
 * 供 Python Agent 预测验证器（M2 roadmap）通过 GET /internal/ths/index-map 拉取
 * 板块名 → ts_code 全表映射。取数复用 TushareService.getThsIndex；
 * 进程缓存 + 6 小时 TTL 近似覆盖"每交易日刷新"语义。
 */
import { getThsIndex, getThsDaily } from './TushareService'
import { sessionFetch } from '../../shared/utils/httpAgent'
import { shanghaiDateYyyymmdd, shanghaiHourMinute } from '../../shared/utils/shanghaiTime'
import { tradingCalendarStore } from '../../shared/utils/tradingCalendarStore'

const INDEX_MAP_TTL_MS = 6 * 60 * 60 * 1000 // 每 6 小时刷新（覆盖跨交易日 TTL 语义）

export interface ThsIndexRow {
    ts_code: string
    name: string
    count: number | null
    exchange: string
    list_date: string | null
    type: string
}

export interface ThsBoardDeps {
    getThsIndex: (type: string, exchange: string) => Promise<ThsIndexRow[]>
}

/** DI 注入点：测试通过替换此对象避免触达真实 Tushare（与 __marketEventHandlers 同款约定） */
export const __indexMapDeps: ThsBoardDeps = {
    getThsIndex,
}

let cache: { ts_codes: ThsIndexRow[]; updated_at: string; fetchedAt: number } | null = null

/** 板块名 → 885/886 全表（进程缓存 + TTL，每交易日语义由 TTL 近似覆盖）。
 * 返回契约形状 { ts_codes, updated_at }，不暴露内部 fetchedAt（fetchedAt 仅缓存校验用）。 */
export async function getIndexMap(): Promise<{ ts_codes: ThsIndexRow[]; updated_at: string }> {
    const now = Date.now()
    if (cache && now - cache.fetchedAt < INDEX_MAP_TTL_MS) {
        return { ts_codes: cache.ts_codes, updated_at: cache.updated_at }
    }
    const [concepts, industries] = await Promise.all([
        __indexMapDeps.getThsIndex('N', 'A'),
        __indexMapDeps.getThsIndex('I', 'A'),
    ])
    const ts_codes = [...concepts, ...industries]
    cache = { ts_codes, updated_at: new Date().toISOString(), fetchedAt: now }
    return { ts_codes, updated_at: cache.updated_at }
}

/** 测试钩子：清空进程缓存（配合 __indexMapDeps 注入使用，隔离用例间缓存状态） */
export function __resetIndexMapCache(): void {
    cache = null
}

// ============ 板块名三级匹配（Task 2：/internal/ths/resolve） ============

const SUFFIX_RE = /（A股）|\(A股\)|概念$|板块$|行业$|产业链$/g
const SPACE_RE = /[\s（）()]/g

function normName(s: string): string {
    return String(s).replace(SPACE_RE, '').replace(SUFFIX_RE, '').toLowerCase()
}

/** 三级匹配：归一化精确 → 归一化双向包含 → null。返回 { ts_code, name } 或 null。 */
export async function resolveBoardName(name: string): Promise<{ ts_code: string; name: string } | null> {
    const trimmed = (name || '').trim()
    if (!trimmed) return null
    const { ts_codes } = await getIndexMap()
    const ns = normName(trimmed)
    if (!ns) return null
    const exact = ts_codes.find((r) => normName(r.name) === ns)
    if (exact) return { ts_code: exact.ts_code, name: exact.name }
    const contain = ts_codes.find((r) => {
        const n = normName(r.name)
        return n.includes(ns) || ns.includes(n)
    })
    return contain ? { ts_code: contain.ts_code, name: contain.name } : null
}

// ============ 板块区间日 K（Task 3：/internal/ths/:code/daily） ============

/** DI 注入点：测试通过替换此对象避免触达真实 Tushare（与 __indexMapDeps 同款约定） */
export interface ThsBoardTodayQuote {
    date: string      // YYYYMMDD（必须等于当日）
    price: number
    open: number | null
    high: number | null
    low: number | null
}

export interface ThsDailyDeps {
    getThsDaily: (tsCode: string, startDate: string, endDate?: string) => Promise<Array<Record<string, unknown>>>
    /** 当日实时快照（同花顺 today.js）；失败/日期不符返回 null。 */
    getTodayQuote: (code: string) => Promise<ThsBoardTodayQuote | null>
    now: () => Date
    isTradingDay: (yyyymmdd: string) => boolean
    /** 前一交易日（YYYYMMDD）；未知返回 null（fail-closed，不猜）。 */
    previousTradingDay: (yyyymmdd: string) => string | null
}
export const __dailyDeps: ThsDailyDeps = {
    // ThsDailyRow 是 interface（无隐式索引签名），直接赋给 Record<string, unknown>[] 会报 TS2322；
    // 每个 ThsDailyRow 都是 Record<string, unknown> 形状对象，此拓宽安全（DI 层保持宽松行类型供 mock 注入）。
    getThsDaily: getThsDaily as unknown as ThsDailyDeps['getThsDaily'],
    getTodayQuote: fetchBoardTodayQuote,
    now: () => new Date(),
    isTradingDay: isTradingDayCompact,
    previousTradingDay: previousTradingDayCompact,
}

const CODE_RE = /^\d{6}\.TI$/i

/** 板块指数区间日 K 行（契约键为英文；缺值恒 null，不省略键——H7 不静默丢行）。 */
export interface ThsBoardDailyRow {
    trade_date: string
    pct_chg: number | null
    close: number | null
    vol: number | null
    amount: number | null
    /** 当日开/高/低（Task 10.1 加性透传：agent-py 参考位类条件 today_open/high/low 判定数据源）。 */
    open: number | null
    high: number | null
    low: number | null
}

/** 数值透传：仅接受 number（Tushare 数值列即 number），其余（缺失/字符串/null）保 null。
 * 中文键兜底对齐 index 分支容错写法（internal.ts index kline 的 r.close ?? r['收盘价']）。 */
function numOrNull(v: unknown): number | null {
    return typeof v === 'number' ? v : null
}

/** 板块指数区间日 K：pct_change → pct_chg 契约键归一（Tushare 缺失时保行为 null，H7 不静默丢行），
 * rows 按 trade_date 升序（YYYYMMDD 字典序 = 时间序）。
 *
 * 加性透传 close/vol（condition_met 技术位判定数据源，对齐 Python `_fetch_kline_window` sector 分支按
 * close/vol 取值）；open/high/low 同为加性透传（Task 10.1：Python 参考位类 today_open/high/low 判定
 * 数据源 —— Tushare `ths_daily` 本身返回 open/high/low，此前仅映射层未透传）；
 * amount 同键透传但**上游 ths_daily 无此字段**（TushareService.getThsDaily 的 fields
 * 未含 amount，Tushare 文档接口 260 输出亦无）→ 恒 null，仅为契约形状统一留位，未来换源/扩字段即成真值。 */
/** 日期入参归一为紧凑 YYYYMMDD（上游 Tushare 要求）。
 * X1（2026-09-19）：Python 侧曾传 ISO 连字符（2026-05-11）→ 被路由校验挡下恒 400；
 * 归一放在 service 边界，任何调用方传 ISO 也不会再失败。 */
function toYmd(value: string): string {
    return value.includes('-') ? value.replace(/-/g, '') : value
}

// ============ 收盘后追加当日实时 bar（2026-12-10 方案 A） ============
//
// 背景：Tushare ths_daily 官方 19:20/21:00 才更新，rhythm 收盘卡 17:30 取不到当日行，
// 主线被判“数据不可用”。同花顺 `today.js` 在 15:00 收盘后即有当日收盘价/开高低，
// 与 ths_daily 同一指数（历史收盘价对账 30/30，最大差 0.000049 pct）。
//
// 约束：
//  - 只追加一根：Tushare 末根必须恰好是前一交易日（有缺口不拼接，fail-closed）；
//  - 只在上海时间 15:05 后、交易日、请求 end >= 今日时追加；
//  - 昨收直接用 Tushare 末根 close，不额外拉 last.js（每板块每日最多 1 次 today.js）；
//  - 失败/日期不符/涨跌幅异常 → 返回原行，不静默编造；
//  - `THS_DAILY_APPEND_TODAY=0` 可关闭（回滚开关）。

const TODAY_URL = (code: string) => `https://d.10jqka.com.cn/v6/line/bk_${code}/01/today.js`
const TODAY_HEADERS = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    'Referer': 'https://q.10jqka.com.cn/',
}
/** 收盘后多少分钟才认为当日收盘价已定格（15:05，给收盘撮合留 5 分钟）。 */
const CLOSE_READY_MINUTES = 15 * 60 + 5
/** 当日快照缓存上限（按 code+交易日，跨日自动失效）。 */
const TODAY_QUOTE_CACHE_MAX = 1000
const todayQuoteCache = new Map<string, ThsBoardTodayQuote>()

/** 测试钩子：清空当日快照缓存。 */
export function __resetBoardTodayQuoteCache(): void {
    todayQuoteCache.clear()
}

function parseNumOrNull(v: unknown): number | null {
    if (typeof v === 'number') return Number.isFinite(v) ? v : null
    if (typeof v === 'string' && v.trim() !== '') {
        const n = Number(v)
        return Number.isFinite(n) ? n : null
    }
    return null
}

/** 解析 today.js JSONP → 当日快照（结构见 RotationBoardStore.parseTodayRealtime）。 */
export function parseTodayQuote(jsonpText: string): ThsBoardTodayQuote | null {
    const start = jsonpText.indexOf('(')
    const end = jsonpText.lastIndexOf(')')
    if (start < 0 || end <= start) return null
    let parsed: Record<string, unknown>
    try {
        parsed = JSON.parse(jsonpText.slice(start + 1, end)) as Record<string, unknown>
    } catch {
        return null
    }
    for (const val of Object.values(parsed)) {
        if (!val || typeof val !== 'object') continue
        const rec = val as Record<string, unknown>
        const date = String(rec['1'] ?? '')
        const price = parseNumOrNull(rec['11'])
        if (!/^\d{8}$/.test(date) || price === null || price <= 0) continue
        return {
            date,
            price,
            open: parseNumOrNull(rec['7']),
            high: parseNumOrNull(rec['8']),
            low: parseNumOrNull(rec['9']),
        }
    }
    return null
}

/** 拉取单板块当日快照（进程内按 code+交易日缓存；非当日数据拒收）。 */
async function fetchBoardTodayQuote(code: string): Promise<ThsBoardTodayQuote | null> {
    const code6 = code.slice(0, 6)
    const today = shanghaiDateYyyymmdd()
    const key = `${code6}:${today}`
    const cached = todayQuoteCache.get(key)
    if (cached) return cached
    try {
        const resp = await sessionFetch(TODAY_URL(code6), {
            headers: TODAY_HEADERS,
            signal: AbortSignal.timeout(8000),
        })
        if (!resp.ok) return null
        const quote = parseTodayQuote(await resp.text())
        if (!quote || quote.date !== today) return null
        if (todayQuoteCache.size >= TODAY_QUOTE_CACHE_MAX) todayQuoteCache.clear()
        todayQuoteCache.set(key, quote)
        return quote
    } catch (err) {
        console.warn(`[ThsBoardService] today.js(${code}) 失败:`, (err as Error).message)
        return null
    }
}

function isTradingDayCompact(yyyymmdd: string): boolean {
    if (!/^\d{8}$/.test(yyyymmdd)) return false
    const iso = `${yyyymmdd.slice(0, 4)}-${yyyymmdd.slice(4, 6)}-${yyyymmdd.slice(6, 8)}`
    try {
        return tradingCalendarStore.isTradingDay(iso)
    } catch {
        return false
    }
}

/** 前一交易日（YYYYMMDD）；日历不可用/超出覆盖 → null（不猜）。 */
function previousTradingDayCompact(yyyymmdd: string): string | null {
    const y = Number(yyyymmdd.slice(0, 4))
    const m = Number(yyyymmdd.slice(4, 6))
    const d = Number(yyyymmdd.slice(6, 8))
    if (!y || !m || !d) return null
    for (let i = 1; i <= 10; i++) {
        const dt = new Date(Date.UTC(y, m - 1, d))
        dt.setUTCDate(dt.getUTCDate() - i)
        const iso = dt.toISOString().slice(0, 10)
        if (isTradingDayCompact(iso.replace(/-/g, ''))) return iso.replace(/-/g, '')
    }
    return null
}

/** 回滚开关：THS_DAILY_APPEND_TODAY=0/false/off/no 关闭。默认开启。 */
function todayAppendEnabled(): boolean {
    const raw = process.env.THS_DAILY_APPEND_TODAY
    if (raw === undefined) return true
    return !['0', 'false', 'off', 'no'].includes(raw.trim().toLowerCase())
}

/**
 * 收盘后追加当日实时 bar（原地 push）。
 *
 * 只处理「Tushare 已到前一交易日、请求区间包含今日、今日收盘已定格」的窄场景；
 * 其余情况一律不追加，保持原行为。任何异常只告警，不抛错。
 */
async function maybeAppendTodayBar(
    code: string,
    endYmd: string,
    rows: ThsBoardDailyRow[],
): Promise<void> {
    if (!todayAppendEnabled()) return
    const now = __dailyDeps.now()
    const today = shanghaiDateYyyymmdd(now)
    if (endYmd < today) return
    if (!__dailyDeps.isTradingDay(today)) return
    const { hour, minute } = shanghaiHourMinute(now)
    if (hour * 60 + minute < CLOSE_READY_MINUTES) return
    const last = rows[rows.length - 1]
    if (!last || last.trade_date >= today) return
    const prevTradingDay = __dailyDeps.previousTradingDay(today)
    if (!prevTradingDay || last.trade_date !== prevTradingDay) {
        console.warn(
            `[ThsBoardService] ${code} 不追加当日 bar：Tushare 末根 ${last.trade_date} 与前一交易日 ${prevTradingDay ?? '未知'} 不连续`,
        )
        return
    }
    if (last.close === null || !(last.close > 0)) return
    const quote = await __dailyDeps.getTodayQuote(code)
    if (!quote || quote.date !== today || !(quote.price > 0)) return
    const pct = (quote.price / last.close - 1) * 100
    if (!Number.isFinite(pct) || Math.abs(pct) > 30) {
        console.warn(`[ThsBoardService] ${code} 当日涨跌幅异常(${pct})，不追加`)
        return
    }
    rows.push({
        trade_date: today,
        pct_chg: pct,
        close: quote.price,
        vol: null,
        amount: null,
        open: quote.open,
        high: quote.high,
        low: quote.low,
    })
}

export async function getBoardDailyRange(
    code: string, start: string, end: string,
): Promise<ThsBoardDailyRow[]> {
    const rows = await __dailyDeps.getThsDaily(code, toYmd(start), toYmd(end))
    const out = rows
        .filter((r) => r.trade_date !== undefined)
        .map((r) => ({
            trade_date: String(r.trade_date),
            pct_chg: typeof r.pct_change === 'number' ? r.pct_change : null,
            close: numOrNull(r.close ?? r['收盘价']),
            vol: numOrNull(r.vol ?? r['成交量']),
            amount: numOrNull(r.amount ?? r['成交额']),
            open: numOrNull(r.open ?? r['开盘价']),
            high: numOrNull(r.high ?? r['最高价']),
            low: numOrNull(r.low ?? r['最低价']),
        }))
    out.sort((a, b) => String(a.trade_date).localeCompare(String(b.trade_date)))
    // 2026-12-10 方案 A：Tushare 当日行未出（19:20 前）时，收盘后用同花顺 today.js 补一根。
    // 只补一根、只补连续交易日、失败降级原行为（见 maybeAppendTodayBar 注释）。
    await maybeAppendTodayBar(code, toYmd(end), out)
    return out
}
