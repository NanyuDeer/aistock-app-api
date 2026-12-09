/**
 * 宏观预期快照 —— 抓取、归一化、落库、回溯查询。
 *
 * 为什么需要落库（2026-11-12 实测）：
 *   华尔街见闻 macrodatas 的 forecast 会过期清空。11-10 查 11-09 的「10月CPI」
 *   有 forecast=0.8；11-12 查 09-09 的「8月CPI」forecast 已为空。实时拉历史不可行，
 *   回测会失去预期基准。必须每日抓「今日 + 未来 7 天」并落库。
 *
 * 三个实现细节（都踩过）：
 *   1. start / end 是 Unix 时间戳，传日期字符串会被静默忽略筛选
 *   2. 必须带 Referer: https://wallstreetcn.com/
 *   3. 不需要 akshare（其 macro_info_ws 只是包装同一接口）
 */

import axios from 'axios';

import pool from '../../core/db';

const API = 'https://api-one-wscn.awtmt.com/apiv1/finance/macrodatas';
const REFERER = 'https://wallstreetcn.com/';

/** 只关心与 A 股归因相关的地区 */
const WATCH_COUNTRIES = new Set(['中国', '美国']);

/** 关键事件的最低重要度 */
const MIN_IMPORTANCE = 3;

export interface RawCalendarItem {
    id?: number;
    country?: string;
    title?: string;
    previous?: string | number;
    forecast?: string | number;
    actual?: string | number;
    revised?: string | number;
    importance?: string | number;
    public_date?: number;
    /** 统计期首日（如 11月CPI = 2026-11-01）。比「标题月份 + 抓取年」可靠。 */
    observation_date?: string;
    /** 指标序列 id（如 CN111275 = CPI 同比）；与 id（单次发布）不同。 */
    wscn_ticker?: string;
    /** 频率（"月"/"季"），**不是**统计期；统计期见 observation_date。 */
    period?: string;
    calendar_type?: string;
    calendar_key?: string;
    uri?: string;
    deleted_at?: number | null;
    unit?: string;
}

export interface MacroExpectationRow {
    indicator: string;
    period: string;
    country: string;
    titleRaw: string;
    unit: string | null;
    previous: number | null;
    forecast: number | null;
    actual: number | null;
    importance: number | null;
    asOf: Date;
}

export interface MacroExpectationView {
    period: string;
    previous: number | null;
    forecast: number | null;
    actual: number | null;
    gap: number | null;
    gapPct: number | null;
    basis: 'forecast' | 'previous_only';
    importance: number | null;
    asOf: string;
}

/**
 * 指标归一化规则。
 *
 * 归一化失败的条目不落库——宁可缺，不造错键。错键会让跨月序列错位，
 * 比缺数据更难排查。
 */
const INDICATOR_RULES: Array<{ pattern: RegExp; key: string; unit: string }> = [
    // 顺序即优先级：先匹配者胜。CPI 通用规则放前面，美国 CPI 靠 country 前缀区分。
    { pattern: /CPI(同比|年率)/, key: 'CPI_YOY', unit: '%' },
    { pattern: /PPI(同比|年率)/, key: 'PPI_YOY', unit: '%' },
    { pattern: /社会融资规模/, key: 'TSF', unit: '亿元' },
    { pattern: /M2货币供应同比/, key: 'M2_YOY', unit: '%' },
    { pattern: /M1货币供应同比/, key: 'M1_YOY', unit: '%' },
    { pattern: /制造业PMI/, key: 'PMI_MFG', unit: '' },
    // 2026-11-12 扩展：原 9 条只覆盖中国 37 条事件里的 6 条
    { pattern: /工业增加值/, key: 'IVA_YOY', unit: '%' },
    { pattern: /固定资产投资/, key: 'FAI_YOY', unit: '%' },
    { pattern: /社会消费品零售/, key: 'RETAIL_YOY', unit: '%' },
    { pattern: /出口.*同比|出口金额/, key: 'EXPORT_YOY', unit: '%' },
    { pattern: /GDP.*同比/, key: 'GDP_YOY', unit: '%' },
    { pattern: /贸易(帐|差额)/, key: 'TRADE_BALANCE', unit: '亿美元' },
    // 美国
    { pattern: /ADP就业人数/, key: 'ADP', unit: '万人' },
    { pattern: /非农就业/, key: 'NFP', unit: '万人' },
    { pattern: /首次申请失业救济/, key: 'JOBLESS', unit: '万人' },
    { pattern: /失业率/, key: 'UNEMPLOYMENT', unit: '%' },
    { pattern: /ISM非制造业/, key: 'ISM_SERVICES', unit: '' },
    { pattern: /(美联储|联邦基金).*(利率决议|利率|目标区间)/, key: 'FED_RATE', unit: '%' },
];

const COUNTRY_PREFIX: Record<string, string> = {
    中国: 'CN',
    美国: 'US',
    欧元区: 'EU',
    日本: 'JP',
};

/**
 * 数值解析：**区分「缺失」与「真的等于零」**。
 *
 * 上游把没有值写成空串；也有人会写纯空白或纯逗号（千分位残留）。
 * 这些一律按缺失（null）处理——`Number('')` 与 `Number('  ')` 都等于 0，
 * 直接转会把「没有预期」变成「预期就是 0」，预期差随之全错。
 * 合法的 0 与 "0" 必须保留为 0。
 */
export function toNumber(value: unknown): number | null {
    if (value === null || value === undefined) return null;
    const text = String(value).trim();
    if (text === '') return null;
    const cleaned = text.replace(/,/g, '').trim();
    if (cleaned === '') return null;
    const parsed = Number(cleaned);
    return Number.isFinite(parsed) ? parsed : null;
}

/**
 * 指标键匹配（**单一事实源**）。
 *
 * `normalizeIndicator` 与 V1-M1 快照采集（`macroSnapshotService`）都从这里取指标键，
 * 避免两张表用两套正则，进而让同一个上游条目在两张表里变成两个指标。
 *
 * 返回 `null` 表示规则未覆盖——宁可缺，不造错键。
 */
export function matchIndicatorRule(
    title: string,
    country: string,
): { indicator: string; ruleUnit: string } | null {
    const prefix = COUNTRY_PREFIX[country];
    if (!prefix) return null;

    const rule = INDICATOR_RULES.find((item) => item.pattern.test(title));
    if (!rule) return null;

    return { indicator: `${prefix}_${rule.key}`, ruleUnit: rule.unit };
}

/**
 * 把「10月CPI同比」归一成 { indicator: CN_CPI_YOY, period: 2026-10 }。
 *
 * 统计期取标题中第一个「N月」；年份取快照日期的年份。
 * 跨年场景（1 月抓去年 12 月数据）会有偏差——**仅旧表沿用此口径**；
 * V1-M1 快照表改用 `observation_date` 优先 + 跨年修正（见 macroSnapshotService）。
 */
export function normalizeIndicator(
    title: string,
    country: string,
    asOf: Date,
): { indicator: string; period: string; unit: string } | null {
    const matched = matchIndicatorRule(title, country);
    if (!matched) return null;

    const monthMatch = title.match(/(\d{1,2})月/);
    if (!monthMatch) return null;
    const month = Number(monthMatch[1]);
    if (!Number.isInteger(month) || month < 1 || month > 12) return null;

    const year = asOf.getUTCFullYear();
    return {
        indicator: matched.indicator,
        period: `${year}-${String(month).padStart(2, '0')}`,
        unit: matched.ruleUnit,
    };
}

/** 抓取 [start, end) 的日历。日期格式 YYYY-MM-DD，内部转 Unix 时间戳。 */
export async function fetchCalendar(start: string, end: string): Promise<RawCalendarItem[]> {
    const toTs = (day: string): number => {
        const [y, m, d] = day.split('-').map(Number);
        return Math.floor(Date.UTC(y, m - 1, d) / 1000) - 8 * 3600;
    };

    const response = await axios.get(API, {
        params: { start: toTs(start), end: toTs(end) },
        headers: { Referer: REFERER, 'User-Agent': 'Mozilla/5.0' },
        timeout: 25_000,
        // 禁用环境代理：本机 HTTP(S)_PROXY 指向 http://127.0.0.1:xxx，
        // axios 会对 https 目标用它，抛 ERR_INVALID_PROTOCOL。
        // 已验证该域名直连可达（curl --noproxy 返回 200）。
        proxy: false,
    });

    const items = response.data?.data?.items;
    if (!Array.isArray(items)) {
        throw new Error('macro calendar: unexpected payload shape');
    }
    return items as RawCalendarItem[];
}

/** 把原始条目转成落库行。归一化失败、非关注国家、重要度不足的一律丢弃。 */
export function buildRows(items: RawCalendarItem[], asOf: Date): MacroExpectationRow[] {
    const rows: MacroExpectationRow[] = [];
    for (const item of items) {
        const country = String(item.country ?? '');
        if (!WATCH_COUNTRIES.has(country)) continue;

        const importance = toNumber(item.importance);
        if (importance === null || importance < MIN_IMPORTANCE) continue;

        const title = String(item.title ?? '').trim();
        if (!title) continue;

        const normalized = normalizeIndicator(title, country, asOf);
        if (!normalized) continue;

        rows.push({
            indicator: normalized.indicator,
            period: normalized.period,
            country,
            titleRaw: title,
            unit: normalized.unit || null,
            previous: toNumber(item.previous),
            forecast: toNumber(item.forecast),
            actual: toNumber(item.actual),
            importance,
            asOf,
        });
    }
    return rows;
}

/** 落库。同一小时内重复抓取幂等（asOf 已在调用方截断到小时）。 */
export async function saveRows(rows: MacroExpectationRow[]): Promise<number> {
    if (rows.length === 0) return 0;
    let written = 0;
    for (const row of rows) {
        const result = await pool.query(
            `INSERT INTO macro_expectations
                 (indicator, period, country, title_raw, unit,
                  previous, forecast, actual, importance, as_of)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
             ON CONFLICT (indicator, period, as_of) DO UPDATE SET
                 title_raw  = EXCLUDED.title_raw,
                 unit       = EXCLUDED.unit,
                 previous   = EXCLUDED.previous,
                 forecast   = EXCLUDED.forecast,
                 actual     = EXCLUDED.actual,
                 importance = EXCLUDED.importance`,
            [
                row.indicator,
                row.period,
                row.country,
                row.titleRaw,
                row.unit,
                row.previous,
                row.forecast,
                row.actual,
                row.importance,
                row.asOf.toISOString(),
            ],
        );
        written += result.rowCount ?? 0;
    }
    return written;
}

/** 抓「今日 + 未来 windowDays 天」并落库。返回写入行数。 */
export async function fetchAndStore(windowDays = 7, now = new Date()): Promise<number> {
    const asOf = new Date(now);
    // 截断到小时：同一小时内重跑幂等，跨小时保留新快照（预期可能被修订）
    asOf.setUTCMinutes(0, 0, 0);

    const fmt = (d: Date): string => d.toISOString().slice(0, 10);
    const end = new Date(asOf.getTime() + (windowDays + 1) * 86_400_000);

    const items = await fetchCalendar(fmt(asOf), fmt(end));
    const rows = buildRows(items, asOf);
    return saveRows(rows);
}

/**
 * 带重试的抓取。
 *
 * 为什么重试比告警重要：接口的历史 forecast 会被清空，漏抓一天那天的预期
 * 就**永久丢失**。瞬时故障（网络抖动、接口 502）必须自愈，不能只报错。
 *
 * 3 次全失败才打 `[ALERT]` 前缀——便于用 pm2 日志或外部监控 grep。
 * 之所以用日志而不是推送：`notification_outbox` 依赖 openid 定向投递，
 * 运维告警没有对应接收人，接渠道需要先指定接收方。
 */
export async function fetchAndStoreWithRetry(
    windowDays = 7,
    attempts = 3,
    delayMs = 5 * 60_000,
    now = new Date(),
): Promise<number | null> {
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
        try {
            const written = await fetchAndStore(windowDays, now);
            if (attempt > 1) {
                console.warn(`[MacroExpectations] 第 ${attempt} 次尝试成功，写入 ${written} 行`);
            }
            return written;
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            console.error(`[MacroExpectations] 第 ${attempt}/${attempts} 次抓取失败: ${message}`);
            if (attempt === attempts) {
                console.error(
                    '[ALERT] 宏观预期抓取连续失败 %d 次，今日预期数据可能永久丢失' +
                        '（接口历史 forecast 会被清空，补不回来）。请检查华尔街见闻接口可用性。',
                    attempts,
                );
                return null;
            }
            await new Promise((resolve) => setTimeout(resolve, delayMs));
        }
    }
    return null;
}

/**
 * point-in-time 查询：某指标在 `at` 时刻可见的最新快照。
 *
 * 按 as_of <= at 过滤，绝不使用事后修订的数据。
 */
export async function queryExpectations(at: Date): Promise<Record<string, MacroExpectationView>> {
    const result = await pool.query<{
        indicator: string;
        period: string;
        previous: string | null;
        forecast: string | null;
        actual: string | null;
        importance: number | null;
        as_of: Date;
    }>(
        `SELECT DISTINCT ON (indicator)
                indicator, period, previous, forecast, actual, importance, as_of
           FROM macro_expectations
          WHERE as_of <= $1
            AND importance >= $2
       ORDER BY indicator, as_of DESC`,
        [at.toISOString(), MIN_IMPORTANCE],
    );

    const output: Record<string, MacroExpectationView> = {};
    for (const row of result.rows) {
        const forecast = row.forecast === null ? null : Number(row.forecast);
        const actual = row.actual === null ? null : Number(row.actual);
        const gap = forecast !== null && actual !== null ? actual - forecast : null;
        const gapPct =
            gap !== null && forecast !== null && forecast !== 0
                ? Number((gap / Math.abs(forecast)).toFixed(4))
                : null;

        output[row.indicator] = {
            period: row.period,
            previous: row.previous === null ? null : Number(row.previous),
            forecast,
            actual,
            gap,
            gapPct,
            basis: forecast === null ? 'previous_only' : 'forecast',
            importance: row.importance,
            asOf: new Date(row.as_of).toISOString(),
        };
    }
    return output;
}
