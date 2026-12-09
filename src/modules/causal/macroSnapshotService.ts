/**
 * 宏观预期追加式观测台账（V1-M1）——只采 CN_CPI_YOY。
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
    matchIndicatorRule,
    toNumber,
    type RawCalendarItem,
} from './macroExpectationService';

/** 本批只采这一个指标；其他指标一律不进新表。 */
export const SNAPSHOT_INDICATORS = new Set(['CN_CPI_YOY']);

export const SNAPSHOT_SUPPLIER = 'wscn';
const WATCH_COUNTRY = '中国';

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
 * 优先 `observation_date`（统计期首日，供应商给的权威值）；缺失时用「标题月份 +
 * public_date 年份」推导，并做跨年修正：1 月抓「12月CPI」时标题月 12 > 公布月 1
 * → 归到上一年，否则会和本年 12 月串成同一期。
 */
export function resolvePeriod(item: RawCalendarItem, observedAt: Date): string | null {
    const observationDate = String(item.observation_date ?? '').trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(observationDate)) {
        return observationDate.slice(0, 7);
    }

    const month = titleMonth(String(item.title ?? ''));
    if (month === null) return null;

    const publicDate =
        typeof item.public_date === 'number' && Number.isFinite(item.public_date)
            ? new Date(item.public_date * 1000)
            : observedAt;
    // 用上海时区的年月：public_date 是 +08:00 语义的整点。
    const shanghai = new Date(publicDate.getTime() + 8 * 3600_000);
    let year = shanghai.getUTCFullYear();
    const publicMonth = shanghai.getUTCMonth() + 1;
    if (month > publicMonth) year -= 1;
    return `${year}-${String(month).padStart(2, '0')}`;
}

function toIsoDay(value: unknown): string | null {
    const text = String(value ?? '').trim();
    return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : null;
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
}

export type SkipReason =
    | 'not_target_indicator'
    | 'missing_item_id'
    | 'missing_series_key'
    | 'deleted'
    | 'missing_period'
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
 * 原始条目 → 待落库行（纯函数，不查库）。
 *
 * 只留白名单指标、未删除、`id` 与 `wscn_ticker` 齐备、且 `observation_date`
 * 与标题统计月不冲突的条目：缺 `id` 无法做单次发布配对，缺 `series_key` 无法跨期串联，
 * 统计期自相矛盾说明上游条目本身有问题 —— 宁可缺，不造错键。
 */
export function buildSnapshotRows(
    items: RawCalendarItem[],
    observedAt: Date,
    batchId: string,
): BuildSnapshotResult {
    const rows: SnapshotRow[] = [];
    const skipped: SkippedItem[] = [];

    for (const item of items) {
        const country = String(item.country ?? '');
        if (country !== WATCH_COUNTRY) continue;

        const title = String(item.title ?? '').trim();
        if (!title) continue;
        const matched = matchIndicatorRule(title, country);
        if (!matched || !SNAPSHOT_INDICATORS.has(matched.indicator)) {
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

        const seriesKey = String(item.wscn_ticker ?? '').trim();
        if (!seriesKey) {
            skipped.push({ itemId, title, reason: 'missing_series_key' });
            continue;
        }

        const observationDate = toIsoDay(item.observation_date);
        // 交叉校验：observation_date 的月份必须与标题统计月一致。
        // 上游改写标题或挂错期时两者会打架；此时不能替它挑一个，只能跳过并留痕。
        if (observationDate !== null) {
            const observedMonth = Number(observationDate.slice(5, 7));
            const statedMonth = titleMonth(title);
            if (statedMonth !== null && statedMonth !== observedMonth) {
                skipped.push({ itemId, title, reason: 'observation_date_title_conflict' });
                continue;
            }
        }

        const period = resolvePeriod(item, observedAt);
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
            indicator: matched.indicator,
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
        const result = await pool.query(
            `INSERT INTO macro_expectation_snapshots
                 (batch_id, supplier, series_key, item_id, observed_at,
                  indicator, period, country, title_raw, unit,
                  previous_value, forecast_value, actual_value, revised_value,
                  observation_date, public_date,
                  importance, calendar_type, source_ref, raw)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,
                     $17,$18,$19,$20::jsonb)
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
 * 抓一次窗口 → 落库。
 *
 * `observedAt` 在 HTTP 响应返回之后立即取，是「我方收到响应的时刻」，
 * 不截断到小时、不四舍五入。
 */
export async function captureSnapshots(options: {
    start: string;
    end: string;
    now?: Date;
}): Promise<CaptureResult> {
    const items = await fetchCalendar(options.start, options.end);
    const observedAt = options.now ?? new Date();
    const batchId = randomUUID();
    const { rows, skipped } = buildSnapshotRows(items, observedAt, batchId);
    // 归一化白名单外的条目是常态（一张日历里有几十个指标），只把「本该入库却被跳过」的
    // 原因打进日志：统计期冲突、缺 id/序列等都需要人看见。
    const notable = skipped.filter((item) => item.reason !== 'not_target_indicator');
    if (notable.length > 0) {
        console.warn('[MacroSnapshot] 跳过条目:', JSON.stringify(notable));
    }
    const written = await saveSnapshotsWithRetry(rows);
    return {
        batchId,
        observedAt: observedAt.toISOString(),
        written,
        candidateRows: rows.length,
        skipped,
        items,
    };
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
    | 'period_mismatch'
    | 'mapping_drift'
    | 'cross_item_not_paired';

export interface PitRow {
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
 * 判定顺序写死：
 * 1. 先按 cutoff 过滤（`observed_at > cutoff` 的行对本次判定不存在）；
 * 2. 再在**可见集内**按观测顺序推导漂移（`deriveObservationChain`）；
 * 3. 选主条目：最早出现 actual 的 item_id；无 actual 时取最新观察的 item_id；
 * 4. 共识只在主条目内取「观察时刻早于该条目 public_date」的最后一条 forecast；
 * 5. 首发实际值 = 主条目最早 actual 非空的观察，后续变化追加进 `actual_changes`；
 * 6. `allowed` **恒为 false**：没有可复核的官方首发证据来源，成功路径不实现。
 */
export function projectPit(
    rows: PitRow[],
    options: { indicator: string; period: string; cutoff: Date },
): PitProjection {
    const { indicator, period, cutoff } = options;
    const visible = deriveObservationChain(
        rows.filter((row) => row.observedAt.getTime() <= cutoff.getTime()),
    );
    const blockers: PitBlocker[] = [];

    const itemIds = [...new Set(visible.map((row) => row.itemId))];
    const units = [...new Set(visible.map((row) => row.unit))];

    if (visible.length === 0) {
        blockers.push('no_visible_rows');
    }
    if (visible.some((row) => row.unit === null)) blockers.push('unit_missing');
    if (units.filter((unit) => unit !== null).length > 1) blockers.push('unit_mismatch');
    if (visible.some((row) => row.period !== period || row.indicator !== indicator)) {
        blockers.push('period_mismatch');
    }
    if (visible.some((row) => row.mappingDrift)) blockers.push('mapping_drift');

    const firstActualRow = visible.find((row) => row.actual !== null) ?? null;
    const primaryItem = firstActualRow?.itemId ?? visible[visible.length - 1]?.itemId ?? null;
    const primaryRows =
        primaryItem === null ? [] : visible.filter((row) => row.itemId === primaryItem);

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
        const otherItemConsensus = visible.some(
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

    const calendarChanges = visible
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
        series_key: visible[visible.length - 1]?.seriesKey ?? null,
        unit: units.find((unit) => unit !== null) ?? null,
        visible_rows: visible.length,
        item_ids: itemIds,
        observations: visible.map((row) => ({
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

/** 从库里按 cutoff 取可见行（只读观测原值，派生列一律在内存里算）。 */
export async function queryExpectationPit(options: {
    indicator: string;
    period: string;
    cutoff: Date;
}): Promise<PitProjection> {
    const result = await pool.query<{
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
    }>(
        `SELECT id, item_id, series_key, indicator, period, observed_at,
                public_date, forecast_value, actual_value, revised_value, previous_value,
                unit, source_ref
           FROM macro_expectation_snapshots
          WHERE indicator = $1
            AND period = $2
            AND observed_at <= $3
          ORDER BY observed_at ASC, id ASC`,
        [options.indicator, options.period, options.cutoff.toISOString()],
    );

    const rows: PitRow[] = result.rows.map((row) => ({
        id: Number(row.id),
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
    }));

    return projectPit(rows, options);
}
