# QuantForge Phase 1B — AiStock 只读行情接口契约

> 版本：v1 draft（2026-12-18）
> 适用范围：QuantForge 阶段 1B 本地快照导入；A 股日线；首期标的 `600519.SH`；基准 `000300.SH`；交易所 `SSE`。
> **交付状态：接口尚未实现、尚未部署。** 本文档 + `fixtures/` + `tests/` 是本轮的契约与可验证样例；实现与部署需 AiStock 负责人确认后再排期。

---

## 1. 接口一览

| 方法 | 路径 | 用途 | 阶段 1B 是否必需 |
|---|---|---|---|
| GET | `/internal/quantforge/v1/calendar?exchange=SSE&year=2026` | 指定交易所、自然年的完整交易日历 | 是 |
| GET | `/internal/quantforge/v1/daily?exchange=SSE&date=2026-12-14&symbols=600519.SH&benchmark=000300.SH` | 指定交易日的个股日线 + 基准 + 缺失/停牌/公司行为状态 | 是 |

- 只读接口：只接受 `GET`，服务端不得写库、不得推进水位、不得触发外部抓取写回。
- 返回体统一为 JSON（`application/json; charset=utf-8`）。
- 接口挂在现有 `aistock-app-api` 的内部路由命名空间 `/internal/` 下；**不得**直接复用现有 `/internal/quote/:symbol/kline` 或 `/internal/index/:code/kline`（单位与缺失语义不同，见 `quantforge-field-mapping.md` §11）。

### 1.1 请求参数

#### `GET /internal/quantforge/v1/calendar`

| 参数 | 必填 | 类型 | 规则 |
|---|---|---|---|
| `exchange` | 是 | string | 阶段 1B 仅支持 `SSE`；其他交易所返回 `400 invalid_request` |
| `year` | 是 | integer | 四位公历年份，结合 `trading_calendar` 已覆盖范围（当前 2024–2027）；阶段 1B 验收使用 `2026` |

#### `GET /internal/quantforge/v1/daily`

| 参数 | 必填 | 类型 | 规则 |
|---|---|---|---|
| `exchange` | 是 | string | 阶段 1B 仅支持 `SSE` |
| `date` | 是 | string | `YYYY-MM-DD`，交易日（Asia/Shanghai 自然日）；非交易日返回空响应（200），未覆盖日期返回 409 |
| `symbols` | 是 | string | 逗号分隔 `ts_code`，格式 `^\d{6}\.(SH|SZ|BJ)$`；同一请求内不得重复；v1 上限 50 个（阶段 1B 只传 `600519.SH`） |
| `benchmark` | 是 | string | 单个 `ts_code`，格式同上；阶段 1B 固定 `000300.SH` |

- 参数校验失败一律 `400 invalid_request`，错误消息不得回显原始查询串以外的敏感内容（也不得回显 token）。
- 不接受 `fqt`、`adj` 参数：本接口固定返回**不复权原始价**（`priceBasis = raw` 语义），复权由 QuantForge 用本地快照按 point-in-time 规则计算。

### 1.2 认证方式

- 请求头 `X-Internal-Token: <内部 token>`，与现有 `/internal/*` 中间件一致（值来自服务端环境变量 `INTERNAL_API_TOKEN`，兼容旧名 `INTERNAL_TOKEN`）。
- **只允许通过请求头传递**，禁止放进查询串、路径或响应体；服务端日志不得打印 token。
- 缺少或错误：`403 {"code":403,"message":"Forbidden — invalid internal token"}`（当前已部署的鉴权中间件实际行为）。
- 阶段 1B 不引入新的鉴权体系（不新增 OAuth/mTLS）；生产环境仅内网/本机访问，公网入口不得暴露 `/internal/*`。

---

## 2. 响应模型

### 2.1 通用包络

成功：HTTP `200`，`{"code":200,"data":{...}}`。
错误：非 2xx，`{"code":<http status>,"error":"<稳定机器码>","message":"<简短英文说明>","data":{...可选}}`。
错误响应**禁止**包含：token、Cookie、密码、数据库连接串、文件系统路径、堆栈、上游原始报错文本（例如 Tushare 的原始 `msg`）。

### 2.2 `daily` 成功响应（保持建议结构）

```json
{
  "code": 200,
  "data": {
    "source": "aistock",
    "sourceVersion": "可核验版本",
    "availableThrough": "2026-12-18",
    "exchange": "SSE",
    "date": "2026-12-14",
    "evidenceRef": "不含凭据的批次或版本引用",
    "sessions": [
      {
        "symbol": "600519.SH",
        "status": "trading",
        "bar": {
          "open": 1535.0,
          "high": 1549.89,
          "low": 1533.01,
          "close": 1539.8,
          "volumeShares": 2760865,
          "turnoverYuan": 4262662514.9999995
        },
        "previousClose": 1542.0,
        "upperLimit": 1696.2,
        "lowerLimit": 1387.8,
        "lotSize": 100,
        "priceTick": 0.01,
        "corporateAction": "none",
        "evidenceRef": "证券和日期对应的证据引用"
      }
    ],
    "missingSymbols": [],
    "benchmarkBars": [
      {
        "symbol": "000300.SH",
        "close": 3998.2548,
        "evidenceRef": "基准行引用"
      }
    ]
  }
}
```

> 完整的可复算样例见 `fixtures/quantforge-daily-2026-12-14.json`。其中 `availableThrough` 取交付日实测水位 `2026-12-18`（题面示例写 `2026-12-14` 是最小示例快照；字段语义见 §3.2）。

字段说明：

| 字段 | 类型 | 说明 |
|---|---|---|
| `data.source` | string | 固定 `"aistock"` |
| `data.sourceVersion` | string | 整份 `data`（去掉 `sourceVersion` 自身）的规范化内容哈希，格式 `sha256:<64 hex>`，见 §3.1 |
| `data.availableThrough` | string | 服务端快照的全局最新完整交易日 `YYYY-MM-DD`，见 §3.2 |
| `data.exchange` | string | 交易所代码，如 `SSE` |
| `data.date` | string | 请求的交易日 |
| `data.evidenceRef` | string | 本响应批次级证据引用（不含凭据），见 §3.3 |
| `data.sessions[]` | array | 与请求 `symbols` 一一对应、同序（见 §2.4 关于 `unknown`） |
| `sessions[].symbol` | string | `ts_code`，如 `600519.SH` |
| `sessions[].status` | enum | `trading` / `suspended` / `unknown`，判定规则见字段映射文档 §2 |
| `sessions[].bar` | object\|null | `trading` 时为 OHLC + 成交量(股) + 成交额(元)；`suspended`/`unknown` 时**必须为 `null`**，不得填零成交 |
| `sessions[].previousClose` | number\|null | 前收盘价（元/股），口径见字段映射文档 §5 |
| `sessions[].upperLimit` / `lowerLimit` | number\|null | 涨停价 / 跌停价（元/股），来自 `stk_limit`；停牌或缺失时为 `null`，禁止用 `pre_close × 1.1` 静默伪造 |
| `sessions[].lotSize` | integer | 最小交易单位（股），`600519.SH` 为 `100` |
| `sessions[].priceTick` | number | 最小价格变动单位（元），`600519.SH` 为 `0.01` |
| `sessions[].corporateAction` | enum | `none` / `present` / `unknown`，见 §2.5 |
| `sessions[].evidenceRef` | string | 证券+日期级别的行证据引用，见 §3.3 |
| `data.missingSymbols` | string[] | 请求了但无法给出 `trading` bar 的证券（`unknown` 必在其中；`suspended` 不算行情缺失，不列入） |
| `data.benchmarkBars[]` | array | 基准日线结果；基准缺失时为 `[]`（不得省略/不得填假值），元素含 `symbol`/`close`/`evidenceRef` |

### 2.3 `calendar` 成功响应

```json
{
  "code": 200,
  "data": {
    "source": "aistock",
    "sourceVersion": "sha256:...",
    "availableThrough": "2026-12-18",
    "exchange": "SSE",
    "year": 2026,
    "evidenceRef": "aistock://v1/trading_calendar/SSE/2026?sha256=...",
    "calendarComplete": true,
    "tradingDays": ["2026-01-05", "..."],
    "holidays": ["2026-01-01", "..."],
    "gaps": []
  }
}
```

- `tradingDays`：`trading_calendar.is_open = true` 的日期，严格升序。
- `holidays`：该自然年全部 `is_open = false` 的日期（含周末与交易所休市日），严格升序；与 `tradingDays` 互斥且并集 = 整年 365/366 天。2026 年实测 242 个交易日 + 123 个非交易日 = 365 天。
- `calendarComplete`：完整覆盖整年时为 `true`，`gaps` 为 `[]`。**缺失或不连续时不得返回 200 并用“周一至周五”降级补齐**；必须 `503 calendar_incomplete`（见 §2.6）。
- `availableThrough`：与 `daily` 同语义（市场数据水位），且必须落在该年 `tradingDays` 内或为 `null`。

### 2.4 正常 / 空 / 部分缺失 / 错误响应矩阵

| 场景 | HTTP | `code` | 表达方式 |
|---|---|---|---|
| 正常完整交易日 | 200 | 200 | 所有 `sessions[].status="trading"`、`bar` 完整、`missingSymbols=[]`、`benchmarkBars` 有值 |
| 正常停牌日 | 200 | 200 | `sessions[].status="suspended"`、`bar=null`、`upperLimit/lowerLimit=null`、`missingSymbols=[]`（停牌不是缺失） |
| 交易日行情缺失（无 `daily` 且无 `suspend_d`） | 200 | 200 | `sessions[].status="unknown"`、`bar=null`、`corporateAction="unknown"`，该 symbol 同时进入 `missingSymbols` |
| 基准缺失 | 200 | 200 | `sessions` 正常返回，`benchmarkBars=[]` |
| 非交易日（日历 `is_open=false`） | 200 | 200 | **空响应**：`sessions=[]`、`missingSymbols=[]`、`benchmarkBars=[]`；不做缺失判定；调用方应先用 calendar 过滤 |
| 请求日期 > `availableThrough` | 409 | 409 | `error="date_after_available_through"`，`data={exchange,date,availableThrough}`；**不返回** `sessions` |
| 请求日期早于日历覆盖下限 | 409 | 409 | `error="date_before_coverage"`，`data={exchange,date,coveredFrom}` |
| 请求日期在日历覆盖区间内但日历缺行/不连续 | 503 | 503 | `error="calendar_incomplete"`，`data={gaps:[...]}`；不猜测交易日 |
| 日历缺失/不连续（calendar 接口） | 503 | 503 | `error="calendar_incomplete"`，`data={calendarComplete:false,gaps:[{from,to,...}],missingDateCount}`；不返回伪完整 `tradingDays` |
| 参数非法 | 400 | 400 | `error="invalid_request"`，不泄露内部信息 |
| 鉴权失败 | 403 | 403 | `message="Forbidden — invalid internal token"` |
| 上游/存储故障、超时 | 502 / 504 | 同 HTTP | `error="upstream_unavailable"` / `"upstream_timeout"`，通用消息，无堆栈/路径/上游原始报错 |
| 未定义路由 | 404 | 404 | `{"code":404,"message":"Not Found"}`（当前生产实际行为） |

> 非交易日返回空响应是唯一“200 且空 sessions”的情况；**交易日**返回空 `sessions` 应视为实现缺陷。若请求了多个 symbol，`sessions` 长度始终等于请求 `symbols` 数量（缺失以 `status="unknown"` 占位，顺序一致），便于 QuantForge 按 symbol 对齐而不是静默漏行。

### 2.5 公司行为表达

- `corporateAction`：
  - `"none"`：当日无除权除息事件，且 `adj_factor` 相对上一交易日未变化（且当日 `adj_factor` 可得）。
  - `"present"`：当日为除权除息日（股息/送转等，`dividend.div_proc='实施'` 且 `ex_date=date`），或 `adj_factor` 相对上一交易日发生变化。例：`600519.SH` 在 `2026-12-18` 除息 25.6 元，`pre_close` 由 1512.00 调整为 1486.40，`adj_factor` 由 `8.646900` 变为 `8.795800`。
  - `"unknown"`：无法确认（当日或上一交易日 `adj_factor` 缺失、公司与行情源冲突、公司行为数据源不可用）。**禁止默认写成 `"none"`**。
- 本接口不返回分红金额/送转比例等明细；`present` 仅作快照标注，QuantForge 需要复权时由本地 `adj_factor`（见字段映射文档）计算，或向 AiStock 追加明细接口（待确认）。

### 2.6 `availableThrough` 尚未覆盖的日期

- `daily`：`date > availableThrough` → HTTP `409`，`error="date_after_available_through"`，`data.availableThrough` 明确给出当前水位；不返回任何行情。
- `calendar`：`year` 超出 `trading_calendar` 覆盖或存在缺口 → HTTP `503`，`error="calendar_incomplete"`，`calendarComplete=false`，`gaps` 列出缺口区间（闭区间 `YYYY-MM-DD`）。
- QuantForge 侧必须把这两种情况当作“尚未覆盖/不可用”，不得丢弃错误继续用本地旧数据推进。

---

## 3. 版本、证据与水位

### 3.1 `sourceVersion`（可核验数据版本）

- 定义：对 `data` 对象**删除 `sourceVersion` 字段后**，按规范化 JSON 序列化并计算 SHA-256：
  - 对象键按 UTF-16 码点字典序升序；数组保持原顺序；无多余空白；
  - 数值使用 ECMAScript `JSON.stringify` 的数字序列化；字符串标准 JSON 转义；UTF-8 编码；
  - 结果字符串：`"sha256:" + 64 位小写十六进制`。
- 任何字段变化（数值修订、缺失/停牌状态变化、证据引用变化）都会改变 `sourceVersion`。
- 相同底层数据、相同请求重复调用必须得到完全相同的 `sourceVersion`（幂等）。
- 参考实现见 `quantforge-handoff/tests/quantforge-readonly-contract.test.ts` 的 `canonicalJson` / `computeSourceVersion`；`fixtures/` 中每个 200 响应的 `sourceVersion` 均可按此复算通过。
- 当前数据库没有现成的批次表/版本列；`stock_daily.backfilled_at` 是首次写入时刻，**不能**当数据修订证据（且现有回填脚本 `ON CONFLICT DO NOTHING` 不会覆盖已存在行）。这是实现前需 AiStock 负责人确认的缺口。

### 3.2 `availableThrough`

- 语义：该接口后端快照当前“完整可用”的最新交易日（`YYYY-MM-DD`），全交易所级别，不随单次请求日期变化。
- 实测依据（2026-12-18）：`stock_daily` 与 `index_daily` 的 `max(trade_date)` 均为 `2026-12-18`；`trading_calendar`（SSE）覆盖 `2024-01-01` ~ `2027-12-31`（1461 天）。**日历覆盖到 2027 不代表行情可用到 2027**。
- `calendar` 接口的 `availableThrough` 与 `daily` 保持一致（同一市场数据水位，且落在该年 `tradingDays` 内）。
- 请求已覆盖日期（`date <= availableThrough`）不会修改/推进 `availableThrough`；水位只由后端离线入库进度决定，GET 接口无副作用。

### 3.3 `evidenceRef` 与批次/稳定版本标识

- 目的：让 QuantForge 能把快照里的每一行回溯到 AiStock 的存储记录/缺失判定，并检测数据修订；**不含任何凭据、IP、内部文件路径**。
- 格式（推荐，已在 fixtures 中使用）：
  - 证券行：`aistock://v1/stock_daily/<ts_code>/<date>?sha256=<16hex>`
  - 基准行：`aistock://v1/index_daily/<ts_code>/<date>?sha256=<16hex>`
  - 停牌行：`aistock://v1/suspend_d/<ts_code>/<date>?sha256=<16hex>`
  - 缺失判定（无 daily 且无 suspend_d）：`aistock://v1/gap/<ts_code>/<date>?checked=calendar,stock_daily,suspend_d,adj_factor&sha256=<16hex>`
  - 批次级：`aistock://v1/daily/<exchange>/<date>?sha256=<16hex>` / `aistock://v1/trading_calendar/<exchange>/<year>?sha256=<16hex>`
- `<16hex>` 是该证据输入对象（行字段或缺失检查结果 + 合成样例标记）规范化 JSON 的 SHA-256 前 16 位，便于人眼核对且稳定。
- **批次 ID**：v1 不单独暴露可变的自增批次号；`sourceVersion`（整包内容哈希）+ `evidenceRef`（行/批次内容哈希）共同承担“稳定数据版本 + 批次标识”。若后续引入入库批次表，可在 `data.batchId` 增量暴露，但 `sourceVersion` 仍须保持内容可复算。
- 修订识别：同一请求再次拉取时，比较 `sourceVersion`、`data.evidenceRef`、`sessions[].evidenceRef`、`benchmarkBars[].evidenceRef`；任一变化即视为新版本，必须整包替换本地快照，不允许只补差量而不更新版本。

### 3.4 幂等性与重复请求

- 两个接口都是纯读、幂等：同一时刻同一参数重复请求，HTTP 状态与响应体逐字节一致（JSON 键序稳定）。
- 允许重复请求（QuantForge 重试/补拉同一交易日不会产生副作用或推进水位）。
- 服务端不得因 GET 请求写入审计水位、刷新 `updated_at`、或把缺失行补成 0。

### 3.5 限流、超时与分页（建议默认值，待负责人确认）

| 项 | 建议规则 |
|---|---|
| 限流 | 按内部 token 每 60 秒最多 120 次请求、并发 8；超限返回 `429 {"code":429,"error":"rate_limited","message":"Too many requests"}`，带 `Retry-After: 1`（HTTP 头） |
| 服务端超时 | 上游行情调用（Tushare）单次 30s 超时（现有 `TushareService` 已用 30s `AbortSignal.timeout`）；超时返回 504 `upstream_timeout` |
| 客户端超时 | 建议 QuantForge 单请求 30s 超时（现有适配器已是 30s），禁止无超时重试 |
| 分页 | v1 无分页/游标：calendar 一次返回一整年；daily 一次返回一个交易日、最多 50 个 symbol + 1 个基准。跨日期批量由 QuantForge 按交易日循环拉取（每个交易日一次请求） |
| 日期边界 | 实现必须把 `date` / `year` 作为精确过滤条件传到查询层（数据库主键或上游参数），禁止先拉全历史再本地切片；现有 `/internal/quote/:symbol/kline` 的路由层本地过滤是有问题的旧实现，不应复刻 |
| 缓存 | 建议响应头 `Cache-Control: no-store`；由 QuantForge 用 `sourceVersion` 做本地快照去重，而不是依赖 HTTP 缓存 |

---

## 4. 数据修订后的版本识别

1. 服务端每次响应按当前底层数据现算 `sourceVersion` 与各级 `evidenceRef`，不得缓存过期哈希。
2. 底层行修订（例如收盘价/成交额更正、复权因子更新、停牌状态更正）→ 行级 `evidenceRef` 变化 → 批次 `evidenceRef` 变化 → `sourceVersion` 变化。
3. QuantForge 侧规则：以 `(exchange, date)` 为键保存快照；再次拉取若 `sourceVersion` 不同则视为修订，保留旧版本审计或整包替换并记录新版本；`availableThrough` 不应因修订变化（水位看日期覆盖，不看内容变化）。
4. 当前 AiStock 落库链路缺口（须负责人确认）：`scripts/backfill-market-history.ts` 对已存在行 `ON CONFLICT DO NOTHING`，且没有修订批次表；若上游修订历史行，现有表不会更新。实现接口前需决定：读时现查上游、或引入修订覆盖/版本表。

---

## 5. 阶段 1B 范围边界

- 仅 A 股日线、仅 `SSE`、仅 `600519.SH`（可扩展多 symbol，上限 50）+ 基准 `000300.SH`。
- 不提供分钟线、财务数据、复权价序列、公司行为明细、逐笔/盘口；不提供写接口。
- QuantForge 回测期间只读本地快照，不得再临时访问本接口或 Tushare；因此接口返回的快照必须携带 `sourceVersion`/`evidenceRef`/`availableThrough` 以证明离线数据可追溯。
