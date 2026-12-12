import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { buildProvenance, type StateFacts } from '../marketInsight';
import { buildRowVersionId, formatShanghaiTime } from '../rowVersion';

function facts(computedAt: string | null, date = '2026-12-11'): StateFacts {
    return {
        date,
        traded: 5000,
        upRatio: 0.5,
        medianPct: 0,
        limitUp: 50,
        limitDown: 10,
        ewRet: 0.001,
        buckets: { breadth: 1, vol: 1, margin: 1 },
        specVersion: 'v1',
        computedAt,
    };
}

describe('formatShanghaiTime — 保微秒、转 Asia/Shanghai、不经 Date', () => {
    it('微秒非零 → 保留 6 位 + +08:00', () => {
        assert.equal(
            formatShanghaiTime('2026-12-11 18:51:18.088416+08'),
            '2026-12-11T18:51:18.088416+08:00',
        );
    });

    it('微秒为零 → 省略小数部分（与 Python isoformat 一致）', () => {
        assert.equal(
            formatShanghaiTime('2026-12-11 18:51:18.000000+08'),
            '2026-12-11T18:51:18+08:00',
        );
        assert.equal(
            formatShanghaiTime('2026-12-11 18:51:18+08'),
            '2026-12-11T18:51:18+08:00',
        );
    });

    it('UTC 输入 → 折算到 +08:00（跨日也正确）', () => {
        assert.equal(
            formatShanghaiTime('2026-12-11 10:51:18.088416+00'),
            '2026-12-11T18:51:18.088416+08:00',
        );
        assert.equal(
            formatShanghaiTime('2026-12-11 23:30:00+00'),
            '2026-12-12T07:30:00+08:00',
        );
    });

    it('一位小数补齐到 6 位', () => {
        assert.equal(
            formatShanghaiTime('2026-12-11 18:51:18.1+08'),
            '2026-12-11T18:51:18.100000+08:00',
        );
    });

    it('解析不了 → null（不猜）', () => {
        assert.equal(formatShanghaiTime(''), null);
        assert.equal(formatShanghaiTime(null), null);
        assert.equal(formatShanghaiTime('not-a-time'), null);
    });
});

describe('buildRowVersionId — 与 agent-py 同构', () => {
    it('输出 state_daily_row:D@spec#computed_at', () => {
        assert.equal(
            buildRowVersionId({
                tradeDate: '2026-12-11',
                specVersion: 'v1',
                computedAt: '2026-12-11 18:51:18.088416+08',
            }),
            'state_daily_row:2026-12-11@v1#2026-12-11T18:51:18.088416+08:00',
        );
    });

    it('computed_at 缺失 → null（旧数据不伪造版本）', () => {
        assert.equal(
            buildRowVersionId({ tradeDate: '2026-12-11', specVersion: 'v1', computedAt: null }),
            null,
        );
    });
});

describe('同一交易日同 spec 的两次重算 — 版本必须可区分且互不覆盖', () => {
    it('只差微秒 → 两个不同 row_version_id；冻结的 A 仍引用 A', () => {
        // 同一天、同 spec，只差 1 微秒：旧实现（毫秒精度）会算出同一个版本
        const runA = facts('2026-12-11 18:51:18.088416+08');
        const runB = facts('2026-12-11 18:51:18.088417+08');

        const payloadA = buildProvenance(runA, null, []);
        // 第一次写入后「冻结回读」：深拷贝成不可变快照
        const frozenA = JSON.parse(JSON.stringify(payloadA)) as typeof payloadA;

        const payloadB = buildProvenance(runB, null, []);

        assert.notEqual(payloadA.state.row_version_id, payloadB.state.row_version_id);
        assert.equal(
            payloadB.state.row_version_id,
            'state_daily_row:2026-12-11@v1#2026-12-11T18:51:18.088417+08:00',
        );
        // 当前 payload 引用 B，冻结的 A 仍引用 A（没有被“最新版”顶掉）
        assert.equal(
            payloadB.state.row_version_id,
            'state_daily_row:2026-12-11@v1#2026-12-11T18:51:18.088417+08:00',
        );
        assert.equal(
            frozenA.state.row_version_id,
            'state_daily_row:2026-12-11@v1#2026-12-11T18:51:18.088416+08:00',
        );
        assert.notEqual(frozenA.state.row_version_id, payloadB.state.row_version_id);
        // 时间字段同样保留微秒
        assert.equal(frozenA.state.computed_at, '2026-12-11T18:51:18.088416+08:00');
        assert.equal(payloadB.state.computed_at, '2026-12-11T18:51:18.088417+08:00');
    });

    it('两次重算的 payload 其余溯源字段不变（只版本相关字段变）', () => {
        const a = buildProvenance(facts('2026-12-11 18:51:18.088416+08'), null, []);
        const b = buildProvenance(facts('2026-12-11 18:51:18.088417+08'), null, []);
        assert.deepEqual(a.claims, b.claims);
        assert.deepEqual(a.purge, b.purge);
        assert.equal(a.state.table, b.state.table);
        assert.equal(a.state.trade_date, b.state.trade_date);
        assert.equal(a.state.spec_version, b.state.spec_version);
    });
});
