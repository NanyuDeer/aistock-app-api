/**
 * V1-M1 宏观预期追加式台账 —— 行构造、漂移、PIT 投影单测。
 * 运行：node --import tsx --test src/modules/causal/__tests__/macroSnapshotService.spec.ts
 *
 * 单测边界：`saveSnapshots` 用**内存假表**模拟唯一约束（不连 PG），验证的是
 * 「同 batch 幂等 / 同小时不同 batch 两行」的代码路径与 SQL 契约；
 * PG 自身的 `ON CONFLICT DO NOTHING` 语义由真库承担，不在本文件覆盖。
 */

import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';

import pool from '../../../core/db';
import {
    buildSnapshotRows,
    computeDrift,
    normalizeUnit,
    projectPit,
    resolvePeriod,
    saveSnapshots,
    type PitRow,
    type SnapshotRow,
    type VerifiedRelease,
} from '../macroSnapshotService';
import type { RawCalendarItem } from '../macroExpectationService';

/** 2026-12-09 09:30 +08:00 —— 11月CPI 供应商日历时刻 */
const PUBLIC_DATE_TS = 1796779800;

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

describe('resolvePeriod', () => {
    it('优先用 observation_date（统计期首日）', () => {
        assert.equal(resolvePeriod(REAL_CPI_ITEM, shanghai('2026-12-09T20:47:00+08:00')), '2026-11');
    });

    it('反例：1 月抓上一年 12 月 CPI，标题月份大于公布月份 → 回退一年', () => {
        const item: RawCalendarItem = {
            ...REAL_CPI_ITEM,
            observation_date: undefined,
            title: '12月CPI同比',
            public_date: JAN_PUBLIC_DATE_TS,
        };
        // 旧口径（year = 抓取年）会得到 2027-12，与本年 12 月串期。
        assert.equal(resolvePeriod(item, shanghai('2027-01-09T09:35:00+08:00')), '2026-12');
    });

    it('有 observation_date 时同样得到 2026-12（两条路径一致）', () => {
        const item: RawCalendarItem = {
            ...REAL_CPI_ITEM,
            observation_date: '2026-12-01',
            title: '12月CPI同比',
            public_date: JAN_PUBLIC_DATE_TS,
        };
        assert.equal(resolvePeriod(item, shanghai('2027-01-09T09:35:00+08:00')), '2026-12');
    });

    it('同年不跨年时按公布年归期', () => {
        const item: RawCalendarItem = {
            ...REAL_CPI_ITEM,
            observation_date: undefined,
            title: '11月CPI同比',
        };
        assert.equal(resolvePeriod(item, shanghai('2026-12-09T20:47:00+08:00')), '2026-11');
    });

    it('标题无月份且无 observation_date → null', () => {
        const item: RawCalendarItem = { ...REAL_CPI_ITEM, observation_date: undefined, title: 'CPI同比' };
        assert.equal(resolvePeriod(item, new Date()), null);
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
        // raw 保留上游全部字段（不是裁剪后的结构）
        const raw = JSON.parse(row.raw) as Record<string, unknown>;
        assert.equal(raw.wscn_ticker, 'CN111275');
        assert.equal(raw.calendar_key, undefined); // 该条目本就没有
        assert.equal(raw.calendar_type, 'FD');
        assert.equal(raw.deleted_at, 0);
    });

    it('空单位/空 revised 落 null，不变成 0', () => {
        const { rows } = buildSnapshotRows(
            [{ ...REAL_CPI_ITEM, unit: '', revised: '' }],
            OBSERVED,
            'batch-1',
        );
        assert.equal(rows[0].unit, null);
        assert.equal(rows[0].revised, null);
        assert.equal(normalizeUnit('  '), null);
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

    it('deleted_at 非 0 的条目跳过', () => {
        const { rows, skipped } = buildSnapshotRows(
            [{ ...REAL_CPI_ITEM, deleted_at: 1796779800 }],
            OBSERVED,
            'batch-1',
        );
        assert.equal(rows.length, 0);
        assert.equal(skipped[0].reason, 'deleted');
    });

    it('缺 id / 缺 wscn_ticker 的条目跳过（宁可缺，不造错键）', () => {
        const noId = buildSnapshotRows([{ ...REAL_CPI_ITEM, id: undefined }], OBSERVED, 'b');
        assert.equal(noId.rows.length, 0);
        assert.equal(noId.skipped[0].reason, 'missing_item_id');

        const noSeries = buildSnapshotRows(
            [{ ...REAL_CPI_ITEM, wscn_ticker: '' }],
            OBSERVED,
            'b',
        );
        assert.equal(noSeries.rows.length, 0);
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
});

function mkSnapshotRow(overrides: Partial<SnapshotRow> = {}): SnapshotRow {
    const base = buildSnapshotRows(
        [REAL_CPI_ITEM],
        shanghai('2026-12-09T20:47:00+08:00'),
        'batch-x',
    ).rows[0];
    return { ...base, ...overrides };
}

describe('computeDrift', () => {
    it('无上一条观察 → 无漂移', () => {
        const drift = computeDrift(mkSnapshotRow(), null);
        assert.equal(drift.publicDateChanged, false);
        assert.equal(drift.publicDateDriftSec, null);
        assert.equal(drift.mappingDrift, false);
    });

    it('同一 item 的 public_date 变化只记日历变更', () => {
        const row = mkSnapshotRow({ publicDate: shanghai('2026-12-09T10:30:00+08:00') });
        const drift = computeDrift(row, {
            indicator: 'CN_CPI_YOY',
            period: '2026-11',
            unit: '%',
            publicDate: shanghai('2026-12-09T09:30:00+08:00'),
        });
        assert.equal(drift.publicDateChanged, true);
        assert.equal(drift.publicDateDriftSec, 3600);
        assert.equal(drift.mappingDrift, false);
    });

    it('同 item 的单位/统计期变化 → mapping_drift 并写明差异', () => {
        const row = mkSnapshotRow({ unit: '亿元', period: '2026-12' });
        const drift = computeDrift(row, {
            indicator: 'CN_CPI_YOY',
            period: '2026-11',
            unit: '%',
            publicDate: null,
        });
        assert.equal(drift.mappingDrift, true);
        assert.match(drift.mappingDriftDetail ?? '', /period 2026-11 → 2026-12/);
        assert.match(drift.mappingDriftDetail ?? '', /unit % → 亿元/);
    });
});

function mkPitRow(overrides: Partial<PitRow> = {}): PitRow {
    return {
        itemId: 1599940,
        seriesKey: 'CN111275',
        indicator: 'CN_CPI_YOY',
        period: '2026-11',
        observedAt: shanghai('2026-12-09T20:47:00+08:00'),
        publicDate: shanghai('2026-12-09T09:30:00+08:00'),
        previousPublicDate: null,
        publicDateChanged: false,
        publicDateDriftSec: null,
        forecast: 0.6,
        actual: 0.6,
        revised: null,
        previous: 0.7,
        unit: '%',
        mappingDrift: false,
        sourceRef: 'wscn:macrodatas:1599940',
        ...overrides,
    };
}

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
        // 观察时刻晚于供应商日历时刻 → 不能当「公布前共识」
        assert.equal(result.consensus, null);
        assert.ok(result.projection.blockers.includes('no_consensus_before_public_date'));
        assert.ok(result.projection.blockers.includes('actual_release_time_unproven'));
        assert.ok(result.projection.blockers.includes('first_actual_unverified'));
        assert.equal(result.projection.allowed, false);
    });

    it('发布前抓到共识 → consensus 有值；发布后加一条 → 两个 cutoff 各看到不同截面', () => {
        const pre = mkPitRow({
            observedAt: shanghai('2026-12-09T09:00:00+08:00'),
            actual: null,
        });
        const post = mkPitRow({ observedAt: shanghai('2026-12-09T09:35:00+08:00') });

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
        const first = mkPitRow({ observedAt: shanghai('2026-12-09T20:05:00+08:00'), actual: null });
        const second = mkPitRow({ observedAt: shanghai('2026-12-09T20:47:00+08:00') });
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
            mkPitRow({ observedAt: shanghai('2026-12-09T09:35:00+08:00') }),
            mkPitRow({ observedAt: shanghai('2026-12-20T10:00:00+08:00'), actual: 0.5 }),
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
            mkPitRow({ observedAt: shanghai('2026-12-09T09:35:00+08:00') }),
            mkPitRow({ observedAt: shanghai('2027-01-10T10:00:00+08:00'), revised: 0.55 }),
        ];
        const result = projectPit(rows, { ...PIT, cutoff: shanghai('2027-01-11T00:00:00+08:00') });
        assert.equal(result.actual_changes.length, 1);
        assert.equal(result.actual_changes[0].field, 'revised');
        assert.equal(result.actual_changes[0].value, 0.55);
        assert.equal(result.actual_changes[0].previous_value, null);
    });

    it('日历漂移只进 calendar.changes，release_proof 不因此变成已证', () => {
        const rows = [
            mkPitRow({ observedAt: shanghai('2026-12-09T09:35:00+08:00') }),
            mkPitRow({
                observedAt: shanghai('2026-12-09T10:40:00+08:00'),
                publicDate: shanghai('2026-12-09T10:30:00+08:00'),
                previousPublicDate: shanghai('2026-12-09T09:30:00+08:00'),
                publicDateChanged: true,
                publicDateDriftSec: 3600,
            }),
        ];
        const result = projectPit(rows, { ...PIT, cutoff: shanghai('2026-12-09T23:00:00+08:00') });
        assert.equal(result.calendar.changes.length, 1);
        assert.equal(result.calendar.changes[0].drift_sec, 3600);
        assert.equal(result.release_proof.actual_release_time_proven, false);
        assert.equal(result.release_proof.first_value_proven, false);
        assert.equal(result.projection.allowed, false);
        assert.ok(result.projection.blockers.includes('actual_release_time_unproven'));
    });

    it('反例：共识在条目 A、实际值在条目 B → 不跨条目配对', () => {
        const rows = [
            mkPitRow({
                itemId: 1001,
                observedAt: shanghai('2026-12-09T09:00:00+08:00'),
                actual: null,
            }),
            mkPitRow({
                itemId: 1002,
                observedAt: shanghai('2026-12-09T09:35:00+08:00'),
            }),
        ];
        const result = projectPit(rows, { ...PIT, cutoff: shanghai('2026-12-09T23:00:00+08:00') });
        assert.equal(result.consensus, null);
        assert.ok(result.projection.blockers.includes('no_consensus_before_public_date'));
        assert.ok(result.projection.blockers.includes('cross_item_not_paired'));
        assert.equal(result.first_observed_actual?.item_id, 1002);
    });

    it('单位缺失 / 单位不一致 / 统计期不一致 / 映射漂移各自成 blocker', () => {
        const base = mkPitRow();
        const missing = projectPit([mkPitRow({ unit: null })], {
            ...PIT,
            cutoff: shanghai('2026-12-10T00:00:00+08:00'),
        });
        assert.ok(missing.projection.blockers.includes('unit_missing'));

        const mismatch = projectPit(
            [base, mkPitRow({ observedAt: shanghai('2026-12-09T21:00:00+08:00'), unit: '亿元' })],
            { ...PIT, cutoff: shanghai('2026-12-10T00:00:00+08:00') },
        );
        assert.ok(mismatch.projection.blockers.includes('unit_mismatch'));

        const periodMismatch = projectPit([mkPitRow({ period: '2026-10' })], {
            ...PIT,
            cutoff: shanghai('2026-12-10T00:00:00+08:00'),
        });
        assert.ok(periodMismatch.projection.blockers.includes('period_mismatch'));

        const drift = projectPit([mkPitRow({ mappingDrift: true })], {
            ...PIT,
            cutoff: shanghai('2026-12-10T00:00:00+08:00'),
        });
        assert.ok(drift.projection.blockers.includes('mapping_drift'));
    });

    it('可复核来源同时证明公布时刻与首发值 → 才 allowed（本批不接该来源）', () => {
        const rows = [
            mkPitRow({ observedAt: shanghai('2026-12-09T09:00:00+08:00'), actual: null }),
            mkPitRow({ observedAt: shanghai('2026-12-09T09:35:00+08:00') }),
        ];
        const verified: VerifiedRelease = {
            source: 'nbs.gov.cn/release/2026-11-cpi',
            actualReleaseTime: shanghai('2026-12-09T09:30:00+08:00'),
            firstPublishedValue: 0.6,
        };
        const result = projectPit(rows, {
            ...PIT,
            cutoff: shanghai('2026-12-09T23:00:00+08:00'),
            verifiedRelease: verified,
        });
        assert.deepEqual(result.projection.blockers, []);
        assert.equal(result.projection.allowed, true);
        assert.equal(result.release_proof.proof_source, verified.source);
        assert.equal(result.release_proof.actual_release_time, '2026-12-09T01:30:00.000Z');
        assert.equal(result.release_proof.first_value_proven, true);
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

// ---- 写入幂等：内存假表模拟唯一约束 ----

interface FakeRecord {
    key: string;
    values: unknown[];
}

function installFakeTable(): { records: FakeRecord[]; restore: () => void } {
    const records: FakeRecord[] = [];
    /* eslint-disable @typescript-eslint/no-explicit-any */
    const original = (pool as any).query.bind(pool);
    (pool as any).query = (sql: string, params: unknown[] = []) => {
        if (sql.includes('INSERT INTO macro_expectation_snapshots')) {
            const key = `${String(params[0])}|${String(params[1])}|${String(params[3])}`;
            if (records.some((record) => record.key === key)) {
                return Promise.resolve({ rows: [], rowCount: 0 });
            }
            records.push({ key, values: params });
            return Promise.resolve({ rows: [], rowCount: 1 });
        }
        if (sql.includes('FROM macro_expectation_snapshots')) {
            const itemId = String(params[1]);
            const previous = [...records]
                .reverse()
                .find((record) => String(record.values[3]) === itemId);
            if (!previous) return Promise.resolve({ rows: [] });
            return Promise.resolve({
                rows: [
                    {
                        indicator: previous.values[5],
                        period: previous.values[6],
                        unit: previous.values[9],
                        public_date: previous.values[15],
                    },
                ],
            });
        }
        return Promise.resolve({ rows: [], rowCount: 0 });
    };
    return {
        records,
        restore: () => {
            (pool as any).query = original;
        },
    };
    /* eslint-enable @typescript-eslint/no-explicit-any */
}

describe('saveSnapshots — 同批幂等 / 同小时两条', () => {
    it('同一 batch 重试保存 → 0 新增；不同 batch 同小时 → 两行', async () => {
        const fake = installFakeTable();
        try {
            const observedAt = shanghai('2026-12-09T20:47:00+08:00');
            const batchA = buildSnapshotRows([REAL_CPI_ITEM], observedAt, 'batch-A').rows;
            assert.equal(await saveSnapshots(batchA), 1);
            // 同一份响应重试保存：复用 batch_id → 幂等
            assert.equal(await saveSnapshots(batchA), 0);

            // 同一小时内重新成功获取的响应 = 另一条观测
            const batchB = buildSnapshotRows(
                [{ ...REAL_CPI_ITEM, actual: '' }],
                shanghai('2026-12-09T20:05:00+08:00'),
                'batch-B',
            ).rows;
            assert.equal(await saveSnapshots(batchB), 1);
            assert.equal(fake.records.length, 2);
        } finally {
            fake.restore();
        }
    });

    it('写入 SQL 使用 ON CONFLICT DO NOTHING（无 UPDATE）', async () => {
        const captured: string[] = [];
        /* eslint-disable @typescript-eslint/no-explicit-any */
        const original = (pool as any).query.bind(pool);
        (pool as any).query = (sql: string) => {
            captured.push(sql);
            return Promise.resolve({ rows: [], rowCount: 1 });
        };
        try {
            await saveSnapshots(buildSnapshotRows([REAL_CPI_ITEM], new Date(), 'batch-SQL').rows);
        } finally {
            (pool as any).query = original;
        }
        /* eslint-enable @typescript-eslint/no-explicit-any */
        const insert = captured.find((sql) => sql.includes('INSERT INTO macro_expectation_snapshots'));
        assert.ok(insert, '应执行 INSERT');
        assert.match(insert ?? '', /ON CONFLICT \(batch_id, supplier, item_id\) DO NOTHING/);
        assert.doesNotMatch(insert ?? '', /DO UPDATE/);
    });
});

after(async () => {
    // 假表已还原；这里只关闭连接池，避免 node --test 在空闲连接上挂住。
    await pool.end().catch(() => undefined);
});
