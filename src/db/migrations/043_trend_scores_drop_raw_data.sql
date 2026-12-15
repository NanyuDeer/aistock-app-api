-- 043: trend_scores 移除 raw_data 并重建表回收空间
--
-- 背景（2026-12-10）：
--   raw_data 存的是每只股票整份 Tushare 取数快照（income/fina/cashflow/balance/
--   daily/prices 4-5 年 + forecast/股东/港股/分析师/THS 等），实测约 380KB/行。
--   trend_scores 共 18,315 行 → raw_data 的 TOAST 占 7.4GB，但全仓没有任何读取方：
--     - trendScoreController / analysis-agent tools 均 SELECT * 后只映射
--       score/label/dim_scores/dimensions 等字段，响应不含 raw_data；
--     - /internal/trend/top、风口龙头、批量预筛选都是显式列查询；
--     - Web / App 前端、agent-py 均无读取；
--     - DB 无视图/触发器/外键引用本表。
--   代码侧已停止写入（PR：TrendBatchService / trendScoreController）。
--
-- 做法：建新表（无 raw_data）→ 复制 11 列 → 删旧表 → 改名 → 重建索引。
--   DROP TABLE 会立即回收旧表及其 TOAST 的物理文件，比 VACUUM FULL 更省空间
--   （VACUUM FULL 需要等额 7.5GB 空闲，本机长期不足）。
--   复制量：heap ~4MB + dimensions TOAST ~224MB，执行前需 ≥500MB 可用空间。
--
-- 执行：psql "$DATABASE_URL" -f src/db/migrations/043_trend_scores_drop_raw_data.sql
--   （服务器无 psql 客户端时可用 node + pg 执行整份脚本）
-- 回滚：不可逆（raw_data 为无消费方的冗余快照，删除即预期行为）。

BEGIN;

LOCK TABLE trend_scores IN ACCESS EXCLUSIVE MODE;

CREATE TABLE trend_scores_new (
    symbol             VARCHAR(20)  NOT NULL,
    score_date         DATE         NOT NULL,
    score              NUMERIC(5,1) NOT NULL DEFAULT 0,
    label              VARCHAR(4)   NOT NULL DEFAULT '',
    expected_multiple  VARCHAR(20)  NOT NULL DEFAULT '',
    description        TEXT,
    ai_conclusion      TEXT,
    dim_scores         JSON         NOT NULL,
    dimensions         JSON         NOT NULL,
    updated_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    ma60_excluded      BOOLEAN      DEFAULT FALSE
);

INSERT INTO trend_scores_new
    (symbol, score_date, score, label, expected_multiple, description,
     ai_conclusion, dim_scores, dimensions, updated_at, ma60_excluded)
SELECT symbol, score_date, score, label, expected_multiple, description,
       ai_conclusion, dim_scores, dimensions, updated_at, ma60_excluded
FROM trend_scores;

DROP TABLE trend_scores;

ALTER TABLE trend_scores_new RENAME TO trend_scores;

ALTER TABLE trend_scores
    ADD CONSTRAINT trend_scores_symbol_score_date_key UNIQUE (symbol, score_date);

CREATE INDEX idx_trend_scores_date ON trend_scores (score_date);
CREATE INDEX idx_trend_scores_symbol ON trend_scores (symbol);
CREATE INDEX idx_trend_scores_ma60_excluded
    ON trend_scores (ma60_excluded)
    WHERE ma60_excluded IS NULL OR ma60_excluded = false;

COMMIT;

ANALYZE trend_scores;
