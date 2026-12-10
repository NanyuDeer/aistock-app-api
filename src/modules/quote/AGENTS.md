# quote 行情模块

## 功能
提供 A 股实时行情、K 线、资金流向、个股信息、龙头股、股票分析等查询接口。

## 对外接口（路由）
- `GET /api/cn/stock/quotes/core` — 核心行情
- `GET /api/cn/stock/quotes/realtime` — 实时行情
- `GET /api/cn/stock/quotes/activity` — 活跃行情
- `GET /api/cn/stock/quotes/kline` — K 线数据
- `GET /api/cn/stock/fundamentals` — 基本面行情
- `GET /api/cn/index/quotes` — A 股指数行情
- `GET /api/gb/index/quotes` — 全球指数行情
- `GET /api/cn/stocks/:symbol/capital-flow` — 个股资金流向
- `GET /api/cn/tags/:tagCode/leaders` — 板块龙头
- `GET /api/cn/stocks/:symbol/analysis` — 个股分析
- `GET /api/cn/stocks` — 股票列表
- `GET /api/cn/stock/infos` — 批量个股信息

## 依赖的 shared 类型
- `shared/types/cache` — 缓存键、TTL 配置
- `shared/utils/CacheService` — Redis 缓存
- `shared/utils/validator` — A 股代码校验
- `shared/utils/response` — 统一响应
- `shared/utils/tradingTime` — 交易时间判断
- `shared/utils/httpAgent` — HTTP 会话复用
- `shared/utils/stock` — 股票代码身份识别
- `shared/utils/throttle` / `throttlers` — 限流

## 收盘快照（close-snapshot）约定

- `highest_board` 以 `limit_step` 天梯为权威；**Tushare 返回的 `nums` 是字符串**（如 `"6"`），必须 `Number(row.nums)` 转数后再比较，
  否则 `Number.isFinite("6") === false` 会把整行过滤成 0。天梯返回空时用涨停池 `status`（`N天N板`）解析兜底，
  禁止直接落成 0（2026-11-02 生产事故：天梯为空 → 0 被下游当成“无连板”事实）。
- 参数为 `?date=YYYY-MM-DD`；**不是** `?trade_date=`（后者会被忽略并走“今日”分支，未收盘时返回 `409 market_not_closed`）。

## 跨模块依赖
- `modules/monitor/ThsService` — 同花顺数据（分析用）
- `modules/monitor/ClsStockNewsService` — 财联社新闻
- `modules/monitor/TenxScoreService` — 评分基础设施（setAiIndicatorScores 注入 AI 资讯打分；十倍股独立模块已下线，共享计算函数保留）

## 内部子模块
- `analysis-agent/` — 个股分析 Agent 工具（tools/prompts/types）

## 开发注意事项
- 行情数据必须使用腾讯行情 API，禁止东方财富
- 龙头股数据来自同花顺/Tushare
- K 线数据来自 Tushare
- 所有行情接口均支持缓存，使用 CacheService
- **行情缓存键必须按 level 区分前缀**（core/activity/fundamental 各自独立，见 `quoteCacheConfig`）。2026-08-20 曾因 `getCachedBatchQuotes` 固定用 `stock_quote:core:` 前缀，导致 `activity` 打点命中 core 缓存（缺"今开价"）→ `moveBps` 恒 null → 价格异动（午/尾盘）永不触发
- **个股 AI 分析大模型超时默认 120s**（`STOCK_ANALYSIS_LLM_TIMEOUT_MS` 可覆盖，仅 ≥30000 生效，见 `StockAnalysisService.resolveStockAnalysisLlmTimeoutMs`）。2026-11-12 周会任务 3 曾因硬编码 45s 小于线上模型真实耗时（实测 ~51s），`POST /cn/stocks/:symbol/analysis` 恒定 45s 后 500，App「AI 资讯洞见」一直停在生成中；新增自选股无历史记录必走该 POST
- **个股 AI 分析默认关闭 Qwen3 thinking**（`buildModelRequestBody` 固定传 `chat_template_kwargs.enable_thinking=false`，`QWEN_ENABLE_THINKING=true` 可恢复）。开启 thinking 时单次分析实测 240s 仍未结束，关闭后同一请求 88.1s 完成；分析只要求严格 JSON，reasoning token 无收益
- **个股 AI 分析非流式客户端内部也走流式**（`generateStockAnalysis` 统一调用 `requestModelStream`，流式失败回退 `requestModel`）。2026-11-15 07:19 线上 `POST /cn/stocks/601899/analysis` 63.5s 后 500，同服务直调 40.7s 成功；原因是上游大模型网关对非流式长生成约 60s 空闲断开，流式路径可持续到 88s
- **`/internal/ths/:code/daily` 收盘后追加当日实时 bar（2026-12-10）**：Tushare `ths_daily` 官方 19:20/21:00 才更新，rhythm 收盘卡 17:30 取不到当日行。`ThsBoardService.getBoardDailyRange` 在交易日 15:05 后、`end >= 今日`、Tushare 末根恰为前一交易日时，用同花顺 `today.js`（每板块每日最多 1 次，进程内按 `code+交易日` 缓存）追加一根：`pct_chg = 现价/末根 close - 1`，`close/open/high/low` 取 today.js，`vol/amount` 保 null。缺口/失败/非交易日/15:05 前一律不追加；`THS_DAILY_APPEND_TODAY=0` 回滚。**副作用**：prediction_validator/condition_met 也消费该路由，收盘后 `today_open/high/low` 会从“昨日行”变为真正的当日行（已与用户确认接受）。
