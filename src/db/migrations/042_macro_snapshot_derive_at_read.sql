-- 042: 日历漂移改为「读数时按观测顺序推导」，移除写时派生列
--
-- 为什么（评审第 1 条）：
--   041 在保存时查「同 (supplier,item_id) 的最新一行」算 previous_public_date /
--   public_date_drift_sec / public_date_changed / mapping_drift。若先保存较晚批次、
--   再保存（或重试）较早批次，较早那条会带上「后来才观察到」的日历值 —— 一次历史前视：
--   用 cutoff 回看时，早期截面会看到当时根本不存在的漂移。
--
-- 改法：
--   表只存**观测原值**（observed_at / public_date / 指标口径 / 数值 / raw）；
--   漂移与映射漂移在 PIT 查询时，只用 `observed_at <= cutoff` 的可见行、
--   按 (observed_at, id) 的观测顺序逐条推导。cutoff 越早，能推出的变化越少。
--
-- 影响面：只删派生列，**不动任何观测原值**；删除的派生值可由可见行重算。
-- 本迁移之前 041 从未在生产执行（写入开关默认关闭），无线上数据损失。
--
-- 执行：psql "$DATABASE_URL" -f src/db/migrations/042_macro_snapshot_derive_at_read.sql

ALTER TABLE macro_expectation_snapshots
    DROP COLUMN IF EXISTS previous_public_date,
    DROP COLUMN IF EXISTS public_date_drift_sec,
    DROP COLUMN IF EXISTS public_date_changed,
    DROP COLUMN IF EXISTS mapping_drift,
    DROP COLUMN IF EXISTS mapping_drift_detail;

COMMENT ON COLUMN macro_expectation_snapshots.public_date IS
    '供应商日历字段（原值）。漂移不在此列保存：由 PIT 查询在 visible 集内按观测顺序推导。';
