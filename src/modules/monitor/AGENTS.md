# monitor 监控模块

## 功能
个股异动监控、风口龙头、新闻、业绩预测、趋势股评分（含60日均线剔除）、AI 知识图谱、行业知识图谱、个股-板块映射、股票同步、共振检测。

## 对外接口（路由）
- `GET /api/cn/stock-monitors/events` — 个股异动列表
- `GET /api/cn/stock-monitors/events/:stockCode` — 指定股票异动事件
- `GET /api/cn/stock-monitors/stats` — 个股异动统计
- `GET /api/cn/wind-leaders` — 风口龙头
- `GET /api/cn/wind-leaders/today` — 今日风口榜（当日板块榜 + 涨跌幅来源 + 龙头股；读缓存 `wind_leaders_today_v2`，limit 1..20 默认 10，无数据 404）
- `GET /api/cn/wind-leaders/board-kline` — 板块日 K 线（同花顺 bk_ 源，近 N 日默认 120）
- `POST /api/cn/hot-keywords/detect` — 热词检测
- `GET /api/news/*` — 新闻接口
- `GET /api/cn/favorites/industry-aliases` — 自选股行业别名（读 `user_stocks` join `stocks.industry`，经 `shared/utils/industryAlias` 做旧申万名归一 + 申万一级同族展开，返回 `{[symbol]: {name, industry, aliases: string[]}}`；供事件传导「自选股相关事件」卡片与事件 `chain_summary` 行业求交）
- `GET /api/cn/stocks/profit-forecast` — 业绩预测
- `GET /api/cn/stocks/trend-score/*` — 趋势股评分
- `GET /api/aigraph/*` — AI 知识图谱
- `GET /api/kg/*` — 行业知识图谱

## 核心文件
- `controller.ts` — StockMonitorController（个股异动监控）
- `windLeaderController.ts` — 风口龙头/机构调研/热词
- `newsController.ts` — 新闻
- `profitForecastController.ts` — 业绩预测
- `trendScoreController.ts` — 趋势股评分（S/A/B/C/D 评级 + 60日均线剔除）
- `TrendBatchService.ts` — 趋势股批量评分（cron 凌晨2点）
- `FeishuMessageAiService.ts` — 领取待处理飞书消息、调用千问并生成按股票关联的关键词
- `TenxScoreService.ts` — 评分基础设施（共享计算函数，被 TrendScoreService 依赖；十倍股独立模块已下线）
- `aiGraphController.ts` / `industryKGController.ts` — 知识图谱
- `RotationBoardStore.ts` — 板块轮动榜持久化（同花顺板块指数日线 + hotCirclePlate mrpm，网页"板块轮动表"同款口径；每日涨/跌前10 落库 `board_rotation_daily`，供风口龙头与趋势股评分读取；**下游"上榜次数"统计只取涨幅榜 up_rank，跌幅榜仅用于展示不计入**；近30日以 mrpm 为准，更早由日线推导）；`fetchBoardKline` 按需拉取单板块日 K 线（OHLC，1h 缓存）
- `EventImpactVitalityService.ts` — 事件影响存活度（判断已推送重大消息的影响是否仍在传递）。chain Top3 行业 ≈ 同花顺行业板块（`getThsIndex('I','A')` 建名→码索引 24h 缓存 + `INDUSTRY_ALIAS_BRIDGE` 4 条别名桥接），`daily_excess = 板块涨跌幅 − 上证指数涨跌幅`，`vitality = 0.35·aligned_ratio + 0.30·recency + 0.20·cum_excess + 0.15·reinforce`（传导强度分，不乘衰减），状态判定先按事件类型定期限 `horizon = half_life × VITALITY_HORIZON_MULTIPLIER`（policy 56 / macro 40 / geopolitical 28 / industry、技术 20 / company 12 / 市场动态 8 天），再判是否消散：曾是 `aligned` 且（到期 或 最近连续 `VITALITY_REVERSAL_DAYS` 日反向）→ expired；曾起效未到期 → alive；从未 aligned → fading（未起效 ≠ 已消散）。前端只渲染 expired（「影响已消散」）。**chain 必须自持久化到 `event_impact_vitality_baseline`**（event_conduction 报告 TTL=7 天，03:00 ReportCleanupCron 会物理删除 chain）：`snapshotBaselineForEvent` 由 `POST /internal/analysis-reports`（`report_type='event_conduction'`）**落库即冻结**（`ON CONFLICT (event_id) DO NOTHING` 一次定稿），不依赖 15:50 cron 事后补；结果落 `event_impact_vitality_daily`。**读接口**：`getLatestVitality`（单事件）/ `getLatestVitalityByEventIds`（批量，`IN ($1,$2,...)` 标量占位符防 42P18），供 `/api/agent/event/list`、`/api/agent/event/:eventId` 输出 `impactVitality: {score, status, statDate} | null`（**只标注、不排序、不过滤**）。**手动触发**：`POST /internal/event-vitality/run`（强制 `enabled: true`）。交易日 15:50 cron（`VITALITY_ENABLED` 默认 true 生产启用，显式 false 关闭）
- 对应 Service 文件

## 依赖的 shared 类型
- `shared/types/cache` — 缓存键定义
- `shared/utils/CacheService` — Redis 缓存
- `shared/utils/*` — 各种工具函数
- `core/db` — 数据库连接

## 跨模块依赖
- `modules/quote/TushareService` — Tushare API 基础服务
- `modules/quote/TencentQuoteService` — 行情数据
- `modules/quote/TencentKlineService` — K 线数据
- `modules/quote/SinaMoneyFlowService` — 资金流向
- `modules/crawler/FeishuResearchReportService` — 飞书研报
- `modules/crawler/TushareInfoService` — 股票信息
- `modules/crawler/StockInfoService` — 股票信息（研判）

## 开发注意事项
- 行业知识图谱（`IndustryKGService`）：
  - 行业上下游边由 AI 批量生成（`buildAIEdges`，每批 20 行业）+ **专家人工修正表**（`EXPERT_INDUSTRY_RELATIONS`，按行业名精确匹配，约 90 个热门行业权威上下游）双重保障；`applyExpertEdges` 幂等覆盖 AI 边，缓存命中与重新生成统一生效
  - 缓存 TTL 修复：full_graph.json 的过期判断用缓存内部 `updateTime` 而非文件 mtime（mtime 会被龙头股后台加载重写刷新，导致永不更新）；`rebuild(force)` 支持强制跳过 ai_edges 缓存
  - AI prompt 明确：881xxx 为二级行业、884xxx 为三级细分，严禁把并列/细分-父级/服务外包当上下游
- 风口龙头分析使用 `WindLeaderAnalyzerService`，每天凌晨 3 点定时执行（全行业覆盖，不再筛选AI板块）；轮动窗口 120 天（`LONG_WINDOW`），数据源为 `RotationBoardStore` 落库的板块轮动榜（每日涨/跌前10 落库供"板块轮动表"展示；**上榜次数 freq120（近120交易日）/freq10（近10交易日）只统计涨幅榜**，跌幅榜不计入，对齐同花顺网页口径），板块区分 cycle=short（短线）/long（长线，月线多头排列且同比环比向上确认）；轮动榜每日 15:35 收盘后增量同步、启动时自动回填；**近30日以 hotCirclePlate 的 mrpm 为准**（官网同款完整榜，修复 last.js 当日 bar 缺失导致的当日榜残缺）
- 风口榜单会出现行业板块（881xxx）：行业板块不走"概念→行业"映射（`mapConceptToIndustries`），改走 `mapIndustryToChain` 直接从知识图谱取行业上下游（`getUpstreamDownstreamByName`，失败返回空不阻塞）；前端 WindLeaderPanel 流向图支持无 related 节点的行业板块布局
- 龙头股爬取必须经 `isValidStockCode`/`isValidStockName`/`extractStockCodeFromHref` 校验：同花顺概念页新闻链接（`news.10jqka.com.cn/20260805/...`）URL 中日期 `202608` 会被旧正则 `/(\d{6})/` 误当股票代码、新闻标题被当股票名（曾污染 leading_stock 如"概念细分|玻璃基板…"）；爬取候选必须命中板块成分集合（`rankLeadingStockCandidates`），未命中一律剔除（曾使无关股「园林股份」成为龙头）；排序规则为 涨停 → 连板数 → 涨幅 → 成交额 → 流通市值，`leading_stock_info.match_source` 标识来源（crawler/constituent_rank/fallback）；爬取失败时回退成分榜第 1，仍无则回退 main_stocks 评分最高者补全 code/价格（行业板块 881xxx 无概念页龙头结构）
- 长线风口榜龙头展示用 `long_leader` 字段（趋势龙头，非爬虫龙头）：`queryTopTrendScore` 查 `trend_scores` 最新评分日中成分股集合内 score 最高、非 D 评级且未被 60 日线剔除的股票；行业板块（881xxx）用 `getBoardTopStocks(20,'industry')` 成分股代码、概念板块用概念成分股代码；无命中回退 main_stocks 评分最高者
- 推送历史在交易日 15:30 后执行收盘结算，并通过启动补偿和历史接口读取检测修复漏跑任务。
- 机构调研推荐使用 `HotBurstService`，交易日多次检测
- 飞书消息 AI 任务每分钟执行一次；仅处理正文/OCR非空且已有候选股票代码的消息，失败不自动重试
- 趋势股批量评分由 cron 调度（凌晨 2 点），含60日均线剔除规则（连续两日跌破60日线→从Top列表剔除）
- **趋势评分不持久化 raw_data**（2026-12-10）：此前每条评分把整份 Tushare 取数快照（4-5 年财务/行情/股东/THS，约 380KB/行）写入 `trend_scores.raw_data`，18k 行使 TOAST 膨胀到 7.4GB，但全仓无任何读取方。现已停止写入并由迁移 `043_trend_scores_drop_raw_data.sql` 重建表回收空间；新增列前必须先确认有真实读取方。
- 趋势股评分技术面 K 线展示数据用腾讯**前复权**日K（`TencentKlineService.getKLine` + `parseTencentKlineToTrendKline`，fqt=1，近120日），消除除权/除息导致的不复权价格断裂假跳变（如源杰科技 2026-05-18 除权后 40% 断裂）；获取失败回退 Tushare 不复权数据
- 业绩预测自动更新由 cron 调度（凌晨 0 点）
- 业绩报告自动更新（`PerformanceReportAutoUpdateService`，凌晨 0 点）：**无候选池**，按日期增量发现四类数据，各类型只查自己的发现源：
  - 业绩正式报告（formal）：`disclosure_date.actual_date`=昨日 全市场发现 → 对命中的股票逐只拉 `income` 明细（income 不能批量只能按股，故只在 discovery 命中时拉）
  - 业绩预告（express）：`forecast.ann_date`=昨日 批量发现（行内自带净利润范围+摘要）
  - 业绩快报（express）：`express_vip(end_date=最近两个报告期)` 全量分页，客户端过滤 `ann_date`=昨日（快报无法按 ann_date 批量）
  - 研报评级（rating）：`report_rc.report_date`=昨日 批量发现
  - 各源 INSERT+通知，已存在跳过；昨日四源均无新增时用前 2 个自然日窗口重扫补漏
  - `disclosure_date.pre_date` 额外推送"预计披露日"前瞻提醒（仅订阅者）
  - 事实（实测）：`forecast`/`report_rc`/`disclosure_date` 可按日期全市场批查；`express_vip` 按 end_date 全量（不支持按 ann_date）；`income`/`cashflow`/`balancesheet`/`express` 必须传 ts_code。快报(express)与预告(forecast)目标公司基本不重叠（银行/券商常发快报但从不发预告），两者都需要。TushareService 提供 `getForecastByAnnDate`（forecast 按公告日批查）、`getExpressVip`（express_vip 按报告期全量分页）

### 2026-11-07 修复：板块轮动 pct_change 全 0 + 605 段交易所映射

- `RotationBoardStore.computePctMap` 输出日期键统一为 `YYYY-MM-DD`（原为 K 线原始 `YYYYMMDD`）：`buildRowsFromMrpm` 传入的是 `normalizeTradingDate` 后的连字符日期，键口径不一致使 `pctMap.get(code)?.get(date)` 恒 miss，`?? 0` 把 mrpm 覆盖的近 30 个交易日 `pct_change` 全部写成 0（实测 159 日 / 3181 行中 602 行为 0，且集中在最近 30 日）。历史行由日线推导、口径本已一致，无需改动。
- `shared/utils/stock.ts` 的 `getStockIdentity` 补 `605` 段（沪市主板，2019 年起启用）：此前落入 `unknown`，`toTsCode` 生成 `605xxx.UNKNOWN` 导致 Tushare 日线返回空、趋势股技术面 NaN（实测 9 只 605 股票 96 行全部 NaN）。

### 2026-11-15 修复：今日风口领涨股取到大幅下跌股票

- 现象：影视院线板块当日 +4.37%，领涨股却显示华策影视 -13.97%（hot_sectors 里的旧快照/爬虫龙头）。
- 修复：`fillMissingLeadingStocks` 的候选条件由「`leading_stock == null`」扩展为「缺失 / `change_pct == null` / `< 0`」；`fillLeadingStocksFromTopGainers` 对已有龙头当日涨跌幅为负或缺失的板块，用成分股当日涨幅第一替换（仅当涨幅更高才替换，成分股缺失时保留原值，不制造空数据）。成分股日线日期仍必须 === 榜单交易日，避免拿昨日数据冒充。

### 2026-11-22 修复：盘前风口领涨股沿用上一交易日正涨幅

- 现象：2026-11-20 盘前（03:00 后）`wind-leaders/today` 的 `trading_date=2026-11-20`，但 3/4 领涨股涨跌幅精确等于 **11-19** 涨幅（如华能蒙电 +4.81%，11-20 实际 -0.71%）。
- 根因：`hot_sectors` 快照在盘前用上一交易日收盘数据生成（`update_time` 早于当日 09:30），`fillMissingLeadingStocks` 只替换「缺失 / 为空 / 为负」，旧快照的**正数**涨幅被原样保留。
- 修复：`buildTodayHotSpots` 在 `attachLeadingStocks` 后增加 stale 守卫——`isHotSectorsSnapshotStale(update_time, trading_date)` 判定「无法解析 / 早于交易日 / 同日 <09:30」为 stale，stale 时 `clearStaleLeaderChangePct` 仅清空 `leading_stock.change_pct`（保留 code/name），再由 `fillMissingLeadingStocks` 用**当日**成分股涨幅第一补位；次日凌晨或收盘后快照视为 fresh。
- 约束：不得把「快照日期」与「榜单交易日」不一致的正涨幅直接展示；宁可为 `null`，不可跨日冒充。

### 2026-11-21 修复：今日风口榜展示下跌板块

- 现象：今日风口榜第 5-10 名为负涨幅板块（-0.66% ~ -1.32%），用户反馈「下跌的也上榜了」。
- 根因：`up_rank` / mrpm `up` 是**相对涨幅排名**（每日按涨跌幅降序取前 10），不是「上涨板块」；`buildTodayRankingFromHistory` 只筛 `up_rank != null`，未校验 `pct_change > 0`。2026-11-20 全市场大跌（跌幅榜 -6% ~ -7.8%），涨幅榜前 4 名 +0.69%~+0.07%，第 5-10 名本身即为负值。
- 修复：`getTodayBoardRanking` 的两条路径（mrpm 当日榜 / `board_rotation_daily` 收盘回退）统一经 `dropNonRisingBoards` 过滤 `change_pct <= 0`；涨跌幅未知（实时取数失败）的板块保留，避免误删真实龙头；过滤后为空时返回空数组（前端展示空态），不伪造数据。落库的 `up_rank`/`down_rank` 口径不变（板块轮动表仍为相对排名，freq 统计不受影响）。

### 2026-11-14 修复：今日风口成交额 / 领涨股大面积缺失

- 收盘回退榜 `buildTodayRankingFromHistory` 的 `amount` 恒为 null（榜行本身不含成交额）：`getTodayBoardRanking` 现对榜单板块拉 `today.js`，用 `applyLatestAmounts` 仅在**盘口日期 === 榜单交易日**时补 `amount`；`BoardRealtime.latest_amount` 专供此补全，`stale` 时 `change_pct/amount` 仍为 null（不跨日冒充）。
- 领涨股原先只按板块名精确匹配 `hot_sectors`（仅十几个板块），榜单前 10 大多命中不到：`buildTodayHotSpots` 在 `attachLeadingStocks` 后调用 `fillMissingLeadingStocks`，对仍为 null 的板块取成分股当日涨幅第一（`fillLeadingStocksFromTopGainers` 纯函数，已有龙头不覆盖）。**安全前置**：`WindLeaderAnalyzerService.getLatestDailyTradeDate(榜单日)` 必须返回与榜单交易日相同的日期（Tushare 日线为 EOD，盘中仍停上一交易日）才补，否则保持 null，避免「昨日涨幅第一」冒充今日领涨股。

### 2026-11-14 修复：风口龙头「其他板块」今日涨幅 / 成交额缺失

- `GET /api/cn/wind-leaders` 的 hot_sectors 多数板块 `today_change=null`、`amount=0`：原收盘兜底只查 `board_rotation_daily`（每日仅涨/跌前 10），榜单外板块查不到。
- `BoardRealtime` 新增 `latest_change_pct`：stale 盘口（today.js 日期 ≠ 当前交易日）仍按 last.js 昨收计算最近交易日涨跌幅，但 `change_pct/amount` 保持 null（不冒充今日），仅供收盘兜底。
- `WindLeaderService.getAnalysis` 兜底顺序：轮动榜 `pct_change` 优先 → `resolveStaleBoardClose`（**盘口日期必须 === 最近交易日**）补最近收盘涨跌幅 + 成交额 → 否则 `unavailable`。来源标 `latest_close`，日期为实际盘口日，不跨日冒充。

### 2026-11-24 机构热门股来源修正

- 财联社/格隆汇继续共用热门概念次数与爆发筛选，但个股票只来自本来源直接提股的合格概念新闻；合并同股全部概念，不再继承概念双源票。QQ仍按近24小时消息入候选，同花顺仅验证候选所属Top10板块，至少两票发布。
- 同批个股/概念/关键词检测复用新闻抓取结果；新闻窗口与100/50条上限不变，不宣称窗口全量覆盖。
- 榜单历史新增source_details JSONB，仅有cls/glh(status, matched_concepts)、qq(status, stock_mention_count, evidence_message_ids)、ths(status, matched_sectors[{code,name,rank}])。状态passed/not_passed/unavailable/unknown。新记录共振数等于passed数量；旧记录NULL读为unknown，保留原共振数。查询、latest和DB兜底均透传明细。
- 概念成分完整获取成功后事务替换映射，移除过时成员；任一获取失败保留旧映射。板块按代码优先、无代码时精确名称匹配，取消子串匹配。
- 仅统计提及，正负情绪/机构推荐性质留待后续；不保存媒体新闻ID或全文，不能仅靠明细回查原文。QQ证据ID引用feishu_messages主键。

- 复核补修：两个新闻源分别限时，单源超时保留健康源；新闻按来源内ID去重；HTTP成功但新闻结构不可解析视为不可用。概念词库加载失败不缓存为空，后续允许重试；关键词标签失败不阻断来源检测。热榜按供应商rank筛选1..10，不依赖返回顺序，板块代码比较兼容.TI后缀；历史兜底的旧布尔字段由保存的来源明细还原。
