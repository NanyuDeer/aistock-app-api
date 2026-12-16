import pool from '../../core/db'

/**
 * 经济日历（任务 2 · 2027 J.P.Morgan 经济日历接入）。
 *
 * 表 economic_calendar 由 044_economic_calendar.sql 迁移建出，数据由
 * 044_economic_calendar_2027_data.sql 导入。本服务只做「读」——
 * 供 agent-py 的节奏卡 break_signals 和晨报「本周关注」查询。
 *
 * 注意（任务书红线）：
 * - 只做「预告」，不承载真实值；不写回 actual/forecast。
 * - time_precision 只有 day/exact 两种；day 精度禁止前端渲染成具体时刻。
 */
export interface EconomicCalendarRow {
  id: number
  event_key: string
  title_raw: string
  country: string
  importance: number
  event_date: string
  time_precision: 'day' | 'exact'
  event_time: string | null
  timezone: string
  source: string
}

/** 查询 [dateFrom, dateTo] 区间内的经济日历条目，按日期、重要度降序。 */
export async function listEconomicCalendar(
  dateFrom: string,
  dateTo: string,
  importanceMin?: number,
): Promise<EconomicCalendarRow[]> {
  const params: unknown[] = [dateFrom, dateTo]
  let sql = `SELECT id, event_key, title_raw, country, importance,
                    to_char(event_date, 'YYYY-MM-DD') AS event_date,
                    time_precision, to_char(event_time, 'HH24:MI') AS event_time,
                    timezone, source
             FROM economic_calendar
             WHERE event_date BETWEEN $1 AND $2`
  if (importanceMin !== undefined) {
    params.push(importanceMin)
    sql += ` AND importance >= $${params.length}`
  }
  sql += ' ORDER BY event_date ASC, importance DESC, event_key ASC'
  const result = await pool.query<EconomicCalendarRow>(sql, params)
  return result.rows
}
