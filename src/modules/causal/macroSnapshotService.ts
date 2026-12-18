/**
 * 宏观预期追加式观测台账（V1-M1）——中美宏观指标。
 *
 * 为什么另起一张表：旧表 `macro_expectations` 的 `as_of` 截断到小时且
 * `ON CONFLICT DO UPDATE`，同一小时重跑会把「公布后才看到的 actual」写回早先那格，
 * 回放必然前视。本表只追加，并把四种时间分开：
 *
 *   - `observed_at`：收到 HTTP 响应的实际时刻（判定锚，保留毫秒）
 *   - `recorded_at`：落库时刻（仅审计）
 *   - `public_date`：供应商日历字段，**不是发布时刻**
 *   - 实际公布时刻：只能来自可复核来源（本批未接 → 一律视为未证）
 *
 * 四条纪律：
 *   1. **只追加**：同 batch 重试幂等（唯一约束），重新抓到的响应是另一条观测（同小时也分别存）。
 *   2. **漂移只在读数时推导**：保存只写观测原值。若在保存时按「最新行」算漂移，
 *      先保存较晚批次、再补较早批次，就会让早期观测带上后来才知道的日历变化（历史前视）。
 *      现在统一在 PIT 查询里、**只用 cutoff 前可见行**、按 `(observed_at, id)` 观测顺序推导。
 *   3. **配对限定**：漂移比较与发布前后配对只在同一 `(supplier, item_id)` 内；
 *      `series_key` 只用于跨期串联，不用于配对。
 *   4. **不追认**：`public_date` 漂移、`revised` 为空都不构成首发证明；
 *      `observed_at` 永远不写进 `published_at`。
 *
 * 首期（本批）只交付「观测台账 + 缺口」：没有可核验的官方首发证据来源，
 * 因此 `projection.allowed` 恒为 false，成功路径代码**不存在**（评审第 3 条）。
 */

import { randomUUID } from 'node:crypto';

import pool from '../../core/db';
import {
    fetchCalendar,
    toNumber,
    type RawCalendarItem,
} from './macroExpectationService';

import { matchSnapshotIndicator } from './macroIndicators';
export { SNAPSHOT_INDICATORS } from './macroIndicators';

export const SNAPSHOT_SUPPLIER = 'wscn';

/** 写入开关：默认关；关掉即回滚（已采集数据保留）。 */
export function isSnapshotWriteEnabled(): boolean {
    return process.env.MACRO_SNAPSHOT_WRITE === '1';
}

/**
 * 严格解析「带时区的 ISO 8601 时刻」。
 *
 * 拒收：无时区（`2026-12-09T21:02:00`）、纯日期（`2026-12-09`）、
 * 不存在的日历日（`2026-02-30`）、越界时分秒。返回 null 由调用方转 400。
 *
 * 为什么不用 `new Date(str)` 一把梭：ES 解析对纯日期按 UTC 零点处理、
 * 对无时区串按**本地时区**处理——两种都会把回放截面悄悄挪几个小时。
 */
export function parseIsoInstant(value: string): Date | null {
    const matched = value
        .trim()
        .match(
            /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|([+-])(\d{2}):(\d{2}))$/,
        );
    if (!matched) return null;

    const year = Number(matched[1]);
    const month = Number(matched[2]);
    const day = Number(matched[3]);
    const hour = Number(matched[4]);
    const minute = Number(matched[5]);
    const second = matched[6] === undefined ? 0 : Number(matched[6]);
    const fraction = matched[7] ?? '';
    const sign = matched[9];
    const offsetHour = matched[10] === undefined ? 0 : Number(matched[10]);
    const offsetMinute = matched[11] === undefined ? 0 : Number(matched[11]);

    if (month < 1 || month > 12) return null;
    // Date.UTC(year, month, 0) = 该月最后一天（month 传 1-based 时正好是上月末日）
    const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
    if (day < 1 || day > daysInMonth) return null;
    if (hour > 23 || minute > 59 || second > 59) return null;
    if (offsetHour > 14 || offsetMinute > 59) return null;

    const timezone = matched[8] === 'Z' ? 'Z' : `${sign}${matched[10]}:${matched[11]}`;
    const millis = fraction ? `.${fraction.slice(0, 3).padEnd(3, '0')}` : '';
    const normalized =
        `${matched[1]}-${matched[2]}-${matched[3]}T` +
        `${matched[4]}:${matched[5]}:${String(second).padStart(2, '0')}${millis}${timezone}`;
    const parsed = new Date(normalized);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/** 统计期必须是合法的 YYYY-MM（13 月、00 月一律拒）。 */
export function isValidPeriod(period: string): boolean {
    return /^\d{4}-(0[1-9]|1[0-2])$/.test(period.trim());
}

/**
 * `YYYY-MM-DD` 是否真实存在（不是只过正则）。
 *
 * `2026-11-31` / `2027-02-29` 都会被 `Date` 顺延成别的日期，直接写进 PG `DATE`
 * 只会变成一条错日期的观测；必须在入口就拒掉。
 */
export function isValidCalendarDate(value: string): boolean {
    const matched = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
    if (!matched) return false;
    const year = Number(matched[1]);
    const month = Number(matched[2]);
    const day = Number(matched[3]);
    if (month < 1 || month > 12) return false;
    // Date.UTC(year, month, 0) = 该月最后一天（month 传 1-based 时正好是上月末日）
    const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
    return day >= 1 && day <= daysInMonth;
}

/** 标题里的统计月（"12月CPI同比" → 12）；没有返回 null。 */
function titleMonth(title: string): number | null {
    const matched = title.match(/(\d{1,2})月/);
    if (!matched) return null;
    const month = Number(matched[1]);
    return Number.isInteger(month) && month >= 1 && month <= 12 ? month : null;
}

/**
 * 统计期（YYYY-MM）。
 *
 * 两条路，都不靠「抓取时间」兜底：
 * 1. `observation_date` 存在且真实 → 直接取它的年月（供应商给的统计期首日）；
 * 2. 否则必须「标题月份 + `public_date`」共同支持：标题给出统计月、`public_date`
 *    给出公布年月，再做跨年修正（1 月抓「12月CPI」时标题月 12 > 公布月 1 → 归上一年）。
 *
 * 两者缺一（例如没有 `public_date`）就无法确认统计期，返回 null 由调用方跳过 ——
 * 绝不能拿抓取时刻的年份顶替，那正是「1 月抓上年 12 月」错一年的来源。
 */
export function resolvePeriod(item: RawCalendarItem): string | null {
    const observationDate = String(item.observation_date ?? '').trim();
    if (isValidCalendarDate(observationDate)) {
        return observationDate.slice(0, 7);
    }

    const month = titleMonth(String(item.title ?? ''));
    if (month === null) return null;
    if (typeof item.public_date !== 'number' || !Number.isFinite(item.public_date)) {
        return null;
    }

    const publicDate = new Date(item.public_date * 1000);
    // 用上海时区的年月：public_date 是 +08:00 语义的整点。
    const shanghai = new Date(publicDate.getTime() + 8 * 3600_000);
    let year = shanghai.getUTCFullYear();
    const publicMonth = shanghai.getUTCMonth() + 1;
    if (month > publicMonth) year -= 1;
    return `${year}-${String(month).padStart(2, '0')}`;
}

/** 单位归一：空串 → null（空单位不能当 "%" 用）。 */
export function normalizeUnit(value: unknown): string | null {
    const text = String(value ?? '').trim();
    return text === '' ? null : text;
}

export interface SnapshotRow {
    batchId: string;
    supplier: string;
    seriesKey: string;
    itemId: number;
    observedAt: Date;
    indicator: string;
    period: string;
    country: string;
    titleRaw: string;
    unit: string | null;
    previous: number | null;
    forecast: number | null;
    actual: number | null;
    revised: number | null;
    observationDate: string | null;
    publicDate: Date | null;
    importance: number | null;
    calendarType: string | null;
    sourceRef: string;
    raw: string;
    isBackfill: boolean;
}

export type SkipReason =
    | 'not_target_indicator'
    | 'missing_item_id'
    | 'missing_series_key'
    | 'deleted'
    | 'missing_period'
    | 'invalid_observation_date'
    | 'observation_date_title_conflict';

export interface SkippedItem {
    itemId: number | null;
    title: string;
    reason: SkipReason;
}

export interface BuildSnapshotResult {
    rows: SnapshotRow[];
    skipped: SkippedItem[];
}

/**
 * 需要人看见的跳过原因：白名单外的指标是常态（一张日历几十个指标），不刷日志；
 * 其余原因（统计期冲突、非法日期、缺 id/序列…）都必须留痕。
 */
export function toNotableSkips(skipped: SkippedItem[]): SkippedItem[] {
    return skipped.filter((item) => item.reason !== 'not_target_indicator');
}

/**
 * 原始条目 → 待落库行（纯函数，不查库）。
 *
 * 只留白名单指标、未删除、`id` 与 `wscn_ticker` 齐备、`observation_date` 真实存在
 * 且与标题统计月不冲突的条目：缺 `id` 无法做单次发布配对，缺 `series_key` 无法跨期串联，
 * 统计期自相矛盾说明上游条目本身有问题 —— 宁可缺，不造错键。
 */
export function buildSnapshotRows(
    items: RawCalendarItem[],
    observedAt: Date,
    batchId: string,
    isBackfill = false,
): BuildSnapshotResult {
    const rows: SnapshotRow[] = [];
    const skipped: SkippedItem[] = [];

    for (const item of items) {
        const country = String(item.country ?? '');
        if (country !== '中国' && country !== '美国') continue;
        const seriesKey = String(item.wscn_ticker ?? '').trim();
        if (seriesKey && !seriesKey.startsWith(country === '中国' ? 'CN' : 'US')) continue;

        const title = String(item.title ?? '').trim();
        if (!title) continue;
        const indicator = matchSnapshotIndicator(title, country, seriesKey);
        if (!indicator) {
            skipped.push({
                itemId: typeof item.id === 'number' ? item.id : null,
                title,
                reason: 'not_target_indicator',
            });
            continue;
        }

        if (toNumber(item.deleted_at) !== null && toNumber(item.deleted_at) !== 0) {
            skipped.push({ itemId: item.id ?? null, title, reason: 'deleted' });
            continue;
        }

        const itemId = typeof item.id === 'number' && Number.isFinite(item.id) ? item.id : null;
        if (itemId === null) {
            skipped.push({ itemId: null, title, reason: 'missing_item_id' });
            continue;
        }

        if (!seriesKey) {
            skipped.push({ itemId, title, reason: 'missing_series_key' });
            continue;
        }

        // observation_date：缺（空/纯空白）→ null，走「标题 + public_date」推导；
        // 有值但格式或日期不真实（2026-11-31 / 2027-02-29）→ 跳过。
        // 绝不能把不存在的日期写进 PG DATE：那会顺延成另一天，留下一条错观测。
        const observationDateRaw = String(item.observation_date ?? '').trim();
        let observationDate: string | null = null;
        if (observationDateRaw !== '') {
            if (!isValidCalendarDate(observationDateRaw)) {
                skipped.push({ itemId, title, reason: 'invalid_observation_date' });
                continue;
            }
            observationDate = observationDateRaw;
        }

        // 周度发布以周末日期为期，避免月内多次发布被当作同一事件。
        let period = indicator === 'US_JOBLESS' ? observationDate : resolvePeriod(item);
        // 交叉校验：observation_date 的月份必须与标题统计月一致。
        // 上游改写标题或挂错期时两者会打架；此时不能替它挑一个，只能跳过并留痕。
        if (observationDate !== null) {
            const observedMonth = Number(observationDate.slice(5, 7));
            const statedMonth = titleMonth(title);
            if (statedMonth !== null && statedMonth !== observedMonth) {
                // 官方 PMI 有时把统计月首日写成上月末（1599741）。仅在标题和
                // 上海排期均指向紧邻的下个月时采用该月，原始 observation_date 仍保留。
                const next = new Date(Date.parse(observationDate) + 86_400_000).toISOString();
                if (indicator !== 'CN_PMI_MFG' || next.slice(8, 10) !== '01' ||
                    Number(next.slice(5, 7)) !== statedMonth || !item.public_date ||
                    new Date(item.public_date * 1000 + 8 * 3600_000).toISOString().slice(0, 7) !== next.slice(0, 7)) {
                    skipped.push({ itemId, title, reason: 'observation_date_title_conflict' });
                    continue;
                }
                period = next.slice(0, 7);
            }
        }

        if (!period) {
            skipped.push({ itemId, title, reason: 'missing_period' });
            continue;
        }

        const publicDate =
            typeof item.public_date === 'number' && Number.isFinite(item.public_date)
                ? new Date(item.public_date * 1000)
                : null;

        rows.push({
            batchId,
            supplier: SNAPSHOT_SUPPLIER,
            seriesKey,
            itemId,
            observedAt,
            indicator,
            isBackfill,
            period,
            country,
            titleRaw: title,
            unit: normalizeUnit(item.unit),
            previous: toNumber(item.previous),
            forecast: toNumber(item.forecast),
            actual: toNumber(item.actual),
            revised: toNumber(item.revised),
            observationDate,
            publicDate,
            importance: toNumber(item.importance),
            calendarType: (String(item.calendar_type ?? '').trim() || null) as string | null,
            sourceRef: `wscn:macrodatas:${itemId}`,
            raw: JSON.stringify(item),
        });
    }

    return { rows, skipped };
}

/**
 * 追加写入。同 `(batch_id, supplier, item_id)` 冲突 → DO NOTHING（同一份响应重试保存幂等）。
 *
 * **只写观测原值**：不 UPDATE、不 DELETE，也不在写入时推导漂移
 * （那会让「后补的较早批次」带上后来才知道的日历值，等于历史前视）。
 */
export async function saveSnapshots(rows: SnapshotRow[]): Promise<number> {
    if (rows.length === 0) return 0;
    let written = 0;
    for (const row of rows) {
        // 兜底：非法日期绝不进 PG DATE（buildSnapshotRows 已拦，这里防有人手工构造行）。
        if (row.observationDate !== null && !isValidCalendarDate(row.observationDate)) {
            throw new Error(
                `macro snapshot: invalid observation_date ${row.observationDate} (item ${row.itemId})`,
            );
        }
        const result = await pool.query(
            `INSERT INTO macro_expectation_snapshots
                 (batch_id, supplier, series_key, item_id, observed_at,
                  indicator, period, country, title_raw, unit,
                  previous_value, forecast_value, actual_value, revised_value,
                  observation_date, public_date,
                  importance, calendar_type, source_ref, raw, is_backfill)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,
                     $17,$18,$19,$20::jsonb,$21)
             ON CONFLICT (batch_id, supplier, item_id) DO NOTHING`,
            [
                row.batchId,
                row.supplier,
                row.seriesKey,
                row.itemId,
                row.observedAt.toISOString(),
                row.indicator,
                row.period,
                row.country,
                row.titleRaw,
                row.unit,
                row.previous,
                row.forecast,
                row.actual,
                row.revised,
                row.observationDate,
                row.publicDate === null ? null : row.publicDate.toISOString(),
                row.importance,
                row.calendarType,
                row.sourceRef,
                row.raw,
                row.isBackfill,
            ],
        );
        written += result.rowCount ?? 0;
    }
    return written;
}

/**
 * 保存重试：**同一份响应重试保存复用同一 batch_id**，所以重试本身是幂等的。
 * 与「重新抓一次」（新 batch_id、新 observed_at、新增行）严格区分。
 */
export async function saveSnapshotsWithRetry(
    rows: SnapshotRow[],
    attempts = 3,
    delayMs = 2_000,
): Promise<number> {
    let lastError: unknown = null;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
        try {
            return await saveSnapshots(rows);
        } catch (error) {
            lastError = error;
            const message = error instanceof Error ? error.message : String(error);
            console.error(`[MacroSnapshot] 第 ${attempt}/${attempts} 次写入失败: ${message}`);
            if (attempt < attempts) {
                await new Promise((resolve) => setTimeout(resolve, delayMs));
            }
        }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

export function shanghaiDay(now = new Date()): string {
    return new Date(now.getTime() + 8 * 3600_000).toISOString().slice(0, 10);
}

export interface CaptureResult {
    batchId: string;
    observedAt: string;
    candidateRows: number;
    written: number;
    skipped: SkippedItem[];
    /** 本次响应的原始条目（调用方要冻结原文时直接用，避免二次抓取拿到另一份响应）。 */
    items: RawCalendarItem[];
}

/**
 * 抓一次窗口，固定批次和观测时刻，写入重试仍用同一份响应。
 *
 * `observedAt` 在 HTTP 响应返回之后立即取，是「我方收到响应的时刻」，
 * 不截断到小时、不四舍五入。
 */
export async function prepareSnapshots(options: {
    start: string;
    end: string;
    isBackfill?: boolean;
}) {
    const items = await fetchCalendar(options.start, options.end);
    const observedAt = new Date();
    const batchId: string = randomUUID();
    // 按响应到达时的上海日期判断，避免漏传标记或跨午夜重试污染常规观测。
    const isBackfill = options.isBackfill === true || options.start !== shanghaiDay(observedAt);
    const start = Date.parse(options.start + 'T00:00:00+08:00') / 1000;
    const end = Date.parse(options.end + 'T00:00:00+08:00') / 1000;
    const { rows, skipped } = buildSnapshotRows(
        items.filter(({ public_date }) => public_date != null && public_date >= start && public_date < end),
        observedAt, batchId, isBackfill,
    );
    // 归一化白名单外的条目是常态（一张日历里有几十个指标），只把「本该入库却被跳过」的
    // 原因打进日志：统计期冲突、非法 observation_date、缺 id/序列等都需要人看见。
    const notable = toNotableSkips(skipped);
    if (notable.length > 0) {
        console.warn('[MacroSnapshot] 跳过条目:', JSON.stringify(notable));
    }
    return { batchId, observedAt: observedAt.toISOString(), candidateRows: rows.length, skipped, items, rows };
}

/** 单次验收采集沿用短间隔写入重试。每日任务在外层统一调度重试。 */
export async function captureSnapshots(options: Parameters<typeof prepareSnapshots>[0]): Promise<CaptureResult> {
    const { rows, ...batch } = await prepareSnapshots(options);
    return { ...batch, written: await saveSnapshotsWithRetry(rows) };
}

// ---- PIT 读数（只读） ----

export type PitBlocker =
    | 'no_visible_rows'
    | 'no_consensus_before_public_date'
    | 'no_first_observed_actual'
    | 'actual_release_time_unproven'
    | 'first_actual_unverified'
    | 'unit_missing'
    | 'unit_mismatch'
    | 'mapping_drift'
    | 'cross_item_not_paired';

export interface PitRow {
    isBackfill?: boolean;
    /** 数据库自增 id：`observed_at` 相同时的稳定排序键。 */
    id: number;
    itemId: number;
    seriesKey: string;
    indicator: string;
    period: string;
    observedAt: Date;
    publicDate: Date | null;
    forecast: number | null;
    actual: number | null;
    revised: number | null;
    previous: number | null;
    unit: string | null;
    sourceRef: string;
}

export interface DerivedObservation extends PitRow {
    previousPublicDate: Date | null;
    publicDateChanged: boolean;
    publicDateDriftSec: number | null;
    mappingDrift: boolean;
    mappingDriftDetail: string | null;
}

const EMPTY_DERIVATION = {
    previousPublicDate: null,
    publicDateChanged: false,
    publicDateDriftSec: null,
    mappingDrift: false,
    mappingDriftDetail: null,
} as const;

/**
 * 按**观测顺序**逐条推导日历漂移与映射漂移（纯函数）。
 *
 * - 排序：`observed_at` 升序，相同时按 `id` 升序（稳定、可复现）；
 * - 每条只与**同一 `(supplier, item_id)` 的前一条可见观测**比较，绝不跨 item；
 * - 传进来的必须是「cutoff 之前的可见集」：推导结果因此不含任何事后信息。
 */
export function deriveObservationChain(rows: PitRow[]): DerivedObservation[] {
    const ordered = [...rows].sort((left, right) => {
        const delta = left.observedAt.getTime() - right.observedAt.getTime();
        if (delta !== 0) return delta;
        return left.id - right.id;
    });

    const lastByItem = new Map<number, DerivedObservation>();
    const derived: DerivedObservation[] = [];
    for (const row of ordered) {
        const previous = lastByItem.get(row.itemId);
        if (!previous) {
            const first: DerivedObservation = { ...row, ...EMPTY_DERIVATION };
            derived.push(first);
            lastByItem.set(row.itemId, first);
            continue;
        }

        const previousPublicDate = previous.publicDate;
        const publicDateChanged =
            row.publicDate !== null &&
            previousPublicDate !== null &&
            row.publicDate.getTime() !== previousPublicDate.getTime();
        const diffs: string[] = [];
        if (previous.indicator !== row.indicator) {
            diffs.push(`indicator ${previous.indicator} → ${row.indicator}`);
        }
        if (previous.period !== row.period) {
            diffs.push(`period ${previous.period} → ${row.period}`);
        }
        if (normalizeUnit(previous.unit) !== normalizeUnit(row.unit)) {
            diffs.push(`unit ${String(previous.unit)} → ${String(row.unit)}`);
        }

        const current: DerivedObservation = {
            ...row,
            previousPublicDate,
            publicDateChanged,
            publicDateDriftSec: publicDateChanged
                ? Math.round((row.publicDate!.getTime() - previousPublicDate!.getTime()) / 1000)
                : null,
            mappingDrift: diffs.length > 0,
            mappingDriftDetail: diffs.length > 0 ? diffs.join('; ') : null,
        };
        derived.push(current);
        lastByItem.set(row.itemId, current);
    }
    return derived;
}

export interface PitObservation {
    item_id: number;
    observed_at: string;
    public_date: string | null;
    previous_public_date: string | null;
    public_date_changed: boolean;
    public_date_drift_sec: number | null;
    forecast: number | null;
    actual: number | null;
    revised: number | null;
    previous: number | null;
    unit: string | null;
    mapping_drift: boolean;
    source_ref: string;
}

export interface PitProjection {
    indicator: string;
    period: string;
    cutoff: string;
    supplier: string;
    series_key: string | null;
    unit: string | null;
    visible_rows: number;
    item_ids: number[];
    observations: PitObservation[];
    consensus: {
        value: number;
        observed_at: string;
        item_id: number;
        source_ref: string;
        before_declared_public_date: boolean;
    } | null;
    first_observed_actual: {
        value: number;
        observed_at: string;
        item_id: number;
        source_ref: string;
    } | null;
    actual_changes: Array<{
        field: 'actual' | 'revised';
        value: number;
        previous_value: number | null;
        observed_at: string;
        item_id: number;
    }>;
    calendar: {
        declared_public_date: string | null;
        changes: Array<{
            item_id: number;
            from: string | null;
            to: string | null;
            drift_sec: number | null;
            observed_at: string;
        }>;
        note: string;
    };
    /**
     * 首发证据位：**本批恒为未证**（没有可核验的官方来源）。
     * 字段保留只为跨仓响应形状稳定；成功路径代码不存在。
     */
    release_proof: {
        actual_release_time: null;
        first_published_value: null;
        proof_source: null;
        actual_release_time_proven: false;
        first_value_proven: false;
    };
    post_hoc: boolean;
    projection: {
        allowed: false;
        blockers: PitBlocker[];
    };
}

const CALENDAR_NOTE =
    'public_date 是供应商日历字段，变化只记日历变更，不构成实际公布时刻的证明';

const UNPROVEN_RELEASE_PROOF = {
    actual_release_time: null,
    first_published_value: null,
    proof_source: null,
    actual_release_time_proven: false,
    first_value_proven: false,
} as const;

/**
 * 台账行 → PIT 读数（纯函数，不查库）。
 *
 * 入参是**同一批 item_id 在 cutoff 前的完整可见序列**（不限 indicator/period）：
 * 只有这样才能看到「同一条目跨期口径变化」。判定顺序写死：
 *
 * 1. 先按 cutoff 过滤（`observed_at > cutoff` 的行对本次判定不存在）；
 * 2. 在可见集内按 `(observed_at, id)` 排序并逐条推导漂移（`deriveObservationChain`）；
 * 3. **先推导、后筛选**：先在完整序列上算漂移，再把目标 indicator + period 的行
 *    交给投影（否则同 item 的旧期观测被提前丢掉，`mapping_drift` 永远看不见）；
 * 4. 选主条目：目标行里最早出现 actual 的 item_id；无 actual 时取最新观察的 item_id；
 * 5. 共识只在主条目内取「观察时刻早于该条目 public_date」的最后一条 forecast；
 * 6. 首发实际值 = 主条目最早 actual 非空的观察，后续变化追加进 `actual_changes`；
 * 7. `allowed` **恒为 false**：没有可复核的官方首发证据来源，成功路径不实现。
 *
 * 配对边界：共识、首发值、日历变化、日历声明时刻一律只用**主条目**的行，
 * 绝不跨 `item_id` 借值。
 */
export function projectPit(
    rows: PitRow[],
    options: { indicator: string; period: string; cutoff: Date },
): PitProjection {
    const { indicator, period, cutoff } = options;

    // 1) 可见集 + 观测顺序推导（推导范围 = 该 item 的全部可见观测，跨期）
    const chain = deriveObservationChain(
        rows.filter((row) => !row.isBackfill && row.observedAt.getTime() <= cutoff.getTime()),
    );

    // 2) 推导完成后才筛目标期间；同时锁定这些行所属的 item_id
    const targetRows = chain.filter(
        (row) => row.indicator === indicator && row.period === period,
    );
    const targetItemIds = new Set(targetRows.map((row) => row.itemId));

    const blockers: PitBlocker[] = [];
    const itemIds = [...targetItemIds];
    const units = [...new Set(targetRows.map((row) => row.unit))];

    if (targetRows.length === 0) {
        blockers.push('no_visible_rows');
    }
    if (targetRows.some((row) => row.unit === null)) blockers.push('unit_missing');
    if (units.filter((unit) => unit !== null).length > 1) blockers.push('unit_mismatch');
    // 同 item 只要在可见序列里出现过口径变化，就保留 blocker（跨期变化同样算）。
    if (chain.some((row) => targetItemIds.has(row.itemId) && row.mappingDrift)) {
        blockers.push('mapping_drift');
    }

    const firstActualRow = targetRows.find((row) => row.actual !== null) ?? null;
    const primaryItem = firstActualRow?.itemId ?? targetRows[targetRows.length - 1]?.itemId ?? null;
    const primaryRows =
        primaryItem === null ? [] : targetRows.filter((row) => row.itemId === primaryItem);

    // 共识：主条目内、观察早于该条目声明的 public_date 的最后一条 forecast。
    let consensusRow: DerivedObservation | null = null;
    for (const row of primaryRows) {
        if (row.forecast === null) continue;
        if (row.publicDate === null) continue;
        if (row.observedAt.getTime() >= row.publicDate.getTime()) continue;
        consensusRow = row;
    }
    if (consensusRow === null) {
        blockers.push('no_consensus_before_public_date');
        // 其他条目上有「公布前共识」而主条目没有 → 这属于跨条目，不得借用。
        const otherItemConsensus = targetRows.some(
            (row) =>
                row.itemId !== primaryItem &&
                row.forecast !== null &&
                row.publicDate !== null &&
                row.observedAt.getTime() < row.publicDate.getTime(),
        );
        if (otherItemConsensus) blockers.push('cross_item_not_paired');
    }

    if (firstActualRow === null) blockers.push('no_first_observed_actual');

    // 后续变化：actual 值变化 / revised 由空转非空，都追加，不覆盖首发观察。
    const actualChanges: PitProjection['actual_changes'] = [];
    let lastActual: number | null = null;
    let lastRevised: number | null = null;
    for (const row of primaryRows) {
        if (row.actual !== null) {
            if (lastActual !== null && row.actual !== lastActual) {
                actualChanges.push({
                    field: 'actual',
                    value: row.actual,
                    previous_value: lastActual,
                    observed_at: row.observedAt.toISOString(),
                    item_id: row.itemId,
                });
            }
            lastActual = row.actual;
        }
        if (row.revised !== null) {
            if (lastRevised === null) {
                actualChanges.push({
                    field: 'revised',
                    value: row.revised,
                    previous_value: null,
                    observed_at: row.observedAt.toISOString(),
                    item_id: row.itemId,
                });
            }
            lastRevised = row.revised;
        }
    }

    // 日历变化只取主条目：跨条目的日历变化不是同一次发布的证据。
    const calendarChanges = primaryRows
        .filter((row) => row.publicDateChanged)
        .map((row) => ({
            item_id: row.itemId,
            from: row.previousPublicDate === null ? null : row.previousPublicDate.toISOString(),
            to: row.publicDate === null ? null : row.publicDate.toISOString(),
            drift_sec: row.publicDateDriftSec,
            observed_at: row.observedAt.toISOString(),
        }));

    const declaredPublicDate =
        [...primaryRows].reverse().find((row) => row.publicDate !== null)?.publicDate ?? null;

    // 本批没有官方首发证据来源：两条永远「未证」，且不允许投影（无成功路径）。
    blockers.push('actual_release_time_unproven', 'first_actual_unverified');

    const postHoc =
        firstActualRow !== null &&
        declaredPublicDate !== null &&
        firstActualRow.observedAt.getTime() > declaredPublicDate.getTime();

    return {
        indicator,
        period,
        cutoff: cutoff.toISOString(),
        supplier: SNAPSHOT_SUPPLIER,
        series_key: targetRows[targetRows.length - 1]?.seriesKey ?? null,
        unit: units.find((unit) => unit !== null) ?? null,
        // 只回目标期间的观测；跨期旧行只用于推导漂移，不进 projection
        visible_rows: targetRows.length,
        item_ids: itemIds,
        observations: targetRows.map((row) => ({
            item_id: row.itemId,
            observed_at: row.observedAt.toISOString(),
            public_date: row.publicDate === null ? null : row.publicDate.toISOString(),
            previous_public_date:
                row.previousPublicDate === null ? null : row.previousPublicDate.toISOString(),
            public_date_changed: row.publicDateChanged,
            public_date_drift_sec: row.publicDateDriftSec,
            forecast: row.forecast,
            actual: row.actual,
            revised: row.revised,
            previous: row.previous,
            unit: row.unit,
            mapping_drift: row.mappingDrift,
            source_ref: row.sourceRef,
        })),
        consensus:
            consensusRow === null
                ? null
                : {
                      value: consensusRow.forecast as number,
                      observed_at: consensusRow.observedAt.toISOString(),
                      item_id: consensusRow.itemId,
                      source_ref: consensusRow.sourceRef,
                      before_declared_public_date: true,
                  },
        first_observed_actual:
            firstActualRow === null
                ? null
                : {
                      value: firstActualRow.actual as number,
                      observed_at: firstActualRow.observedAt.toISOString(),
                      item_id: firstActualRow.itemId,
                      source_ref: firstActualRow.sourceRef,
                  },
        actual_changes: actualChanges,
        calendar: {
            declared_public_date:
                declaredPublicDate === null ? null : declaredPublicDate.toISOString(),
            changes: calendarChanges,
            note: CALENDAR_NOTE,
        },
        release_proof: { ...UNPROVEN_RELEASE_PROOF },
        post_hoc: postHoc,
        projection: { allowed: false, blockers },
    };
}

function numeric(value: unknown): number | null {
    if (value === null || value === undefined) return null;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
}

function timestamp(value: unknown): Date {
    return value instanceof Date ? value : new Date(String(value));
}

export interface SnapshotDbRow {
    is_backfill: boolean;
    id: string | number;
    item_id: string | number;
    series_key: string;
    indicator: string;
    period: string;
    observed_at: Date | string;
    public_date: Date | string | null;
    forecast_value: string | number | null;
    actual_value: string | number | null;
    revised_value: string | number | null;
    previous_value: string | number | null;
    unit: string | null;
    source_ref: string;
}

export function toPitRow(row: SnapshotDbRow): PitRow {
    return {
        id: Number(row.id),
        isBackfill: row.is_backfill,
        itemId: Number(row.item_id),
        seriesKey: row.series_key,
        indicator: row.indicator,
        period: row.period,
        observedAt: timestamp(row.observed_at),
        publicDate: row.public_date === null ? null : timestamp(row.public_date),
        forecast: numeric(row.forecast_value),
        actual: numeric(row.actual_value),
        revised: numeric(row.revised_value),
        previous: numeric(row.previous_value),
        unit: row.unit,
        sourceRef: row.source_ref,
    };
}

/**
 * 从库里按 cutoff 取可见行（只读观测原值，派生列一律在内存里算）。
 *
 * **两段查询**，不能合并成一条 `WHERE indicator=? AND period=?`：
 * 同一条目的统计期一旦变化（2026-11 → 2026-12），先按 period 过滤会把旧期观测
 * 提前丢掉，于是「口径变化」这件事在新期上完全不可见（`mapping_drift` 永远不触发）。
 *
 * 1. 先在 cutoff 内定位「目标 indicator + 目标 period」的 item_id；
 * 2. 再取这些 item_id 在同一 supplier 下、cutoff 内的**全部**可见观测（不限期）；
 * 3. 交给 `projectPit`：先推导完整序列的漂移，再筛目标期间投影。
 *
 * 两条查询都带 `observed_at <= cutoff`，因此不会用 cutoff 之后的观测推导早期截面。
 */
export async function queryExpectationPit(options: {
    indicator: string;
    period: string;
    cutoff: Date;
}): Promise<PitProjection> {
    const cutoffIso = options.cutoff.toISOString();

    const itemsResult = await pool.query<{ item_id: string | number }>(
        `SELECT DISTINCT item_id
           FROM macro_expectation_snapshots
          WHERE supplier = $1
            AND indicator = $2
            AND period = $3
            AND NOT is_backfill
            AND observed_at <= $4
          ORDER BY item_id ASC`,
        [SNAPSHOT_SUPPLIER, options.indicator, options.period, cutoffIso],
    );

    const itemIds = itemsResult.rows
        .map((row) => Number(row.item_id))
        .filter((itemId) => Number.isFinite(itemId));
    if (itemIds.length === 0) {
        return projectPit([], options);
    }

    const rowsResult = await pool.query<SnapshotDbRow>(
        `SELECT id, item_id, series_key, indicator, period, observed_at,
                public_date, forecast_value, actual_value, revised_value, previous_value,
                unit, source_ref, is_backfill
           FROM macro_expectation_snapshots
          WHERE supplier = $1
            AND item_id = ANY($2::bigint[])
            AND NOT is_backfill
            AND observed_at <= $3
          ORDER BY observed_at ASC, id ASC`,
        [SNAPSHOT_SUPPLIER, itemIds, cutoffIso],
    );

    return projectPit(rowsResult.rows.map(toPitRow), options);
}
