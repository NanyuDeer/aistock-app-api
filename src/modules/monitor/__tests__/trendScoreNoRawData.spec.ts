import assert from 'node:assert/strict';
import test from 'node:test';
import { mock } from 'node:test';
import pool from '../../../core/db';
import { TrendScoreController } from '../trendScoreController';
import { TREND_SCORE_UPSERT_SQL } from '../TrendBatchService';

// raw_data 是只写不读的冗余快照（约 380KB/行，占库 7GB）。
// 两条写路径都不应再持久化该字段。

const sampleResult = {
    score: 80,
    label: 'A',
    expectedMultiple: '2.0',
    description: 'desc',
    aiConclusion: 'conclusion',
    dimScores: [90, 80, 70, 60],
    dimensions: [{ name: '技术面', score: 90, weight: 30 }],
    rawData: { prices: new Array(1000).fill({ close: 10 }) },
    ma60Excluded: false,
    updatedAt: '2026-12-10T09:00:00.000Z',
};

test('saveToDB 不再写入 raw_data 列', async () => {
    const queryMock = mock.method(pool, 'query', async () => ({ rows: [] }));
    try {
        await (TrendScoreController as unknown as {
            saveToDB: (symbol: string, result: typeof sampleResult) => Promise<void>;
        }).saveToDB('600519', sampleResult);

        assert.equal(queryMock.mock.calls.length, 1, '应只执行一条 upsert（不再走含 raw_data 的兼容回退）');
        const sql = String(queryMock.mock.calls[0]?.arguments?.[0] ?? '');
        const values = queryMock.mock.calls[0]?.arguments?.[1] as unknown as unknown[];
        assert.ok(!sql.includes('raw_data'), 'SQL 不得包含 raw_data 列');
        assert.equal(values.length, 11, '参数应为 11 个（去掉 raw_data 后）');
    } finally {
        queryMock.mock.restore();
    }
});

test('TrendBatchService 批量 upsert SQL 不含 raw_data', () => {
    assert.ok(!TREND_SCORE_UPSERT_SQL.includes('raw_data'), '批量 upsert SQL 不得包含 raw_data 列');
    const placeholders = TREND_SCORE_UPSERT_SQL.match(/\$\d+/g) ?? [];
    assert.equal(placeholders.length, 11, 'INSERT 参数应为 11 个（UPDATE SET 走 EXCLUDED 引用）');
});
