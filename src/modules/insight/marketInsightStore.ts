/**
 * 研判结果读取（internal 与登录态公开接口共用）。
 *
 * 抽出来是为了让两个路由对同一张表的读法只有一处：
 * internal 给 Python/运维，/api 给前端，任何一方改口径另一方都会跟着变，不会漂。
 */
import pool from '../../core/db';

export interface StoredInsight {
    date: string;
    payload: Record<string, unknown>;
    specVersion: string;
    computedAt: string | null;
}

const SELECT = `SELECT trade_date::text AS date, payload, spec_version, computed_at::text AS computed_at
                  FROM market_insight_daily`;

export async function loadInsight(date: string | null): Promise<StoredInsight | null> {
    const { rows } = date === null
        ? await pool.query(`${SELECT} ORDER BY trade_date DESC LIMIT 1`)
        : await pool.query(`${SELECT} WHERE trade_date = $1::date`, [date]);
    if (rows.length === 0) return null;
    const r = rows[0];
    return {
        date: r.date,
        payload: r.payload as Record<string, unknown>,
        specVersion: r.spec_version,
        computedAt: r.computed_at ?? null,
    };
}
