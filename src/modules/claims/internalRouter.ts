// src/modules/claims/internalRouter.ts
// 账本读侧 internal API（研判层 / 归因 Agent 专用）：x-internal-token 鉴权
//
// GET /internal/claims?before=YYYY-MM-DD&limit=20
//   按 as_of 倒序列出 claim，并带上结状态（LEFT JOIN claim_verification）。
//   `before` 是**排他**的上界，用于"截至某日能看到什么"的回放；
//   不传则返回最近的。
//
// 【为什么单独一个路由，不塞进 /internal/insight】
//   账本是市场级事实（subject_type=market），不是自选股洞察的附属物；
//   消费方（研判层）应当能按 /internal/claims 直接找到它。
//
// 【为什么 verification 是嵌套对象而不是拍平】
//   "有没有了结"是一个状态，不是一个字段：未了结时 due_date/actual_ret 全都无意义。
//   嵌套后调用方写 `if (claim.verification)` 就够了，不会误读 null 为 0。
import { Router, type Request, type Response } from 'express';
import pool from '../../core/db';

const router: Router = Router();
const INTERNAL_TOKEN = process.env.INTERNAL_API_TOKEN || process.env.INTERNAL_TOKEN || 'change-me-in-production';

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

/** query 安全取 string（Express 5 query 可能为 string | string[] | ParsedQs） */
function queryStr(req: Request, key: string): string {
    const val = req.query[key];
    return Array.isArray(val) ? String(val[0] || '') : typeof val === 'string' ? val : '';
}

function errMsg(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}

/** 未传 → 默认值；非法 → null（调用方回 400，不静默夹取） */
function parseLimit(raw: string): number | null {
    if (raw === '') return DEFAULT_LIMIT;
    if (!/^\d+$/.test(raw)) return null;
    const n = Number(raw);
    return n >= 1 && n <= MAX_LIMIT ? n : null;
}

const LIST_SQL = `
    SELECT c.claim_id, c.subject_type, c.subject_code, c.kind, c.capability,
           c.statement, c.confidence::float8 AS confidence, c.produced_by,
           c.as_of::date::text AS as_of, c.horizon, c.horizon_days, c.source_ref,
           v.due_date::date::text AS v_due_date,
           v.actual_ret::float8   AS v_actual_ret,
           v.is_up                AS v_is_up,
           v.in_iqr               AS v_in_iqr,
           v.claimed_p25::float8  AS v_p25,
           v.claimed_p50::float8  AS v_p50,
           v.claimed_p75::float8  AS v_p75,
           v.claimed_prob_up::float8 AS v_prob_up,
           v.verified_at::text    AS v_verified_at
      FROM claim_ledger c
      LEFT JOIN claim_verification v ON v.claim_id = c.claim_id
     WHERE ($1::date IS NULL OR c.as_of::date < $1::date)
     ORDER BY c.as_of DESC, c.claim_id DESC
     LIMIT $2
`;

interface ClaimRow {
    claim_id: string;
    subject_type: string;
    subject_code: string;
    kind: string;
    capability: string;
    statement: string;
    confidence: number;
    produced_by: string;
    as_of: string;
    horizon: string | null;
    horizon_days: number | null;
    source_ref: string | null;
    v_due_date: string | null;
    v_actual_ret: number | null;
    v_is_up: boolean | null;
    v_in_iqr: boolean | null;
    v_p25: number | null;
    v_p50: number | null;
    v_p75: number | null;
    v_prob_up: number | null;
    v_verified_at: string | null;
}

function toItem(r: ClaimRow): Record<string, unknown> {
    return {
        claim_id: r.claim_id,
        subject_type: r.subject_type,
        subject_code: r.subject_code,
        kind: r.kind,
        capability: r.capability,
        statement: r.statement,
        confidence: r.confidence,
        produced_by: r.produced_by,
        as_of: r.as_of,
        horizon: r.horizon,
        horizon_days: r.horizon_days,
        source_ref: r.source_ref,
        verification: r.v_due_date === null ? null : {
            due_date: r.v_due_date,
            actual_ret: r.v_actual_ret,
            is_up: r.v_is_up,
            in_iqr: r.v_in_iqr,
            claimed_p25: r.v_p25,
            claimed_p50: r.v_p50,
            claimed_p75: r.v_p75,
            claimed_prob_up: r.v_prob_up,
            verified_at: r.v_verified_at,
        },
    };
}

router.use((req, res, next) => {
    if (req.headers['x-internal-token'] !== INTERNAL_TOKEN) {
        res.status(403).json({ code: 403, message: 'Forbidden' });
        return;
    }
    next();
});

/**
 * GET /internal/claims?before=YYYY-MM-DD&limit=20
 * 返回按 as_of 倒序的 claim 列表；`total` 是本次返回条数，不是全表总数。
 */
router.get('/', async (req: Request, res: Response) => {
    const before = queryStr(req, 'before');
    if (before !== '' && !/^\d{4}-\d{2}-\d{2}$/.test(before)) {
        res.status(400).json({ code: 400, message: 'Invalid before — 必须是 YYYY-MM-DD' });
        return;
    }

    const limit = parseLimit(queryStr(req, 'limit'));
    if (limit === null) {
        res.status(400).json({ code: 400, message: `Invalid limit — 必须是 1~${MAX_LIMIT} 的整数` });
        return;
    }

    try {
        const { rows } = await pool.query(LIST_SQL, [before === '' ? null : before, limit]);
        const items = (rows as ClaimRow[]).map(toItem);
        res.json({ code: 200, data: { total: items.length, items } });
    } catch (err: unknown) {
        console.error('[Internal] claims error:', errMsg(err));
        res.status(502).json({ code: 502, message: errMsg(err) });
    }
});

export default router;
