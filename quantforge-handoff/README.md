# QuantForge Phase 1B — AiStock 行情数据交接包

交付日期：2026-12-18
范围：A 股日线；首期标的 `600519.SH`；基准 `000300.SH`；交易所 `SSE`。
本交接包**只包含契约文档、脱敏 fixture、可运行验收测试**；**未修改任何生产配置，未改运行时代码，未提交任何密钥/Token/内网地址/内部路径**。

---

## 1. 交付文件

| 文件 | 说明 |
|---|---|
| `README.md` | 本文件：交付状态、缺口、适配项、待确认清单 |
| `quantforge-readonly-api-contract.md` | 只读接口契约（参数、鉴权、状态码、响应模型、版本/证据/水位、限流/超时/分页、修订识别、不可用日期） |
| `quantforge-field-mapping.md` | 字段与单位映射（真实来源、手→股/千元→元、停牌/缺失/unknown、前收、涨跌停、公司行为、fqt 实际语义、日期边界、指数/个股单位一致性） |
| `fixtures/quantforge-calendar-2026.json` | 2026 SSE 日历正常响应（实测 242 交易日 + 123 非交易日 = 365 天，`sourceVersion` 可复算） |
| `fixtures/quantforge-daily-2026-12-14.json` | 正常交易日响应（真实 `600519.SH` / `000300.SH` 2026-12-14 数据，按建议结构） |
| `fixtures/quantforge-missing-and-revision.json` | 11 个场景：非交易日空响应、停牌、证券行情缺失、基准缺失、公司行为不确定、修订前/后、`availableThrough` 未覆盖、日历缺失/不连续、参数错误、上游不可用 |
| `tests/quantforge-readonly-contract.test.ts` | 脱敏 HTTP fixture 契约测试（14 条用例，进程内 mock server + 静态 fixture/sourceVersion/脱敏校验） |
| `tests/quantforge-live-acceptance.mjs` | 可选手工验收脚本：对真实目标环境发只读请求并打印状态（不打印 token），便于部署后复验 |

> fixture 中 `synthetic: true` 的场景（停牌日、缺失日、基准缺失、公司行为不确定、修订前/后、日历缺口等）是**契约合成样例**，不是生产行情事实；正常交易日 2026-12-14 的数据来自生产库/上游只读核对。fixture 仅使用 `aistock://` 虚拟引用，不含真实 Token、Cookie、密码、内网地址或用户隐私。

### 运行测试

```bash
# 在 aistock-app-api 仓库根目录
node --import tsx --test quantforge-handoff/tests/quantforge-readonly-contract.test.ts
# 或（已加入 package.json 脚本）
pnpm test:quantforge
```

当前结果：14/14 通过（2026-12-18）。

---

## 2. 当前接口状态（重要，先看这里）

| 项 | 结论 |
|---|---|
| 当前接口是否已经部署 | **否**。生产 `aistock-app-api` 进程与仓库 `origin/master` 均不存在 `quantforge` 路由实现 |
| 当前接口是否仍返回 404 | **是**。生产实测：不带 token → `403 {"code":403,"message":"Forbidden — invalid internal token"}`；带有效内部 token → `404 {"code":404,"message":"Not Found"}`（两个建议接口均如此） |
| 目标环境 | AiStock 生产 `aistock-app-api`（Express 5，内部路由 `/internal/*`，仅本机回环入口，经现有内部 token 中间件鉴权） |
| 版本 | 交付时线上进程实测 `02cafc6`；仓库 `origin/master` HEAD `a463550`（本交接分支基于 `a463550`） |
| 可用历史截止日期（`availableThrough` 语义） | **2026-12-18**（`stock_daily` 与 `index_daily` 实测 `max(trade_date)` 均为 2026-12-18；`trading_calendar` SSE 覆盖 2024-01-01 ~ 2027-12-31，共 1461 天） |
| 已验证的标的和区间 | `600519.SH`：`stock_daily` 2016-01-04 ~ 2026-12-18，2663 行；`000300.SH`：`index_daily` 2016-01-04 ~ 2026-12-18，2663 行；SSE 日历 2024-01-01 ~ 2027-12-31；2026-12-14 全市场 5578 只；2026 年 242 交易日 / 123 非交易日 |
| 2026-12-14 实测值 | `600519.SH`：开 1535.00 / 高 1549.89 / 低 1533.01 / 收 1539.80，`vol=27608.65` 手 → `2760865` 股，`amount=4262662.515` 千元 → `4262662514.9999995` 元，前收 1542.00，涨停 1696.20，跌停 1387.80，`adj_factor=8.6469`；`000300.SH` 收 3998.2548 |
| 停牌实测 | `600519.SH` 2016-01-01 ~ 2026-12-31 期间 Tushare `suspend_d` 返回 0 行，且 `stock_daily` 与日历交易日完全对齐；fixtures 的停牌日/缺失日均为合成契约样例 |

> 结论：QuantForge 侧目前无法调用这两个接口拿到快照；本次交付是“先把契约、样例、验收测试对齐”，实现与部署另起 PR（需负责人确认下文事项）。

---

## 3. 尚未提供的字段 / 能力缺口

| 缺口 | 说明 |
|---|---|
| `adjFactor`（`stock_daily.adj_factor`） | 建议的 `daily` 响应结构未包含；QuantForge 做 point-in-time 复权必须用到（2026-12-14 实测 `8.6469`，2026-12-18 除息后 `8.7958`）。需确认是否在 `bar` 或顶层增量提供 |
| `priceBasis` / `units` 元数据 | 建议结构未显式给 `priceBasis:"raw"`、`units:{volume:"shares",turnover:"yuan"}`；字段含义靠契约文档，QuantForge 现有适配器期望显式字段 |
| `sessions[].date` / `benchmarkBars[].date` | 建议结构中日期只在顶层 `data.date`；现有 QuantForge 适配器要求每条 session 带 `date` |
| 基准完整 OHLC/量额 | `benchmarkBars` 只有 `close` + `evidenceRef`；无量额/开高低 |
| 公司行为明细 | 只有枚举 `none/present/unknown`，无分红金额、送转比例、除权日等明细 |
| 停牌类型/时段 | 只有 `status:"suspended"`，无 `suspend_timing` / `suspend_type` 明细 |
| 数据库持久化的停牌/涨跌停/分红数据 | `suspend_d`、`stk_limit`、`dividend` 当前由 `SelectionMarketData`/`TushareService` 实时调 Tushare，未落 PostgreSQL 表；要满足可复现快照需落表或明确读时直连上游 |
| 批次 ID / 版本账本 | DB 无版本/批次表；`backfilled_at` 只是首次写入时间；`scripts/backfill-market-history.ts` 使用 `ON CONFLICT DO NOTHING`，历史修订不会覆盖已存在行。契约用 `sourceVersion`/`evidenceRef` 内容哈希替代 |
| `lotSize` / `priceTick` 权威元数据源 | DB/现有代码无证券级字段，目前只能按板块规则推断（`600519.SH` 为 100 股 / 0.01 元） |
| 接口实现本身 | 两个路由、响应组装、限流、错误脱敏、版本哈希均未实现、未部署 |

---

## 4. 需要 QuantForge 侧适配的字段

对照现有 QuantForge 数据采集适配器（只读核对）：

| 项 | 现有 QuantForge 适配器预期 | 本契约交付结构 | 适配动作 |
|---|---|---|---|
| 日历字段 | `data.tradingDays` / `holidays` 升序、互斥、覆盖整年；`availableThrough` 在 `tradingDays` 中 | 一致（2026 样例可用） | 基本无需改；`calendarComplete` 需改为要求为 `true`，遇到 503/`calendarComplete:false` 拒绝 |
| 日线基准 | `data.benchmark` 单对象 `{symbol,date,close,evidenceRef}`，缺则拒绝 | `data.benchmarkBars` 数组（缺失为 `[]`） | 改读 `benchmarkBars`（或 AiStock 另增 `benchmark` 兼容字段，待确认）；基准缺失单独识别为“基准数据缺失”，不要混同参数错误 |
| 单位/口径元数据 | 强校验 `data.priceBasis === 'raw'`、`data.units.volume === 'shares'`、`data.units.turnover === 'yuan'` | 契约文档承诺原始价/股/元，但建议响应体无这三个字段 | 适配器改为按契约语义读取并校验数值；或 AiStock 确认后补元数据字段 |
| session 日期 | 要求 `sessions[].date === date` | session 无 `date`，日期在顶层 `data.date` | 适配器用顶层 `date` 补齐/校验，或 AiStock 补 `date` |
| session 状态 | 仅接受 `trading` / `suspended` | 新增 `unknown`（行情/停牌双缺、数据冲突） | 适配器需把 `unknown` 当未验证证据（隔离该交易日/标的），不得映射成 `trading` 或零成交 |
| 公司行为 | 仅接受 `none` / `present` | 新增 `unknown` | 适配器需接受并按未验证处理，不得默认 `none` |
| `missingSymbols` | 未使用 | 缺失标的列表（与 `unknown` 对应） | 适配器需读取并做完整性校验；缺失日不得入回测样本 |
| 版本/水位落库 | 适配器返回的批次未携带 `sourceVersion`/`availableThrough`/顶层 `evidenceRef` | 契约要求全部返回并可复算 | QuantForge 本地快照必须持久化 `sourceVersion`、`availableThrough`、`evidenceRef`，用于修订识别与拒绝旧数据 |
| 网络行为 | 30s 超时、禁止重定向、非 200 抛错、不打印 token | 契约一致；新增 409/503/429 语义 | 对 409/503 识别为“未覆盖/日历不完整”，不要无限重试；429 尊重 `Retry-After` |
| `availableThrough` 语义 | 日历校验 `availableThrough` 属于当年交易日 | 交付实测 2026-12-18（在 2026 `tradingDays` 中） | 保持校验；注意日历覆盖到 2027 不等于行情到 2027 |

---

## 5. 需要 AiStock 负责人确认的事项

1. **是否以及何时实现并部署** `/internal/quantforge/v1/calendar` 与 `/daily`（本交付不含运行时代码，避免未评审直接改服务）。
2. **响应结构是否增量补字段**：`adjFactor`（复权必需）、`priceBasis`/`units`、`sessions[].date`、`benchmarkBars[].date`；或维持建议结构由 QuantForge 适配。
3. **数据来源与落库**：`suspend_d`、`stk_limit`、`dividend` 当前未落 PostgreSQL 表，是实时调 Tushare 还是新增快照表；`lotSize`/`priceTick` 用静态板块规则还是建证券元数据表；阶段 1B 前是否先补齐 `600519.SH` 历史 `suspend_d/stk_limit/adj_factor` 覆盖。
4. **修订/版本机制**：现有回填 `ON CONFLICT DO NOTHING` 不会记录修订，且无批次账本；确认 `sourceVersion` 是否按契约内容哈希现算、是否新增修订批次表、以及上游修订历史行时如何更新。
5. **水位定义**：`availableThrough` 是否按全市场 5578 只当日完整入库为准，还是按首期标的+基准齐全即可推进；日线入库时点（实测 `stock_daily` 当日行约北京时间 18:20 前后回填）。
6. **异常语义**：确认未覆盖日期用 409、日历缺失/不连续用 503（fail-closed，不降级“周一至周五”）；确认错误体在现有 `{code,message}` 基础上增加 `error` 机器码。
7. **限流/超时/分页默认值**：120 次/分钟、并发 8、429 + `Retry-After`、上游 30s 超时、单次最多 50 symbol 无分页——是否符合现有内部调用约定。
8. **停牌/缺失日 `previousClose` 回退口径**：停牌或 unknown 日是否同意回退到最近可得收盘价。
9. **现有 `fqt` 误导行为**：`TushareKlineService` 日线 `fqt=0/1/2` 实际都返回不复权原始价（仅缓存键不同），公开接口却标注“复权类型”；是否另案修正或在本接口明确禁用 `fqt`。
10. **部署与验收环境**：提供可访问的内部测试/生产入口与 token 下发方式（仅私下渠道，不入库/不入文档）；确认是否允许 QuantForge 在独立数据库和快照目录验收、AiStock 不动生产服务。

---

## 6. 验收对照（契约测试已覆盖）

`tests/quantforge-readonly-contract.test.ts` 覆盖：

- 正常请求返回完整字段（含 `source`/`sourceVersion`/`availableThrough`/`evidenceRef`/`sessions`/`missingSymbols`/`benchmarkBars`，含前收/涨跌停/单位字段）
- 重复请求结果逐字节一致（日历与日线）
- 请求已覆盖日期不推进水位（GET 无副作用，`availableThrough` 不变）
- 请求未覆盖日期明确 409 不可用，不返回伪造 `sessions`
- 缺失行情输出 `status:"unknown"` + `bar:null` + `missingSymbols`，不伪装成正常交易日
- 停牌输出 `status:"suspended"` + `bar:null`，不伪装成零成交
- 修订前/后 `sourceVersion` 与各级 `evidenceRef` 可区分，水位不变；`sourceVersion` 可按契约规范化算法复算
- 日历缺失/不连续返回 503 fail-closed，不用降级填充
- 错误响应（400/403/409/502/503）不含 token、Cookie、密码、内网 IP、文件路径、堆栈
- fixture 脱敏扫描：不含真实 Token、Cookie、密码、内网地址、HTTP URL、本机路径

可选：部署后用 `tests/quantforge-live-acceptance.mjs` 对目标环境做只读探活（需要环境变量 `AISTOCK_BASE_URL` 与 `AISTOCK_INTERNAL_TOKEN`，脚本不会输出 token）。
