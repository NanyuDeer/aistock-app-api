-- 041: 宏观预期追加式快照表（V1-M1，只采 CN_CPI_YOY）
--
-- 与 027 的分工（不改 027，旧表零回填）：
--   027 macro_expectations 是「按小时覆盖」的当前值缓存，pk=(indicator,period,as_of)，
--   同一小时重跑会原地覆盖 —— 一旦公布后重抓，早先观测就没了，回放必然前视。
--   本表只追加：同一份响应重试可复用 batch_id 幂等，重新成功获取的响应是新的一条观测。
--
-- 时间语义（严格 B）：
--   observed_at = 收到 HTTP 响应的时刻（判定用，保留运行时精度）
--   recorded_at = 落库时刻（仅审计）
--   public_date = 供应商日历字段，**不是发布时刻**；变化只记日历变更
--   实际公布时刻只能来自可复核来源（本批未接 → PIT 恒报 actual_release_time_unproven）
--
-- 配对键：
--   (supplier, item_id)  = 同一次发布的多次观察（发布前/后）
--   (supplier, series_key) = 同一指标序列（跨期串联）
--   漂移比较只在同 item_id 内做；同一 item 的 indicator/period/unit 变化记 mapping_drift。
--
-- 执行方式：本仓 migrations 均为人工 psql 执行，无启动自动执行器。
--   psql "$DATABASE_URL" -f src/db/migrations/041_macro_expectation_snapshots.sql
-- 回滚：DDL 不需要回滚（只增表）；停写靠 MACRO_SNAPSHOT_WRITE=0，已采集数据保留。

CREATE TABLE IF NOT EXISTS macro_expectation_snapshots (
    id                     BIGSERIAL     PRIMARY KEY,
    batch_id               UUID          NOT NULL,
    supplier               VARCHAR(16)   NOT NULL,
    series_key             VARCHAR(32)   NOT NULL,
    item_id                BIGINT        NOT NULL,
    observed_at            TIMESTAMPTZ   NOT NULL,
    recorded_at            TIMESTAMPTZ   NOT NULL DEFAULT now(),
    indicator              VARCHAR(64)   NOT NULL,
    period                 VARCHAR(16)   NOT NULL,
    country                VARCHAR(16)   NOT NULL,
    title_raw              TEXT          NOT NULL,
    unit                   VARCHAR(16),
    previous_value         NUMERIC(18,4),
    forecast_value         NUMERIC(18,4),
    actual_value           NUMERIC(18,4),
    revised_value          NUMERIC(18,4),
    observation_date       DATE,
    public_date            TIMESTAMPTZ,
    previous_public_date   TIMESTAMPTZ,
    public_date_drift_sec  INTEGER,
    public_date_changed    BOOLEAN       NOT NULL DEFAULT FALSE,
    mapping_drift          BOOLEAN       NOT NULL DEFAULT FALSE,
    mapping_drift_detail   TEXT,
    importance             SMALLINT,
    calendar_type          VARCHAR(16),
    source_ref             TEXT          NOT NULL,
    raw                    JSONB         NOT NULL,
    CONSTRAINT uq_macro_snap_batch UNIQUE (batch_id, supplier, item_id)
);

COMMENT ON TABLE  macro_expectation_snapshots IS
    '宏观预期追加式观测台账（V1-M1）。只追加，永不 UPDATE/DELETE；旧表 macro_expectations 保持原样。';
COMMENT ON COLUMN macro_expectation_snapshots.batch_id IS
    '一次 HTTP 响应一个 batch；同一份响应保存失败后重试复用，靠唯一约束幂等。';
COMMENT ON COLUMN macro_expectation_snapshots.observed_at IS
    '收到 HTTP 响应的实际时刻，PIT 判定的唯一时间锚；禁止拿它填 published_at。';
COMMENT ON COLUMN macro_expectation_snapshots.public_date IS
    '供应商日历字段（原值）。只是排期/参考时刻，变化仅记日历变更，不构成发布时刻证明。';
COMMENT ON COLUMN macro_expectation_snapshots.mapping_drift IS
    '同 (supplier,item_id) 的归一化指标/统计期/单位与上一条观察不同时置真，禁止跨该点配对。';

CREATE INDEX IF NOT EXISTS idx_macro_snap_item
    ON macro_expectation_snapshots (supplier, item_id, observed_at DESC);
CREATE INDEX IF NOT EXISTS idx_macro_snap_series
    ON macro_expectation_snapshots (supplier, series_key, observed_at DESC);
CREATE INDEX IF NOT EXISTS idx_macro_snap_indicator
    ON macro_expectation_snapshots (indicator, period, observed_at DESC);
