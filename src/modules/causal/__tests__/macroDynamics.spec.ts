import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import axios from 'axios';
import pool from '../../../core/db';
import { deriveDynamics, readMacroDynamics } from '../macroDynamics';
import {
    buildSnapshotRows, prepareSnapshots, projectPit, queryExpectationPit, SNAPSHOT_INDICATORS, type PitRow,
} from '../macroSnapshotService';
import { checkSnapshotDay, runSnapshotJob, shanghaiDay, snapshotReport, snapshotWindow } from '../macroSnapshotJob';

const observedAt = new Date('2026-12-09T12:47:00.000Z');
const cpi: PitRow = {
    id: 1, indicator: 'CN_CPI_YOY', period: '2026-11', seriesKey: 'CN111275',
    itemId: 1599940, unit: '%', observedAt, publicDate: new Date('2026-12-09T01:30:00Z'),
    forecast: 0.6, actual: 0.6, previous: 0.7, revised: null, sourceRef: 'wscn:macrodatas:1599940',
};
const originalQuery = pool.query;
afterEach(() => { pool.query = originalQuery; });

describe('动态预期', () => {
    it('TC-1 核实序列和标题，分开核心与整体、上下限、周度与月度', () => {
        const records = [
            ['CN111275', '11月CPI同比', '0.6'], ['CN111291', '11月PPI同比', '5.2'],
            ['CN151359', '11月官方制造业PMI', '49.4'],
            ['US111017', '11月CPI同比', '3.7'], ['US111018', '11月核心CPI同比', '2.9'],
            ['US111042', '11月PPI同比', '5.8'], ['US121058', '11月非农就业人口变动(万人)', '9'],
            ['US121065', '11月ADP就业人数变动(万人)', '8'], ['US121050', '11月失业率', '4.1'],
            ['US121055', '11月28日当周首次申请失业救济人数(万人)', '19.3'],
            ['US191229', 'FOMC利率决策(上限)', '4.25'], ['US191228', 'FOMC利率决策(下限)', '4'],
        ];
        const { rows } = buildSnapshotRows(records.map(([wscn_ticker, title, forecast], i) => ({
            id: i + 1, country: wscn_ticker.startsWith('CN') ? '中国' : '美国', title, forecast, wscn_ticker,
            observation_date: i === 2 ? '2026-10-31' : i === 9 ? '2026-11-28' : '2026-11-01',
            public_date: Date.parse('2026-11-30T09:30:00+08:00') / 1000,
        })), observedAt, 'batch', true);
        assert.equal(rows.length, 12);
        assert.deepEqual(new Set(rows.map(row => row.indicator)), SNAPSHOT_INDICATORS);
        assert.equal(rows[2].period, '2026-11');
        assert.equal(rows[9].period, '2026-11-28');
        assert.ok(rows.every(row => row.forecast !== null && row.observedAt === observedAt && row.isBackfill));
    });

    it('TC-5/6 不补零，不跳过空快照，不跨条目、单位或补跑，单条不足', () => {
        assert.deepEqual(deriveDynamics([cpi]), { revision: 'insufficient', delta: null, slope: null, gap: 0 });
        assert.equal(deriveDynamics([{ ...cpi, forecast: null }]).gap, null);
        assert.equal(deriveDynamics([{ ...cpi, actual: null }]).gap, null);
        assert.equal(deriveDynamics([{ ...cpi, forecast: 0 }]).gap, 0.6);
        for (const diff of [{ forecast: null }, { period: '2026-10' }, { itemId: 2 }, { unit: null }, { isBackfill: true }]) {
            const result = deriveDynamics([cpi, { ...cpi, ...diff }, cpi]);
            assert.equal(result.revision, 'insufficient');
            assert.equal(result.slope, null);
        }
    });

    it('相邻变化与 N 次趋势分别计算，斜率从旧到新', () => {
        const rows = [0.6, 0.8, 0.2].map(forecast => ({ ...cpi, forecast }));
        assert.deepEqual(deriveDynamics(rows), { gap: 0, delta: -0.2, revision: 'down', slope: 0.2 });
        assert.equal(deriveDynamics(rows, 4).slope, null);
        assert.equal(deriveDynamics(rows, 2).slope, -0.2);
        assert.equal(deriveDynamics(rows.slice(1)).revision, 'up');
        assert.equal(deriveDynamics([cpi, cpi]).revision, 'flat');
    });

    it('TC-4/7 真实 CPI 样本在边界可见，未来和补跑不参与任何配对或漂移', () => {
        const rows = [cpi, { ...cpi, id: 2, isBackfill: true, actual: 2, unit: 'x' }];
        const at = (cutoff: Date) => projectPit(rows, { ...cpi, cutoff });
        assert.equal(at(new Date(+observedAt - 1)).visible_rows, 0);
        assert.equal(at(observedAt).visible_rows, 1);
        assert.equal(at(observedAt).projection.allowed, false);
        assert.equal(at(observedAt).actual_changes.length, 0);
        assert.equal(at(observedAt).projection.blockers.includes('mapping_drift'), false);
    });

    it('PIT 两阶段 SQL 都排除补跑，历史动态查询默认排除补跑', async () => {
        const queries: string[] = [];
        pool.query = (async (sql: string, params: unknown[]) => {
            queries.push(sql);
            assert.match(sql, /NOT is_backfill/);
            assert.match(sql, /observed_at <= /);
            assert.ok(params.includes(observedAt.toISOString()));
            if (sql.includes('WITH latest')) assert.equal(params[3], false);
            return { rows: queries.length === 1 ? [{ item_id: cpi.itemId }] : [] };
        }) as typeof pool.query;
        await queryExpectationPit({ ...cpi, cutoff: observedAt });
        await readMacroDynamics(observedAt);
        assert.equal(queries.length, 3);
    });
});

describe('每日采集与监控', () => {
    it('历史窗口即使漏传或误传 false 也只生成补跑行', async t => {
        const items = [{ id: 1599940, country: '中国', title: '11月CPI同比', wscn_ticker: 'CN111275',
            observation_date: '2020-11-01', public_date: Date.parse('2020-12-09T09:30:00+08:00') / 1000 }];
        t.mock.method(axios, 'get', async () => ({ data: { data: { items } } }));
        for (const isBackfill of [undefined, false]) {
            const result = await prepareSnapshots({ ...snapshotWindow('2020-12-09'), isBackfill });
            assert.equal(result.rows.length, 1);
            assert.equal(result.rows[0].isBackfill, true);
            assert.equal(result.rows[0].observedAt.toISOString(), result.observedAt);
        }
    });

    it('上海日界与八个自然日跨年，失败和零行均重试，补跑标记全程保留', async () => {
        const start = shanghaiDay(new Date('2026-12-30T16:00:00Z'));
        assert.deepEqual(snapshotWindow(start), { start: '2026-12-31', end: '2027-01-08' });
        const delays: number[] = [];
        let count = 0;
        const result = await runSnapshotJob(start, true, async options => {
            assert.equal(options.isBackfill, true);
            if (++count === 1) throw new Error('offline');
            const items = count === 2 ? [] : [{ id: 1599940, title: '11月CPI同比', country: '中国',
                wscn_ticker: 'CN111275', observation_date: '2026-11-01' }];
            const built = buildSnapshotRows(items, observedAt, 'test', options.isBackfill);
            return { ...built, items, candidateRows: built.rows.length, observedAt: observedAt.toISOString(), batchId: 'test' };
        }, async ms => { delays.push(ms); }, async rows => {
            assert.equal(rows[0].isBackfill, true);
            if (delays.length === 2) throw new Error('database offline');
            return 1;
        });
        assert.equal(count, 3, '写入重试不能重新抓取');
        assert.equal(result?.written, 1);
        assert.deepEqual(delays, [300000, 300000, 300000]);
    });

    it('TC-3 无需调用采集任务，零行巡检独立发出 ALERT，五日缺一天不通过', async t => {
        const errors = t.mock.method(console, 'error', () => {});
        pool.query = (async (sql: string) => {
            if (sql.includes('trading_calendar')) {
                assert.match(sql, /LEFT JOIN/);
                return { rows: [1, 1, 0, 1, 1].map(regular => ({ regular, backfills: 1 })) };
            }
            assert.match(sql, /NOT is_backfill/);
            return { rows: [{ total: 0 }] };
        }) as typeof pool.query;
        assert.equal(await checkSnapshotDay('2026-12-14'), false);
        assert.match(String(errors.mock.calls[0]?.arguments[0]), /\[ALERT\].*2026-12-14/);
        assert.equal((await snapshotReport()).passed, false);
    });
});
