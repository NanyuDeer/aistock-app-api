/**
 * /internal/market-insight 读接口测试（mock pool.query，绕过鉴权中间件）。
 *
 * 运行：`node --import tsx --test src/modules/insight/__tests__/marketInsightRouter.spec.ts`
 */
import { describe, it, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import type { NextFunction, Request, Response } from 'express';
import pool from '../../../core/db';
import * as routerNs from '../marketInsightRouter';

const nsDefault = (routerNs as unknown as { default: unknown }).default;
const router = (
    typeof nsDefault === 'function'
        ? nsDefault
        : (nsDefault as { default: unknown }).default
) as { stack: RouteLayer[] };

interface RouteLayer {
    route?: { path: string; stack: { method: string; handle: unknown }[] };
}

function getHandler(path: string, method: 'get'): (...args: unknown[]) => unknown {
    const layer = router.stack.find((l: RouteLayer) => l.route?.path === path);
    assert.ok(layer?.route, `route ${path} not found`);
    const routeLayer = layer.route!.stack.find((r) => r.method === method);
    assert.ok(routeLayer, `method ${method} ${path} not found`);
    return routeLayer.handle as (...args: unknown[]) => unknown;
}

interface FakeRes {
    statusCode: number;
    body: { code: number; data?: Record<string, unknown>; message?: string };
    status(code: number): FakeRes;
    json(body: unknown): void;
}

function makeRes(): FakeRes {
    const res: FakeRes = {
        statusCode: 0,
        body: undefined as never,
        status(this: FakeRes, code: number): FakeRes { this.statusCode = code; return this; },
        json(this: FakeRes, body: unknown): void { this.body = body as FakeRes['body']; },
    };
    return res;
}

const next: NextFunction = () => {};

const PAYLOAD = {
    date: '2026-11-20',
    phenomenon: '全市场 5,572 只有成交…',
    position: { breadth: '窄', vol: '高波动', margin: '低杠杆', summary: '窄 + 高波动 + 低杠杆' },
    baseline: [{ cell: 'breadth0/ew_all/h20', text: '…', n_eff: 42 }],
    constraint: '两融仍在出清…',
    invalidation: ['涨停家数回落到 100 家以下'],
    degraded: [],
    spec_version: 'v1',
};

afterEach(() => { mock.restoreAll(); });

describe('GET /internal/market-insight', () => {
    it('指定日期：返回 payload 并附 computed_at', async () => {
        mock.method(pool, 'query', (async () => ({
            rows: [{ date: '2026-11-20', payload: PAYLOAD, spec_version: 'v1', computed_at: '2026-11-30 19:20:00+08' }],
        })) as unknown as typeof pool.query);

        const handler = getHandler('/', 'get') as (req: Request, res: Response, nxt: NextFunction) => Promise<void>;
        const res = makeRes();
        await handler({ query: { date: '2026-11-20' } } as unknown as Request, res as unknown as Response, next);

        assert.equal(res.body.code, 200);
        assert.equal(res.body.data!.phenomenon, PAYLOAD.phenomenon);
        assert.equal(res.body.data!.computed_at, '2026-11-30 19:20:00+08');
    });

    it('不传日期：取最新一天', async () => {
        let sql = '';
        mock.method(pool, 'query', (async (text: string) => {
            sql = String(text);
            return { rows: [{ date: '2026-11-20', payload: PAYLOAD, spec_version: 'v1', computed_at: null }] };
        }) as unknown as typeof pool.query);

        const handler = getHandler('/', 'get') as (req: Request, res: Response, nxt: NextFunction) => Promise<void>;
        const res = makeRes();
        await handler({ query: {} } as unknown as Request, res as unknown as Response, next);

        assert.ok(sql.includes('ORDER BY trade_date DESC LIMIT 1'));
        assert.equal(res.body.code, 200);
    });

    it('没有记录回 404', async () => {
        mock.method(pool, 'query', (async () => ({ rows: [] })) as unknown as typeof pool.query);
        const handler = getHandler('/', 'get') as (req: Request, res: Response, nxt: NextFunction) => Promise<void>;
        const res = makeRes();
        await handler({ query: { date: '2016-01-04' } } as unknown as Request, res as unknown as Response, next);
        assert.equal(res.statusCode, 404);
    });

    it('日期格式非法回 400 且不查库', async () => {
        let called = false;
        mock.method(pool, 'query', (async () => { called = true; return { rows: [] }; }) as unknown as typeof pool.query);
        const handler = getHandler('/', 'get') as (req: Request, res: Response, nxt: NextFunction) => Promise<void>;
        const res = makeRes();
        await handler({ query: { date: '2026/11/20' } } as unknown as Request, res as unknown as Response, next);
        assert.equal(res.statusCode, 400);
        assert.equal(called, false);
    });
});
