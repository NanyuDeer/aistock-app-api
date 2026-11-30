/**
 * /api/market-insight 登录态接口测试。
 *
 * 覆盖：鉴权四态（无 token / 过期 / 已吊销 / 通过）+ 数据三态（200 / 404 / 400）。
 * Mock 策略同 insight/internalRouter.spec：mock core/db 的 pool.query，直接取路由 handler。
 *
 * 运行：`node --import tsx --test src/modules/insight/__tests__/marketInsightPublicRouter.spec.ts`
 */
import { describe, it, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import type { NextFunction, Request, Response } from 'express';
import pool from '../../../core/db';
import {
    createMarketInsightPublicRouter,
    requireUser,
    type MarketInsightPublicDeps,
} from '../marketInsightPublicRouter';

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

function req(headers: Record<string, string> = {}, query: Record<string, string> = {}): Request {
    return { headers, query } as unknown as Request;
}

function deps(over: Partial<MarketInsightPublicDeps> = {}): MarketInsightPublicDeps {
    return {
        // 用等价实现替代生产版，避免 import tokenBlacklist 时建 Redis 连接
        extractToken: (r) => {
            const h = r.headers.authorization;
            return typeof h === 'string' && h.startsWith('Bearer ') ? h.slice(7).trim() || undefined : undefined;
        },
        verifyToken: () => ({ jti: 'j1' }),
        isRevoked: async () => false,
        revokedMessage: '登录已失效，请重新登录',
        ...over,
    };
}

interface RouteLayer {
    route?: { path: string; stack: { method: string; handle: unknown }[] };
}

function handlerOf(router: ReturnType<typeof createMarketInsightPublicRouter>): (...a: unknown[]) => unknown {
    const layer = (router as unknown as { stack: RouteLayer[] }).stack.find((l) => l.route?.path === '/');
    assert.ok(layer?.route, 'route / not found');
    const route = layer!.route!.stack.find((r) => r.method === 'get');
    assert.ok(route, 'get / not found');
    return route!.handle as (...a: unknown[]) => unknown;
}

afterEach(() => { mock.restoreAll(); });

describe('requireUser', () => {
    it('没有 token → 401 未登录', async () => {
        const res = makeRes();
        let called = false;
        await requireUser(deps())(req(), res as unknown as Response, (() => { called = true; }) as NextFunction);
        assert.equal(res.statusCode, 401);
        assert.equal(res.body.message, '未登录');
        assert.equal(called, false);
    });

    it('token 校验失败 → 401 登录已过期', async () => {
        const res = makeRes();
        await requireUser(deps({ verifyToken: () => null }))(
            req({ authorization: 'Bearer x' }), res as unknown as Response, (() => {}) as NextFunction,
        );
        assert.equal(res.statusCode, 401);
        assert.equal(res.body.message, '登录已过期');
    });

    it('token 已吊销 → 401', async () => {
        const res = makeRes();
        await requireUser(deps({ isRevoked: async () => true }))(
            req({ authorization: 'Bearer x' }), res as unknown as Response, (() => {}) as NextFunction,
        );
        assert.equal(res.statusCode, 401);
    });

    it('校验通过 → 放行', async () => {
        let called = false;
        await requireUser(deps())(
            req({ authorization: 'Bearer x' }), makeRes() as unknown as Response,
            (() => { called = true; }) as NextFunction,
        );
        assert.equal(called, true);
    });
});

describe('GET /api/market-insight', () => {
    const payload = { date: '2026-11-20', regime: { label: '杀跌去杠杆' }, baseline: [], degraded: [] };

    it('返回研判结果并附 computed_at', async () => {
        mock.method(pool, 'query', (async () => ({
            rows: [{ date: '2026-11-20', payload, spec_version: 'v1', computed_at: '2026-11-30 21:50:00+08' }],
        })) as unknown as typeof pool.query);

        const res = makeRes();
        await handlerOf(createMarketInsightPublicRouter(deps()))(
            req({}, { date: '2026-11-20' }), res as unknown as Response, (() => {}) as NextFunction,
        );
        assert.equal(res.body.code, 200);
        assert.equal(res.body.data!.computed_at, '2026-11-30 21:50:00+08');
        assert.equal((res.body.data!.regime as Record<string, unknown>).label, '杀跌去杠杆');
    });

    it('没有数据 → 404', async () => {
        mock.method(pool, 'query', (async () => ({ rows: [] })) as unknown as typeof pool.query);
        const res = makeRes();
        await handlerOf(createMarketInsightPublicRouter(deps()))(
            req({}, { date: '2016-01-04' }), res as unknown as Response, (() => {}) as NextFunction,
        );
        assert.equal(res.statusCode, 404);
    });

    it('日期非法 → 400 且不查库', async () => {
        let called = false;
        mock.method(pool, 'query', (async () => { called = true; return { rows: [] }; }) as unknown as typeof pool.query);
        const res = makeRes();
        await handlerOf(createMarketInsightPublicRouter(deps()))(
            req({}, { date: '11/20' }), res as unknown as Response, (() => {}) as NextFunction,
        );
        assert.equal(res.statusCode, 400);
        assert.equal(called, false);
    });
});
