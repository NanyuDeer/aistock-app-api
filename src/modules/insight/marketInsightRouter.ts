// src/modules/insight/marketInsightRouter.ts
// 市场洞见研判层读接口（内部）：x-internal-token 鉴权
//
// GET /internal/market-insight?date=YYYY-MM-DD
//   返回当日结构化洞察（现象/位置/基线/约束/失效条件）。不传 date 取最新一天。
//
// 【为什么单独一个路由，不塞进 /internal/insight】
//   研判层是市场级的（subject=ALL），与自选股洞察无关；消费方（前端 / 内部工具）
//   应当能按路径直接找到它。
import { Router, type Request, type Response } from 'express';
import pool from '../../core/db';

const router: Router = Router();
const INTERNAL_TOKEN = process.env.INTERNAL_API_TOKEN || process.env.INTERNAL_TOKEN || 'change-me-in-production';

function queryStr(req: Request, key: string): string {
    const val = req.query[key];
    return Array.isArray(val) ? String(val[0] || '') : typeof val === 'string' ? val : '';
}

function errMsg(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}

router.use((req, res, next) => {
    if (req.headers['x-internal-token'] !== INTERNAL_TOKEN) {
        res.status(403).json({ code: 403, message: 'Forbidden' });
        return;
    }
    next();
});

router.get('/', async (req: Request, res: Response) => {
    const date = queryStr(req, 'date');
    if (date !== '' && !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        res.status(400).json({ code: 400, message: 'Invalid date — 必须是 YYYY-MM-DD' });
        return;
    }

    try {
        const { rows } = date === ''
            ? await pool.query(
                `SELECT trade_date::text AS date, payload, spec_version, computed_at::text AS computed_at
                   FROM market_insight_daily ORDER BY trade_date DESC LIMIT 1`,
            )
            : await pool.query(
                `SELECT trade_date::text AS date, payload, spec_version, computed_at::text AS computed_at
                   FROM market_insight_daily WHERE trade_date = $1::date`,
                [date],
            );

        if (rows.length === 0) {
            res.status(404).json({ code: 404, message: date === '' ? '暂无研判结果' : `No insight for ${date}` });
            return;
        }
        const row = rows[0];
        res.json({
            code: 200,
            data: { ...row.payload, computed_at: row.computed_at },
        });
    } catch (err: unknown) {
        console.error('[Internal] market-insight error:', errMsg(err));
        res.status(502).json({ code: 502, message: errMsg(err) });
    }
});

export default router;
