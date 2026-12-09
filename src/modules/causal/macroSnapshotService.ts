/**
 * 宏观预期追加式观测台账（V1-M1）——只采 CN_CPI_YOY。
 *
 * 为什么另起一张表：旧表 `macro_expectations` 的 `as_of` 截断到小时且
 * `ON CONFLICT DO UPDATE`，同一小时重跑会把「公布后才看到的 actual」写回早先那格，
 * 回放必然前视。本表只追加，并把四种时间分开：
 *
 *   - `observed_at`：收到 HTTP 响应的实际时刻（判定锚，保留毫秒）
 *   - `recorded_at`：落库时刻（仅审计）
 *   - `public_date`：供应商日历字段，**不是发布时刻**，变化只记日历变更
 *   - 实际公布时刻：只能来自可复核来源（本批未接 → PIT 恒报 unreleased 证明不足）
 *
 * 三条纪律：
 *   1. **只追加**：同 batch 重试幂等（唯一约束），重新抓到的响应是另一条观测（同小时也分别存）。
 *   2. **配对限定**：漂移比较与发布前后配对只在同一 `(supplier, item_id)` 内；
 *      `series_key` 只用于跨期串联，不用于配对。
 *   3. **不追认**：`public_date` 漂移、`revised` 为空都不构成首发证明；
 *      `observed_at` 永远不写进 `published_at`。
 */

import { randomUUID } from 'node:crypto';

import pool from '../../core/db';
import {
    fetchCalendar,
    matchIndicatorRule,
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

    const monthMatch = String(item.title ?? '').match(/(\d{1,2})月/);
    if (!monthMatch) return null;
    const month = Number(monthMatch[1]);
    if (!Number.isInteger(month) || month < 1 || month > 12) return null;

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

function toNumber(value: unknown): number | null {
    if (value === null || value === undefined || value === '') return null;
    const parsed = Number(String(value).replace(/,/g, ''));
    return Number.isFinite(parsed) ? parsed : null;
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

export interface SkippedItem {
    itemId: number | null;
    title: string;
    reason: 'not_target_indicator' | 'missing_item_id' | 'missing_series_key' | 'deleted' | 'missing_period';
}

export interface BuildSnapshotResult {
    rows: SnapshotRow[];
    skipped: SkippedItem[];
}

/**
 * 原始条目 → 待落库行（纯函数，不查库）。
 *
 * 只留白名单指标、未删除、且 `id` 与 `wscn_ticker` 齐备的条目：
 * 缺 `id` 无法做单次发布配对，缺 `series_key` 无法跨期串联 —— 宁可缺，不造错键。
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
            observationDate: toIsoDay(item.observation_date),
            publicDate,
            importance: toNumber(item.importance),
            calendarType: (String(item.calendar_type ?? '').trim() || null) as string | null,
            sourceRef: `wscn:macrodatas:${itemId}`,
            raw: JSON.stringify(item),
        });
    }

    return { rows, skipped };
}

export interface PreviousObservation {
    indicator: string;
    period: string;
    unit: string | null;
    publicDate: Date | null;
}

export interface DriftColumns {
    previousPublicDate: Date | null;
    publicDateDriftSec: number | null;
    publicDateChanged: boolean;
    mappingDrift: boolean;
    mappingDriftDetail: string | null;
}

/**
 * 与「同一 (supplier, item_id) 的上一条观察」比。
 *
 * 不跨 item_id 比：供应商重建条目会产生新 id，跨 id 比会把两条不同事实缝在一起。
 * `public_date` 变化只记日历变更（`publicDateChanged`），**不构成发布时刻证明**。
 */
export function computeDrift(row: SnapshotRow, previous: PreviousObservation | null): DriftColumns {
    if (!previous) {
        return {
            previousPublicDate: null,
            publicDateDriftSec: null,
            publicDateChanged: false,
            mappingDrift: false,
            mappingDriftDetail: null,
        };
    }

    const previousPublicDate = previous.publicDate;
    const publicDateChanged =
        row.publicDate !== null &&
        previousPublicDate !== null &&
        row.publicDate.getTime() !== previousPublicDate.getTime();
    const publicDateDriftSec = publicDateChanged
        ? Math.round((row.publicDate!.getTime() - previousPublicDate!.getTime()) / 1000)
        : null;

    const diffs: string[] = [];
    if (previous.indicator !== row.indicator) {
        diffs.push(`indicator ${previous.indicator} → ${row.indicator}`);
    }
    if (previous.period !== row.period) {
        diffs.push(`period ${previous.period} → ${row.period}`);
    }
    if (normalizeUnit(previous.unit) !== row.unit) {
        diffs.push(`unit ${String(previous.unit)} → ${String(row.unit)}`);
    }

    return {
        previousPublicDate,
        publicDateDriftSec,
        publicDateChanged,
        mappingDrift: diffs.length > 0,
        mappingDriftDetail: diffs.length > 0 ? diffs.join('; ') : null,
    };
}

/** 同 (supplier, item_id) 的上一条观察（用于算漂移列）。 */
async function loadPreviousObservation(
    supplier: string,
    itemId: number,
): Promise<PreviousObservation | null> {
    const result = await pool.query<{
        indicator: string;
        period: string;
        unit: string | null;
        public_date: Date | string | null;
    }>(
        `SELECT indicator, period, unit, public_date
           FROM macro_expectation_snapshots
          WHERE supplier = $1 AND item_id = $2
          ORDER BY observed_at DESC, id DESC
          LIMIT 1`,
        [supplier, itemId],
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
        indicator: row.indicator,
        period: row.period,
        unit: row.unit,
        publicDate: row.public_date === null ? null : new Date(row.public_date),
    };
}

/**
 * 追加写入。同 `(batch_id, supplier, item_id)` 冲突 → DO NOTHING（同一份响应重试保存幂等）。
 *
 * 不 UPDATE、不 DELETE：任何字段的原值都永久保留。
 */
export async function saveSnapshots(rows: SnapshotRow[]): Promise<number> {
    if (rows.length === 0) return 0;
    let written = 0;
    for (const row of rows) {
        const previous = await loadPreviousObservation(row.supplier, row.itemId);
        const drift = computeDrift(row, previous);
        const result = await pool.query(
            `INSERT INTO macro_expectation_snapshots
                 (batch_id, supplier, series_key, item_id, observed_at,
                  indicator, period, country, title_raw, unit,
                  previous_value, forecast_value, actual_value, revised_value,
                  observation_date, public_date,
                  previous_public_date, public_date_drift_sec, public_date_changed,
                  mapping_drift, mapping_drift_detail,
                  importance, calendar_type, source_ref, raw)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,
                     $17,$18,$19,$20,$21,$22,$23,$24,$25::jsonb)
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
                drift.previousPublicDate === null ? null : drift.previousPublicDate.toISOString(),
                drift.publicDateDriftSec,
                drift.publicDateChanged,
                drift.mappingDrift,
                drift.mappingDriftDetail,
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
    const written = await saveSnapshotsWithRetry(rows);
    return {
        batchId,
        observedAt: observedAt.toISOString(),
        candidateRows: rows.length,
        written,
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

/**
 * 可复核来源给的首发证据。**只能来自经过核对的来源**（本批未接，恒 null）：
 * 同时给出实际公布时刻与对应首发值，才允许构造 ActualOutcome。
 */
export interface VerifiedRelease {
    source: string;
    actualReleaseTime: Date;
    firstPublishedValue: number;
}

export interface PitRow {
    itemId: number;
    seriesKey: string;
    indicator: string;
    period: string;
    observedAt: Date;
    publicDate: Date | null;
    previousPublicDate: Date | null;
    publicDateChanged: boolean;
    publicDateDriftSec: number | null;
    forecast: number | null;
    actual: number | null;
    revised: number | null;
    previous: number | null;
    unit: string | null;
    mappingDrift: boolean;
    sourceRef: string;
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
    release_proof: {
        actual_release_time: string | null;
        first_published_value: number | null;
        proof_source: string | null;
        actual_release_time_proven: boolean;
        first_value_proven: boolean;
    };
    post_hoc: boolean;
    projection: {
        allowed: boolean;
        blockers: PitBlocker[];
    };
}

const CALENDAR_NOTE =
    'public_date 是供应商日历字段，变化只记日历变更，不构成实际公布时刻的证明';

function sortRows(rows: PitRow[]): PitRow[] {
    return [...rows].sort((left, right) => {
        const delta = left.observedAt.getTime() - right.observedAt.getTime();
        if (delta !== 0) return delta;
        return left.itemId - right.itemId;
    });
}

/**
 * 台账行 → PIT 读数（纯函数，不查库）。
 *
 * 判定顺序写死：
 * 1. 先按 cutoff 过滤（`observed_at > cutoff` 的行对本次判定不存在）；
 * 2. 选主条目：最早出现 actual 的 item_id；无 actual 时取最新观察的 item_id；
 * 3. 共识只在主条目内取「观察时刻早于该条目 public_date」的最后一条 forecast；
 * 4. 首发实际值 = 主条目最早 actual 非空的观察，后续变化追加进 `actual_changes`；
 * 5. `allowed` 需要「可复核来源同时证明公布时刻与首发值」，缺一即 false 且 blockers 非空。
 */
export function projectPit(
    rows: PitRow[],
    options: {
        indicator: string;
        period: string;
        cutoff: Date;
        verifiedRelease?: VerifiedRelease | null;
    },
): PitProjection {
    const { indicator, period, cutoff } = options;
    const visible = sortRows(rows).filter((row) => row.observedAt.getTime() <= cutoff.getTime());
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
    const primaryRows = primaryItem === null ? [] : visible.filter((row) => row.itemId === primaryItem);

    // 共识：主条目内、观察早于该条目声明的 public_date 的最后一条 forecast。
    let consensusRow: PitRow | null = null;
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

    const verified = options.verifiedRelease ?? null;
    const releaseProof = {
        actual_release_time:
            verified === null ? null : verified.actualReleaseTime.toISOString(),
        first_published_value: verified === null ? null : verified.firstPublishedValue,
        proof_source: verified === null ? null : verified.source,
        actual_release_time_proven: verified !== null,
        first_value_proven: verified !== null && Number.isFinite(verified.firstPublishedValue),
    };

    if (!releaseProof.actual_release_time_proven) blockers.push('actual_release_time_unproven');
    if (!releaseProof.first_value_proven) blockers.push('first_actual_unverified');

    const allowed =
        blockers.length === 0 &&
        consensusRow !== null &&
        firstActualRow !== null &&
        releaseProof.actual_release_time_proven &&
        releaseProof.first_value_proven;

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
        release_proof: releaseProof,
        post_hoc: postHoc,
        projection: { allowed, blockers },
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

/** 从库里按 cutoff 取行并投影。**只返回 cutoff 前已收到的观测。** */
export async function queryExpectationPit(options: {
    indicator: string;
    period: string;
    cutoff: Date;
    verifiedRelease?: VerifiedRelease | null;
}): Promise<PitProjection> {
    const result = await pool.query<{
        item_id: string | number;
        series_key: string;
        indicator: string;
        period: string;
        observed_at: Date | string;
        public_date: Date | string | null;
        previous_public_date: Date | string | null;
        public_date_changed: boolean;
        public_date_drift_sec: number | string | null;
        forecast_value: string | number | null;
        actual_value: string | number | null;
        revised_value: string | number | null;
        previous_value: string | number | null;
        unit: string | null;
        mapping_drift: boolean;
        source_ref: string;
    }>(
        `SELECT item_id, series_key, indicator, period, observed_at,
                public_date, previous_public_date, public_date_changed, public_date_drift_sec,
                forecast_value, actual_value, revised_value, previous_value,
                unit, mapping_drift, source_ref
           FROM macro_expectation_snapshots
          WHERE indicator = $1
            AND period = $2
            AND observed_at <= $3
          ORDER BY observed_at ASC, item_id ASC, id ASC`,
        [options.indicator, options.period, options.cutoff.toISOString()],
    );

    const rows: PitRow[] = result.rows.map((row) => ({
        itemId: Number(row.item_id),
        seriesKey: row.series_key,
        indicator: row.indicator,
        period: row.period,
        observedAt: timestamp(row.observed_at),
        publicDate: row.public_date === null ? null : timestamp(row.public_date),
        previousPublicDate:
            row.previous_public_date === null ? null : timestamp(row.previous_public_date),
        publicDateChanged: Boolean(row.public_date_changed),
        publicDateDriftSec: numeric(row.public_date_drift_sec),
        forecast: numeric(row.forecast_value),
        actual: numeric(row.actual_value),
        revised: numeric(row.revised_value),
        previous: numeric(row.previous_value),
        unit: row.unit,
        mappingDrift: Boolean(row.mapping_drift),
        sourceRef: row.source_ref,
    }));

    return projectPit(rows, options);
}
