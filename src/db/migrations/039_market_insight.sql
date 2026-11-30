-- 039: 市场洞见研判层 v1（S10）
--
-- 设计：docs/superpowers/specs/2026-11-30-market-insight-judgment-design.md
--
-- 【为什么单独一张表，不塞进 state_daily / claim_ledger】
--   研判结果是对「状态 + 基线 + 约束」的一次组装，输入变了结论就要重算；
--   它既不是状态事实（state_daily），也不是判断承诺（claim_ledger，append-only 且要被验证）。
--   放 JSONB 是因为 v1 的字段还会变（§6 明说不接前端、先看 20 个交易日），
--   过早拆列会让每次措辞调整都要迁移。
--
-- 【为什么 payload 里要有 degraded】
--   缺 rarity / 缺出清 / 当日无基线，都不该让整条洞察失败，但**必须在输出里说明缺了什么**。
--   静默降级 = 让读的人以为这就是全部事实。

CREATE TABLE IF NOT EXISTS market_insight_daily (
    trade_date   DATE        PRIMARY KEY,
    payload      JSONB       NOT NULL,
    spec_version VARCHAR(8)  NOT NULL,
    computed_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT mi_payload_object CHECK (jsonb_typeof(payload) = 'object')
);

COMMENT ON TABLE market_insight_daily IS
    '市场洞见研判结果（v1 规则化五段）：现象/位置/基线/约束/失效条件。一行一天，全量重算。';
COMMENT ON COLUMN market_insight_daily.payload IS
    '结构化洞察；degraded 列出本次缺失的输入（rarity/purge/baseline），缺失不阻断生成。';
