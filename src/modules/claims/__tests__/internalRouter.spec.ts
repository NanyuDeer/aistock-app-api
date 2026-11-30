/**
 * /internal/claims 读侧测试。
 *
 * Mock 策略沿用 `insight/__tests__/internalRouter.spec.ts`：mock `core/db` 的 pool.query，
 * 通过 router.stack 直接取 handler（绕过 x-internal-token 中间件）。
 *
 * 运行：`node --import tsx --test src/modules/claims/__tests__/internalRouter.spec.ts`
 */
import { describe, it, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import type { NextFunction, Request, Response } from 'express';
import pool from '../../../core/db';
import * as routerNs from '../internalRouter';

// tsx CJS/ESM 加载差异：CJS 下 default 即 router；ESM 下 default 指向 module.exports={default: router}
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
    assert.ok(layer?.route, `route ${path} not found in router stack`);
    const routeLayer = layer.route!.stack.find(r => r.method === method);
    assert.ok(routeLayer, `method ${method} ${path} not found`);
    return routeLayer.handle as (...args: unknown[]) => unknown;
}

interface FakeRes {
    statusCode: number;
    body: { code: number; data?: { total: number; items: Record<string, unknown>[] }; message?: string };
    status(code: number): FakeRes;
    json(body: unknown): void;
}

function makeRes(): FakeRes {
    const res: FakeRes = {
        statusCode: 0,
        body: undefined as never,
        status(this: FakeRes, code: number): FakeRes {
            this.statusCode = code;
            return this;
        },
        json(this: FakeRes, body: unknown): void {
            this.body = body as FakeRes['body'];
        },
    };
    return res;
}

const next: NextFunction = () => {};

const ROW_VERIFIED = {
    claim_id: 'cl_20261125_ALL_trend_s3',
    subject_type: 'market',
    subject_code: 'ALL',
    kind: 'trend',
    capability: 'trend',
    statement: '广度低档下…',
    confidence: 0.596,
    produced_by: 's3_baseline@v1',
    as_of: '2026-11-25',
    horizon: 'mid',
    horizon_days: 20,
    source_ref: null,
    v_due_date: '2026-12-23',
    v_actual_ret: 0.0312,
    v_is_up: true,
    v_in_iqr: true,
    v_p25: -0.0257,
    v_p50: 0.0134,
    v_p75: 0.0637,
    v_prob_up: 0.596,
    v_verified_at: '2026-12-23 16:00:00+08',
};

const ROW_PENDING = {
    ...ROW_VERIFIED,
    claim_id: 'cl_20261126_ALL_trend_s3',
    as_of: '2026-11-26',
    v_due_date: null,
    v_actual_ret: null,
    v_is_up: null,
    v_in_iqr: null,
    v_p25: null,
    v_p50: null,
    v_p75: null,
    v_prob_up: null,
    v_verified_at: null,
};

afterEach(() => {
    mock.restoreAll();
});

describe('GET /internal/claims', () => {
    it('已了结与未了结分别映射：verification 为 null 或完整对象', async () => {
        mock.method(pool, 'query', (async () => ({ rows: [ROW_PENDING, ROW_VERIFIED] })) as unknown as typeof pool.query);

        const handler = getHandler('/', 'get') as (req: Request, res: Response, nxt: NextFunction) => Promise<void>;
        const req = { query: {} } as unknown as Request;
        const res = makeRes();
        await handler(req, res as unknown as Response, next);

        assert.equal(res.statusCode, 0); // 未调用 status()
        assert.equal(res.body.code, 200);
        assert.equal(res.body.data!.total, 2);

        const [pending, verified] = res.body.data!.items;
        assert.equal(pending.claim_id, 'cl_20261126_ALL_trend_s3');
        assert.equal(pending.verification, null);
        assert.equal((verified.verification as Record<string, unknown>).is_up, true);
        assert.equal((verified.verification as Record<string, unknown>).claimed_p50, 0.0134);
    });

    it('before 与 limit 原样传给 SQL', async () => {
        let captured: unknown[] = [];
        mock.method(pool, 'query', (async (_sql: string, params: unknown[]) => {
            captured = params;
            return { rows: [] };
        }) as unknown as typeof pool.query);

        const handler = getHandler('/', 'get') as (req: Request, res: Response, nxt: NextFunction) => Promise<void>;
        const req = { query: { before: '2026-11-28', limit: '5' } } as unknown as Request;
        const res = makeRes();
        await handler(req, res as unknown as Response, next);

        assert.deepEqual(captured, ['2026-11-28', 5]);
        assert.equal(res.body.data!.total, 0);
    });

    it('不传 before 时参数为 null，limit 默认 20', async () => {
        let captured: unknown[] = [];
        mock.method(pool, 'query', (async (_sql: string, params: unknown[]) => {
            captured = params;
            return { rows: [] };
        }) as unknown as typeof pool.query);

        const handler = getHandler('/', 'get') as (req: Request, res: Response, nxt: NextFunction) => Promise<void>;
        const res = makeRes();
        await handler({ query: {} } as unknown as Request, res as unknown as Response, next);

        assert.deepEqual(captured, [null, 20]);
    });

    it('非法 before 回 400 且不查库', async () => {
        let called = false;
        mock.method(pool, 'query', (async () => { called = true; return { rows: [] }; }) as unknown as typeof pool.query);

        const handler = getHandler('/', 'get') as (req: Request, res: Response, nxt: NextFunction) => Promise<void>;
        const res = makeRes();
        await handler({ query: { before: '2026/11/28' } } as unknown as Request, res as unknown as Response, next);

        assert.equal(res.statusCode, 400);
        assert.equal(res.body.code, 400);
        assert.equal(called, false);
    });

    for (const bad of ['0', '101', 'abc', '1.5']) {
        it(`非法 limit=${bad} 回 400`, async () => {
            const handler = getHandler('/', 'get') as (req: Request, res: Response, nxt: NextFunction) => Promise<void>;
            const res = makeRes();
            await handler({ query: { limit: bad } } as unknown as Request, res as unknown as Response, next);
            assert.equal(res.statusCode, 400);
        });
    }

    it('查询失败回 502', async () => {
        mock.method(pool, 'query', (async () => { throw new Error('db down'); }) as unknown as typeof pool.query);

        const handler = getHandler('/', 'get') as (req: Request, res: Response, nxt: NextFunction) => Promise<void>;
        const res = makeRes();
        await handler({ query: {} } as unknown as Request, res as unknown as Response, next);

        assert.equal(res.statusCode, 502);
        assert.equal(res.body.message, 'db down');
    });
});
