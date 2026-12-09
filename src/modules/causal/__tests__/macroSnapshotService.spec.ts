/**
 * V1-M1 宏观预期追加式台账 —— 行构造、读时漂移推导、PIT 投影、请求参数校验。
 * 运行：node --import tsx --test src/modules/causal/__tests__/macroSnapshotService.spec.ts
 *
 * 单测边界：`saveSnapshots` / `queryExpectationPit` 用**内存假表**模拟唯一约束与
 * `WHERE observed_at <= $3 ORDER BY observed_at, id` 的查询语义（不连 PG）。
 * 验的是本模块的代码路径与 SQL 契约；PG 自身的 `ON CONFLICT DO NOTHING` 由真库承担。
 */

import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';

import pool from '../../../core/db';
import {
    buildSnapshotRows,
    deriveObservationChain,
    isValidCalendarDate,
    isValidPeriod,
    normalizeUnit,
    parseIsoInstant,
    projectPit,
    queryExpectationPit,
    resolvePeriod,
    saveSnapshots,
    toNotableSkips,
    type PitRow,
    type SnapshotRow,
} from '../macroSnapshotService';
import { toNumber, type RawCalendarItem } from '../macroExpectationService';

/** 2026-12-09 09:30 +08:00 —— 11月CPI 供应商日历时刻 */
const PUBLIC_DATE_TS = 1796779800;
/** 2026-12-09 10:30 +08:00 —— 上游把日历校准晚了 1 小时 */
const PUBLIC_DATE_LATER_TS = PUBLIC_DATE_TS + 3600;
/** 12月CPI 的日历时刻：2027-01-09 09:30 +08:00 */
const JAN_PUBLIC_DATE_TS = Math.floor(Date.UTC(2027, 0, 9, 1, 30) / 1000);

function shanghai(iso: string): Date {
    return new Date(iso);
}

/** 2026-12-09 采集到的真实上游条目（post_hoc 样本，字段逐字节来自上游）。 */
const REAL_CPI_ITEM: RawCalendarItem = {
    id: 1599940,
    public_date: PUBLIC_DATE_TS,
    observation_date: '2026-11-01',
    wscn_ticker: 'CN111275',
    country: '中国',
    title: '11月CPI同比',
    unit: '%',
    importance: 4,
    actual: '0.6',
    forecast: '0.6',
    previous: '0.7',
    revised: '',
    period: '月',
    calendar_type: 'FD',
    deleted_at: 0,
};

// ---- 请求参数校验 ----

describe('parseIsoInstant', () => {
    it('接受 Z 与明确偏移', () => {
        assert.equal(
            parseIsoInstant('2026-12-09T21:02:00Z')?.toISOString(),
            '2026-12-09T21:02:00.000Z',
        );
        assert.equal(
            parseIsoInstant('2026-12-09T21:02:00+08:00')?.toISOString(),
            '2026-12-09T13:02:00.000Z',
        );
        assert.equal(
            parseIsoInstant('2026-12-09T21:02Z')?.toISOString(),
            '2026-12-09T21:02:00.000Z',
        );
    });

    it('拒收无时区 / 纯日期 / 不存在的日历日 / 越界时分', () => {
        for (const bad of [
            '2026-12-09T21:02:00', // 无时区
            '2026-12-09', // 纯日期
            '2026-02-30T00:00:00Z', // 不存在的日历日
            '2026-13-01T00:00:00Z', // 13 月
            '2026-12-09T24:00:00Z', // 24 点
            '2026-12-09T21:60:00Z', // 60 分
            'not-a-time',
            '',
        ]) {
            assert.equal(parseIsoInstant(bad), null, `应拒收 ${bad}`);
        }
    });

    it('闰年 2 月 29 日接受，平年拒绝', () => {
        assert.ok(parseIsoInstant('2028-02-29T00:00:00Z'));
        assert.equal(parseIsoInstant('2026-02-29T00:00:00Z'), null);
    });
});

describe('isValidPeriod', () => {
    it('只接受合法 YYYY-MM', () => {
        assert.equal(isValidPeriod('2026-11'), true);
        assert.equal(isValidPeriod('2026-13'), false);
        assert.equal(isValidPeriod('2026-00'), false);
        assert.equal(isValidPeriod('2026-1'), false);
        assert.equal(isValidPeriod('2026-11-01'), false);
    });
});

// ---- 数值解析：缺失 vs 零 ----

describe('toNumber', () => {
    it('空串 / 纯空白 / 纯逗号按缺失处理', () => {
        for (const value of ['', '   ', ',', ' , ', null, undefined]) {
            assert.equal(toNumber(value), null, `应视为缺失：${JSON.stringify(value)}`);
        }
    });

    it('合法的 0 与 "0" 保留为 0', () => {
        assert.equal(toNumber(0), 0);
        assert.equal(toNumber('0'), 0);
        assert.equal(toNumber('0.0'), 0);
        assert.equal(toNumber(' 0 '), 0);
    });

    it('千分位与负数照常解析', () => {
        assert.equal(toNumber('1,234.5'), 1234.5);
        assert.equal(toNumber('-0.7'), -0.7);
    });
});

describe('isValidCalendarDate', () => {
    it('只接受真实存在的日期', () => {
        assert.equal(isValidCalendarDate('2026-12-01'), true);
        assert.equal(isValidCalendarDate('2028-02-29'), true); // 闰年
        assert.equal(isValidCalendarDate('2026-11-31'), false); // 11 月没有 31 日
        assert.equal(isValidCalendarDate('2027-02-29'), false); // 平年
        assert.equal(isValidCalendarDate('2026-02-30'), false);
        assert.equal(isValidCalendarDate('2026-13-01'), false);
        assert.equal(isValidCalendarDate('2026-00-10'), false);
        assert.equal(isValidCalendarDate('2026-12-00'), false);
        assert.equal(isValidCalendarDate('2026-1-1'), false);
        assert.equal(isValidCalendarDate(''), false);
    });
});

describe('resolvePeriod', () => {
    it('优先用 observation_date（统计期首日）', () => {
        assert.equal(resolvePeriod(REAL_CPI_ITEM), '2026-11');
    });

    it('反例：1 月抓上一年 12 月 CPI，标题月份大于公布月份 → 回退一年', () => {
        const item: RawCalendarItem = {
            ...REAL_CPI_ITEM,
            observation_date: undefined,
            title: '12月CPI同比',
            public_date: JAN_PUBLIC_DATE_TS,
        };
        assert.equal(resolvePeriod(item), '2026-12');
    });

    it('有 observation_date 时同样得到 2026-12（两条路径一致）', () => {
        const item: RawCalendarItem = {
            ...REAL_CPI_ITEM,
            observation_date: '2026-12-01',
            title: '12月CPI同比',
            public_date: JAN_PUBLIC_DATE_TS,
        };
        assert.equal(resolvePeriod(item), '2026-12');
    });

    it('标题无月份且无 observation_date → null', () => {
        const item: RawCalendarItem = {
            ...REAL_CPI_ITEM,
            observation_date: undefined,
            title: 'CPI同比',
        };
        assert.equal(resolvePeriod(item), null);
    });

    it('缺 observation_date 且缺 public_date → 无法确认统计期，返回 null（不拿抓取时刻顶）', () => {
        const item: RawCalendarItem = {
            ...REAL_CPI_ITEM,
            observation_date: undefined,
            public_date: undefined,
            title: '11月CPI同比',
        };
        assert.equal(resolvePeriod(item), null);
    });
});

describe('buildSnapshotRows', () => {
    const OBSERVED = shanghai('2026-12-09T20:47:00.123+08:00');

    it('保留 id/public_date/observation_date/revised/raw，observed_at 保毫秒', () => {
        const { rows, skipped } = buildSnapshotRows([REAL_CPI_ITEM], OBSERVED, 'batch-1');
        assert.equal(skipped.length, 0);
        assert.equal(rows.length, 1);
        const row = rows[0];
        assert.equal(row.itemId, 1599940);
        assert.equal(row.seriesKey, 'CN111275');
        assert.equal(row.indicator, 'CN_CPI_YOY');
        assert.equal(row.period, '2026-11');
        assert.equal(row.unit, '%');
        assert.equal(row.forecast, 0.6);
        assert.equal(row.actual, 0.6);
        assert.equal(row.observationDate, '2026-11-01');
        assert.equal(row.publicDate?.toISOString(), '2026-12-09T01:30:00.000Z');
        assert.equal(row.observedAt.getTime(), OBSERVED.getTime());
        assert.equal(row.sourceRef, 'wscn:macrodatas:1599940');
        const raw = JSON.parse(row.raw) as Record<string, unknown>;
        assert.equal(raw.wscn_ticker, 'CN111275');
        assert.equal(raw.calendar_type, 'FD');
        assert.equal(raw.deleted_at, 0);
    });

    it('空单位 / 空 revised / 纯空白数值落 null，不变成 0', () => {
        const { rows } = buildSnapshotRows(
            [{ ...REAL_CPI_ITEM, unit: '', revised: '', forecast: '   ' }],
            OBSERVED,
            'batch-1',
        );
        assert.equal(rows[0].unit, null);
        assert.equal(rows[0].revised, null);
        assert.equal(rows[0].forecast, null);
        assert.equal(normalizeUnit('  '), null);
    });

    it('actual 为 "0" 时保留 0（不当作缺失）', () => {
        const { rows } = buildSnapshotRows([{ ...REAL_CPI_ITEM, actual: '0' }], OBSERVED, 'b');
        assert.equal(rows[0].actual, 0);
    });

    it('observation_date 与标题统计月冲突 → 跳过并记录原因', () => {
        const { rows, skipped } = buildSnapshotRows(
            [{ ...REAL_CPI_ITEM, title: '12月CPI同比', observation_date: '2026-11-01' }],
            OBSERVED,
            'b',
        );
        assert.equal(rows.length, 0);
        assert.equal(skipped[0].reason, 'observation_date_title_conflict');
    });

    it('observation_date 缺失时不因缺少交叉校验而跳过', () => {
        const { rows } = buildSnapshotRows(
            [{ ...REAL_CPI_ITEM, observation_date: undefined }],
            OBSERVED,
            'b',
        );
        assert.equal(rows.length, 1);
        assert.equal(rows[0].period, '2026-11');
    });

    it('只留 CN_CPI_YOY：PPI/PMI 等记 not_target_indicator', () => {
        const { rows, skipped } = buildSnapshotRows(
            [
                REAL_CPI_ITEM,
                { ...REAL_CPI_ITEM, id: 1599999, title: '11月PPI同比' },
                { ...REAL_CPI_ITEM, id: 1599998, title: '10月社会融资规模增量(亿人民币)' },
            ],
            OBSERVED,
            'batch-1',
        );
        assert.equal(rows.length, 1);
        assert.deepEqual(
            skipped.map((item) => item.reason),
            ['not_target_indicator', 'not_target_indicator'],
        );
    });

    it('deleted_at 非 0 / 缺 id / 缺 wscn_ticker 的条目跳过', () => {
        const deleted = buildSnapshotRows(
            [{ ...REAL_CPI_ITEM, deleted_at: PUBLIC_DATE_TS }],
            OBSERVED,
            'b',
        );
        assert.equal(deleted.skipped[0].reason, 'deleted');

        const noId = buildSnapshotRows([{ ...REAL_CPI_ITEM, id: undefined }], OBSERVED, 'b');
        assert.equal(noId.skipped[0].reason, 'missing_item_id');

        const noSeries = buildSnapshotRows(
            [{ ...REAL_CPI_ITEM, wscn_ticker: '' }],
            OBSERVED,
            'b',
        );
        assert.equal(noSeries.skipped[0].reason, 'missing_series_key');
    });

    it('非中国条目直接忽略（不进 skipped 噪音）', () => {
        const { rows, skipped } = buildSnapshotRows(
            [{ ...REAL_CPI_ITEM, country: '美国' }],
            OBSERVED,
            'b',
        );
        assert.equal(rows.length, 0);
        assert.equal(skipped.length, 0);
    });

    it('不存在的 observation_date 跳过并记 invalid_observation_date（不写 PG DATE）', () => {
        for (const bad of ['2026-11-31', '2027-02-29', '2026-02-30', '2026-13-01']) {
            const { rows, skipped } = buildSnapshotRows(
                [{ ...REAL_CPI_ITEM, observation_date: bad }],
                OBSERVED,
                'b',
            );
            assert.equal(rows.length, 0, `${bad} 不应入库`);
            assert.equal(skipped[0].reason, 'invalid_observation_date', `${bad} 原因应为非法日期`);
        }
    });

    it('闰年 2 月 29 日保留（2028-02-29 是真实日期）', () => {
        const { rows, skipped } = buildSnapshotRows(
            [{ ...REAL_CPI_ITEM, observation_date: '2028-02-29', title: '2月CPI同比' }],
            OBSERVED,
            'b',
        );
        assert.equal(skipped.length, 0);
        assert.equal(rows.length, 1);
        assert.equal(rows[0].period, '2028-02');
    });

    it('非法 observation_date 出现在提示日志名单里（toNotableSkips）', () => {
        const { skipped } = buildSnapshotRows(
            [
                { ...REAL_CPI_ITEM, observation_date: '2026-11-31' },
                { ...REAL_CPI_ITEM, id: 1599999, title: '11月PPI同比' },
            ],
            OBSERVED,
            'b',
        );
        const notable = toNotableSkips(skipped);
        assert.deepEqual(
            notable.map((item) => item.reason),
            ['invalid_observation_date'],
        );
    });
});

// ---- 读时漂移推导 ----

function mkPitRow(overrides: Partial<PitRow> = {}): PitRow {
    return {
        id: 1,
        itemId: 1599940,
        seriesKey: 'CN111275',
        indicator: 'CN_CPI_YOY',
        period: '2026-11',
        observedAt: shanghai('2026-12-09T20:47:00+08:00'),
        publicDate: shanghai('2026-12-09T09:30:00+08:00'),
        forecast: 0.6,
        actual: 0.6,
        revised: null,
        previous: 0.7,
        unit: '%',
        sourceRef: 'wscn:macrodatas:1599940',
        ...overrides,
    };
}

describe('deriveObservationChain', () => {
    it('按 observed_at 升序、同刻按 id 升序推导 previous_public_date', () => {
        const later = mkPitRow({
            id: 2,
            observedAt: shanghai('2026-12-09T20:47:00+08:00'),
            publicDate: shanghai('2026-12-09T10:30:00+08:00'),
        });
        const earlier = mkPitRow({
            id: 1,
            observedAt: shanghai('2026-12-09T09:35:00+08:00'),
            publicDate: shanghai('2026-12-09T09:30:00+08:00'),
        });
        // 故意把「较晚」的放在数组前面：验证排序生效，而非入参顺序
        const chain = deriveObservationChain([later, earlier]);
        assert.deepEqual(
            chain.map((row) => row.observedAt.toISOString()),
            ['2026-12-09T01:35:00.000Z', '2026-12-09T12:47:00.000Z'],
        );
        assert.equal(chain[0].previousPublicDate, null);
        assert.equal(chain[0].publicDateChanged, false);
        assert.equal(chain[1].previousPublicDate?.toISOString(), '2026-12-09T01:30:00.000Z');
        assert.equal(chain[1].publicDateChanged, true);
        assert.equal(chain[1].publicDateDriftSec, 3600);
    });

    it('observed_at 相同的两行按 id 稳定排序', () => {
        const sameA = mkPitRow({ id: 7, observedAt: shanghai('2026-12-09T20:47:00+08:00') });
        const sameB = mkPitRow({
            id: 9,
            observedAt: shanghai('2026-12-09T20:47:00+08:00'),
            publicDate: shanghai('2026-12-09T10:30:00+08:00'),
        });
        const chain = deriveObservationChain([sameB, sameA]);
        assert.deepEqual(
            chain.map((row) => row.id),
            [7, 9],
        );
        assert.equal(chain[1].publicDateChanged, true);
    });

    it('不跨 item 比较：另一条目的日历值不影响本条', () => {
        const other = mkPitRow({
            id: 1,
            itemId: 1001,
            observedAt: shanghai('2026-12-09T09:00:00+08:00'),
            publicDate: shanghai('2026-12-09T08:00:00+08:00'),
        });
        const mine = mkPitRow({ id: 2, itemId: 1002 });
        const chain = deriveObservationChain([other, mine]);
        assert.equal(chain[1].previousPublicDate, null);
        assert.equal(chain[1].publicDateChanged, false);
    });

    it('同 item 指标口径变化 → mapping_drift 并写明差异', () => {
        const first = mkPitRow({ id: 1, unit: '%', period: '2026-11' });
        const second = mkPitRow({
            id: 2,
            observedAt: shanghai('2026-12-09T21:00:00+08:00'),
            unit: '亿元',
            period: '2026-12',
        });
        const chain = deriveObservationChain([first, second]);
        assert.equal(chain[0].mappingDrift, false);
        assert.equal(chain[1].mappingDrift, true);
        assert.match(chain[1].mappingDriftDetail ?? '', /period 2026-11 → 2026-12/);
        assert.match(chain[1].mappingDriftDetail ?? '', /unit % → 亿元/);
    });
});

// ---- PIT 投影 ----

const PIT = { indicator: 'CN_CPI_YOY', period: '2026-11' };

describe('projectPit — 台账读数', () => {
    it('cutoff 前无行 → no_visible_rows 且不允许投影', () => {
        const result = projectPit([mkPitRow()], {
            ...PIT,
            cutoff: shanghai('2026-12-09T08:00:00+08:00'),
        });
        assert.equal(result.visible_rows, 0);
        assert.equal(result.projection.allowed, false);
        assert.ok(result.projection.blockers.includes('no_visible_rows'));
    });

    it('cutoff 之后才收到的观测对判定不存在（禁止事后追认）', () => {
        const beforeRelease = projectPit([mkPitRow()], {
            ...PIT,
            cutoff: shanghai('2026-12-09T09:00:00+08:00'),
        });
        assert.equal(beforeRelease.visible_rows, 0);
        assert.equal(beforeRelease.first_observed_actual, null);
        assert.deepEqual(beforeRelease.calendar.changes, []);
    });

    it('真实 11月CPI（20:47 才看到 09:30 的发布）→ post_hoc 且 Q3 不可能成立', () => {
        const result = projectPit([mkPitRow()], {
            ...PIT,
            cutoff: shanghai('2026-12-09T21:02:00+08:00'),
        });
        assert.equal(result.visible_rows, 1);
        assert.equal(result.post_hoc, true);
        assert.deepEqual(result.first_observed_actual, {
            value: 0.6,
            observed_at: '2026-12-09T12:47:00.000Z',
            item_id: 1599940,
            source_ref: 'wscn:macrodatas:1599940',
        });
        assert.equal(result.consensus, null);
        assert.ok(result.projection.blockers.includes('no_consensus_before_public_date'));
        assert.ok(result.projection.blockers.includes('actual_release_time_unproven'));
        assert.ok(result.projection.blockers.includes('first_actual_unverified'));
        assert.equal(result.projection.allowed, false);
    });

    it('发布前抓到共识 → consensus 有值；发布后加一条 → 两个 cutoff 各看到不同截面', () => {
        const pre = mkPitRow({
            id: 1,
            observedAt: shanghai('2026-12-09T09:00:00+08:00'),
            actual: null,
        });
        const post = mkPitRow({ id: 2, observedAt: shanghai('2026-12-09T09:35:00+08:00') });

        const atPre = projectPit([pre, post], {
            ...PIT,
            cutoff: shanghai('2026-12-09T09:00:00+08:00'),
        });
        assert.equal(atPre.visible_rows, 1);
        assert.equal(atPre.consensus?.value, 0.6);
        assert.equal(atPre.first_observed_actual, null);
        assert.ok(atPre.projection.blockers.includes('no_first_observed_actual'));

        const atPost = projectPit([pre, post], {
            ...PIT,
            cutoff: shanghai('2026-12-09T09:35:00+08:00'),
        });
        assert.equal(atPost.visible_rows, 2);
        assert.equal(atPost.consensus?.before_declared_public_date, true);
        assert.equal(atPost.first_observed_actual?.value, 0.6);
        assert.equal(atPost.post_hoc, true);
        assert.equal(atPost.projection.allowed, false);
    });

    it('同一小时内两次成功获取 → 两行都在（不覆盖）', () => {
        const first = mkPitRow({
            id: 1,
            observedAt: shanghai('2026-12-09T20:05:00+08:00'),
            actual: null,
        });
        const second = mkPitRow({ id: 2, observedAt: shanghai('2026-12-09T20:47:00+08:00') });
        const result = projectPit([first, second], {
            ...PIT,
            cutoff: shanghai('2026-12-09T21:00:00+08:00'),
        });
        assert.equal(result.visible_rows, 2);
        assert.deepEqual(
            result.observations.map((row) => row.observed_at),
            ['2026-12-09T12:05:00.000Z', '2026-12-09T12:47:00.000Z'],
        );
        assert.equal(result.first_observed_actual?.value, 0.6);
        assert.equal(result.observations[0].actual, null);
    });

    it('首次抓到时已有 actual（无发布前样本）→ 台账有值但不晋级', () => {
        const result = projectPit([mkPitRow()], {
            ...PIT,
            cutoff: shanghai('2026-12-10T08:00:00+08:00'),
        });
        assert.equal(result.first_observed_actual?.value, 0.6);
        assert.equal(result.consensus, null);
        assert.equal(result.projection.allowed, false);
        assert.ok(result.projection.blockers.includes('no_consensus_before_public_date'));
    });

    it('后续 actual 变化追加为一条变化记录，首发观察不变', () => {
        const rows = [
            mkPitRow({ id: 1, observedAt: shanghai('2026-12-09T09:35:00+08:00') }),
            mkPitRow({
                id: 2,
                observedAt: shanghai('2026-12-20T10:00:00+08:00'),
                actual: 0.5,
            }),
        ];
        const result = projectPit(rows, { ...PIT, cutoff: shanghai('2026-12-21T00:00:00+08:00') });
        assert.equal(result.first_observed_actual?.value, 0.6);
        assert.deepEqual(result.actual_changes, [
            {
                field: 'actual',
                value: 0.5,
                previous_value: 0.6,
                observed_at: '2026-12-20T02:00:00.000Z',
                item_id: 1599940,
            },
        ]);
    });

    it('revised 由空转非空 → 追加一条 revised 变化记录', () => {
        const rows = [
            mkPitRow({ id: 1, observedAt: shanghai('2026-12-09T09:35:00+08:00') }),
            mkPitRow({ id: 2, observedAt: shanghai('2027-01-10T10:00:00+08:00'), revised: 0.55 }),
        ];
        const result = projectPit(rows, { ...PIT, cutoff: shanghai('2027-01-11T00:00:00+08:00') });
        assert.equal(result.actual_changes.length, 1);
        assert.equal(result.actual_changes[0].field, 'revised');
        assert.equal(result.actual_changes[0].value, 0.55);
        assert.equal(result.actual_changes[0].previous_value, null);
    });

    it('日历漂移只进 calendar.changes，release_proof 不因此变成已证', () => {
        const rows = [
            mkPitRow({ id: 1, observedAt: shanghai('2026-12-09T09:35:00+08:00') }),
            mkPitRow({
                id: 2,
                observedAt: shanghai('2026-12-09T10:40:00+08:00'),
                publicDate: shanghai('2026-12-09T10:30:00+08:00'),
            }),
        ];
        const result = projectPit(rows, { ...PIT, cutoff: shanghai('2026-12-09T23:00:00+08:00') });
        assert.equal(result.calendar.changes.length, 1);
        assert.equal(result.calendar.changes[0].drift_sec, 3600);
        assert.deepEqual(result.release_proof, {
            actual_release_time: null,
            first_published_value: null,
            proof_source: null,
            actual_release_time_proven: false,
            first_value_proven: false,
        });
        assert.equal(result.projection.allowed, false);
    });

    it('反例：共识在条目 A、实际值在条目 B → 不跨条目配对', () => {
        const rows = [
            mkPitRow({
                id: 1,
                itemId: 1001,
                observedAt: shanghai('2026-12-09T09:00:00+08:00'),
                actual: null,
            }),
            mkPitRow({ id: 2, itemId: 1002, observedAt: shanghai('2026-12-09T09:35:00+08:00') }),
        ];
        const result = projectPit(rows, { ...PIT, cutoff: shanghai('2026-12-09T23:00:00+08:00') });
        assert.equal(result.consensus, null);
        assert.ok(result.projection.blockers.includes('no_consensus_before_public_date'));
        assert.ok(result.projection.blockers.includes('cross_item_not_paired'));
        assert.equal(result.first_observed_actual?.item_id, 1002);
    });

    it('单位缺失 / 单位不一致 / 映射漂移各自成 blocker', () => {
        const missing = projectPit([mkPitRow({ unit: null })], {
            ...PIT,
            cutoff: shanghai('2026-12-10T00:00:00+08:00'),
        });
        assert.ok(missing.projection.blockers.includes('unit_missing'));

        const mismatch = projectPit(
            [
                mkPitRow({ id: 1 }),
                mkPitRow({
                    id: 2,
                    observedAt: shanghai('2026-12-09T21:00:00+08:00'),
                    unit: '亿元',
                }),
            ],
            { ...PIT, cutoff: shanghai('2026-12-10T00:00:00+08:00') },
        );
        assert.ok(mismatch.projection.blockers.includes('unit_mismatch'));

        // 同 item 跨期口径变化：推导先于筛选，所以目标期间仍能看到 mapping_drift
        const drift = projectPit(
            [
                mkPitRow({ id: 1, observedAt: shanghai('2026-12-09T20:47:00+08:00'), actual: null }),
                mkPitRow({
                    id: 2,
                    observedAt: shanghai('2027-01-09T09:35:00+08:00'),
                    period: '2026-12',
                    actual: 0.6,
                }),
            ],
            {
                indicator: 'CN_CPI_YOY',
                period: '2026-12',
                cutoff: shanghai('2027-01-10T00:00:00+08:00'),
            },
        );
        assert.equal(drift.visible_rows, 1, '只回目标期间的观测');
        assert.equal(drift.observations[0].mapping_drift, true);
        assert.ok(drift.projection.blockers.includes('mapping_drift'));
    });

    it('即使共识与实际值齐备、单位一致，allowed 也恒为 false（本批无官方首发来源）', () => {
        const rows = [
            mkPitRow({ id: 1, observedAt: shanghai('2026-12-09T09:00:00+08:00'), actual: null }),
            mkPitRow({ id: 2, observedAt: shanghai('2026-12-09T09:35:00+08:00') }),
        ];
        const result = projectPit(rows, { ...PIT, cutoff: shanghai('2026-12-09T23:00:00+08:00') });
        assert.ok(result.consensus);
        assert.ok(result.first_observed_actual);
        assert.equal(result.projection.allowed, false);
        assert.deepEqual(result.projection.blockers, [
            'actual_release_time_unproven',
            'first_actual_unverified',
        ]);
    });

    it('无可见行时 blockers 不重复且返回空 item_ids', () => {
        const result = projectPit([], { ...PIT, cutoff: new Date('2026-12-09T00:00:00Z') });
        assert.equal(result.visible_rows, 0);
        assert.deepEqual(result.item_ids, []);
        assert.equal(result.series_key, null);
        assert.equal(result.projection.allowed, false);
        assert.deepEqual(
            [...result.projection.blockers].sort(),
            [...new Set(result.projection.blockers)].sort(),
        );
    });
});
// ---- 保存 + 查询：历史前视 / 跨期口径回归（内存假表，走真实 queryExpectationPit） ----

interface FakeSnapshot {
    id: number;
    batchId: string;
    supplier: string;
    itemId: number;
    observedAt: string;
    indicator: string;
    period: string;
    seriesKey: string;
    publicDate: string | null;
    forecast: number | null;
    actual: number | null;
    revised: number | null;
    previous: number | null;
    unit: string | null;
    sourceRef: string;
}

interface FakeTable {
    inserts: string[];
    queries: string[];
    snapshots: FakeSnapshot[];
    restore: () => void;
}

/**
 * 内存假表：模拟唯一约束 + PIT 的两段查询语义。
 *
 * 两段查询分别对应：
 *  - `SELECT DISTINCT item_id ...`（先定位目标期间的 item_id）
 *  - `... item_id = ANY($2::bigint[]) ...`（再取这些 item 的全期可见观测）
 * 顺序语义与真库一致：`observed_at ASC, id ASC`。
 */
function installFakeTable(): FakeTable {
    const snapshots: FakeSnapshot[] = [];
    const inserts: string[] = [];
    const queries: string[] = [];
    let sequence = 0;

    const withinCutoff = (observedAt: string, cutoff: unknown): boolean =>
        new Date(observedAt).getTime() <= new Date(String(cutoff)).getTime();

    const ordered = (left: FakeSnapshot, right: FakeSnapshot): number => {
        const delta = new Date(left.observedAt).getTime() - new Date(right.observedAt).getTime();
        return delta !== 0 ? delta : left.id - right.id;
    };

    /* eslint-disable @typescript-eslint/no-explicit-any */
    const original = (pool as any).query.bind(pool);
    (pool as any).query = (sql: string, params: unknown[] = []) => {
        queries.push(sql);

        if (sql.includes('INSERT INTO macro_expectation_snapshots')) {
            inserts.push(sql);
            const [batchId, supplier, seriesKey, itemId, observedAt, indicator, period] = params;
            const duplicate = snapshots.some(
                (row) =>
                    row.batchId === batchId &&
                    row.supplier === supplier &&
                    row.itemId === Number(itemId),
            );
            if (duplicate) return Promise.resolve({ rows: [], rowCount: 0 });
            sequence += 1;
            snapshots.push({
                id: sequence,
                batchId: String(batchId),
                supplier: String(supplier),
                itemId: Number(itemId),
                observedAt: String(observedAt),
                indicator: String(indicator),
                period: String(period),
                seriesKey: String(seriesKey),
                publicDate: (params[15] as string | null) ?? null,
                forecast: params[11] as number | null,
                actual: params[12] as number | null,
                revised: params[13] as number | null,
                previous: params[10] as number | null,
                unit: (params[9] as string | null) ?? null,
                sourceRef: String(params[18]),
            });
            return Promise.resolve({ rows: [], rowCount: 1 });
        }

        if (sql.includes('SELECT DISTINCT item_id')) {
            const [supplier, indicator, period, cutoff] = params;
            const itemIds = [
                ...new Set(
                    snapshots
                        .filter(
                            (row) =>
                                row.supplier === supplier &&
                                row.indicator === indicator &&
                                row.period === period &&
                                withinCutoff(row.observedAt, cutoff),
                        )
                        .map((row) => row.itemId),
                ),
            ].sort((left, right) => left - right);
            return Promise.resolve({ rows: itemIds.map((itemId) => ({ item_id: String(itemId) })) });
        }

        if (sql.includes('FROM macro_expectation_snapshots')) {
            const [supplier, itemIds, cutoff] = params;
            const wanted = new Set((itemIds as unknown[]).map(Number));
            const visible = snapshots
                .filter(
                    (row) =>
                        row.supplier === supplier &&
                        wanted.has(row.itemId) &&
                        withinCutoff(row.observedAt, cutoff),
                )
                .sort(ordered)
                .map((row) => ({
                    id: String(row.id),
                    item_id: String(row.itemId),
                    series_key: row.seriesKey,
                    indicator: row.indicator,
                    period: row.period,
                    observed_at: row.observedAt,
                    public_date: row.publicDate,
                    forecast_value: row.forecast,
                    actual_value: row.actual,
                    revised_value: row.revised,
                    previous_value: row.previous,
                    unit: row.unit,
                    source_ref: row.sourceRef,
                }));
            return Promise.resolve({ rows: visible });
        }

        return Promise.resolve({ rows: [], rowCount: 0 });
    };
    /* eslint-enable @typescript-eslint/no-explicit-any */

    return {
        inserts,
        queries,
        snapshots,
        restore: () => {
            (pool as any).query = original;
        },
    };
}

interface RowSpec {
    batchId: string;
    observedIso: string;
    itemId?: number;
    /** 传 null 表示「没有 observation_date」 */
    observationDate?: string | null;
    title?: string;
    publicDateTs?: number;
    unit?: string;
    /** 传 null 表示该字段缺失（空串） */
    actual?: string | null;
    forecast?: string | null;
}

/** 造一条待写入行；走真实的 buildSnapshotRows，避免手搓字段。 */
function cpiRow(spec: RowSpec): SnapshotRow {
    const item: RawCalendarItem = {
        ...REAL_CPI_ITEM,
        id: spec.itemId ?? REAL_CPI_ITEM.id,
        title: spec.title ?? REAL_CPI_ITEM.title,
        public_date: spec.publicDateTs ?? PUBLIC_DATE_TS,
        unit: spec.unit ?? '%',
        actual: spec.actual === undefined ? '0.6' : (spec.actual ?? ''),
        forecast: spec.forecast === undefined ? '0.6' : (spec.forecast ?? ''),
    };
    if (spec.observationDate === null) {
        delete item.observation_date;
    } else if (spec.observationDate !== undefined) {
        item.observation_date = spec.observationDate;
    }
    const built = buildSnapshotRows([item], shanghai(spec.observedIso), spec.batchId);
    assert.equal(built.rows.length, 1, `行构造失败：${JSON.stringify(built.skipped)}`);
    return built.rows[0];
}

const DEC_2026 = { observationDate: '2026-12-01', title: '12月CPI同比' } as const;

describe('saveSnapshots + queryExpectationPit — 读时推导与跨期回归', () => {
    it('同 item 跨期：查询新期能看到 mapping_drift（旧期观测不被提前过滤）', async () => {
        const fake = installFakeTable();
        try {
            // 同一条目先 2026-11，后 2026-12（上游把条目挂到新一期）
            assert.equal(
                await saveSnapshots([
                    cpiRow({ batchId: 'nov', observedIso: '2026-12-09T20:47:00+08:00' }),
                ]),
                1,
            );
            assert.equal(
                await saveSnapshots([
                    cpiRow({
                        ...DEC_2026,
                        batchId: 'dec',
                        observedIso: '2027-01-09T09:35:00+08:00',
                        publicDateTs: JAN_PUBLIC_DATE_TS,
                    }),
                ]),
                1,
            );

            const dec = await queryExpectationPit({
                indicator: 'CN_CPI_YOY',
                period: '2026-12',
                cutoff: shanghai('2027-01-10T00:00:00+08:00'),
            });
            assert.equal(dec.visible_rows, 1, '只回目标期间的观测（旧期不进 projection）');
            assert.deepEqual(dec.item_ids, [1599940]);
            assert.equal(dec.observations[0].mapping_drift, true);
            assert.ok(dec.projection.blockers.includes('mapping_drift'));
            assert.equal(dec.projection.allowed, false);

            // 同一条目一旦出现过口径变化，旧期也保留 blocker（宁可判不出）
            const nov = await queryExpectationPit({
                indicator: 'CN_CPI_YOY',
                period: '2026-11',
                cutoff: shanghai('2027-01-10T00:00:00+08:00'),
            });
            assert.equal(nov.visible_rows, 1);
            assert.ok(nov.projection.blockers.includes('mapping_drift'));
        } finally {
            fake.restore();
        }
    });

    it('cutoff 早于新期观测：看不到该行，也看不到后续漂移', async () => {
        const fake = installFakeTable();
        try {
            await saveSnapshots([cpiRow({ batchId: 'nov', observedIso: '2026-12-09T20:47:00+08:00' })]);
            await saveSnapshots([
                cpiRow({
                    ...DEC_2026,
                    batchId: 'dec',
                    observedIso: '2027-01-09T09:35:00+08:00',
                    publicDateTs: JAN_PUBLIC_DATE_TS,
                }),
            ]);

            const early = await queryExpectationPit({
                indicator: 'CN_CPI_YOY',
                period: '2026-12',
                cutoff: shanghai('2026-12-15T00:00:00+08:00'),
            });
            assert.equal(early.visible_rows, 0);
            assert.ok(early.projection.blockers.includes('no_visible_rows'));
            assert.equal(early.projection.blockers.includes('mapping_drift'), false);
            assert.deepEqual(early.observations, []);
        } finally {
            fake.restore();
        }
    });

    it('先保存晚批次、再保存早批次：早截面不得看到晚批次信息', async () => {
        const fake = installFakeTable();
        try {
            // 故意逆序保存：先 20:47（日历已校准到 10:30），再补 09:35（原始 09:30）
            assert.equal(
                await saveSnapshots([
                    cpiRow({
                        batchId: 'batch-late',
                        observedIso: '2026-12-09T20:47:00+08:00',
                        publicDateTs: PUBLIC_DATE_LATER_TS,
                    }),
                ]),
                1,
            );
            assert.equal(
                await saveSnapshots([
                    cpiRow({
                        batchId: 'batch-early',
                        observedIso: '2026-12-09T09:35:00+08:00',
                        publicDateTs: PUBLIC_DATE_TS,
                    }),
                ]),
                1,
            );

            const early = await queryExpectationPit({
                ...PIT,
                cutoff: shanghai('2026-12-09T09:40:00+08:00'),
            });
            assert.equal(early.visible_rows, 1);
            assert.equal(early.observations[0].public_date, '2026-12-09T01:30:00.000Z');
            assert.equal(early.observations[0].previous_public_date, null);
            assert.equal(early.observations[0].public_date_changed, false);
            assert.equal(early.observations[0].public_date_drift_sec, null);
            assert.deepEqual(early.calendar.changes, []);
            assert.equal(early.calendar.declared_public_date, '2026-12-09T01:30:00.000Z');

            const late = await queryExpectationPit({
                ...PIT,
                cutoff: shanghai('2026-12-09T21:02:00+08:00'),
            });
            assert.equal(late.visible_rows, 2);
            // 观测顺序：09:35 在前、20:47 在后（与保存顺序无关）
            assert.deepEqual(
                late.observations.map((row) => row.observed_at),
                ['2026-12-09T01:35:00.000Z', '2026-12-09T12:47:00.000Z'],
            );
            assert.equal(late.observations[1].previous_public_date, '2026-12-09T01:30:00.000Z');
            assert.equal(late.observations[1].public_date, '2026-12-09T02:30:00.000Z');
            assert.equal(late.observations[1].public_date_changed, true);
            assert.equal(late.observations[1].public_date_drift_sec, 3600);
            assert.equal(late.calendar.changes.length, 1);
            assert.equal(late.calendar.changes[0].drift_sec, 3600);
            assert.equal(late.projection.allowed, false);
        } finally {
            fake.restore();
        }
    });

    it('两个不同 item_id 不互相形成 mapping_drift，也不跨条目配对共识', async () => {
        const fake = installFakeTable();
        try {
            // 1001：有公布前共识、无 actual；1002：有 actual、无共识；两者单位不同
            await saveSnapshots([
                cpiRow({
                    ...DEC_2026,
                    itemId: 1001,
                    batchId: 'a',
                    observedIso: '2026-12-09T09:00:00+08:00',
                    unit: '%',
                    actual: null,
                }),
            ]);
            await saveSnapshots([
                cpiRow({
                    ...DEC_2026,
                    itemId: 1002,
                    batchId: 'b',
                    observedIso: '2026-12-09T09:35:00+08:00',
                    unit: '亿元',
                    forecast: null,
                }),
            ]);

            const result = await queryExpectationPit({
                indicator: 'CN_CPI_YOY',
                period: '2026-12',
                cutoff: shanghai('2026-12-09T23:00:00+08:00'),
            });

            // 两条各自都是第一次观察 → 各自无漂移；跨条目单位不同只算 unit_mismatch
            assert.equal(result.projection.blockers.includes('mapping_drift'), false);
            assert.ok(result.projection.blockers.includes('unit_mismatch'));
            // 共识只在主条目（1002）内找 → 不得借 1001 的 forecast
            assert.equal(result.consensus, null);
            assert.equal(result.first_observed_actual?.item_id, 1002);
            assert.ok(result.projection.blockers.includes('cross_item_not_paired'));
        } finally {
            fake.restore();
        }
    });

    it('同一 observed_at 的多行按自增 id 稳定排序', async () => {
        const fake = installFakeTable();
        try {
            await saveSnapshots([
                cpiRow({ batchId: 'batch-1', observedIso: '2026-12-09T20:47:00+08:00' }),
            ]);
            await saveSnapshots([
                cpiRow({
                    batchId: 'batch-2',
                    observedIso: '2026-12-09T20:47:00+08:00',
                    publicDateTs: PUBLIC_DATE_LATER_TS,
                }),
            ]);

            const result = await queryExpectationPit({
                ...PIT,
                cutoff: shanghai('2026-12-09T20:47:00+08:00'),
            });
            assert.equal(result.visible_rows, 2);
            assert.deepEqual(
                result.observations.map((row) => row.public_date),
                ['2026-12-09T01:30:00.000Z', '2026-12-09T02:30:00.000Z'],
            );
            assert.equal(result.observations[0].public_date_changed, false);
            assert.equal(result.observations[1].public_date_changed, true);
        } finally {
            fake.restore();
        }
    });

    it('同一 batch 幂等：重试保存 0 新增，不同 batch 的原始观测均可追溯', async () => {
        const fake = installFakeTable();
        try {
            const rows = [cpiRow({ batchId: 'batch-A', observedIso: '2026-12-09T20:47:00+08:00' })];
            assert.equal(await saveSnapshots(rows), 1);
            assert.equal(await saveSnapshots(rows), 0); // 同一份响应重试：复用 batch_id

            const again = [
                cpiRow({
                    batchId: 'batch-B',
                    observedIso: '2026-12-09T20:52:00+08:00',
                    publicDateTs: PUBLIC_DATE_LATER_TS,
                }),
            ];
            assert.equal(await saveSnapshots(again), 1); // 同小时的新响应 = 另一条观测
            assert.equal(fake.snapshots.length, 2);
            assert.deepEqual(
                fake.snapshots.map((row) => row.batchId),
                ['batch-A', 'batch-B'],
            );
            assert.deepEqual(
                fake.snapshots.map((row) => row.publicDate),
                ['2026-12-09T01:30:00.000Z', '2026-12-09T02:30:00.000Z'],
            );
        } finally {
            fake.restore();
        }
    });

    it('查询走两段：先定位 item_id，再按 item_id 取全期可见观测', async () => {
        const fake = installFakeTable();
        try {
            await saveSnapshots([
                cpiRow({ batchId: 'nov', observedIso: '2026-12-09T20:47:00+08:00' }),
            ]);
            await saveSnapshots([
                cpiRow({
                    ...DEC_2026,
                    batchId: 'dec',
                    observedIso: '2027-01-09T09:35:00+08:00',
                    publicDateTs: JAN_PUBLIC_DATE_TS,
                }),
            ]);
            await queryExpectationPit({
                indicator: 'CN_CPI_YOY',
                period: '2026-12',
                cutoff: shanghai('2027-01-10T00:00:00+08:00'),
            });

            const pitQueries = fake.queries.filter((sql) => sql.includes('macro_expectation_snapshots'));
            assert.ok(
                pitQueries.some((sql) => sql.includes('SELECT DISTINCT item_id')),
                '应先按 indicator+period 定位 item_id',
            );
            assert.ok(
                pitQueries.some((sql) => sql.includes('item_id = ANY') && sql.includes('observed_at <= ')),
                '再按 item_id 取全期可见观测（查询本身仍受 cutoff 约束）',
            );
            // 关键：第二段不得再按 period 过滤，否则跨期口径变化会被提前丢掉
            const chainQuery = pitQueries.find((sql) => sql.includes('item_id = ANY'));
            assert.ok(chainQuery);
            assert.doesNotMatch(chainQuery ?? '', /period\s*=\s*\$\d/);
        } finally {
            fake.restore();
        }
    });
});

describe('saveSnapshots — 写入契约', () => {
    it('只插观测原值：ON CONFLICT DO NOTHING，且不写派生列', async () => {
        const fake = installFakeTable();
        try {
            await saveSnapshots([
                cpiRow({ batchId: 'batch-SQL', observedIso: '2026-12-09T20:47:00+08:00' }),
            ]);
        } finally {
            fake.restore();
        }
        const insert = String(fake.inserts[0] ?? '');
        assert.ok(insert, '应执行 INSERT');
        assert.match(insert, /ON CONFLICT \(batch_id, supplier, item_id\) DO NOTHING/);
        assert.doesNotMatch(insert, /DO UPDATE/);
        assert.doesNotMatch(insert, /previous_public_date/);
        assert.doesNotMatch(insert, /public_date_drift_sec/);
        assert.doesNotMatch(insert, /public_date_changed/);
        assert.doesNotMatch(insert, /mapping_drift/);
    });

    it('非法 observation_date 绝不进 PG DATE（写入前兜底抛错）', async () => {
        const row = cpiRow({ batchId: 'batch-bad', observedIso: '2026-12-09T20:47:00+08:00' });
        // 手工构造一条「绕过 buildSnapshotRows」的坏行
        const bad = { ...row, observationDate: '2026-11-31' };
        await assert.rejects(() => saveSnapshots([bad]), /invalid observation_date/);
    });
});

after(async () => {
    // 假表已还原；只关闭连接池，避免 node --test 在空闲连接上挂住。
    await pool.end().catch(() => undefined);
});
