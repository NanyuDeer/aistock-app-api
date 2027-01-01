/**
 * GET /internal/macro/expectation-pit — V1-M1 宏观预期 PIT 只读读数
 *
 * 用例：
 * 1. 缺 cutoff → 400（cutoff 不设默认值：默认「现在」会让回放前视）
 * 2. period 非 YYYY-MM → 400；cutoff 非 ISO → 400
 * 3. 带 token 的正常请求 → 200，且只返回 cutoff 前已收到的观测
 * 4. 无 token → 401（沿用 router 级 verifyInternalToken，本批未改动鉴权）
 * 5. 查询异常 → 502
 *
 * Mock 策略：monkey-patch `core/db` 的 pool.query（路由持有同一 pool 对象引用）。
 */
import { describe, it, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'http';
import type { AddressInfo } from 'net';
import express, { type Express } from 'express';
import pool from '../../db';
import redis from '../../redis';
import { macroRouter } from '../macroRouter';
import internalRouter from '../internal';

const INTERNAL_TOKEN =
    process.env.INTERNAL_API_TOKEN || process.env.INTERNAL_TOKEN || 'change-me-in-production';

interface CallResult {
    status: number;
    json: { code?: number; data?: Record<string, unknown>; message?: string } | null;
}

function buildApp(): Express {
    const app = express();
    app.use(express.json());
    app.use('/internal', internalRouter);
    app.use('/api/macro', macroRouter);
    return app;
}

function call(app: Express, path: string, token: string | null = INTERNAL_TOKEN): Promise<CallResult> {
    return new Promise((resolve, reject) => {
        const server = app.listen(0, '127.0.0.1', () => {
            const addr = server.address() as AddressInfo;
            const headers: Record<string, string> = {};
            if (token !== null) headers['X-Internal-Token'] = token;
            const req = http.request(
                { method: 'GET', hostname: '127.0.0.1', port: addr.port, path, headers },
                (res) => {
                    const chunks: Buffer[] = [];
                    res.on('data', (chunk: Buffer) => chunks.push(chunk));
                    res.on('end', () => {
                        server.close();
                        const text = Buffer.concat(chunks).toString('utf8');
                        let json: CallResult['json'] = null;
                        try {
                            json = JSON.parse(text) as CallResult['json'];
                        } catch {
                            /* not JSON */
                        }
                        resolve({ status: res.statusCode ?? 0, json });
                    });
                    res.on('error', (err) => {
                        server.close();
                        reject(err);
                    });
                },
            );
            req.on('error', (err) => {
                server.close();
                reject(err);
            });
            req.end();
        });
        server.on('error', reject);
    });
}

/* eslint-disable @typescript-eslint/no-explicit-any */
const originalQuery = (pool as any).query.bind(pool);

const ROW = {
    id: '101',
    item_id: '1599940',
    series_key: 'CN111275',
    indicator: 'CN_CPI_YOY',
    period: '2026-11',
    observed_at: new Date('2026-12-09T12:47:00.000Z'),
    public_date: new Date('2026-12-09T01:30:00.000Z'),
    forecast_value: '0.6',
    actual_value: '0.6',
    revised_value: null,
    previous_value: '0.7',
    unit: '%',
    source_ref: 'wscn:macrodatas:1599940',
};

/**
 * 假库：按真实的两段查询语义应答。
 *  - `SELECT DISTINCT item_id` → 返回目标期间的 item_id
 *  - 其余 SELECT → 返回该 item 的可见观测行
 */
function stubQuery(result: { rows: unknown[] } | Error): void {
    (pool as any).query = (sql: string) => {
        if (result instanceof Error) return Promise.reject(result);
        if (sql.includes('SELECT DISTINCT item_id')) {
            const itemIds = [...new Set(result.rows.map((row) => (row as { item_id?: unknown }).item_id))];
            return Promise.resolve({ rows: itemIds.map((itemId) => ({ item_id: itemId })) });
        }
        return Promise.resolve(result);
    };
}
/* eslint-enable @typescript-eslint/no-explicit-any */

afterEach(() => {
    (pool as any).query = originalQuery;
});

after(() => {
    // 防进程挂起：CacheService 在模块加载时建了未 unref 的定时器。
    redis.disconnect();
});

const BASE = '/internal/macro/expectation-pit';

describe('GET /internal/macro/expectation-pit', () => {
    it('缺 cutoff → 400', async () => {
        const result = await call(buildApp(), `${BASE}?indicator=CN_CPI_YOY&period=2026-11`);
        assert.equal(result.status, 400);
        assert.match(result.json?.message ?? '', /cutoff is required/);
    });

    it('period 非合法 YYYY-MM → 400', async () => {
        for (const period of ['2026-11-01', '2026-13', '2026-00', '2026-1']) {
            const result = await call(
                buildApp(),
                `${BASE}?indicator=CN_CPI_YOY&period=${period}&cutoff=2026-12-09T21:02:00%2B08:00`,
            );
            assert.equal(result.status, 400, `period=${period} 应 400`);
            assert.match(result.json?.message ?? '', /invalid period/);
        }
    });

    it('cutoff 非法 → 400（无时区 / 纯日期 / 不存在的日历日 / 乱码）', async () => {
        for (const cutoff of [
            '2026-12-09T21:02:00', // 无时区
            '2026-12-09', // 纯日期
            '2026-02-30T00:00:00Z', // 不存在的日历日
            'not-a-time',
        ]) {
            const result = await call(
                buildApp(),
                `${BASE}?indicator=CN_CPI_YOY&period=2026-11&cutoff=${encodeURIComponent(cutoff)}`,
            );
            assert.equal(result.status, 400, `cutoff=${cutoff} 应 400`);
            assert.match(result.json?.message ?? '', /invalid cutoff/);
        }
    });

    it('缺 indicator → 400', async () => {
        const result = await call(buildApp(), `${BASE}?period=2026-11&cutoff=2026-12-09T21:02:00%2B08:00`);
        assert.equal(result.status, 400);
        assert.match(result.json?.message ?? '', /indicator is required/);
    });

    it('正常请求 → 200 且只投影 cutoff 前的观测（真实 11月CPI 样本形状）', async () => {
        stubQuery({ rows: [ROW] });
        const result = await call(
            buildApp(),
            `${BASE}?indicator=CN_CPI_YOY&period=2026-11&cutoff=2026-12-09T21:02:00%2B08:00`,
        );
        assert.equal(result.status, 200);
        assert.equal(result.json?.code, 200);
        const data = result.json?.data as Record<string, unknown>;
        assert.equal(data.indicator, 'CN_CPI_YOY');
        assert.equal(data.visible_rows, 1);
        assert.equal(data.post_hoc, true);
        assert.deepEqual(
            (data.projection as { allowed: boolean }).allowed,
            false,
        );
        const blockers = (data.projection as { blockers: string[] }).blockers;
        assert.ok(blockers.includes('actual_release_time_unproven'));
        assert.ok(blockers.includes('first_actual_unverified'));
        // 禁止把观测时刻当 published_at：响应里根本没有 published_at 字段
        assert.equal('published_at' in data, false);
    });

    it('无 token → 403（沿用 router 级 verifyInternalToken，本批未改动鉴权）', async () => {
        stubQuery({ rows: [ROW] });
        const result = await call(
            buildApp(),
            `${BASE}?indicator=CN_CPI_YOY&period=2026-11&cutoff=2026-12-09T21:02:00%2B08:00`,
            null,
        );
        assert.equal(result.status, 403);
        assert.equal(result.json?.code, 403);
    });

    it('查询异常 → 502', async () => {
        stubQuery(new Error('db down'));
        const result = await call(
            buildApp(),
            `${BASE}?indicator=CN_CPI_YOY&period=2026-11&cutoff=2026-12-09T21:02:00%2B08:00`,
        );
        assert.equal(result.status, 502);
        assert.match(result.json?.message ?? '', /db down/);
    });
});

describe('GET /api/macro/expectations', () => {
    const path = '/api/macro/expectations';
    it('显式 cutoff 不允许退回当前值，校验时区、重复参数和 N', async () => {
        for (const input of ['cutoff=', 'cutoff=2026-12-09', 'cutoff=a&cutoff=b', 'n=1', 'n=31', 'n=3.5']) {
            assert.equal((await call(buildApp(), path + '?' + input, null)).status, 400);
        }
    });

    it('默认当前视图允许标记补跑，显式时点忽略外部 live 参数且排除补跑', async () => {
        const calls: unknown[][] = [];
        pool.query = (async (_sql: string, params: unknown[]) => {
            calls.push(params);
            return { rows: [{ ...ROW, selected: ROW.indicator, is_backfill: params[3], importance: 4 }] };
        }) as typeof pool.query;
        const current = await call(buildApp(), path, null);
        assert.equal(current.status, 200);
        const first = (result: CallResult) => (result.json?.data?.items as Record<string, unknown>[])[0];
        assert.equal(first(current).isBackfill, true);
        assert.equal(first(current).revision, 'insufficient');
        const past = await call(buildApp(), path + '?cutoff=2026-12-09T20:47:00%2B08:00&n=4&live=true', null);
        assert.equal(past.status, 200);
        assert.equal(first(past).gap, 0);
        assert.equal(first(past).isBackfill, false);
        assert.equal(first(past).publicDate, ROW.public_date.toISOString());
        assert.equal(first(past).observedAt, ROW.observed_at.toISOString());
        assert.equal(calls[1][1], ROW.observed_at.toISOString());
        assert.equal(calls[1][4], 4);
    });

    it('数据库不可用返回 503，与成功但无观测区分', async () => {
        stubQuery({ rows: [] });
        assert.deepEqual((await call(buildApp(), path, null)).json?.data?.items, []);
        stubQuery(new Error('unavailable'));
        assert.equal((await call(buildApp(), path, null)).status, 503);
    });

    it('初请失业金按周末日期查询，月度指标仍按月校验', async () => {
        stubQuery({ rows: [] });
        const query = (period: string) => call(buildApp(),
            BASE + '?indicator=US_JOBLESS&cutoff=2026-12-11T00:00:00Z&period=' + period);
        assert.equal((await query('2026-12-05')).status, 200);
        assert.equal((await query('2026-12')).status, 400);
    });
});
