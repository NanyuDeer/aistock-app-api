// src/modules/insight/marketInsightPublicRouter.ts
// 市场洞见研判结果：登录态公开接口（前端洞见卡用）
//
// GET /api/market-insight?date=YYYY-MM-DD
//   不传 date 取最新一天；无数据 404（前端据此隐藏状态行/位置区块）。
//
// 【为什么不复用 /internal/market-insight】
//   那个走 x-internal-token，前端拿不到。这里的鉴权是用户 token（Bearer/Cookie），
//   与 asrController 同一套：extract → verify → revoked，fail closed。
import { Router, type NextFunction, type Request, type Response } from 'express';
import { loadInsight } from './marketInsightStore';

export interface MarketInsightPublicDeps {
    /** 从请求里取用户 token（Bearer 优先、Cookie 兜底） */
    extractToken: (req: Request) => string | undefined;
    /** 校验用户 token，失败返回 null（生产实现是 verifyJwt） */
    verifyToken: (token: string) => { jti?: string } | null;
    /** token 是否已吊销 */
    isRevoked: (jti?: string) => Promise<boolean>;
    /** 吊销时的提示文案（生产由 tokenBlacklist 提供） */
    revokedMessage?: string;
}

/**
 * 生产依赖。
 *
 * 【为什么延迟 require】
 *   `tokenBlacklist` 在模块加载时就会建 Redis 连接；把它放在模块顶层，
 *   任何 import 本文件的单测都会被一个空闲的 Redis 句柄挂住（实测挂 60s 不退出）。
 *   单测只关心路由逻辑，不该为这个连接付出代价。
 */
export function productionDeps(): MarketInsightPublicDeps {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { verifyJwt } = require('../../shared/utils/jwt') as typeof import('../../shared/utils/jwt');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { extractTokenFromRequest, isTokenRevoked, REVOKED_MESSAGE } =
        require('../../shared/utils/tokenBlacklist') as typeof import('../../shared/utils/tokenBlacklist');
    return {
        extractToken: extractTokenFromRequest,
        verifyToken: (token: string) => {
            const payload = verifyJwt(token, process.env.JWT_SECRET || '');
            return payload ? (payload as { jti?: string }) : null;
        },
        isRevoked: (jti?: string) => isTokenRevoked(jti),
        revokedMessage: REVOKED_MESSAGE,
    } as MarketInsightPublicDeps;
}

function queryStr(req: Request, key: string): string {
    const val = req.query[key];
    return Array.isArray(val) ? String(val[0] || '') : typeof val === 'string' ? val : '';
}

/** 登录态校验：extract → verify → revoked（fail closed，与 asrController 同源） */
export function requireUser(deps: MarketInsightPublicDeps) {
    return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
        const token = deps.extractToken(req);
        if (!token) {
            res.status(401).json({ code: 401, message: '未登录' });
            return;
        }
        const payload = deps.verifyToken(token);
        if (!payload) {
            res.status(401).json({ code: 401, message: '登录已过期' });
            return;
        }
        if (await deps.isRevoked(payload.jti)) {
            res.status(401).json({ code: 401, message: deps.revokedMessage ?? '登录已失效，请重新登录' });
            return;
        }
        next();
    };
}

export function createMarketInsightPublicRouter(deps: MarketInsightPublicDeps): Router {
    const router: Router = Router();
    router.use(requireUser(deps));

    router.get('/', async (req: Request, res: Response) => {
        const date = queryStr(req, 'date');
        if (date !== '' && !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
            res.status(400).json({ code: 400, message: 'Invalid date — 必须是 YYYY-MM-DD' });
            return;
        }

        try {
            const row = await loadInsight(date === '' ? null : date);
            if (row === null) {
                res.status(404).json({ code: 404, message: date === '' ? '暂无研判结果' : `No insight for ${date}` });
                return;
            }
            res.json({ code: 200, data: { ...row.payload, computed_at: row.computedAt } });
        } catch (err: unknown) {
            console.error('[API] market-insight error:', err instanceof Error ? err.message : String(err));
            res.status(502).json({ code: 502, message: '研判数据暂不可用' });
        }
    });

    return router;
}
