-- 044: 2027 经济日历表（任务 2 · 经济日历接入）
--
-- 数据源：J.P.Morgan Economic Calendar 2027（PDF，美国经济指标与国债拍卖发布日期）
-- 用途：给节奏卡的「打破条件」expected_at 和晨报「本周关注」提供日期依据。
--
-- 边界（三条，务必守住）：
--   1. 只做「预告」，不做 PIT 判断：第三方日历且只有日粒度，无法证明「当时市场知道什么」。
--   2. 不写回真实值：不建 actual/forecast/revision/status 字段（真实值归任务 4 动态预期库管）。
--   3. 不污染 event_calendar.py：本表是新表，与既有事件日历语义不同
--      （那边是「已发生事件」，本表是「尚未发生的预告」），不共用 event_key 命名空间。
--
-- time_precision 是本表最重要的字段：
--   day   = 只知道当天（本批 2027 数据按日粒度录入）；
--   exact = 知道具体时刻（event_time 才非空）。
--   禁止把 day 精度的条目当作 exact 使用 —— 否则前端会把「未知时刻」渲染成具体时间，
--   PIT 纪律就废了。
--
-- 时间口径：J.P.Morgan 原文时间均为美国东部时间（ET）。
--   2027 年美国夏令时为 3 月 14 日至 11 月 7 日：其间美东 8:30am = 北京时间 20:30；
--   其余时间美东 8:30am = 北京时间 21:30。本表存美东日期，timezone 固定 America/New_York。
--
-- 执行：psql "$DATABASE_URL" -f src/db/migrations/044_economic_calendar.sql
-- 回滚：DROP TABLE economic_calendar;（本表仅预告数据，重跑可重建）

CREATE TABLE IF NOT EXISTS economic_calendar (
    id              BIGSERIAL    PRIMARY KEY,
    event_key       VARCHAR(64)  NOT NULL,   -- 归一化键，如 US_FOMC / US_CPI
    title_raw       TEXT         NOT NULL,
    country         VARCHAR(16)  NOT NULL,
    importance      SMALLINT     NOT NULL DEFAULT 3,
    event_date      DATE         NOT NULL,
    time_precision  VARCHAR(16)  NOT NULL DEFAULT 'day',  -- day | exact
    event_time      TIME,                     -- 仅 time_precision='exact' 时非空
    timezone        VARCHAR(32)  NOT NULL DEFAULT 'America/New_York',
    source          VARCHAR(32)  NOT NULL DEFAULT 'jpm_2027',
    created_at      TIMESTAMPTZ  NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_econ_cal_date
    ON economic_calendar (event_date, importance DESC);

-- 同一天同一事件去重（同一 event_key 在同一天只应有一条；续发拍卖等用不同 event_key 区分）
CREATE UNIQUE INDEX IF NOT EXISTS uq_econ_cal_event_key_date
    ON economic_calendar (event_key, event_date);

COMMENT ON TABLE economic_calendar IS
    '全球/美国重要经济事件预告（J.P.Morgan 2027 等第三方日历）。只做预告，不写回真实值，不做 PIT 判断。';
COMMENT ON COLUMN economic_calendar.event_key IS
    '归一化事件键，如 US_FOMC（FOMC 决议）、US_CPI、US_PPI、US_PCE、US_NFP。用于下游按事件类型检索与匹配。';
COMMENT ON COLUMN economic_calendar.time_precision IS
    'day = 只知道当天（J.P.Morgan 原始数据即如此）；exact = 知道具体时刻。'
    '禁止把 day 精度的条目当作 exact 使用。';
COMMENT ON COLUMN economic_calendar.event_time IS
    '仅 time_precision=''exact'' 时非空（美东时间）。day 精度必须为 NULL。';
COMMENT ON COLUMN economic_calendar.timezone IS
    '事件时间的时区；J.P.Morgan 原文均为美国东部时间，固定 America/New_York。';
COMMENT ON COLUMN economic_calendar.source IS
    '来源标记，如 jpm_2027；便于将来发现日期有误时排查。';
