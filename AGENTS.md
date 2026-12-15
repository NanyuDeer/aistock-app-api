# AGENTS.md - aistock-app-api

> 本文档是 **AI 开发助手的入口地图**，开发时 AI 必读。
>
> **与 README.md 的分工**：
> - `README.md` 面向人类开发者，介绍项目全貌、快速开始、技术栈、部署流程（"是什么、怎么跑起来"）
> - `AGENTS.md`（本文件）面向 AI 开发助手，聚焦模块架构地图、开发规范、硬约束、扩展流程、降级策略和跨服务协作契约（"怎么开发、开发时必须遵守什么"）
>
> **新增模块 / 接口时必读**：本文件第 4 节（开发规范）和第 6 节（降级策略）。
> 各子模块有独立的 `AGENTS.md`（`src/modules/<模块>/AGENTS.md`），说明该模块的功能、接口和依赖。

## 开发智能体行为规范（跨工具通用，最高优先）

> 本规范约束所有开发智能体（Trae Work / WorkBuddy / Codex 等），工具配置各异，但以本文件为唯一事实源。完整规划见 aistock-agent-py 仓库《架构可观测与开发规范规划》。

### 流程铁律（spec-driven：先画图再动手）

1. **spec 触发门槛**：大任务（新页面/跨模块/跨仓库/新功能/改契约）写完整 spec（目标+阶段+验收+依赖+红线）→ 人审 → 拆 plan → 逐 phase 执行；中任务（新组件/接口/单模块重构/涉及≥3文件或跨层）写轻量 spec（目标+验收+影响面）→ 人审；小任务（改文案/配置/单文件 bug）免 spec，做完说明。判定：≥3 文件 或 跨层 或 改契约/flag → 至少按中任务。
2. **spec 必须人审**：中/大任务的 spec 写完须人工 review 通过后才能进入 plan/编码。禁止跳过 spec 直接编码；禁止「分析完直接给最容易实现的改动」。
3. **一次只改一个维度**：prompt / 工具集 / 预算 / 循环策略 / 契约 分开改，一次一个可归因维度。

### 改动影响矩阵（牵一发同步动哪里）

按变更类型的必查项：
- 改契约 → contracts + registry.lock 重生成 + TS 类型 + 消费端 + 回放 fixture + 版本号
- 改数据源 → data_client + 上游接口 + 降级 + 缓存 key + 时间口径
- 改 flag → config + 回放是否受影响 + 灰度 + env.example
- 改接口/路由 → app-api internal/public + data_client + 前端 api 模块 + 本文件接口表
- 改前端组件 → 组件库优先 + 两端(app-frontend/frontend)是否同步 + Design Token
- 改 DB 迁移 → 脚本 + owner 权限 + 回滚 + 两侧读写
- 移动文件/改层归属 → import 路径 + 分层适应度测试 + 目录树 + 红区守卫

### 强制人审清单

以下改动必须人工 review 后才能合并：认证鉴权(JWT/登录) / DB 迁移·改表·删数据 / 红区契约 / 删除类改动 / 生产配置(.env.production·pm2·deploy) / 支付·PII·隐私 / 跨仓库契约变更。

### 验证与完成

- 每个 phase 结束先跑验证再进入下一个；声称「完成/通过/修复」前必须贴真实命令输出或 CI 绿，禁止「我这边通过」。
- 禁止删除/跳过/放宽测试来变绿。小任务用 git diff 作证；中/大任务跑 tsc/pytest/lint。

### 文档完成状态标记（spec / plan 强制）

> 目的：让后续会话一眼区分「已完成 / 进行中 / 未开始」的 spec，避免重复做或漏做。

1. **文件头状态块**：spec / plan / 执行包 / 未接线清单 / 盘点报告等任务型文档，标题下方必须写：
   - `> 状态：✅ 已完成（YYYY-MM-DD，证据：<测试命令/commit/PR>）`
   - `> 状态：🚧 进行中（已完成 X/Y；下一步：<...>）`
   - `> 状态：⏳ 未开始`
2. **完成即打勾**：每完成一个任务/阶段/清单项，立即在对应标题或列表项后加 `✅`，并补完成日期与证据（命令输出 / commit / PR）。
3. **部分完成**：文件头标 `🚧 部分完成`，正文分「已完成 / 未完成」两段；禁止只改正文不更新文件头。
4. **证据门槛**：没有验证命令输出或可观察状态，不得打 ✅（遵循 `verification-before-completion`）。
5. **废弃项**：标 `❌ 已废弃` + 一行原因，保留历史，禁止直接删除让文档「看起来完成」。
6. **同步**：状态变化时同步更新 `docs/00-文档地图.md` / `CHANGELOG.md`（若该仓库存在）。

### 机器门禁 vs 提示词

- 机器硬卡（绕不过）：红区无 packet 拒绝、lint/type/test 必过、secret 扫描、禁 `git add .`、PR 必贴验证输出、`verify_change_scope` 超 allowlist 拒绝。
- 提示词规范（靠人审，不硬卡）：spec 流程、优先级、大白话总结、遇阻决策；不能机器卡的靠模板+检查清单兜底。

### 优先级与遇阻

- 优先级：P0 阻断故障 > P1 证据/正确性 > P2 体验 > P3 技术债；一个 PR 只做一件事。
- 遇阻：停下 + 报告 + 给选项；禁止自行降级/绕过/反复硬跑同一失败；拿不到证据标「未核实」。

### 依赖规则

新增第三方依赖需人批准 + 锁版本 + 记录用途；优先用已有；不引不审计的包。

### 分支与合并

feature 分支开发；合并前 CI 绿 + 至少 1 人 review；敏感改动走「强制人审清单」。

### 收尾总结五段式

每次任务收尾用大白话 + 打比方讲清：做了什么 / 为什么 / 影响哪层 / 打个比方 / 待你确认的。

### 反模式（禁止）

- 禁止猜：拿不到代码/数据证据就标「未核实」，不编造。
- 禁止降级目标：实现与目标冲突时改架构，不改目标。
- 禁止堆砌字段行话而不解释；必须让人看得懂在做什么。

## 1. 项目概述

AiStock App 后端，基于 Express 5 + TypeScript，作为 App/H5/小程序的统一数据层和 HTTP 接入层。同时作为 Python Agent 推理服务（aistock-agent-py）的反向代理和数据源，通过 `/internal/*` 接口向 Python 提供 A 股数据。

## 2. 模块架构地图

### 三层结构

| 层 | 目录 | 职责 | 维护规则 |
|----|------|------|---------|
| 共享层 | `src/shared/` | 全局类型、工具函数、共享服务（CacheService、JWT、交易日历等） | 组长维护，模块只读引用 |
| 基础设施层 | `src/core/` | 数据库连接池、Redis 连接、路由注册、WebSocket 服务 | 组长维护 |
| 业务模块层 | `src/modules/` | 各业务功能模块，每人负责一个 | 模块间解耦，禁止互相引用 |

### 业务模块

| 模块 | 目录 | 功能范围 | 子模块 AGENTS.md |
|------|------|---------|-----------------|
| 行情 | `modules/quote` | 腾讯行情、K线、指数、个股分析、龙头股 | [quote/AGENTS.md](./src/modules/quote/AGENTS.md) |
| 推送 | `modules/push` | 微信模板消息、定时推送、事件订阅 | [push/AGENTS.md](./src/modules/push/AGENTS.md) |
| 认证 | `modules/auth` | 扫码登录、微信授权、飞书登录 | [auth/AGENTS.md](./src/modules/auth/AGENTS.md) |
| 日历 | `modules/calendar` | L1 交割日规则 + `market_calendar_events` 事件日历 + rhythm-master 报告读取 | [calendar/AGENTS.md](./src/modules/calendar/AGENTS.md) |
| 重大事件时间线 | `modules/event-entities` | Event Entity 权威实体（`event_entities`）+ Calendar 读时直查 + 公开时间线读取 | [event-entities/AGENTS.md](./src/modules/event-entities/AGENTS.md) |
| 监控 | `modules/monitor` | 风口龙头、异动监控、趋势股评分、知识图谱、机构调研、业绩预测、新闻 | [monitor/AGENTS.md](./src/modules/monitor/AGENTS.md) |
| 爬虫 | `modules/crawler` | 数据爬取、OCR、资讯研判、飞书研报 | [crawler/AGENTS.md](./src/modules/crawler/AGENTS.md) |
| Agent | `modules/agent` | `/api/agent/*` 反代到 Python FastAPI（SSE 透传 + 502 降级） | — |
| Chat | `modules/chat` | 会话元数据（P9）、token 用量统计（P10 线 2） | — |
| User | `modules/user` | 用户画像 profile（Phase 4-3 改进 15）：`GET/PUT /api/user/profile`（JWT，openid 即 user_id；部分更新，investment_preferences 数组整体替换） | [user/AGENTS.md](./src/modules/user/AGENTS.md) |

> 新增模块时，必须创建对应的 `src/modules/<模块名>/AGENTS.md`。

## 3. 目录结构速览

```
src/
├── index.ts                # 入口：Express + WebSocket 挂载 + cron 调度
├── shared/                 # 共享层（组长维护）
│   ├── types/
│   │   └── cache.ts        # 缓存键、TTL 配置、类型
│   └── utils/              # 工具函数 + 共享服务
│       ├── CacheService.ts          # Redis 缓存（Map 本地降级）
│       ├── TradingCalendarService.ts # 交易日历（读 trading_calendar 唯一事实源）
│       ├── tradingCalendarStore.ts   # 交易日历内存缓存（三级降级链，同步判定）
│       ├── cronGuards.ts             # cron 交易日守卫 runIfTradingDay（非交易日跳过 + 审计日志）
│       ├── jwt.ts                   # JWT 签发/验证
│       ├── response.ts              # 统一响应格式
│       ├── validator.ts             # A 股代码校验
│       ├── tradingTime.ts           # 交易时间判断
│       ├── httpAgent.ts             # HTTP 会话复用
│       ├── stock.ts                 # 股票代码身份识别
│       ├── throttle.ts / throttlers.ts # 限流器
│       ├── datetime.ts              # 时间格式化
│       ├── parser.ts                # HTML 表格解析
│       ├── crawler.ts               # 爬虫工具
│       └── query.ts                 # 查询工具
├── core/                   # 基础设施（组长维护）
│   ├── db.ts               # PostgreSQL 连接池
│   ├── redis.ts            # Redis 连接
│   ├── routes/
│   │   ├── internal.ts     # Internal API（Python Agent 专用 + Agent 报告持久化）
│   │   └── configController.ts
│   └── ws/
│       ├── handler.ts      # WebSocket 连接管理 + 事件分发（noServer + 按 path 精确分发：/ws 行情频道）
│       ├── chat-bridge.ts  # Chat WS 桥接（P0：/api/agent/ws/chat 验签 JWT → 覆写 user_id → 反代 agent-py）
│       └── channels/       # 频道（alert / quote）
├── modules/                # 业务模块层（每人负责一个）
│   ├── quote/              # 行情
│   ├── push/               # 推送
│   ├── auth/               # 认证
│   ├── calendar/           # 日历（L1 交割日规则 + market_calendar_events 事件日历 + rhythm-master 读取）
│   ├── event-entities/     # 重大事件时间线（event_entities 权威实体 + Calendar 读时直查 + /api/agent/event/timeline）
│   ├── chat/               # 会话元数据（P9）+ token 用量（P10 线 2）
│   ├── monitor/            # 监控（异动/风口/趋势股评分/知识图谱/机构调研）
│   ├── crawler/            # 爬虫
│   └── agent/              # Agent 反代（SSE 透传 + 502 降级）
└── data/kg-cache/          # 知识图谱缓存（运行时生成，勿手动编辑）
```

## 4. 开发规范

### 4.1 模块依赖规则

- ✅ `modules/*` → `shared/`（允许）
- ❌ `modules/A` → `modules/B`（禁止，模块间解耦）
- ✅ `core/` → `shared/`（允许）
- ✅ `core/` → `modules/*`（仅路由注册时）
- 模块间需要共享数据时，通过 `shared/` 提取公共逻辑，或在 `core/routes/` 中编排

### 4.2 新增模块流程

1. 在 `src/modules/` 下新建目录
2. 创建 `controller.ts`（路由处理）和必要的 `Service.ts`（业务逻辑）
3. 创建 `src/modules/<模块名>/AGENTS.md`，说明功能、接口、依赖
4. 在 `core/routes/` 中注册路由
5. 在 `index.ts` 中挂载路由
6. 更新本文件第 2 节的模块表

### 4.3 新增路由流程

1. 在对应模块的 `controller.ts` 中实现处理函数
2. 在 `core/routes/` 对应文件中注册路由（或新建路由文件）
3. 在 `index.ts` 中挂载（`app.use('/api/...', router)`）
4. 更新 `README.md` 的 API 路由表
5. 更新对应模块的 `AGENTS.md` 接口列表

### 4.4 新增 Internal API 流程（供 Python Agent 调用）

1. 在 `core/routes/internal.ts` 中新增路由
2. 路由必须校验 `X-Internal-Token`（通过 `verifyInternalToken` 中间件）
3. 接口返回统一 JSON 格式：`{ code: 0, data: ..., message: "" }`
4. 同步更新 Python 侧 `aistock-agent-py/AGENTS.md` 的 "Node.js 侧配合接口" 表
5. 更新本文件第 7 节的 Internal API 表

### 4.5 路由规范

- 新增路由在 `core/routes/` 中添加
- 必须在 `index.ts` 中挂载
- 统一响应格式通过 `shared/utils/response.ts`

## 5. 关键约束（硬约束）

| 约束 | 说明 |
|------|------|
| 行情数据源 | 行情用腾讯 API，龙头用同花顺，**禁止东方财富** |
| 交易日判定唯一事实源 | **`trading_calendar` 表**（`exchange='SSE'`，由 `TradingCalendarRefreshService` 以 Tushare `trade_cal` 刷新，窗口「去年~明年」）。**禁止新增第二套节假日表；禁止把任何第三方节假日接口用于判定**。判断类函数（`isTradingDay*`）数据缺失时降级「周一~周五」+ `warn`/`error` 告警；日期推算类函数（`getPreviousTradingDay` 等）保持 fail-closed 抛错（见 §6.5） |
| cron 时区 | 所有 `cron.schedule()` 必须显式指定 `{ timezone: 'Asia/Shanghai' }` |
| LLM 失败处理 | LLM 调用失败时跳过，返回纯数据，不重试 |
| 微信 API | 微信 API 用原生 `fetch`，不用 `sessionFetch` |
| 向量检索 | 使用 pgvector，不引入独立向量数据库 |
| 数据库/Redis | 仅服务端可用，本地开发使用降级模式（内存缓存 + mock 数据） |
| 诊断零错误 | 前端和后端必须零诊断错误才能正常运行 |
| 模块解耦 | 模块间禁止互相引用，组件必须解耦可插拔 |
| 禁用 emoji | 禁止使用 emoji 图标，统一用 SvgIcon 组件加载 SVG |
| 接口兼容 | aistock-app-api 必须与 aistock-api 端点完全兼容，支持无缝替换 |
| 内部接口鉴权 | `/internal/*` 接口必须校验 `X-Internal-Token` |
| JWT 撤销 | `token_blacklist:{jti}` 黑名单（TTL=token 剩余寿命）；logout 按 jti 撤销，`degraded: true`（仅内存）/ `legacy: true`（无 jti 旧 token）；各鉴权入口验签后查黑名单，命中 401 / WS 4401；读侧 fail-open + 写侧 never-silent（2026-08-11 token-revocation） |

## 6. 降级策略

### 6.1 数据库降级

- 本地开发无数据库时，服务自动进入降级模式
- 使用 mock 数据替代真实数据库查询
- 不影响服务启动和接口响应

### 6.2 Redis 降级

- `CacheService.ts` 实现双写策略：Redis + Map 本地缓存
- Redis 不可用时降级到 Map 本地缓存
- 详见 `shared/utils/CacheService.ts`
- 缓存 miss 的并发穿透由 `shared/utils/SingleFlight.ts` 合并：只合并在途请求（不缓存结果）、失败即在 finally 清理可重试、不传 AbortSignal；已接入 `TencentQuoteService.getQuote`、`TushareKlineService.getKLine/getIndexKLine`、`ThsService.getProfitForecast`

### 6.3 LLM 降级

- LLM 调用失败时跳过，返回纯数据
- 不重试，不中断请求

### 6.4 Agent 反代降级

- `/api/agent/*` 反代到 Python FastAPI
- Python 服务不可用时返回 502 降级响应
- SSE 流式透传中断时返回流错误
- 详见 `modules/agent/agent.proxy.ts`

### 6.5 交易日判断与降级

- **唯一事实源 = `trading_calendar` 表**（`exchange='SSE'`）：由 `TradingCalendarRefreshService` 以 Tushare `trade_cal` 刷新（窗口「去年~明年」，每日 00:30 + 启动预热），`tradingCalendarStore` 提供同步读。**禁止新增第二套节假日表，禁止用任何第三方节假日接口做判定。** 全仓**唯一允许**调 Tushare `trade_cal` 的地方就是 `TradingCalendarRefreshService`；任何模块需要「最近 N 个交易日」一律走 `TradingCalendarService.getRecentTradingDays`（`modules/fear-greed` 恐贪取数窗口已于 2026-10-11 由直连 `trade_cal` 改为走该统一来源）。
- **判断类**（`tradingCalendarStore.isTradingDay` / `tradingTime.isAShareTradingDay*`）：数据缺失（未加载 或 超出覆盖范围）降级为「周一~周五」并 `warn`/`error` 告警——**降级绝不静默**，`getHealth().degraded` 置真。取向：宁可假期多跑几次幂等任务，也不因缺数据让受守卫任务停摆一整年。
- **日期推算类**（`TradingCalendarService.getPreviousTradingDay` / `getNextTradingDay` / `getRecentTradingDays` 等）：store 已加载但表内无该日期 → **fail-closed 抛错**（`modules/calendar/MarketCalendarEventService` 依赖此契约，未覆盖时保留原始日期，不抛 502）；store 未加载时不抛错（避免冷启期崩）。
- **2027+ 年份无需人工补表**：每日 00:30 刷新窗口自动前移覆盖。
- 详见 `shared/utils/tradingCalendarStore.ts`、`shared/utils/TradingCalendarService.ts`。

## 7. 跨服务协作（与 Python Agent）

### 7.1 Internal API 完整列表

Python Agent 服务通过以下接口获取 A 股数据（需携带 `X-Internal-Token`）：

| 接口 | 数据源 | 说明 |
|------|--------|------|
| `GET /internal/quote/:symbol` | 腾讯行情 | 个股实时行情 |
| `GET /internal/flow/:symbol` | 新浪+Tushare | 资金流向 |
| `GET /internal/leader/:tagCode` | Tushare | 板块龙头 |
| `GET /internal/news/search/:symbol` | 财联社 | 个股新闻 |
| `GET /internal/news/telegraph?date=YYYY-MM-DD&limit=200` | 财联社 | 当日全量电报流（溯源用） |
| `GET /internal/news/latest` | 财联社 | 最新快讯 |
| `GET /internal/news/fulltext/:id` | 财联社 | 新闻全文 |
| `GET /internal/forecast/:symbol` | 同花顺 | 盈利预测 |
| `GET /internal/wind-leaders` | 风口算法 | 长线风口龙头数据 |
| `GET /internal/institution-research` | 机构调研 | 机构调研热门股（共振检测） |
| `GET /internal/institution-research/history` | 机构调研 | 历史记录 |
| `GET /internal/monitor/:symbol` | 异动引擎 | 个股监控事件 |
| `GET /internal/trend/score/:symbol` | 趋势股评分 | 评分详情（S/A/B/C/D 评级） |
| `GET /internal/trend/top` | 趋势股评分 | 排行列表（含60日均线剔除过滤） |
| `GET /internal/event-vitality/:eventId` | 事件存活度（行业板块+上证指数） | 事件影响存活度只读查询：返回 `{baseline(chain 快照), direction, latest, history}`，`historyDays` 默认 14 上限 60；用户侧事件列表/详情按存活度 annotation（`impactVitality` 字段），**只标注、不排序、不过滤** |
| `POST /internal/event-vitality/run` | 事件存活度 | 手动触发单日存活度计算（回补/调试入口）：body `{statDate?: 'YYYY-MM-DD'}`（缺省=上海今天，格式非法 400），强制 `enabled: true` 忽略 `VITALITY_ENABLED` 灰度开关；返回 `{statDate, processed, ...}` |
| `GET /internal/graph/concepts` | 知识图谱 | 产业链概念列表 |
| `GET /internal/graph/:concept` | 知识图谱 | 产业链图谱数据 |
| `GET /internal/health` | — | 轻量健康探针（无需 token） |
| `GET /internal/market/quick-snapshot` | 腾讯 | 15:30 后简版收盘快照（snapshot_kind=quick，指数/宽度/概念板块/主力资金均腾讯源）；**非交易日 409**（不返回"伪当日"） |
| `GET /internal/market/sectors` | 腾讯 | 盘内板块快照（indexes/breadth/gainers/losers/availability；绕开 15:30 门禁，供 Python Agent 午间报机会/风险候选源，2026-09-04 解绑 H6）。**`include_breadth=false`（0/no 同义）跳过全市场宽度**：宽度在路由内逐股批量拉腾讯行情，实测稳定 ~31.7s；V4 早午晚报只消费 indexes/gainers/losers 时传该参数，响应降到秒级。默认 true 保持 legacy 行为 |
| `GET /internal/market/close-snapshot` | Tushare | 当日完整收盘快照（15:30 门禁 + 交易日/数据完整性校验） |
| `GET /internal/market/last-close-snapshot` | Tushare | **严格早于今天的最近交易日**收盘快照（盘中/空窗/非交易日回退用；目标日数据缺失则 409） |
| `GET /internal/quote/:symbol/kline` | Tushare | 个股日 K 线（P5 D41：days≤120、klt=101、fqt∈{0,1,2}；复用 TushareKlineService，返回英文键行 trade_date/open/high/low/close/pct_chg） |
| `GET /internal/ths/:code/daily?start=&end=` | Tushare + 同花顺 | 板块区间日 K（`pct_change`→`pct_chg` 契约键，升序）。**2026-12-10 起**：交易日 15:05 后若请求 `end >= 今日` 且 Tushare 末根恰为前一交易日，追加一根当日实时 bar（`today.js` 现价/开高低；pct=现价/末根 close-1，实测与 `ths_daily` 同源误差 ≤0.005 pct）；缺口/失败/非交易日/15:05 前不追加，`THS_DAILY_APPEND_TODAY=0` 可关闭。**注意**：prediction_validator/condition_met 也会消费该路由，收盘后其 `today_open/high/low` 将改用真正的当日行。 |
| `GET /internal/index/quotes` | 腾讯行情 | A 股指数快照（P5 工作线 B：6 位纯数字代码、逗号分隔去重、上限 MAX_SYMBOLS；复用 IndexQuoteController 缓存+腾讯源，驼峰输出 index/name/price/changePercent/changeAmount；腾讯源失败单指数 → null 不整体 500） |
| `POST /internal/push/market-event` | 推送 | 市场事件重磅推送（Python morning_agent 触发） |
| `POST /internal/usage/records` | chat_token_usage | 记录一次对话 token 用量（Python ws.py 计费回调；user_id 必填非空、token 字段非负整数；成功 `{code:200,data:{id}}`） |
| `GET /internal/usage/summary?user_id=` | chat_token_usage | 按 user_id 累计用量（SUM/COUNT 聚合，无记录全 0，返回 prompt/completion/total_tokens + turn_count） |
| `GET /internal/user-profile/:userId` | user_profiles | 用户画像检索（Phase 4-3；agent-py 对话入口按 user_id 拉取注入，Redis 5min 缓存；无记录返回 200 + 空对象，不 404） |
| `GET /internal/user-profile-inferences/:userId` | user_profile_inferences | 推断画像检索（画像自动挖掘一期；返回 `{code:200,data:[{dimension,value,confidence,sample_size,window_days,inferred_at}]}`，confidence/sample_size 为 number；**无数据返回 200 + data:[]，不 404**；与显式 user_profiles 分立，agent-py 按 `confidence>=0.55` 过滤后合并注入） |
| `POST /internal/predictions` | prediction_records | 预测记录落库（大盘溯源预测；source_type/source_id/schema_version/prediction/due_dates） |
| `GET /internal/predictions?status=pending` | prediction_records | 读取全部 pending 预测（到期验证扫描） |
| `PUT /internal/predictions/:id/verification` | prediction_records | 回写单档位验证结果；**2026-08-31 A1 起**：`type=early_exit` 时 result 可缺省（早退标记 entry 不参与 verified 判定），result 校验用 service 导出的 `VALID_RESULTS`（hit/miss/insufficient）；**透传扩展字段**（methodology_version/baseline_neutral/target_type 等——A3 统计 _filter_v2 口径依赖，不得截断） |
| `GET /internal/insight/events?openid=&symbol=&limit=` | watchlist_insight | 自选股洞察列表（阶段 2.1 读层：涨停雷达/价格异动归因结果，仅登录用户自选股命中事件；openid 必填、symbol 可选过滤、limit 默认 50 上限 100） |
| `GET /internal/insight/events/:eventId?openid=` | watchlist_insight | 自选股洞察详情（阶段 2.1 读层：事件 + 归因结果 + 最新证据包；openid 归属校验，无归属 404） |
| `GET /internal/stock-trace/events?openid=&symbol=&limit=` | stock_trace | 自选股异动溯源列表（阶段 2.2 读层：价格异动/涨停雷达归因，复用 listUserEvents：openid 过滤 + analysis_status/primary_cause；symbol 可选过滤、limit 默认 50 上限 100） |
| `GET /internal/stocks/basic` | stocks 表 | 全量 A 股基础信息 [{symbol, name, industry}]，内存 TTL 6h 缓存，供 Python 股票名称实体匹配（stock_event_detector company_event_rule） |
| `GET /internal/calendar/events` | market_calendar_events | 事件日历查询（L1 交割日规则 + 事件日历，rhythm-master 前瞻读取；**2026-09-22 起 `listEvents` 读侧折叠近似重复 + `toContractEvent` 加性透传 `detail`**，含 consensus 前缀） |
| `POST /internal/calendar/events` | market_calendar_events | 事件日历写入（幂等 upsert；**2026-09-22 行：透传 `result_source`/`result_attempted_at`，`upsertEvent` 用 CASE 保护 high 行 importance/source（X1）**） |
| `DELETE /internal/calendar/events` | market_calendar_events | **事件日历删行（2026-09-22 新增）**：按 `{event_date, title}` 服务端算 dedupHash 删行，返回 `{deleted}`；不存在幂等 200（候选 rejected 清场/种子删除/误录清理） |
| `GET /internal/calendar/earnings-density` | market_calendar_events | 业绩披露密度（earnings-density，rhythm-master 择时用） |
| `GET /internal/fear-greed` | 聚合指标 | 恐惧贪婪指数（rhythm-master 情绪维度） |
| `GET /internal/macro/expectation-pit?indicator=&period=&cutoff=` | `macro_expectation_snapshots`（V1-M1 追加台账） | **宏观预期 PIT 只读读数**（2026-12-09 新增）：`cutoff` 必填且必须带 `Z` 或明确 UTC 偏移（无时区/纯日期/不存在的日历日 400），`period` 必须合法 `YYYY-MM`（00/13 月 400）；`indicator` 本批仅 `CN_CPI_YOY`。**两段查询**：先按 `indicator+period` 定位 `item_id`，再取这些 item 在同一 supplier 下、`observed_at <= cutoff` 的**全期**可见观测（不按 period 过滤），先按 `(observed_at, id)` 推导漂移、后筛目标期间投影；因此同 item 跨期口径变化能落 `mapping_drift`。表里不存派生值（迁移 `042` 已删）。**严格 B + 首期只交付台账**：`release_proof` 恒假、`projection.allowed` 恒 false → Q3 输出 insufficient。写入开关 `MACRO_SNAPSHOT_WRITE`（默认 0；关=只写旧表）。迁移顺序 `041`（建表）→ `042`（删写时派生列），人工 psql 执行 |
| `POST /internal/event-entities` | event_entities | Event Entity 物化 upsert（canonical_event_key 确定性幂等；响应含权威 `event_id`/`event_status`；`impact_sectors` 可选字符串数组，缺省 null → 冲突时保留原值；信封恒 code:200——禁止 code:0） |
| `GET /internal/event-entities` | event_entities | Event Entity 列表查询（status/dateFrom/dateTo 组合；status 读时重算；响应 `data.items`） |
| `POST /api/internal/attribution-feedback` | attribution_feedback_signals | **溯源弱反馈审计上报**（Task 7.1，2026-09-17）：body `{date, unit_key, mode, sample_size, hit_count, miss_count, hit_rate, suggestion, detail}`；`(date, unit_key)` upsert 幂等；**注意路径带 `/api` 前缀**（该 router 挂在 `/api` 下，同 attribution-chain）；本期只有观测层（不应用权重） |

> `prediction_records` 表（预测能力）：启动时自动建表（`src/index.ts`），列含 id/source_type/source_id/schema_version/prediction(JSONB)/verification(JSONB)/status(pending|verified|skipped)/due_dates(JSONB)/created_at；status `{pending, verified, skipped}`（无 expired）；**`appendVerification`（2026-08-31 起）改为 jsonb 按 horizon 原子合并写**（`verification || jsonb_build_object($1, COALESCE(verification->$1,'{}'::jsonb) || $2::jsonb)`，防并发读改写覆盖其他档位）；`status=verified` 只认各档位 entry 含合法 `result ∈ {hit,miss,insufficient}`（`PredictionVerificationEntry.result` 改可选 + 新增 `type`/`early_exit` 字段——早退标记与最终结果分离存储，early_exit-only entry 不置 verified）；skipped 行（gate_skipped/skip_reason）不计入命中率统计。Python agent-py scheduler 每日 16:00 到期验证任务消费（阶段 0 起验证口径 3.0，见 agent-py AGENTS.md B2）。
>
> `market_calendar_events` 表（事件日历，2026-08-30）：启动时自动建表（`src/index.ts`），承载 L1 交割日规则与事件日历，供 rhythm-master 前瞻读取；`POST /internal/calendar/events` 幂等 upsert。

### 7.2 Agent 分析报告持久化接口

供 Python Agent 持久化分析报告（scheduler 触发时写入，broadcast_agent 读取）：

| 接口 | 方法 | 说明 |
|------|------|------|
| `/internal/analysis-reports` | POST | Upsert 报告（`report_type` + `report_date` + `content` JSONB + 可选 `user_id` + `expires_at`） |
| `/internal/analysis-reports/:type/:date` | GET | 查询报告（按类型 + 日期） |
| `/internal/analysis-reports/:type/:date/:userId` | GET | 查询用户专属报告 |
| `/internal/analysis-reports/cleanup` | DELETE | 清理过期报告（`expires_at < NOW()`，定时 03:00 执行） |
| `/internal/briefing/generate-audio` | POST | 根据 broadcast 报告生成 MP3，并写回 `content.audio_path` |

> 数据库表：`agent_analysis_reports`，`content` 字段为 JSONB，唯一索引使用 `COALESCE(user_id, '')` 解决 NULL 问题。
> 建表脚本：`docs/sql/agent_analysis_reports.sql`
>
> **节奏大师（rhythm_master，2026-08-30）**：`VALID_REPORT_TYPES` 已含 `rhythm_master`；节奏大师报告按 `target_date + refresh_slot` 三元组存储（`user_id` 列承载 refresh_slot，slot ∈ morning/midday/after_close），GET 按 type + date + slot 取回对应版本。
>
> **review 回放对照（review_rerun，2026-12-05/G13）**：`VALID_REPORT_TYPES` 已含 `review_rerun`；由 agent-py `scripts/write_review_rerun_report.py` 写入，`user_id=NULL`，TTL=90 天。**它独立于 `review` 类型，禁止用回放覆盖当日生产 review 行**（12-03 有真实 18:30 full 报告）。公开读取走 `/api/agent/review-rerun[/:date]`（严格按日期，不降级）。

### 7.3 Agent 公开接口（前端直接调用，无需 X-Internal-Token）

| 接口 | 方法 | 说明 |
|------|------|------|
| `/api/agent/report/:intent/:date` | GET | 查询分析报告（intent: morning/wind_leader/hot_burst/broadcast/stock/alert/review/iterate，date: YYYY-MM-DD） |
| `/api/agent/review-rerun` | GET | **review 新旧链回放对照列表（G13，只读）**：`report_type='review_rerun'`、`user_id IS NULL`，按 `report_date DESC`，`limit` 默认 30 上限 50；每项含 `date`、`discovery`（before/after/primary）、`baseline`/`candidate`（status/primary/confidence/candidates/evidence/revisions/summary）；无数据 `items: []`。**不覆盖历史 review 行** |
| `/api/agent/review-rerun/:date` | GET | 严格按日期读取一份 review_rerun 对照；无数据 `data:null`，**不降级到最近一份**（避免日期错配） |
| `/api/agent/briefing/:slot/:date` | GET | **早/午/晚报统一出口 `briefing.v1`**（2026-11-22，只读投影）：`slot ∈ pre/mid/post`；pre=读 `brief_morning`+`broadcast_morning`，mid=读 `midday` 报告，post=读 `brief_evening`+`broadcast_evening`+`review`（`evening_extras` 投影异象结论/指数/涨跌家数/板块排行）；查无 → `{code:0,data:null}`；纯函数见 `src/core/routes/briefingEnvelope.ts`；须在 createAgentProxy 之前挂载 |
| `/api/agent/audio/:filename` | GET | 音频文件流服务（防路径遍历，默认目录 `AGENT_AUDIO_DIR` 或 `/home/aistock/aistock-agent-py/data/audio`） |
| `/api/agent/event/list` | GET | 事件传导报告列表（分页，page/pageSize；每项含 `chain_summary` 字段 + `impactVitality` 存活度标注） |
| `/api/agent/event/:eventId` | GET | 事件传导报告详情（完整 analysis_reports；顶层含 `chain_summary` 字段 + `impactVitality` 存活度标注） |
| `/api/agent/rhythm-master/:date` | GET | 节奏大师报告读取（公开，三时点 refresh_slot 版本；publicRouter 须在 createAgentProxy 之前挂载） |
| `/api/agent/event/timeline` | GET | **重大事件时间线**（公开，Phase 1）：按事件发生时间组织，未来事件提前可见。query 全部可选 `dateFrom`（缺省=上海今天）/ `dateTo`（缺省=今天+90天）/ `status`（scheduled\|upcoming\|ongoing\|occurred）/ `order`（asc\|desc，缺省 asc）/ `page`（缺省 1）/ `pageSize`（缺省 20，上限 100）；响应 `{code:0, data:{items,total,page,pageSize,hasMore}}`，item camelCase 含 `date`（后端算好的上海时区 `YYYY-MM-DD` 分组键）与 `impactSectors: string[]`（传导 chain Top3 优先、空回退 `event_entities.impact_sectors` 列、再空 `[]`）；event_status 用读时重算值；**不读 `agent_analysis_reports`**（GI 旁路；2026-09-24 展示层例外：① `source_type='news'` 事件 title 读取 `event_conduction` 最新报告 `content.title` 做标题对齐覆盖，无报告回退原始 title；② 所有事件 impactSectors 按最新传导报告 chain `impact_strength` 降序 Top3 覆盖展示；③ **occurred 事件须存在 event_conduction 报告行，否则排除**（无报告点击详情 404 → 前端「服务异常」），未来事件无报告保留——均不改准入/状态/排序）；须在 createAgentProxy 之前挂载 |
| `/api/agent/attribution-feedback/:date` | GET | **溯源弱反馈审计读取**（Task 7.1，2026-09-17，公开只读）：`{date, signals: [...]}`（camelCase，hit_rate 已归一为 number）；查无 → 200 + `signals: []` 降级；须在 createAgentProxy 之前挂载 |
| `/api/agent/attribution-chain/:date` | GET | 当日大盘归因链（`attributionChainRouter`，须在 createAgentProxy 之前挂载）：`{date, chain \| null}`；查无 → 200 降级不报错 |
| `/api/agent/sector-insight/:date` | GET | 板块四环聚合（`sectorInsightRouter`，须在 createAgentProxy 之前挂载）：风口板块 ∪ 溯源主因板块候选，按同花顺 `ts_code` 去重合并，每候选挂 `quote`/`trace`/`prediction` |

> **`sector-insight` 的 `trace.summary` 取源（2026-09-18 根治）**：**链优先** —— 读当日 `attribution_chains.children[].trace_summary`（匹配顺序 `ts_code` 裸码 → `sector_std` → `sector`），与「市场洞见」页同源；链无该板块（或链表缺失/查询失败，接口降级不报错）→ 回退报告 `display_report.sector_traces[板块名]`（该板块**自己**的 stages）→ 再回退旧单板块形状 `market_trace.trace`。修复两个叠加问题：① `market_trace.trace` 是**单板块形状**（只承载当天第一个板块），多板块日所有 `review_primary` 候选原先共用同一份摘要（三个板块显示同一句话）；② 与大盘归因链口径分裂。纯函数 `extractPerSectorTraceEntries` / `indexChainTraceSummaries` + `buildCandidatesMap` 主因项新增可选 `item.trace`（缺省回退第 3 参，旧调用方行为不变）。**响应契约未变**（`SectorInsightTrace` 字段与形状不变，仅取值更准），两个前端 0 改动。**2026-09-18 R25（"折叠卡显示的应该是归因结论、不是触发"）**：报告侧摘要再加一层优先——**`conclusion`（agent-py 新增的一句话归因结论）→ 顶层 `summary`（旧数据兼容）→ trigger headline**；`extractTraceSummary` 内只做 `conclusion` → trigger（顶层 `summary` 的优先级在 `extractPerSectorTraceEntries`：`conclusion || top || extractTraceSummary(trace)`，**conclusion 必须压过顶层 summary**，有直测护栏）。根因：`SectorChainResult` 此前无结论字段 → 报告侧摘要只能落 trigger headline（= 原因第 1 段），于是市场洞见链分支 / 板块预判页 / 板块详情页三处折叠卡显示的都是「触发」。**仍未新增响应键**（结论折进 `trace.summary` 透出），`aistock-app-frontend` **0 改动**。
>
> **`trace.stages`：每板块 4 段原因链透出（2026-09-18 加性，界面消费待做）**：板块溯源本身就是一条原因链，但它是 **4 段** `现象 → 触发 → 传导 → 影响`（**不是**大盘主因链的 6 段 `structural_root/trigger/transmission/exposure/repricing/observable_result`）——板块的「触发」才是原因，其余三段是现象与后果。数据一直在 `display_report.sector_traces[板块名].stages`（agent-py `f600807` 起），但此前只取了 trigger 段 headline 当 `trace.summary`，过程/每段 `claims`/证据 URL 全未外露。现新增 `extractTraceStages(trace)` 纯函数并把结果加到 `SectorInsightTrace.stages?: {kind, headline, claims[], evidence[{url,title}]}[]`（加性可选键）：**保源序**（4 段顺序本身是语义）、段非对象或 `kind` 空白 → 丢、`headline` 缺失 → 空串（保留段）、`claims` 只留非空字符串、`evidence` 只留 url 或 title 至少一个非空的条目（url 缺失归一 null）、全空 → **省略键**（不编造空链）。**消费方待做（组长裁定：先只透出数据、界面稍后）**，届时**两处都放**：板块详情页板块研判卡（默认折叠「查看溯源过程 ▾」）+ 市场洞见链分支展开态。**展示硬约束（未实现）**：触发段未确认时（headline 为「未检索到…」）必须渲染成"未确认"而不是当原因，否则又变成"看起来已归因"。

> **`chain_summary` 字段契约**（2026-08-10 新增）：`{industry, direction, impactStrength, reason}[]`，由 `src/core/routes/internal.ts` 的 `extractChainSummary` 从 `content.analysis_reports.event_transmission.chain` 提取（按 impactStrength 降序 Top5，过滤空 industry，不修改原 chain）。旧数据（无 chain）返回 `[]`，禁止返回 undefined/null。此字段专供前端展示，Python Agent 无需消费。

> **时间线 `impactSectors` 字段契约**（2026-09-24 新增）：`string[]`（板块名，最多 3 个），数据优先级 **传导 chain Top3 > `event_entities.impact_sectors` 列（KG 预计算）> `[]`**。`EventTimelinePublicRouter` 的 `loadConductionPayloads` 对分页内全部 eventIds 一次 `IN (...)` 查最新 `event_conduction` 报告，`topImpactSectors(chain, 3)` 按 `impact_strength` 降序取板块名（过滤空 industry）；与 Event Conduction 的 `impact_industries`（无序 set）语义不同，**禁止混用**。agent-py 每日 07:00 `impact_sectors_precompute` cron 对 calendar 未来事件（scheduled/upcoming + 列值为空）用 KG 行业向量匹配 Top3 写回，宏观事件无可靠行业保持 `[]` 不 LLM 强猜。migration：`023_event_entities_impact_sectors.sql`。

> publicRouter 必须在 createAgentProxy 之前挂载（`src/index.ts`），Express 按注册顺序匹配。`eventTimelinePublicRouter`（`/api/agent/event/timeline`）同样必须在 createAgentProxy 之前挂载，否则会被反代到 Python。

### 7.6 预测公开接口（前端直接调用，无需 X-Internal-Token）

| 接口 | 方法 | 说明 |
|------|------|------|
| `GET /api/predictions` | GET | 历史预测列表（B2.1）：`status=all\|pending\|verified`（默认 all）+ `page`（默认1）+ `pageSize`（默认20，上限50），按 created_at DESC；响应含 `items`（每项附 `report_date`，从 source_id `review:YYYY-MM-DD` 解析，失败回退 created_at 上海日期）+ `stats`（total/pendingCount/verifiedCount/hitRate/verifiedHorizonCount/hitCount/missCount + approximateHorizonCount + `bucketStats` 三桶；命中率 = hit/(hit+miss)，insufficient 不计；**阶段 0（2026-08-27）起命中率按 `methodology_version` 版本过滤（默认 `CURRENT_METHODOLOGY_VERSION='2.0'` 防跳变，3.0 记录隔离；旧记录无版本兼容视为 2.0），档位进度 verifiedHorizonCount 全量（版本无关）**）+ `pagination`；`id` 已归一为数字（pg BIGSERIAL 返回 string） |
| `GET /api/predictions/:id` | GET | 历史预测详情；`:id` 非正整数 → 400，不存在 → 404 |

> `modules/prediction/publicRouter.ts`（含 `__predictionPublicDependencies` 测试注入点，测试见 `publicRouter.test.ts`，15 用例 mock Service 层不触达 PG）。版本过滤四处同步：agent-py `prediction_stats._CURRENT_METHODOLOGY_VERSION` / `prediction_validator._METHODOLOGY_VERSION`(3.0) / `_BACKFILL_METHODOLOGY_VERSION`(2.0) / 本文件 `CURRENT_METHODOLOGY_VERSION`。切换 3.0 为默认过滤版本时改本文件常量为 `'3.0'`（存量无版本记录随之隔离）。

### 7.4 Agent 反代接口

| 接口 | 方法 | 说明 |
|------|------|------|
| `/api/agent/*` | GET/POST | 反代到 Python FastAPI（SSE 流式透传，自动注入 `X-Internal-Token`）。**P0 身份鉴权（chat 三路径）**：`/chat/message`、`/chat/stream/messages`、`/chat/stream/updates` 校验 `Authorization: Bearer` JWT（非法/过期 401，上游零调用）+ 覆写 body `user_id` 为 openid（无 token 置 null）；非 chat 路径行为不变（原始 pipe 透传） |
| `/api/agent/ws/chat` | WS | **P0 Chat WS 桥接**（`core/ws/chat-bridge.ts`）：upgrade 验签 query `token`——无 token 放行（user_id=None）、非法/过期 `close(4401)`；作为 WS 客户端连 agent-py（带 `X-Internal-Token`），双向转发并覆写消息体 `user_id`（前端→上游），上游→前端字节原样透传 |

> 配置环境变量 `AGENT_PY_URL`（默认 `http://localhost:8080`）、`JWT_SECRET`（chat 路径验签）。
> **Caddy 部署顺序**：WS 面收口依赖 Caddy 删 `gupiao-api.yaozhineng.com` 块内 `@agentWs` 命名路由（使 `/api/agent/ws/*` 落 app-api 56790）；切换前 WS 仍直连 agent-py。

### 7.5 Chat 会话与用量接口（前端直接调用，JWT openid 鉴权）

| 接口 | 方法 | 说明 |
|------|------|------|
| `/api/chat/sessions` | POST | 幂等 upsert 会话元数据（`{session_id, question}`；title=question 前 30 字或'新会话'；同 id 重复上报仅刷新 last_message_at，不改 title/归属；id 已归属他人→409；401 未登录；400 session_id 非法） |
| `/api/chat/sessions` | GET | 当前用户最近 50 个会话（last_message_at DESC，camelCase：session_id/title/last_message_at/created_at） |
| `/api/chat/sessions/:id` | DELETE | 删除会话（id + user_id 双条件，防越权删他人会话） |
| `/api/chat/usage/summary` | GET | 当前用户累计 token 用量（prompt/completion/total_tokens + turn_count，无记录全 0） |

> 身份契约：JWT payload 的 `openid` 即计费 user_id（Authorization Bearer 优先，Cookie `token=` 兜底）。**P0（2026-08-11）**：chat agent 路径（HTTP chat 三路径 + WS 桥接）的 `user_id` 由 app-api 验签后服务端注入，客户端自报一律失效（无 token 为 null）。
> **token-revocation（2026-08-11）**：signJwt 自动生成 `jti`；`POST /api/auth/logout` 按 jti 写 `token_blacklist:{jti}`（TTL=剩余寿命）；鉴权入口（chat/auth/monitor/insight/stock-trace + agent.proxy chat 三路径 + chat-bridge WS）验签后查黑名单，命中 401 / close(4401)；`degraded`/`legacy` 为显式降级字段，前端可选用作提示（不改 token 存储方式）。
> 数据库表：`chat_sessions`（P9 会话元数据：id PK、user_id、title、last_message_at、created_at，索引 idx_chat_sessions_user）、`chat_token_usage`（P10 线 2 用户维度计费：BIGSERIAL PK、user_id、session_id 预留、三个 token 字段、question、created_at），均在启动时自动建表（`src/index.ts`）。

## 8. 定时任务速查

| 时间 | 任务 | 说明 |
|------|------|------|
| 启动时 | trend_scores 自动迁移 | CREATE TABLE IF NOT EXISTS + ALTER TABLE ADD COLUMN IF NOT EXISTS ma60_excluded（堵住 deploy.sh 漏执行 SQL 的缺口） |
| 启动时 | users 账户模型自动迁移 | `password_hash` / `is_vip` 列 + 统一账户模型（`id` 主键切换、`openid` 去 NOT NULL、引用 `users(openid)` 的外键摘除后重建、`user_stocks.user_id`）。**要求应用连接角色（`aistock`）拥有 `users` 及被引用表（`user_settings`/`user_stocks`/`user_notifications`/`user_subscriptions`）的 owner 权限**，否则 `ALTER TABLE` 抛 `must be owner of table ...` |
| 启动时 | 交易日历预热 | 异步 `TradingCalendarRefreshService.refresh()` + `tradingCalendarStore.load()`（不阻塞启动，Tushare 慢不应致起不来） |
| 00:00 | 业绩预测自动更新 | 同花顺数据 |
| 00:05 | 数据同步 | — |
| 00:30 | 交易日历刷新 | `TradingCalendarRefreshService.refresh()` + `tradingCalendarStore.load()`（Tushare `trade_cal`/SSE，窗口 去年~明年） |
| 02:00 | 趋势股批量评分 | TrendBatchService（含60日均线剔除），每天执行不检查交易日 |
| 03:00 | 报告清理 | 删除过期 Agent 分析报告（`expires_at < NOW()`） |
| 03:00 | 知识图谱/其他 | — |
| 03:00 | 风口龙头分析 | WindLeaderAnalyzerService（空结果不覆盖旧数据） |
| 08:00 | 数据预热 | — |
| 09:30-15:05 | 机构调研检测 | 交易日 6 个时段（开盘/上午/午前/午盘/尾盘/收盘） |
| 09:05-15:05 每小时 | 今日风口榜缓存预热 | `WindLeaderService.warmTodayHotSpots()`（`5 9-15 * * 1-5`；`isAShareTradingTime()` 守卫，自动跳过非交易日/午休/15:00 后；模块级单飞 + 失败重试 1 次；缓存 `wind_leaders_today_v1` 供 `GET /api/cn/wind-leaders/today` 读取，不落库） |
| 11:30 | 午盘价格打点 | PriceMoveService.run('midday')，触发改接 stocktrace 事件层（mv 事件），`isEligiblePriceSecurity` 过滤非 A 股/ST/退市，阈值 `changePct` 映射 |
| 11:50 | ~~午盘补抓~~ | **已停用**（2026-08-15，数据一致性由 stocktrace 事件层保证） |
| 15:05 | 尾盘价格打点 | PriceMoveService.run('close')，同方向升级/反方向独立事件，触发改接 stocktrace 事件层 |
| 15:00 | 数据归档 | — |
| 15:35 | 板块轮动榜同步 | RotationBoardStore.syncRotationHistory（交易日收盘后增量，幂等；首次部署启动时自动回填近140交易日） |
| 15:50 | 事件影响存活度 | EventImpactVitalityService.runVitalityDaily（交易日守卫；`VITALITY_ENABLED` 默认 true 生产启用，显式设 false 可关闭计算） |
| 19:05 | 收盘后任务 | — |
| 20:30 | 宏观预期快照 | `fetchAndStoreWithRetry(7)` 落 `macro_expectations`（今日 + 未来 7 天，point-in-time 回溯供 M1 预期差）；**不挂交易日守卫**，重试后失败会醒目告警。**2026-12-09 起加性**：`MACRO_SNAPSHOT_WRITE=1` 时在同一次调度里追加写 `macro_expectation_snapshots`（仅 `CN_CPI_YOY`），新表失败只告警、不影响旧表与后续调度 |

> 所有 cron 任务必须指定 `{ timezone: 'Asia/Shanghai' }`。
>
> **2026-10-02 起**：原 `06:40 / 12:40 / 18:40` 的「Calendar → Event Entity 物化」cron（`CalendarEntityCron`）**已移除**——物化方案废弃，时间线改为 `EventTimelinePublicRouter` 请求时直查 `market_calendar_events`（确定性准入 `qualifyCalendarEvent`），不依赖任何 cron，calendar 表更新即刻反映到时间线。
>
> **事件影响存活度（2026-10-15，全栈闭环）**：判断已推送重大消息的影响是否仍在传递（如 10/1 摩根新闻影响至今仍在）。观测口径 = chain Top3 行业 ≈ 同花顺行业板块（`getThsIndex('I','A')`，实测行业名覆盖 98% vs hotCirclePlate 57%；另配 4 条别名桥接），`daily_excess = 板块涨跌幅 − 上证指数涨跌幅`，`vitality = 0.35·aligned_ratio + 0.30·recency + 0.20·cum_excess + 0.15·reinforce`（传导强度分，不乘时间衰减）；**状态判定分两层**：先按事件类型定期限 `horizon = half_life(event_type) × VITALITY_HORIZON_MULTIPLIER`（policy 56 / macro 40 / geopolitical 28 / industry、技术 20 / company 12 / 市场动态 8 天），再判消散——窗口内 `aligned_days ≥ 1`（曾形成定向传导）且（年龄 ≥ 期限 或 最近连续 `VITALITY_REVERSAL_DAYS` 日反向超额）→ `expired`；曾起效未到期 → `alive`；从未形成定向传导 → `fading`（未起效 ≠ 已消散，禁判 expired）；行业映射不到板块 → `no_observation`。前端只渲染 `expired`（「影响已消散」），alive/fading 是默认预期不标注。**chain 必须自持久化到 `event_impact_vitality_baseline`**：event_conduction 报告 TTL=7 天且 03:00 ReportCleanupCron 会物理删除，chain 随报告消失——故新增「**落库即冻结**」：`POST /internal/analysis-reports` 在 `report_type='event_conduction'` 落库成功后 best-effort `snapshotBaselineForEvent`（`INSERT ... ON CONFLICT (event_id) DO NOTHING`，一次定稿；try/catch 只告警不阻断报告写入），从此不再依赖 15:50 cron 事后补。结果落 `event_impact_vitality_daily`（兼作长期事件池）。**接出**：`/api/agent/event/list` 与 `/api/agent/event/:eventId` 每项/顶层附 `impactVitality: {score, status, statDate} | null`（列表批量查 `getLatestVitalityByEventIds`，`IN ($1,$2,...)` 标量占位符防 42P18；**只标注、不排序、不过滤**），APP/Web 两端 `VitalityBadge` 于标题下方单独一行渲染「影响已消散」（仅 expired；alive/fading/no_observation 不渲染）；另提供 `POST /internal/event-vitality/run` 手动回补入口。开关：`VITALITY_ENABLED`（默认 true 生产启用，显式 false 关闭）/ `VITALITY_WINDOW_MAX_DAYS=45` / `VITALITY_HORIZON_MULTIPLIER=4` / `VITALITY_REVERSAL_DAYS=2` / `VITALITY_EXCESS_MIN_PCT=0.5` / `VITALITY_RECENT_ALIGNED_DAYS=3` / `VITALITY_HALF_LIFE_DAYS`（policy:14,macro:10,geopolitical:7,industry:5,company:3,market:2）。

## 9. 常用命令

```bash
pnpm install              # 安装依赖
pnpm dev                  # 开发模式（tsx watch 热重载）
npx tsc --noEmit          # TypeScript 类型检查
pnpm build && pnpm start  # 生产模式
pm2 start ecosystem.config.json  # PM2 部署
pm2 logs aistock-api      # 查看日志
```

## 10. 相关项目

- [aistock-app-frontend](../aistock-app-frontend) — App 前端（uni-app）
- [aistock-agent-py](../aistock-agent-py) — Python Agent 推理服务
- [aistock-api](../aistock-api) — 原 PC Web 后端（兼容参照）

### 2026-09-03 更新：自选股洞察阶段 2（轻量预判 forecast 落库）——已于 2026-09-13 移除

> forecast（轻量预判）功能已彻底下线。迁移 `022_drop_forecast.sql` 已删除 `stock_trace_events` 与 `stock_info_judgements` 的 `forecast` 列（保留 `is_limit_up`）。以下端点/类型/Service 已全部删除：
>
> - `GET /internal/stock-trace/light-predict-targets`、`PATCH /internal/stock-trace/events/:eventId/forecast`、`PATCH /internal/stock-info/judgements/:id/forecast`
> - `ForecastSlot`、`LightPredictTarget` 类型（`types.ts`）
> - `StockTraceService.listLightPredictTargets`、`upsertEventForecast`；`StockInfoService.upsertJudgementForecast`
> - `PriceFact.isLimitUp?` 保留（涨停文章命中标记，仅 `is_limit_up` 断句）。

### 2026-11-07 修复：事件创建/归因日期/板块轮动/605 段

- `StockTraceService.createUserEvents` 过滤 `user_stocks.openid IS NULL`；`getTriggerEvent` 用 `trading_date::text`。详见 `src/modules/stock-trace/AGENTS.md`。
- `RotationBoardStore.computePctMap` 输出 `YYYY-MM-DD` 日期键；`shared/utils/stock.ts` 的 `getStockIdentity` 补沪市主板 `605` 段。详见 `src/modules/monitor/AGENTS.md`。
- 影响面：自选股异动事件创建成功率、洞见归因文章源、节奏大师板块涨跌幅、趋势股 605 段评分。
