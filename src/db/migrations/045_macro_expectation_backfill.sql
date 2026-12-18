-- 由两表 owner 在 041、042 后执行。回滚先停写，保留标记，禁止旧读端读取含补跑的台账。
BEGIN;
ALTER TABLE macro_expectations
    ADD COLUMN IF NOT EXISTS is_backfill BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE macro_expectation_snapshots
    ADD COLUMN IF NOT EXISTS is_backfill BOOLEAN NOT NULL DEFAULT FALSE;
COMMENT ON COLUMN macro_expectations.is_backfill IS
    '旧表兼容标记。补跑仅写追加式台账，不写小时覆盖表。';
COMMENT ON COLUMN macro_expectation_snapshots.is_backfill IS
    '事后补采，observed_at 仍为实际收到响应的时刻。回测与当日覆盖统计必须排除。';
CREATE INDEX IF NOT EXISTS idx_macro_snap_regular_time
    ON macro_expectation_snapshots (supplier, observed_at) WHERE NOT is_backfill;
COMMIT;
