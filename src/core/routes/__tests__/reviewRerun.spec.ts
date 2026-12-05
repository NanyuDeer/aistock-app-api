/**
 * Review Rerun 只读接口测试（G13）
 *
 * 覆盖：
 * 1. GET /api/agent/review-rerun 列出 review_rerun 行（date + content 展开）；
 * 2. GET /api/agent/review-rerun/:date 严格按日期读取，无数据返回 null，不降级到最近一份；
 * 3. 非法日期 400；
 * 4. review_rerun 已加入 VALID_REPORT_TYPES，且 TTL 为 90 天（不被 03:00 清理提前删）。
 *
 * Mock strategy：覆写 pool.query（与 event_conduction.spec 同源），不触达真实 DB。
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'http';
import type { AddressInfo } from 'net';
import express, { type Express } from 'express';
import pool from '../../db';
import redis from '../../redis';
import { publicRouter, VALID_REPORT_TYPES, getReportTtlDays } from '../internal';

interface MockCall {
    sql: string;
    params: unknown[];
}

/* eslint-disable @typescript-eslint/no-explicit-any */
const originalQuery = pool.query.bind(pool) as any;
let mockCalls: MockCall[] = [];

const RERUN_CONTENT = {
    schema_version: 'review_rerun.v1',
    date: '2026-12-02',
    discovery: { before: 'no_phenomenon', after: 'detected(broad_rally)' },
    baseline: {
        status: 'confirmed',
        primary: 'industry_technology_supply',
        candidates: 4,
        evidence: 0,
        revisions: 0,
        summary: '旧链摘要',
    },
    candidate: {
        status: 'hypothesis',
        primary: null,
        candidates: 4,
        evidence: 5,
        revisions: 3,
        summary: '新链摘要',
    },
    note: '只读回放，不覆盖历史 review 报告',
};

(pool as any).query = function (sql: string, ...rest: unknown[]): Promise<{ rows: unknown[] }> {
    const params = rest.length === 1 && Array.isArray(rest[0]) ? rest[0] : rest;
    mockCalls.push({ sql, params });
    if (/FROM agent_analysis_reports/i.test(sql)) {
        const isReviewRerun = params[0] === 'review_rerun' || /review_rerun/i.test(sql);
        if (!isReviewRerun) {
            return Promise.resolve({ rows: [] });
        }
        if (/LIMIT \$1/i.test(sql)) {
            return Promise.resolve({
                rows: [
                    {
                        report_date: '2026-12-02 00:00:00+08',
                        content: RERUN_CONTENT,
                        created_at: new Date('2026-12-05T10:00:00Z'),
                    },
                ],
            });
        }
        if (params[1] === '2026-12-02T00:00:00+08:00') {
            return Promise.resolve({
                rows: [
                    {
                        id: 1,
                        report_type: 'review_rerun',
                        report_date: '2026-12-02 00:00:00+08',
                        content: RERUN_CONTENT,
                        data_source: 'frozen_snapshot_rerun',
                        status: 'completed',
                        generation_time_ms: 12000,
                        model_version: 'test',
                        created_at: new Date('2026-12-05T10:00:00Z'),
                    },
                ],
            });
        }
        return Promise.resolve({ rows: [] });
    }
    return Promise.resolve({ rows: [] });
};
/* eslint-enable @typescript-eslint/no-explicit-any */

function get(port: number, path: string) {
    return new Promise<{ status: number; json: any }>((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, method: 'GET', path }, (res) => {
            let data = '';
            res.on('data', (chunk) => (data += chunk));
            res.on('end', () => resolve({ status: res.statusCode ?? 0, json: JSON.parse(data || '{}') }));
        });
        req.on('error', reject);
        req.end();
    });
}

describe('review_rerun public API', () => {
    let server: ReturnType<Express['listen']>;
    let port = 0;

    before(async () => {
        const app = express();
        app.use('/api/agent', publicRouter);
        server = app.listen(0, '127.0.0.1');
        await new Promise<void>((resolve) => server.on('listening', () => resolve()));
        port = (server.address() as AddressInfo).port;
    });

    after(async () => {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        ;(pool as any).query = originalQuery;
        await redis.quit().catch(() => undefined);
    });

    it('review_rerun 已加入白名单且 TTL=90 天', () => {
        assert.ok(VALID_REPORT_TYPES.includes('review_rerun'));
        assert.equal(getReportTtlDays('review_rerun'), 90);
        assert.equal(getReportTtlDays('review'), 7);
    });

    it('GET /review-rerun 返回日期与新旧链字段', async () => {
        const res = await get(port, '/api/agent/review-rerun');
        assert.equal(res.status, 200);
        assert.equal(res.json.code, 0);
        const item = res.json.data.items[0];
        assert.equal(item.date, '2026-12-02');
        assert.equal(item.baseline.status, 'confirmed');
        assert.equal(item.candidate.status, 'hypothesis');
        assert.equal(item.candidate.revisions, 3);
    });

    it('GET /review-rerun/:date 严格按日期返回；无数据不回退最近一份', async () => {
        const hit = await get(port, '/api/agent/review-rerun/2026-12-02');
        assert.equal(hit.status, 200);
        assert.equal(hit.json.data.report_type, 'review_rerun');
        assert.equal(hit.json.data.content.date, '2026-12-02');

        const miss = await get(port, '/api/agent/review-rerun/2026-12-01');
        assert.equal(miss.status, 200);
        assert.equal(miss.json.data, null);
    });

    it('GET /review-rerun/:date 非法日期返回 400', async () => {
        const bad = await get(port, '/api/agent/review-rerun/20261202');
        assert.equal(bad.status, 400);
    });
});
