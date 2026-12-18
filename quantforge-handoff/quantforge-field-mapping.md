# QuantForge Phase 1B — 字段与单位映射

> 版本：v1 draft（2026-12-18）
> 依据：AiStock 生产库实测（2026-12-18）+ 仓库代码核对（`aistock-app-api`：`src/db/migrations/030_market_history.sql`、`src/modules/quote/TushareKlineService.ts`、`src/modules/quote/TushareService.ts`、`src/modules/quote/SelectionMarketData.ts`、`src/modules/calendar/`、`src/modules/market/TradingCalendarRefreshService.ts`、`scripts/backfill-market-history.ts`）。
> 本文档中「实测」指对当前生产库/上游 Tushare 的只读验证；「契约要求」指本接口实现时必须满足、但当前尚未部署的新行为。

---

## 1. 字段总表

| 契约字段 | 真实来源 | 取值/转换规则 | 单位 / 类型 | 2026-12-14 实测 | 缺失处理 |
|---|---|---|---|---|---|
| `symbol` | 请求 `symbols` / `benchmark` 的 `ts_code` | 保持 `600519.SH` 形式（6 位数字 + `.SH/.SZ/.BJ`） | string | `600519.SH` | 参数非法 → 400 |
| `exchange` | 请求参数 / `trading_calendar.exchange` | 阶段 1B 固定 `SSE` | string | `SSE` | 不支持 → 400 |
| `date` | 请求参数（交易日） | 原样 ISO `YYYY-MM-DD`，与 `stock_daily.trade_date::text` 对齐 | string | `2026-12-14` | 非法 → 400；未覆盖 → 409 |
| `sessions[].status` | 日历 + `stock_daily` + `suspend_d` | 见 §2 判定矩阵 | enum `trading`/`suspended`/`unknown` | `trading` | 见 §2 |
| `bar.open/high/low/close` | `stock_daily.open/high/low/close` ← Tushare `daily` | 原样透传，**不复权**（`priceBasis=raw`） | 元/股，number，最多 4 位小数（Tushare 实际 2 位） | 1535.00 / 1549.89 / 1533.01 / 1539.80 | `unknown`/`suspended` 时整个 `bar=null` |
| `bar.volumeShares` | `stock_daily.vol` ← Tushare `daily.vol` | **`Math.round(vol * 100)`**：Tushare `vol` 单位是「手」，1 手 = 100 股 | 股，integer ≥ 0 | `27608.65 × 100 = 2760865` | `unknown`/`suspended` 时 `bar=null`，**不得返回 0** |
| `bar.turnoverYuan` | `stock_daily.amount` ← Tushare `daily.amount` | **`amount * 1000`**：Tushare `amount` 单位是「千元」，1 千元 = 1000 元 | 元，number ≥ 0 | `4262662.515 × 1000 = 4262662514.9999995`（见 §3 精度说明） | 同上 |
| `previousClose` | `stock_daily.pre_close` ← Tushare `daily.pre_close` | 除权除息日为上交所前收盘参考价（已按除权调整）；停牌/缺失日回退到该日之前最近可得收盘价 | 元/股，number | `1542.00` | 无任何历史收盘时 `null` |
| `upperLimit` | Tushare `stk_limit.up_limit`（当日全市场截面） | 原样透传；**不得**用 `pre_close×1.1` 静默计算（ST/科创/北交不同） | 元/股，number | `1696.20`（=1542×1.1，已核对上游一致） | 停牌/缺失/上游无记录 → `null` |
| `lowerLimit` | Tushare `stk_limit.down_limit` | 原样透传 | 元/股，number | `1387.80`（=1542×0.9） | 同上 |
| `lotSize` | 交易所交易规则/证券元数据（当前 DB 无独立字段） | 沪市主板 A 股 100 股；当前按静态规则配置 | 股，integer | `100` | 无法确定时不得随便填，需负责人确认元数据来源 |
| `priceTick` | 交易所交易规则/证券元数据（当前 DB 无独立字段） | A 股主板 0.01 元 | 元，number | `0.01` | 同上 |
| `corporateAction` | Tushare `dividend` + `adj_factor` + `stock_daily.adj_factor` | 见 §5 | enum `none`/`present`/`unknown` | `none` | 无法确认 → `unknown` |
| `sessions[].evidenceRef` | 行级来源与派生字段摘要 | 见契约文档 §3.3 | string | `aistock://v1/stock_daily/600519.SH/2026-12-14?sha256=31b1eaab3fb8a49a` | `unknown` 用 `gap` 引用；`suspended` 用 `suspend_d` 引用 |
| `benchmarkBars[].close` | `index_daily.close` ← Tushare `index_daily` | 原样透传；指数为价格指数，不复权 | 指数点，number（4 位小数） | `3998.2548` | 无记录 → `benchmarkBars=[]` |
| `benchmarkBars[].evidenceRef` | `index_daily` 行摘要 | `aistock://v1/index_daily/000300.SH/<date>?sha256=...` | string | `...?sha256=5842154c03bbef73` | 基准缺失时随 `benchmarkBars=[]` 不出现 |
| `data.availableThrough` | `max(stock_daily.trade_date)` / `max(index_daily.trade_date)` 的交集水位 | 全交易所最新完整交易日；不是日历覆盖上限 | `YYYY-MM-DD` | 交付日实测 `2026-12-18` | 无数据时 `null`（实现需明确） |
| `data.sourceVersion` | 响应 `data` 内容哈希（契约要求新增，非 DB 现成字段） | `sha256:` + SHA-256(canonicalJson(data 去掉 sourceVersion)) | string | `sha256:0f3e3cc4...`（见 fixture） | — |

**结论先给**：个股与基准的 DB 字段都保留 Tushare 原始口径（`vol`=手、`amount`=千元），接口必须统一换算为 `volumeShares`（股）与 `turnoverYuan`（元），并且**只在 `trading` 时输出 `bar`**。

---

## 2. `trading` / `suspended` / `unknown` 判断方式

输入：`trading_calendar`（SSE）、`stock_daily`、Tushare `suspend_d`（当前未落库，需实时拉或补表）。

| 条件 | `status` | `bar` | `upperLimit/lowerLimit` | `missingSymbols` |
|---|---|---|---|---|
| 日历 `is_open=false` | 不返回 session（整个响应 `sessions=[]`） | — | — | `[]` |
| 日历 `is_open=true` 且 `stock_daily` 有该 `(ts_code, trade_date)` 行，且 `suspend_d` 无 `suspend_type='S'` 记录，OHLC 有效 | `trading` | 有值（成交量/额按 §1 换算） | `stk_limit` 值 | 不列入 |
| 日历 `is_open=true` 且 `suspend_d` 有 `suspend_type='S'`，`stock_daily` 无行（或停牌记录明确优先且一致） | `suspended` | **`null`** | `null` | 不列入（停牌不是缺失） |
| 日历 `is_open=true`、`stock_daily` 无行、`suspend_d` 也无记录 | `unknown` | **`null`** | `null` | **列入** |
| 日历 `is_open=true`，`stock_daily` 有行但 `suspend_d` 同时标记 `S`（矛盾） | `unknown`（数据冲突，不猜测） | `null` | `null` | 列入 |
| 日历 `is_open=true`，`stock_daily` 行存在但 OHLC 非正/为空 | `unknown` | `null` | `null` | 列入 |

> 实测：`600519.SH` 在 `stock_daily` 覆盖 `2016-01-04`~`2026-12-18` 共 2663 个交易日，和 `trading_calendar` 2026 年 242 个交易日完全对齐，期间 Tushare `suspend_d` 返回 0 行；即历史区间内无真实停牌日。fixtures 中的停牌/缺失/修订日为**合成契约样例**（`synthetic: true`），不是生产事实。

### 2.1 正常交易日缺少 `daily` 行

- 先查 `suspend_d`：有 `suspend_type='S'` → `suspended`，`bar=null`，`evidenceRef` 指向 `suspend_d` 行。
- 无停牌记录 → `unknown`；**不得**当成正常交易日返回零成交/前收平盘，必须 `bar=null` 并进入 `missingSymbols`。
- 若当日 `stock_daily` 全表无任何证券行（例如上游整体未推送）→ 所有请求 symbol 均 `unknown`；同时 `availableThrough` 不应被推进到该日。

### 2.2 `daily` 和 `suspend_d` 都没有记录

- 表达为 `status="unknown"`、`bar=null`、`previousClose` 取该日之前最近可得收盘（仅作参考，不能据此算收益）、`upperLimit/lowerLimit=null`、`corporateAction="unknown"`、`evidenceRef` 使用 `gap` 形式的缺失检查证据（列出 checked 的数据集），并把 symbol 写入 `missingSymbols`。
- 这表示“AiStock 无法证明当天发生了什么”，QuantForge 应拒绝/隔离该日样本，而不是按停牌或零成交处理。

---

## 3. 成交量/成交额单位与精度

- Tushare `daily.vol` 单位「手」，1 手 = 100 股（适用于 `stock_daily.vol` 与 `index_daily.vol` 的原始存储口径）。
- Tushare `daily.amount` 单位「千元」，1 千元 = 1000 元。
- 换算：
  - `volumeShares = Math.round(vol * 100)`（应输出安全整数；2026-12-14 实测 `vol=27608.65` → `2760865`）。
  - `turnoverYuan = amount * 1000`。浮点注意：`4262662.515 * 1000` 在 IEEE-754 double 下是 `4262662514.9999995`（即契约建议示例里的值），数学真值为 `4262662515.00`。实现若做 `Math.round(amount * 1000 * 100) / 100` 得到 `4262662515.0` 亦可接受；QuantForge 比较金额请用容差（如 ≤0.01 元）或定点数，不要逐位字符串比较。fixtures 保留题面示例的 `4262662514.9999995` 以便对照。
- 数据库 `030_market_history.sql` 明确要求原样保留 Tushare 单位不做落库换算；换算只发生在 API 出口，避免二次换算。

---

## 4. 复权参数 `fqt` 的实际语义（重要）

- 现有 `TushareKlineService.getKLine(options)`：
  - 接收 `fqt: 0|1|2`，只用于**缓存键**；**没有**传给 Tushare，也**没有**对返回价格做任何复权计算。
  - Tushare `daily` / `index_daily` 本身返回的是**不复权原始价**。因此 `fqt=0/1/2` 对 Tushare 日线路径实际返回同一份原始价数据；公开接口 `/api/cn/stock/quotes/kline` 返回的「复权类型: 前复权」标签与数据实际口径**不一致**。
  - 真正实现前/后复权的是 `TencentKlineService`（对腾讯 `qfq`/`hfq` 参数），主要用于分钟线/部分展示/因果输入；`/internal/quote/:symbol/kline` 走的是 `TushareKlineService`，所以 `fqt` 在该路由同样不生效。
- 数据层硬约束（`030_market_history.sql`）：**禁止存前复权价**（前复权用最新因子调历史等于未来信息泄漏）；`stock_daily` 存原始价 + 当日 `adj_factor`，复权在查询时按 point-in-time 公式计算：
  - 后复权价 = 原始价_T × (adj_factor_T / adj_factor_首日)
  - 区间等权/固定基准价 = 原始价_T × (adj_factor_T / adj_factor_B)，B 为样本区间起点
  - **禁止**用最新 `adj_factor` 调整历史。
- 本契约的 `daily` 不设 `fqt` 参数，固定返回原始价；QuantForge 若要复权，请使用本地快照中的 `adj_factor`（当前建议响应**尚未包含** `adjFactor` 字段，属未提供字段，见 README 缺口表）。实测 `600519.SH` 2026-12-14 的 `adj_factor=8.6469`，2026-12-18 除息后为 `8.7958`。

---

## 5. 公司行为 `corporateAction` 判断

判定输入（按优先级）：
1. `dividend`（Tushare）：筛选 `div_proc='实施'` 且 `ex_date = date` 的行（现金分红 `cash_div`/`cash_div_tax`、送转 `stk_div` 等）→ `present`。
2. `adj_factor`（Tushare / `stock_daily.adj_factor`）：比较 `date` 与 `trading_calendar.pretrade_date` 对应交易日的因子：
   - 两者都有值且相等 → 无因子变化；
   - 两者都有值且不等 → `present`；
   - 任一缺失（如 `unknown` 缺失日、或新股首日无前值）→ `unknown`。
3. 两项都成功检查且都为“无事件” → `none`。

实测样例：
- `2026-12-14`：`adj_factor=8.6469`，与上一交易日 `2026-12-11` 的 `8.6469` 相同；无 `ex_date=2026-12-14` 的实施分红 → `corporateAction="none"`。
- `2026-12-18`：Tushare `dividend` 有 `div_proc='实施'`、`ex_date=2026-12-18`、`cash_div_tax=25.6`；`stock_daily.pre_close=1486.40`（前收 1512.00 − 25.6 = 1486.40），`adj_factor` 由 `8.6469` 变为 `8.7958` → `corporateAction="present"`。
- 注意：`2026-11-28` 已披露 `2026-12-18` 实施分红（预案/预披露记录 `ex_date=null`），但 `2026-12-14` 当日并无除权除息，不能把未来 `ex_date` 当成当日事件。

公司行为无法确认时（`adj_factor` 缺失/矛盾、`dividend` 拉取失败、停牌日无因子）：
- 输出 `corporateAction="unknown"`，不要输出 `"none"`；QuantForge 应将该日标记为未验证/隔离，或用前值因子但注明不确定。

---

## 6. `previousClose` 细节

- 正常交易日直接取 `stock_daily.pre_close`（Tushare `daily.pre_close`）：例 2026-12-14 为 `1542.00`；除息日 `pre_close` 已被交易所调整为除权参考价（2026-12-18 实测 `1486.40`，而 12-17 收盘是 `1512.00`），所以不能简单用前一交易日 `close` 替代。
- 停牌/缺失日没有当日 `stock_daily.pre_close`：回退取该日之前最近一个交易日的 `close`（fixtures 中用 2026-12-18 收盘 `1516.44` 作为后续合成日的前收参考）。此回退口径需 AiStock 负责人确认。
- 单位：元/股，2 位小数（DB `numeric(18,4)`）。

---

## 7. 涨停价 / 跌停价

- 来源：Tushare `stk_limit`（`ts_code, trade_date, up_limit, down_limit`），按交易日截面拉取；2026-12-14 实测 `600519.SH`：`up_limit=1696.20`、`down_limit=1387.80`（与 `pre_close=1542 × 1.1 / 0.9` 一致，但这只是该股当日巧合，不能作为通用计算规则）。
- 当前 `stk_limit` **未落 PostgreSQL 表**；现有 `SelectionMarketData.ts` 是实时调 Tushare `stk_limit` 并分页。新接口要么实时拉取（需控制上游限流），要么先落库（建议，满足离线可复现）。
- 停牌/`unknown`/上游当日无记录：`upperLimit`/`lowerLimit` 输出 `null`；禁止用 `previousClose×1.1` 静默兜底（ST 5%、创业板/科创板 20%、北交所 30%、新股无涨跌幅限制等）。

---

## 8. `lotSize` / `priceTick`

- `600519.SH`（沪市主板 A 股）：`lotSize=100` 股（1 手），`priceTick=0.01` 元。
- 当前数据库 `stocks` 表只有 `symbol,name,pinyin,market,industry,list_date`，**没有** `lotSize`/`priceTick` 字段；现有代码也没有统一证券元数据来源。上述值来自交易所规则按板块推断，需 AiStock 负责人确认落地方式（静态配置表 / 元数据表 / 接口内按板块规则）以及科创板（最小申报 200 股等）、北交所、ETF 等后续扩展口径。
- 指数 `000300.SH` 无 `lotSize`/`priceTick` 语义（`benchmarkBars` 不包含这两个字段）。

---

## 9. `availableThrough` 与 `sourceVersion` 的数据来源

| 字段 | 现有可依据的事实 | 缺口 / 契约要求 |
|---|---|---|
| `availableThrough` | 实测 `stock_daily` / `index_daily` 最大 `trade_date` 均为 `2026-12-18`；`trading_calendar` 覆盖 `2024-01-01`~`2027-12-31` | 接口需按“完整入库水位”计算（不能直接把日历上限 2027-12-31 当行情水位）；实现时需明确是否要求全市场 5578 只当日齐全才推进 |
| `sourceVersion` | 现有表无版本列；`backfilled_at` 是首次回填时刻（2026-12-14 行写入时间为 `2026-12-14 10:20:16 UTC`），不代表修订 | 契约要求按响应内容实时计算规范化 SHA-256（见契约文档 §3.1），保证修订必变、重复请求必同 |
| 证据引用 | `evidenceRef` 由行字段摘要构造（fixtures 已给出可复算样例） | 需在路由/服务层实现，且不得拼入内网地址、文件路径、token |

实测库内关键时间/覆盖事实：
- `trading_calendar`：`SSE`，`2024-01-01` ~ `2027-12-31`，共 1461 行；2026 年 242 个交易日、123 个非交易日。
- `stock_daily`：`600519.SH`，`2016-01-04` ~ `2026-12-18`，2663 行；2026-12-14 全市场 5578 只。
- `index_daily`：`000300.SH`，`2016-01-04` ~ `2026-12-18`，2663 行。
- 当前没有任何 `quantforge` 路由/表/字段（生产 `app-api` 与仓库 `master` 均无）。

---

## 10. 行情接口日期边界是否真正传递给上游

- `TushareKlineService.getKLine(options)` 本身在调用 Tushare 时会带上 `start_date` / `end_date`（当调用方传入时），但：
  - 现有内部路由 `GET /internal/quote/:symbol/kline` **没有**把 `start_date`/`end_date` 传给 `getKLine`：它只在 `start_date` 存在时用 `limit=0` 拉全量，然后在本路由内存中过滤日期区间 → **日期边界没有真正传递给上游**，每次都会拉全历史。
  - 现有内部路由 `GET /internal/index/:code/kline` 同样先在服务层拉全量（`startDate` 存在时 `limit=5000`），再本地过滤，`getIndexKLine` 甚至不接受日期区间参数。
- 契约要求新 `/internal/quantforge/v1/daily`：按 `date` 精确查询 `stock_daily`/`index_daily` 主键（数据库快照），或调用上游时显式传 `trade_date`；`calendar` 按 `exchange + year` 精确查询。禁止“先拉全量再本地过滤”。这是实现验收项，当前未实现。

---

## 11. 指数与个股单位是否一致

- **存储层原始口径一致**：`stock_daily.vol` 与 `index_daily.vol` 均按 Tushare 原始口径存「手」；`stock_daily.amount` 与 `index_daily.amount` 均存「千元」（见 `030_market_history.sql` 注释）。若对外暴露指数量额，同样应 `vol×100`（股）与 `amount×1000`（元）。
- **现有接口层不一致（陷阱，勿复用）**：
  - `GET /internal/quote/:symbol/kline` 经 `TushareKlineService.normalizeRow` 已把个股 `成交量` 转为股（`vol*100`）、`成交额` 转为元（`amount*1000`）。
  - `GET /internal/index/:code/kline` 经 `normalizeIndexKLineRow` 原样透传 `vol`/`amount`，单位仍是手/千元。
  - 因此同属 `/internal/quote*` 的两条日 K 路由单位口径不同。
- 本契约的 `daily` 明确：个股 `bar.volumeShares` 单位股、`bar.turnoverYuan` 单位元；`benchmarkBars` 阶段 1B 只承诺 `close`（指数点），不输出指数成交量/额；未来若增加必须换算为股/元并单独标字段名，禁止混用手/千元。
