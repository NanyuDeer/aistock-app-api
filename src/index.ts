import dotenv from 'dotenv';
// 根据 NODE_ENV 加载对应的环境文件（.env.development / .env.production）
// 优先级：.env.{NODE_ENV} → .env（兼容旧版）
dotenv.config({ path: `.env.${process.env.NODE_ENV || 'development'}` });
dotenv.config(); // fallback：加载 .env（如果存在）

// 设置时区为北京时间（确保 node-cron 按 CST 调度）
process.env.TZ = 'Asia/Shanghai';

import express from 'express';
import cors from 'cors';
import cron from 'node-cron';
import fs from 'fs';
import path from 'path';

import pool from './core/db';
import redis from './core/redis';

// ==================== 模块导入 ====================
// quote 行情模块
import { StockQuoteController } from './modules/quote/controller';
import { IndexQuoteController } from './modules/quote/indexController';
import { StockListController } from './modules/quote/stockListController';
import { TagLeaderController } from './modules/quote/tagLeaderController';
import { CapitalFlowController } from './modules/quote/capitalFlowController';
import { StockAnalysisController } from './modules/quote/analysisController';
import { StockMidLongAnalysisController } from './modules/quote/midLongAnalysisController';
import { getSemiAnnualReport } from './modules/quote/TushareService';

// internal 内部API（Python Agent 服务专用）
import internalRouter, { publicRouter } from './core/routes/internal';

// 板块四环聚合接口（/api/agent/sector-insight/:date，2026-09-02 板块四环前端 spec §6.2）
import sectorInsightRouter from './core/routes/sectorInsightRouter';

// 归因链存储/读取（2026-09-03 P1 chain-attribution Task 4：/api/internal/attribution-chain + /api/agent/attribution-chain/:date）
import { attributionChainRouter } from './core/routes/attributionChainRouter';

// 溯源弱反馈审计存储/读取（2026-09-17 §13.3 Task 7.1：/api/internal/attribution-feedback + /api/agent/attribution-feedback/:date）
import { attributionFeedbackRouter } from './core/routes/attributionFeedbackRouter';

// agent 反代模块（/api/agent/* → Python FastAPI，SSE 流式透传 + 注入 X-Internal-Token）
import { createAgentProxy } from './modules/agent/agent.proxy';

// push 推送模块
import { PotentialStockPushController } from './modules/push/controller';
import { WechatEventController } from './modules/push/wechatEventController';
import { MessagePushService } from './modules/push/MessagePushService';
import { UsageController } from './modules/chat/usageController';
import { SessionUsageController } from './modules/chat/sessionUsageController';

// auth 认证模块
import { AuthController } from './modules/auth/controller';
import { ScanLoginController } from './modules/auth/scanLoginController';
import { UserController } from './modules/auth/userController';
import { SmsAuthController } from './modules/auth/SmsAuthController';
import { EmailAuthController } from './modules/auth/EmailAuthController';
import { PasswordAuthController } from './modules/auth/PasswordAuthController';
// user 用户画像（Phase 4-3 全局用户记忆）
import { ProfileController } from './modules/user/profileController';
// 用户画像自动挖掘（一期）——推断表 DDL + 每日批次 + 公开清理/计数接口
import { ProfileMiningService, USER_PROFILE_INFERENCES_DDL } from './modules/profile-mining/ProfileMiningService';
import { ProfileMiningController } from './modules/profile-mining/ProfileMiningController';
// chat 会话元数据（P9 会话管理）
import { SessionController } from './modules/chat/sessionController';
import { FeishuMessageController, ensureFeishuMessageSchema,} from './modules/auth/feishuMessageController';
import { FeishuAuthController } from './modules/auth/feishuAuthController';

// monitor 监控模块
import { StockMonitorController } from './modules/monitor/controller';
import { WindLeaderController } from './modules/monitor/windLeaderController';
import { NewsController } from './modules/monitor/newsController';
import { ProfitForecastController } from './modules/monitor/profitForecastController';
import { DisclosureScheduleController } from './modules/monitor/disclosureScheduleController';
import { TrendScoreController } from './modules/monitor/trendScoreController';
import { AiGraphController } from './modules/monitor/aiGraphController';
import { AiGraphService } from './modules/monitor/AiGraphService';
import { IndustryKGController } from './modules/monitor/industryKGController';
import { IndustryKGService } from './modules/monitor/IndustryKGService';
import { TrendBatchService } from './modules/monitor/TrendBatchService';
import { WindLeaderAnalyzerService } from './modules/monitor/WindLeaderAnalyzerService';
import { WindLeaderService } from './modules/monitor/WindLeaderService';
import * as RotationBoardStore from './modules/monitor/RotationBoardStore';
import { runVitalityDaily, ensureVitalitySchema } from './modules/monitor/EventImpactVitalityService';
import { HotBurstService } from './modules/monitor/HotBurstService';
import { FeishuMessageAiService } from './modules/monitor/FeishuMessageAiService';
import { syncStockConceptMapping } from './modules/monitor/StockConceptMappingService';
import { ProfitForecastAutoUpdateService } from './modules/monitor/ProfitForecastAutoUpdateService';
import { ForecastVersionStore } from './modules/monitor/ForecastVersionStore';
import { PerformanceAiScoreVersionStore } from './modules/monitor/PerformanceAiScoreVersionStore';
import { PerformanceReportAutoUpdateService } from './modules/monitor/PerformanceReportAutoUpdateService';
import { StockTraceController } from './modules/stock-trace/controller';
import stockTraceInternalRouter from './modules/stock-trace/internalRouter';
import { PriceTriggerDetector } from './modules/stock-trace/PriceTriggerDetector';
import { PerformanceReportController } from './modules/monitor/performanceReportController';
import { StockSyncService } from './modules/monitor/StockSyncService';

// insight 自选股洞察模块
import { runCycle as runInsightCycle } from './modules/insight/InsightService';
import insightInternalRouter from './modules/insight/internalRouter';
import marketInsightRouter from './modules/insight/marketInsightRouter';
import { createMarketInsightPublicRouter, productionDeps as marketInsightDeps } from './modules/insight/marketInsightPublicRouter';
import { InsightController } from './modules/insight/controller';
import { NotificationService } from './core/notification/NotificationService';
import { NotificationRetryService } from './core/notification/NotificationRetryService';

// prediction 预测能力模块（大盘溯源预测 + 到期验证历史）
import predictionInternalRouter from './modules/prediction/internalRouter';
import predictionPublicRouter from './modules/prediction/publicRouter';

// claims 账本读侧（研判层消费 claim_ledger + claim_verification）
import claimsInternalRouter from './modules/claims/internalRouter';

// calendar 日历模块（节奏大师：交割日规则 + 事件日历 + rhythm-master 三版本读取）
import { calendarInternalRouter } from './modules/calendar/internalRouter';
import { rhythmMasterPublicRouter } from './modules/calendar/publicRouter';
import { DDL_MARKET_CALENDAR_EVENTS } from './modules/calendar/MarketCalendarEventService';
import { eventEntityInternalRouter } from './modules/event-entities/EventEntityInternalRouter';
import { eventTimelinePublicRouter } from './modules/event-entities/EventTimelinePublicRouter';

// fear-greed 恐贪指数模块（controller 曾漏挂路由，见 fearGreedRouter 注释）
import { fearGreedRouter } from './modules/fear-greed/controller';
import { ensureFearGreedSchema, refreshJq } from './modules/fear-greed/FearGreedService';

// crawler 爬虫模块
import { StockInfoController } from './modules/crawler/controller';
import { StockInfoJudgementController } from './modules/crawler/judgementController';
import { StockOcrController } from './modules/crawler/ocrController';
import { StockInfoCrawlService } from './modules/crawler/services/StockInfoCrawlService';

// shared 共享层
import { isValidAShareSymbol } from './shared/utils/validator';
import { closeAllAgents } from './shared/utils/httpAgent';
import { requireLogin } from './shared/utils/requireLogin';

// 交易日历（spec §5/§7）：cron 交易日守卫 + 日历预热/每日刷新
import { runIfTradingDay } from './shared/utils/cronGuards';
import { tradingCalendarStore } from './shared/utils/tradingCalendarStore';
import { TradingCalendarRefreshService } from './modules/market/TradingCalendarRefreshService';
import { fetchAndStoreWithRetry } from './modules/causal/macroExpectationService';
import { captureSnapshots, isSnapshotWriteEnabled } from './modules/causal/macroSnapshotService';

// core 基础设施
import { ConfigController } from './core/routes/configController';
import { aiStockSelectionRouter, ensureAiStockSelectionSchema, triggerAiStockSelection } from './core/routes/aiStockSelectionRouter';
import { stockSelectionRouter, ensureStockSelectionSchema, triggerStockSelection } from './core/routes/stockSelectionRouter';
import { initWebSocket } from './core/ws/handler';
import { initChatBridge } from './core/ws/chat-bridge';
import { shouldRunBackgroundJobs } from './core/qa_mode';

import { Application } from 'express';

const app: Application = express();
const PORT = parseInt(process.env.PORT || '3000', 10);
const BACKGROUND_JOBS_ENABLED = shouldRunBackgroundJobs();
app.set('trust proxy', process.env.TRUST_PROXY === 'false' ? false : 1);

const corsAllowOrigin = process.env.CORS_ALLOW_ORIGIN || '';
const allowedOrigins = corsAllowOrigin.split(',').map(s => s.trim()).filter(Boolean);

app.use(cors({
    origin: (origin, callback) => {
        if (!origin || allowedOrigins.includes(origin) || allowedOrigins.includes('*')) {
            callback(null, true);
        } else {
            callback(null, false);
        }
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'x-internal-token'],
    maxAge: 86400,
}));

// 重大事件时间线：GET /api/agent/event/timeline
// 【必须最先注册】publicRouter 含通用路由 GET /event/:eventId，Express 按注册顺序匹配，
// 若本路由注册在其之后，/event/timeline 会被 /event/:eventId 截获（eventId='timeline'）
// → 404 'Event not found'（2026-09-25 线上 404 根因）。具体路径必须先于通用路径注册。
app.use('/api/agent', eventTimelinePublicRouter);

// ==================== Agent 公开路由（前端直接调用，无需 X-Internal-Token） ====================
// 必须在反代之前挂载：Express 按注册顺序匹配，先匹配到 publicRouter 的路由不会转发到 Python。
// 提供 /api/agent/report/:intent/:date（分析报告查询）和 /api/agent/audio/:filename（音频文件服务）。
// 注意：本路由含通用路由 GET /event/:eventId，更具体的 /event/timeline 必须先注册（见上方）。
app.use('/api/agent', publicRouter);

// 节奏大师：/api/agent/rhythm-master/:date 三时点版本读取（必须位于 createAgentProxy 之前，
// 否则会被反代转发到 Python；对齐 publicRouter 挂载顺序先例）
app.use('/api/agent', rhythmMasterPublicRouter);

// 板块四环聚合：/api/agent/sector-insight/:date（同上，必须在反代之前，否则被转发到 Python）
app.use('/api/agent', sectorInsightRouter);

// 归因链：POST /api/internal/attribution-chain（agent 落库）+ GET /api/agent/attribution-chain/:date
// （前端读取；GET 路径同上必须在反代之前，否则被转发到 Python。POST 路由自带 json parser，
// 因为全局 express.json() 在反代之后注册，见 attributionChainRouter.ts）
app.use('/api', attributionChainRouter);

// 溯源弱反馈审计：POST /api/internal/attribution-feedback（agent 上报）+ GET
// /api/agent/attribution-feedback/:date（读取，同上必须在反代之前；POST 自带 json parser）
app.use('/api', attributionFeedbackRouter);

// ==================== Agent 反代（/api/agent/* → Python FastAPI） ====================
// 必须在 express.json()/urlencoded() 之前挂载：反代需要原始请求流，body parser 会消费 req
// 导致 pipe 无数据可传。SSE 流式透传（upstreamRes.pipe(res) 不缓冲），自动注入 X-Internal-Token
// （Python /api/agent/chat/* 鉴权）。路径保留 /api/agent 前缀，与 Python 路由一致。
// AGENT_PY_URL（主）/ PYTHON_AGENT_URL（兼容 brief 命名）二选一，默认 http://localhost:8080。
app.use('/api/agent', createAgentProxy({
    target: process.env.AGENT_PY_URL || process.env.PYTHON_AGENT_URL || 'http://localhost:8080',
    internalToken: process.env.INTERNAL_API_TOKEN || process.env.INTERNAL_TOKEN || 'change-me-in-production',
    jwtSecret: process.env.JWT_SECRET || '',
}));

app.use(express.json({ limit: '10mb' }));
app.use(express.text({ type: 'text/xml' }));
app.use(express.urlencoded({ extended: true }));

app.use((req: express.Request, res: express.Response, next: express.NextFunction) => {
    const start = Date.now();
    res.on('finish', () => {
        const duration = Date.now() - start;
        if (duration > 3000) {
            console.log(`[Slow] ${req.method} ${req.originalUrl} ${res.statusCode} ${duration}ms`);
        }
    });
    next();
});

app.get('/', (_req, res) => {
    res.json({
        code: 200,
        message: 'healthy',
        data: {
            status: 'ok',
            service: 'aistock-api',
            timestamp: new Date().toISOString(),
        },
    });
});

app.get('/health', async (_req, res) => {
    let pgOk = false;
    let redisOk = false;
    try {
        await pool.query('SELECT 1');
        pgOk = true;
    } catch {}
    try {
        await redis.ping();
        redisOk = true;
    } catch {}
    const ok = pgOk && redisOk;
    res.status(ok ? 200 : 503).json({
        code: ok ? 200 : 503,
        message: ok ? 'healthy' : 'degraded',
        data: { postgresql: pgOk, redis: redisOk },
    });
});

app.get('/api/auth/wechat/login', (req, res, next) => AuthController.login(req, res, next));
app.get('/api/auth/wechat/callback', (req, res, next) => AuthController.callback(req, res, next));
app.all('/api/auth/wechat/push', (req, res, next) => WechatEventController.handle(req, res, next));
app.get('/api/auth/wechat/login/scan', (req, res, next) => ScanLoginController.generateQrCode(req, res, next));
app.get('/api/auth/wechat/login/scan/poll', (req, res, next) => ScanLoginController.poll(req, res, next));
app.post('/api/auth/wx-login', (req, res, next) => AuthController.appWxLogin(req, res, next));
app.post('/api/auth/logout', (req, res, next) => AuthController.logout(req, res, next));
// 短信验证码登录 + 双向绑定（统一账户模型，2026-08-25）
app.post('/api/auth/sms/send', (req, res, next) => SmsAuthController.sendSms(req, res, next));
app.post('/api/auth/sms/login', (req, res, next) => SmsAuthController.smsLogin(req, res, next));
app.post('/api/auth/bind/phone', (req, res, next) => SmsAuthController.bindPhone(req, res, next));
// 邮箱验证码登录（替代短信登录；短信路由保留，仅前端不再暴露短信入口）
app.post('/api/auth/email/send', (req, res, next) => EmailAuthController.sendEmail(req, res, next));
app.post('/api/auth/email/login', (req, res, next) => EmailAuthController.emailLogin(req, res, next));
app.post('/api/auth/bind/email', (req, res, next) => EmailAuthController.bindEmail(req, res, next));
// 微信绑定改走邮箱证明归属（前端仅邮箱入口）
app.post('/api/auth/bind/wechat', (req, res, next) => EmailAuthController.bindWechat(req, res, next));

// 密码注册 / 密码登录（登录防刷，2026-09-26）
app.post('/api/auth/register', (req, res, next) => PasswordAuthController.register(req, res, next));
app.post('/api/auth/password/login', (req, res, next) => PasswordAuthController.passwordLogin(req, res, next));

app.get('/api/users/me', (req, res, next) => UserController.me(req, res, next));
app.get('/api/users/me/settings', (req, res, next) => UserController.getSettings(req, res, next));
// 用户画像（Phase 4-3：JWT 鉴权，openid 即 user_id；GET 无记录返回空对象，PUT 部分更新 + G7 数组整体替换；
// DELETE：PIPL 删除权，删除后同步失效 agent-py 侧 db=1 缓存，Phase 4 验收修复 B8）
app.get('/api/user/profile', (req, res, next) => ProfileController.get(req, res, next));
app.put('/api/user/profile', (req, res, next) => ProfileController.put(req, res, next));
app.delete('/api/user/profile', (req, res, next) => ProfileController.del(req, res, next));
// 画像自动挖掘（一期）：推断计数 / 清除（JWT；meta 只返回计数与维度名，不返回推断内容）
app.get('/api/user/profile/inferences/meta', (req, res, next) => ProfileMiningController.meta(req, res, next));
app.delete('/api/user/profile/inferences', (req, res, next) => ProfileMiningController.clear(req, res, next));
app.put('/api/users/me/settings/:settingType', (req, res, next) => UserController.updateSetting(req, res, next));
app.get('/api/users/me/news/push', (req, res, next) => UserController.getPushNews(req, res, next));
app.get('/api/users/me/push-history', (req, res, next) => UserController.getPushHistory(req, res, next));
app.get('/api/users/me/push-ranking', (req, res, next) => UserController.getPushRanking(req, res, next));
app.post('/api/users/me/favorites', (req, res, next) => UserController.addFavorites(req, res, next));
app.delete('/api/users/me/favorites', (req, res, next) => UserController.removeFavorites(req, res, next));
app.get('/api/users/me/notifications', (req, res, next) => UserController.listNotifications(req, res, next));
app.post('/api/users/me/notifications/read', (req, res, next) => UserController.markNotificationsRead(req, res, next));
app.post('/api/users/me/notifications/read-all', (req, res, next) => UserController.markAllNotificationsRead(req, res, next));
app.get('/api/chat/usage/summary', (req, res, next) => UsageController.summary(req, res, next));
// 会话维度用量（P10 线 4；鉴权同 /api/users/me，JWT openid；静态路由先于参数化）
app.get('/api/chat/usage/sessions', (req, res, next) => SessionUsageController.listBySessions(req, res, next));
app.get('/api/chat/usage/sessions/:id', (req, res, next) => SessionUsageController.detailBySession(req, res, next));
app.post('/api/users/me/favorites/delete', (req, res, next) => UserController.removeFavorites(req, res, next));

// 会话元数据（P9 会话管理；鉴权同 /api/users/me，JWT openid）
app.post('/api/chat/sessions', (req, res, next) => SessionController.upsert(req, res, next));
app.get('/api/chat/sessions', (req, res, next) => SessionController.list(req, res, next));
app.delete('/api/chat/sessions/:id', (req, res, next) => SessionController.remove(req, res, next));

app.get('/api/internal/stock-info/targets', (req, res, next) => StockInfoJudgementController.getTargets(req, res, next));
app.post('/api/internal/stock-info/existing', (req, res, next) => StockInfoJudgementController.getExisting(req, res, next));
app.post('/api/internal/stock-info/judgements', (req, res, next) => StockInfoJudgementController.saveJudgements(req, res, next));
app.post('/api/internal/stock-info/push', (req, res, next) => StockInfoJudgementController.push(req, res, next));

// 个股异动监控 - 前端查询接口，数据来自外部爬虫提交的公告/新闻研判。
app.get('/api/cn/stock-monitors/events', (req, res, next) => StockMonitorController.getEvents(req, res, next));
app.get('/api/cn/stock-monitors/events/:stockCode', (req, res, next) => StockMonitorController.getEventsByStock(req, res, next));
app.get('/api/cn/favorites/movements', (req, res, next) => StockTraceController.list(req, res, next));
app.post('/api/cn/favorites/movements/detect', (req, res, next) => StockTraceController.detect(req, res, next));
app.get('/api/cn/favorites/movements/:eventId/analysis', (req, res, next) => StockTraceController.analysis(req, res, next));
app.get('/api/cn/favorites/movements/:eventId/evidence/:sourceId', (req, res, next) => StockTraceController.evidence(req, res, next));
// 完整洞察报告（SSE 流式）：前端 EventSource 消费，逐章节渲染（含 401/404/409/502 走 error 数据事件）
app.get('/api/cn/favorites/movements/:eventId/report/stream', (req, res) => StockTraceController.reportStream(req, res));
app.get('/api/cn/favorites/movements/:eventId', (req, res, next) => StockTraceController.get(req, res, next));
app.post('/api/cn/favorites/movements/:eventId/read', (req, res, next) => StockTraceController.markRead(req, res, next));

// 自选股洞察 - 前端查询接口（登录用户自选股过滤，数据来自涨停雷达采集 + Python 归因）
app.get('/api/cn/favorites/insights', (req, res, next) => InsightController.list(req, res, next));
app.get('/api/cn/favorites/insights/:eventId', (req, res, next) => InsightController.get(req, res, next));
app.get('/api/cn/stock-monitors/stats', (req, res, next) => StockMonitorController.getStats(req, res, next));
app.get('/api/cn/favorites/news', (req, res, next) => StockMonitorController.getFavoritesNews(req, res, next));
app.get('/api/cn/favorites/industry-aliases', (req, res, next) => StockMonitorController.getFavoriteIndustryAliases(req, res, next));
app.get('/api/cn/stock-info/judgements', (req, res, next) => StockInfoJudgementController.queryJudgements(req, res, next));
// 二级页「AI解读」首屏快评：按 symbol 取最新一条个股情报
app.get('/api/cn/stock-info/latest', (req, res, next) => StockInfoJudgementController.getLatest(req, res, next));

// 风口龙头
app.post('/api/cn/wind-leaders/refresh', (req, res, next) => WindLeaderController.refreshAnalysis(req, res, next));
app.get('/api/cn/wind-leaders', (req, res, next) => WindLeaderController.getWindLeaders(req, res, next));
app.get('/api/cn/wind-leaders/today', (req, res, next) => WindLeaderController.getTodayHotSpots(req, res, next));
app.get('/api/cn/wind-leaders/today/detail', (req, res, next) => WindLeaderController.getTodayHotSpotDetail(req, res, next));
app.get('/api/cn/wind-leaders/board-kline', (req, res, next) => WindLeaderController.getBoardKline(req, res, next));
app.post('/api/internal/wind-leaders', (req, res, next) => WindLeaderController.pushWindLeaders(req, res, next));
app.post('/api/cn/hot-keywords/detect', (req, res, next) => WindLeaderController.detectHotKeywords(req, res, next));
app.get('/api/cn/hot-keywords', (req, res, next) => WindLeaderController.getHotKeywords(req, res, next));

// 飞书群消息接收
app.post('/api/internal/feishu-message', (req, res, next) => FeishuMessageController.receiveMessage(req, res, next));
app.get('/api/internal/feishu-messages', (req, res, next) => FeishuMessageController.getMessages(req, res, next));

// 机构调研推荐热门股三步检测
app.post('/api/cn/institution-research/detect', (req, res, next) => WindLeaderController.detectHotBurst(req, res, next));
app.get('/api/cn/institution-research', (req, res, next) => WindLeaderController.getHotBurst(req, res, next));
app.get('/api/cn/institution-research/history', (req, res, next) => WindLeaderController.getHotBurstHistory(req, res, next));
app.get('/api/cn/institution-research/latest', (req, res, next) => WindLeaderController.getLatestRecords(req, res, next));

// 飞书OAuth授权
app.get('/api/auth/feishu/callback', (req, res, next) => FeishuAuthController.oauthCallback(req, res, next));

// 用户订阅
app.get('/api/users/me/subscription', (req, res, next) => FeishuAuthController.getSubscription(req, res, next));
app.post('/api/users/me/subscription', (req, res, next) => FeishuAuthController.updateSubscription(req, res, next));

// 内部推送接口
app.post('/api/internal/push-feishu', (req, res, next) => FeishuAuthController.pushMessage(req, res, next));

// 手动触发龙头股推送（测试用）
app.post('/api/internal/push-leader', async (req, res) => {
    const token = req.headers['x-internal-token'] || req.headers.authorization?.replace('Bearer ', '');
    if (token !== (process.env.INTERNAL_API_TOKEN || process.env.INTERNAL_TOKEN || 'crawler-int-2026-token')) {
        return res.status(401).json({ error: 'unauthorized' });
    }
    try {
        const force = req.body?.force === true || req.query.force === 'true';
        const result = await MessagePushService.executeLeaderPush(force);
        res.json({ success: true, result });
    } catch (err: unknown) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
});

// 手动触发机构调研推荐热门股推送（测试用，支持传入测试数据）
app.post('/api/internal/push-institution-research', async (req, res) => {
    const token = req.headers['x-internal-token'] || req.headers.authorization?.replace('Bearer ', '');
    if (token !== (process.env.INTERNAL_API_TOKEN || process.env.INTERNAL_TOKEN || 'crawler-int-2026-token')) {
        return res.status(401).json({ error: 'unauthorized' });
    }
    try {
        const testData = req.body?.test_data;
        const force = req.body?.force === true || req.query.force === 'true';
        const result = await MessagePushService.executeOutbreakPush(testData, force);
        res.json({ success: true, result });
    } catch (err: unknown) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
});

// 手动触发自选股异动推送（测试用，支持传入测试数据）
app.post('/api/internal/push-stock-info', async (req, res) => {
    const token = req.headers['x-internal-token'] || req.headers.authorization?.replace('Bearer ', '');
    if (token !== (process.env.INTERNAL_API_TOKEN || process.env.INTERNAL_TOKEN || 'crawler-int-2026-token')) {
        return res.status(401).json({ error: 'unauthorized' });
    }
    try {
        const testData = req.body?.test_data;
        if (testData) {
            // 使用传入的测试数据直接推送
            const { WechatPushService } = await import('./modules/push/WechatPushService');
            const { MessagePushService } = await import('./modules/push/MessagePushService');
            const event = {
                id: testData.id || Date.now(),
                symbol: testData.symbol || '300750',
                stock_name: testData.stock_name || '宁德时代',
                info_type: testData.info_type || 'news',
                title: testData.title || '宁德时代发布新产品',
                url: testData.url || '',
                published_at: testData.published_at || new Date().toISOString(),
                ai_impact: testData.ai_impact || '重大利好',
                ai_horizon: testData.ai_horizon || '短期',
                ai_keywords: testData.ai_keywords || ['新产品', '增长'],
                ai_summary: testData.ai_summary || '公司发布新产品，预计将带来显著业绩增长',
            };
            const wxResult = await WechatPushService.dispatchStockInfoJudgement(event);
            const feishuResult = await MessagePushService.dispatchStockInfoToFeishu({
                symbol: event.symbol,
                stock_name: event.stock_name,
                info_type: event.info_type,
                title: event.title,
                ai_impact: event.ai_impact,
                ai_horizon: event.ai_horizon,
                ai_summary: event.ai_summary,
                published_at: event.published_at,
            }, true); // 测试模式：推送给所有飞书订阅用户
            res.json({ success: true, result: { wx: wxResult, feishu: feishuResult } });
        } else {
            // 使用数据库中的数据推送
            const { StockInfoPushService } = await import('./modules/crawler/StockInfoPushService');
            const result = await StockInfoPushService.push(req.body || { window: 'morning' });
            res.json({ success: true, result });
        }
    } catch (err: unknown) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
});

// 公共配置接口
app.get('/api/config/public', (req, res, next) => ConfigController.getPublicConfig(req, res, next));

// 手动触发 morning agent 晨报生成（调用 Python FastAPI，管理员 curl 后用 pm2 log 查看）
// handler 逻辑抽到 src/core/routes/morning_trigger_handler.ts，便于单元测试
import { createMorningTriggerHandler } from './core/routes/morning_trigger_handler';
app.post('/api/internal/trigger-morning-briefing', createMorningTriggerHandler());

// 手动触发 review agent 复盘溯源（调用 Python FastAPI，管理员 curl 后用 pm2 log 查看）
import { createReviewTriggerHandler } from './core/routes/review_trigger_handler';
app.post('/api/internal/trigger-review-briefing', createReviewTriggerHandler());

// 手动触发趋势股批量评分（TrendBatchService.run，管理员 curl 后用 pm2 log 查看）
// 用于修复数据库/迁移后立即补数据，无需等到凌晨 02:00 cron
app.post('/api/internal/trigger-trend-batch', async (req, res) => {
    const token = req.headers['x-internal-token'] || req.headers.authorization?.replace('Bearer ', '');
    if (token !== (process.env.INTERNAL_API_TOKEN || process.env.INTERNAL_TOKEN || 'crawler-int-2026-token')) {
        return res.status(401).json({ error: 'unauthorized' });
    }
    if (TrendBatchService.isRunning()) {
        return res.status(409).json({ error: 'batch already running', success: false });
    }
    try {
        const force = req.body?.force === true || req.query.force === 'true';
        console.log(`[ManualTrigger] trend batch start, force=${force}`);
        const result = await TrendBatchService.run(force);
        console.log(`[ManualTrigger] trend batch done:`, result);
        res.json({ success: true, result });
    } catch (err: unknown) {
        console.error('[ManualTrigger] trend batch failed:', err instanceof Error ? err.message : String(err));
        res.status(500).json({ error: (err instanceof Error ? err.message : String(err)) || 'batch failed' });
    }
});

// 手动触发爬虫抓取（只抓取+研判+入库，不推送）
app.post('/api/internal/crawl/run', async (req, res) => {
    const token = req.headers['x-internal-token'] || req.headers.authorization?.replace('Bearer ', '');
    if (token !== (process.env.INTERNAL_API_TOKEN || process.env.INTERNAL_TOKEN || 'crawler-int-2026-token')) {
        return res.status(401).json({ error: 'unauthorized' });
    }
    try {
        const result = await StockInfoCrawlService.runOnce(req.body || {});
        res.json({ success: true, result });
    } catch (err: unknown) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
});

// 手动触发爬虫完整周期（抓取+研判+入库+推送）
app.post('/api/internal/crawl/cycle', async (req, res) => {
    const token = req.headers['x-internal-token'] || req.headers.authorization?.replace('Bearer ', '');
    if (token !== (process.env.INTERNAL_API_TOKEN || process.env.INTERNAL_TOKEN || 'crawler-int-2026-token')) {
        return res.status(401).json({ error: 'unauthorized' });
    }
    try {
        const window = req.body?.window || 'morning';
        const result = await StockInfoCrawlService.runCycle(window, req.body || {});
        res.json({ success: true, result });
    } catch (err: unknown) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
});

app.get('/api/potential-stocks/push-history', (req, res, next) => PotentialStockPushController.getHistory(req, res, next));
app.get('/api/potential-stocks/push-ranking', (req, res, next) => PotentialStockPushController.getRanking(req, res, next));

app.post('/api/admin/trigger-price-update', requireLogin, async (_req, res) => {
    try {
        console.log('[ManualTrigger] update push history prices');
        await WindLeaderService.updatePushHistoryPrices();
        res.json({ code: 200, message: 'price update succeeded' });
    } catch (err: unknown) {
        console.error('[ManualTrigger] price update failed:', err instanceof Error ? err.message : String(err));
        res.status(500).json({ code: 500, message: 'price update failed', error: err instanceof Error ? err.message : String(err) });
    }
});

app.get('/api/cn/stocks', (req, res, next) => StockListController.getStockList(req, res, next));
app.get('/api/cn/stock/infos', (req, res, next) => StockInfoController.getBatchStockInfo(req, res, next));
app.get('/api/cn/stock/quotes/core', (req, res, next) => StockQuoteController.getCoreQuotes(req, res, next));
app.get('/api/cn/stock/quotes/realtime', (req, res, next) => StockQuoteController.getRealtimeQuotes(req, res, next));
app.get('/api/cn/stock/quotes/activity', (req, res, next) => StockQuoteController.getActivityQuotes(req, res, next));
app.get('/api/cn/stock/quotes/kline', (req, res, next) => StockQuoteController.getKLine(req, res, next));
app.get('/api/cn/stock/fundamentals', (req, res, next) => StockQuoteController.getFundamentalQuotes(req, res, next));
app.get('/api/cn/index/quotes', (req, res, next) => IndexQuoteController.getIndexQuotes(req, res, next));
app.get('/api/gb/index/quotes', (req, res, next) => IndexQuoteController.getGlobalIndexQuotes(req, res, next));

app.get('/api/cn/stocks/profit-forecast', (req, res, next) => ProfitForecastController.getForecastList(req, res, next));
app.get('/api/cn/stocks/profit-forecast/search', (req, res, next) => ProfitForecastController.searchForecastList(req, res, next));
app.post('/api/cn/stocks/profit-forecast/batch', requireLogin, (req, res, next) => ProfitForecastController.batchRefresh(req, res, next));
app.get('/api/cn/stocks/profit-forecast/batch/status', (req, res, next) => ProfitForecastController.getBatchStatus(req, res, next));
// 自选股财报披露计划（事件时间线「预计披露财报」行数据源）
app.get('/api/cn/stocks/disclosure-schedule', (req, res, next) => DisclosureScheduleController.getDisclosureSchedule(req, res, next));
app.post('/api/cn/stocks/ocr', requireLogin, (req, res, next) => StockOcrController.batchOcr(req, res, next));

// 业绩报告
app.get('/api/cn/stocks/performance-reports', (req, res, next) => PerformanceReportController.getReportList(req, res, next));
app.get('/api/cn/stocks/performance-reports/search', (req, res, next) => PerformanceReportController.searchReportList(req, res, next));
app.post('/api/cn/stocks/performance-reports/refresh', requireLogin, (req, res, next) => PerformanceReportController.manualRefresh(req, res, next));
app.get('/api/cn/stocks/performance-reports/analysis', (req, res, next) => PerformanceReportController.getAnalysis(req, res, next));
app.get('/api/cn/stocks/performance-reports/ai-analysis', (req, res, next) => PerformanceReportController.getAiScore(req, res, next));
app.get('/api/cn/stocks/performance-reports/ranking', (req, res, next) => PerformanceReportController.getPerformanceRanking(req, res, next));

app.get('/api/cn/tags/:tagCode/leaders', (req, res, next) => TagLeaderController.getTagLeaders(req, res, next));

app.get('/api/cn/stocks/:symbol/capital-flow', (req, res, next) => {
    if (!isValidAShareSymbol(req.params.symbol)) {
        res.status(400).json({ code: 400, message: 'Invalid symbol - A股代码必须是6位数字' });
        return;
    }
    CapitalFlowController.getCapitalFlow(req, res, next);
});

app.post('/api/cn/capital-flow/batch-prefetch', requireLogin, (req, res, next) => CapitalFlowController.batchPrefetch(req, res, next));
app.get('/api/cn/capital-flow/batch-status', (req, res, next) => CapitalFlowController.getBatchStatus(req, res, next));

app.get('/api/cn/stocks/:symbol/semi-annual-report', async (req, res) => {
    const symbol = req.params.symbol;
    if (!isValidAShareSymbol(symbol)) {
        res.status(400).json({ code: 400, message: 'Invalid symbol - A股代码必须是6位数字' });
        return;
    }
    try {
        const data = await getSemiAnnualReport(symbol);
        res.json({ code: 200, message: 'success', data });
    } catch (err: unknown) {
        console.error(`Error fetching semi-annual report for ${symbol}:`, err);
        res.status(500).json({ code: 500, message: err instanceof Error ? err.message : 'Internal Server Error' });
    }
});

app.get('/api/cn/stocks/:symbol/news', (req, res, next) => {
    if (!isValidAShareSymbol(req.params.symbol)) {
        res.status(400).json({ code: 400, message: 'Invalid symbol - A股代码必须是6位数字' });
        return;
    }
    NewsController.getStockNews(req, res, next);
});

app.get('/api/cn/stocks/:symbol/analysis/history', (req, res, next) => {
    if (!isValidAShareSymbol(req.params.symbol)) {
        res.status(400).json({ code: 400, message: 'Invalid symbol - A股代码必须是6位数字' });
        return;
    }
    StockAnalysisController.getStockAnalysisHistory(req, res, next);
});

app.route('/api/cn/stocks/:symbol/analysis')
    .get(requireLogin, (req, res, next) => {
        if (!isValidAShareSymbol(req.params.symbol)) {
            res.status(400).json({ code: 400, message: 'Invalid symbol - A股代码必须是6位数字' });
            return;
        }
        StockAnalysisController.handleStockAnalysis(req, res, next);
    })
    .post(requireLogin, (req, res, next) => {
        if (!isValidAShareSymbol(req.params.symbol)) {
            res.status(400).json({ code: 400, message: 'Invalid symbol - A股代码必须是6位数字' });
            return;
        }
        StockAnalysisController.handleStockAnalysis(req, res, next);
    });

// ==================== 中长线 AI 洞见路由 ====================
app.route('/api/cn/stocks/:symbol/mid-long/:timeframe')
    .get((req, res, next) => {
        if (!isValidAShareSymbol(req.params.symbol)) {
            res.status(400).json({ code: 400, message: 'Invalid symbol - A股代码必须是6位数字' });
            return;
        }
        StockMidLongAnalysisController.handleGet(req, res, next);
    })
    .post(requireLogin, (req, res, next) => {
        if (!isValidAShareSymbol(req.params.symbol)) {
            res.status(400).json({ code: 400, message: 'Invalid symbol - A股代码必须是6位数字' });
            return;
        }
        StockMidLongAnalysisController.handleCreate(req, res, next);
    });

app.get('/api/cn/stock/:symbol/profit-forecast', (req, res, next) => {
    if (!isValidAShareSymbol(req.params.symbol)) {
        res.status(400).json({ code: 400, message: 'Invalid symbol - A股代码必须是6位数字' });
        return;
    }
    ProfitForecastController.getThsForecast(req, res, next);
});
app.post('/api/cn/stock/:symbol/profit-forecast', (req, res, next) => {
    if (!isValidAShareSymbol(req.params.symbol)) {
        res.status(400).json({ code: 400, message: 'Invalid symbol - A股代码必须是6位数字' });
        return;
    }
    ProfitForecastController.getThsForecast(req, res, next);
});

// ==================== 趋势股评分路由 ====================
app.get('/api/cn/stocks/trend-score/top', (req, res, next) => TrendScoreController.getTopStocks(req, res, next));
app.get('/api/cn/stocks/:symbol/trend-score', (req, res, next) => TrendScoreController.getScore(req, res, next));
app.get('/api/cn/stocks/:symbol/trend-score/detail', (req, res, next) => TrendScoreController.getDetail(req, res, next));
app.post('/api/cn/stocks/:symbol/trend-score/refresh', requireLogin, (req, res, next) => TrendScoreController.refreshScore(req, res, next));
app.post('/api/cn/stocks/trend-score/batch', requireLogin, (req, res, next) => TrendScoreController.batchRefresh(req, res, next));

app.get('/api/news/headlines', (req, res, next) => NewsController.getHeadlines(req, res, next));
app.get('/api/news/cn', (req, res, next) => NewsController.getCnNews(req, res, next));
app.get('/api/news/hk', (req, res, next) => NewsController.getHkNews(req, res, next));
app.get('/api/news/gb', (req, res, next) => NewsController.getGlobalNews(req, res, next));
app.get('/api/news/fund', (req, res, next) => NewsController.getFundNews(req, res, next));
app.get('/api/news/:id', (req, res, next) => {
    if (!/^\d+$/.test(req.params.id)) {
        res.status(400).json({ code: 400, message: 'Invalid ID - ID 必须是数字' });
        return;
    }
    NewsController.getNewsDetail(req, res, next);
});

// ==================== 行业知识图谱路由（IndustryKGService 必须先初始化） ====================
if (BACKGROUND_JOBS_ENABLED) {
    IndustryKGService.initialize().then(() => {
        // AiGraphService 依赖 IndustryKGService 的数据，在其初始化完成后再启动
        return AiGraphService.initialize();
    }).catch((err: Error) => {
        console.error('[KG/AiGraph] 初始化失败:', err);
    });
}
app.get('/api/aigraph/concepts', (req, res, next) => AiGraphController.getConcepts(req, res, next));
app.get('/api/aigraph/concept/:conceptCode', (req, res, next) => AiGraphController.getGraph(req, res, next));
app.post('/api/aigraph/graph', (req, res, next) => AiGraphController.getGraph(req, res, next));
app.get('/api/kg/graph', (req, res, next) => IndustryKGController.getFullGraph(req, res, next));
app.get('/api/kg/ai-graph', (req, res, next) => IndustryKGController.getAISubGraph(req, res, next));
app.get('/api/kg/subgraph', (req, res, next) => IndustryKGController.getSubGraph(req, res, next));
app.get('/api/kg/concepts', (req, res, next) => IndustryKGController.getConcepts(req, res, next));
app.get('/api/kg/industry/:industryId/stocks', (req, res, next) => IndustryKGController.getIndustryStocks(req, res, next));
app.post('/api/kg/refresh', (req, res, next) => IndustryKGController.refresh(req, res, next));

// ==================== Internal API（Python Agent 服务专用） ====================
app.use('/internal', internalRouter);

app.use('/internal/stock-trace', stockTraceInternalRouter);

app.use('/internal/insight', insightInternalRouter);

app.use('/internal/claims', claimsInternalRouter); // 账本读侧：claim + 了结状态（研判层消费）
app.use('/internal/market-insight', marketInsightRouter); // 市场洞见研判层：现象/位置/基线/约束/失效
app.use('/api/market-insight', createMarketInsightPublicRouter(marketInsightDeps())); // 洞见卡数据：登录态读取研判结果

app.use('/internal/predictions', predictionInternalRouter);

app.use('/internal/calendar', calendarInternalRouter); // 节奏大师：事件日历读写 + 披露密度

app.use('/internal/event-entities', eventEntityInternalRouter); // 重大事件时间线 Event Entity（2026-09-15）

// 注：原 app.use('/internal/stock-info', stockInfoInternalRouter) 已随 crawler 情报 forecast 回写端点一并移除（2026-09-13）
app.use('/api/predictions', predictionPublicRouter); // B2.1 历史预测跟踪：公开查询（无需 X-Internal-Token）

app.use('/api/fear-greed', fearGreedRouter); // 恐贪指数：公开查询（温度计 + 主面板）

// AI帮我选：结果对用户只读；生成接口仅供内部定时任务/运维凭 token 调用。
app.use('/api/ai-stock-selection', aiStockSelectionRouter);
app.use('/api/stock-selection', stockSelectionRouter);

app.use((_req, res) => {
    res.status(404).json({ code: 404, message: 'Not Found' });
});

app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    console.error('[Error]', err.message);
    res.status(500).json({ code: 500, message: err.message || 'Internal Server Error' });
});

if (BACKGROUND_JOBS_ENABLED) {
// ==================== 交易日守卫说明 ====================
// 下列维护/同步类 cron 故意**不加**交易日守卫（runIfTradingDay），原因：
// - 趋势评分 '0 2 * * *'：凌晨全量重算，非交易日执行幂等无害；
// - 个股-板块映射 '30 4'、业绩预测/业绩报告 '0 0'、股票基础数据 '5 0'：数据同步类，与是否交易日无关；
// - Agent 报告清理 '0 3'：运维清理，全天候；
// - 每分钟 outbox 冲刷 / 飞书消息分析、通知补投 '*/5'、心跳 '*/10'：需全天候运行，不能因节假日停摆；
// - 资讯爬虫 '0 8'/'0 15'：注释已注明"包括节假日"，本就应每日运行。
// ========================================================

// Same-day data starts at 16:00; later slots fill vendor gaps, including late-evening rows.
const AFTER_CLOSE_RETRY_DELAYS_MS = [3_000, 10_000, 30_000];
const runAfterCloseSelection = async (slot: string): Promise<void> => {
    for (let attempt = 0; attempt <= AFTER_CLOSE_RETRY_DELAYS_MS.length; attempt++) {
        try {
            console.log(`[StockSelection] after-close(${slot}) attempt=${attempt + 1}:`, await triggerStockSelection());
            return;
        } catch (e) {
            const message = e instanceof Error ? e.message : String(e);
            if (attempt === AFTER_CLOSE_RETRY_DELAYS_MS.length) {
                console.error(`[StockSelection] after-close(${slot}) failed after ${attempt + 1} attempts: ${message}`);
                return;
            }
            console.warn(`[StockSelection] after-close(${slot}) attempt=${attempt + 1} failed: ${message}; retry in ${AFTER_CLOSE_RETRY_DELAYS_MS[attempt]}ms`);
            await new Promise(resolve => setTimeout(resolve, AFTER_CLOSE_RETRY_DELAYS_MS[attempt]));
        }
    }
};
for (const [expression, slot] of [
    ['0 16 * * 1-5', '16:00'], ['30 16 * * 1-5', '16:30'], ['0 17 * * 1-5', '17:00'],
    ['30 18 * * 1-5', '18:30'], ['30 20 * * 1-5', '20:30'],
]) cron.schedule(expression, () => runIfTradingDay(`stock-selection-after-close-${slot}`, () => runAfterCloseSelection(slot)), { timezone: 'Asia/Shanghai' });

// 交易日历刷新：每日 00:30（与维护类 cron 同簇）
cron.schedule('30 0 * * *', async () => {
    await TradingCalendarRefreshService.refresh();
    await tradingCalendarStore.load();
}, { timezone: 'Asia/Shanghai' });

// 宏观预期抓取：每日 20:30。
// 故意**不加** runIfTradingDay 守卫：周末与节假日同样有经济数据公布，
// 且抓的是「今日 + 未来 7 天」滚动窗口，漏一天就会永久缺失——
// 接口的历史 forecast 字段会被清空（实测：两个月前的指标只剩前值与实际值）。
cron.schedule('30 20 * * *', async () => {
    await fetchAndStoreWithRetry(7);

    // V1-M1 追加式台账（MACRO_SNAPSHOT_WRITE=1 才写，默认关）。
    // 与旧表双写、互不影响：新表失败只告警，不回滚旧表行为，也不影响下一次调度。
    if (!isSnapshotWriteEnabled()) return;
    try {
        const shanghaiToday = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
        const windowEnd = new Date(Date.parse(shanghaiToday) + 8 * 86_400_000)
            .toISOString()
            .slice(0, 10);
        const captured = await captureSnapshots({ start: shanghaiToday, end: windowEnd });
        console.log(
            `[MacroSnapshot] batch=${captured.batchId} observed_at=${captured.observedAt} ` +
                `rows=${captured.candidateRows} written=${captured.written}`,
        );
    } catch (err: unknown) {
        console.error(
            '[MacroSnapshot] 追加台账写入失败（旧表已写入，不影响下游）:',
            err instanceof Error ? err.message : String(err),
        );
    }
}, { timezone: 'Asia/Shanghai' });

// 用户画像自动挖掘（一期）：每日 00:30（与维护类同簇）。
// 刻意**不挂 runIfTradingDay**：画像与交易日无关，周末用户照样看自选股、提问。
// 批次内部已逐用户隔离异常，此处 catch 仅兜底未预期 rejection（永不阻断主流程）。
cron.schedule('30 0 * * *', () => {
    ProfileMiningService.runDailyMining().catch((err: unknown) => {
        console.warn('[ProfileMiningCron] 批次异常（不阻断）:', err instanceof Error ? err.message : String(err));
    });
}, { timezone: 'Asia/Shanghai' });

// 趋势股批量评分 — 每天凌晨2点（刷新板块轮动缓存后执行）
cron.schedule('0 2 * * *', async () => {
    console.log('[TrendCron] 开始批量趋势股评分');
    try {
        await TrendBatchService.run();
        console.log('[TrendCron] 批量趋势股评分完成');
    } catch (err: unknown) {
        console.error('[TrendCron] 批量趋势股评分失败:', err instanceof Error ? err.message : String(err));
    }
}, { timezone: 'Asia/Shanghai' });

cron.schedule('5 19 * * 1-5', () => runIfTradingDay('capital-flow-prefetch', async () => {
    console.log('[CapitalFlowCron] 收盘后批量预取资金流向');
    try {
        const poolModule = await import('./core/db');
        const dbPool = poolModule.default;
        const result = await dbPool.query('SELECT symbol FROM stocks');
        const symbols = result.rows.map((r: { symbol: string }) => r.symbol);
        console.log(`[CapitalFlowCron] 共${symbols.length}只股票待预取`);

        const { getCapitalFlow } = await import('./modules/quote/TushareCapitalFlowService');
        const { CacheService } = await import('./shared/utils/CacheService');
        const { getAShareAdaptiveCacheTtlSeconds } = await import('./shared/utils/tradingTime');

        let success = 0, failed = 0;
        for (const symbol of symbols) {
            try {
                const cacheKey = `capital_flow:${symbol}`;
                const data = await getCapitalFlow(symbol);
                const ttl = await getAShareAdaptiveCacheTtlSeconds(3 * 60);
                await CacheService.put(cacheKey, data as unknown as Record<string, unknown>, ttl);
                success++;
            } catch (err: unknown) {
                failed++;
                if (failed <= 5) console.error(`[CapitalFlowCron] ${symbol} error:`, err instanceof Error ? err.message : String(err));
            }
        }
        console.log(`[CapitalFlowCron] 完成: 成功=${success}, 失败=${failed}`);
    } catch (err: unknown) {
        console.error('[CapitalFlowCron] 批量预取失败:', err instanceof Error ? err.message : String(err));
    }
}), { timezone: 'Asia/Shanghai' });

// 风口龙头定时分析：每天凌晨3点执行（跳过节假日）
cron.schedule('0 3 * * *', async () => {
    console.log('[WindLeaderCron] 开始风口龙头分析');
    try {
        const { isAShareTradingDay } = await import('./shared/utils/tradingTime');
        const isTradingDay = await isAShareTradingDay();
        if (!isTradingDay) {
            console.log('[WindLeaderCron] 今天是非交易日（周末/节假日），跳过风口龙头分析');
            return;
        }
        const result = await WindLeaderAnalyzerService.runFullAnalysis();
        console.log(`[WindLeaderCron] 分析完成: ${result.hot_sectors?.length || 0} 个板块`);
    } catch (err: unknown) {
        console.error('[WindLeaderCron] 分析失败:', err instanceof Error ? err.message : String(err));
    }
}, { timezone: 'Asia/Shanghai' });

// 机构调研推荐热门股定时检测：交易日 9:30、10:30、11:30、13:30、14:30、15:05
const runInstitutionResearchDetect = async (label: string) => {
    console.log(`[InstResearchCron] ${label} 开始机构调研推荐热门股检测`);
    try {
        const result = await HotBurstService.detectHotBurst();
        console.log(`[InstResearchCron] ${label} 检测完成: ${result.outbreaks.length} 个信号`);
    } catch (err: unknown) {
        console.error(`[InstResearchCron] ${label} 检测失败:`, err instanceof Error ? err.message : String(err));
    }
};
cron.schedule('30 9 * * 1-5', () => runIfTradingDay('inst-research-开盘', () => runInstitutionResearchDetect('开盘')), { timezone: 'Asia/Shanghai' });
// 综合选股 08:40 首次生成；08:50、09:00、09:40 检查并补跑未成功调用模型的批次。
for (const expression of ['40 8 * * 1-5', '50 8 * * 1-5', '0 9 * * 1-5', '40 9 * * 1-5']) cron.schedule(expression, () => runIfTradingDay('ai-stock-selection', async () => {
    try {
        const result = await triggerAiStockSelection('schedule');
        console.log(`[AiStockSelectionCron] task started: run=${result.runId}`);
    } catch (err: unknown) {
        console.error('[AiStockSelectionCron] task start failed:', err instanceof Error ? err.message : String(err));
    }
}), { timezone: 'Asia/Shanghai' });
cron.schedule('30 10 * * 1-5', () => runIfTradingDay('inst-research-上午', () => runInstitutionResearchDetect('上午')), { timezone: 'Asia/Shanghai' });
cron.schedule('30 11 * * 1-5', () => runIfTradingDay('inst-research-午前', () => runInstitutionResearchDetect('午前')), { timezone: 'Asia/Shanghai' });
cron.schedule('30 13 * * 1-5', () => runIfTradingDay('inst-research-午盘', () => runInstitutionResearchDetect('午盘')), { timezone: 'Asia/Shanghai' });
cron.schedule('30 14 * * 1-5', () => runIfTradingDay('inst-research-尾盘', () => runInstitutionResearchDetect('尾盘')), { timezone: 'Asia/Shanghai' });
cron.schedule('5 15 * * 1-5', () => runIfTradingDay('inst-research-收盘', () => runInstitutionResearchDetect('收盘')), { timezone: 'Asia/Shanghai' });

// 自选股洞察午盘/尾盘价格打点：11:30 午盘、15:05 尾盘（与六时段定时任务对齐）
const runPriceMoveDetect = async (snapshotType: 'midday' | 'close') => {
    try {
        const { PriceMoveService } = await import('./modules/insight/PriceMoveService');
        const r = await PriceMoveService.run(snapshotType);
        console.log(`[PriceMoveCron] ${snapshotType} triggered=${r.triggered}`);
    } catch (err) {
        console.error(`[PriceMoveCron] ${snapshotType} 失败:`, err instanceof Error ? err.message : String(err));
    } finally {
        // 2026-09-18 修复：收盘落定必须在当日打点**创建完事件之后**执行。
        // 原先落定与 close 打点同为 '5 15 * * 1-5' 并发触发，落定抢在打点中途把当日 active 事件关掉，
        // 打点随后（落定之后）为同一标的又新建一条事件 —— 该事件永远停在 active、无 job/outbox，
        // 前端同日聚合取最新 → 展示"归因分析中"（2026-09-18 蓝盾光电/海正生材实测）。
        if (snapshotType === 'close') {
            try {
                const { StockTraceService } = await import('./modules/stock-trace/StockTraceService');
                const settled = await StockTraceService.settleActiveEvents();
                console.log(`[StockTraceCron] 打点后落定完成 settled=${settled}`);
            } catch (err: unknown) {
                console.error('[StockTraceCron] 打点后落定失败:', err instanceof Error ? err.message : String(err));
            }
        }
    }
};
cron.schedule('30 11 * * 1-5', () => runIfTradingDay('price-move-midday', () => runPriceMoveDetect('midday')), { timezone: 'Asia/Shanghai' });
cron.schedule('5 15 * * 1-5', () => runIfTradingDay('price-move-close', () => runPriceMoveDetect('close')), { timezone: 'Asia/Shanghai' });

// 异动监控收盘落定兜底（15:10）：强制落定当日仍 active 的事件并触发一次最终归因。
// 盘中不再即时归因（降 token / 数据更全）。15:05 的落定已并入 close 打点以保证时序，
// 本 cron 后移 5 分钟作兜底，覆盖打点路径异常、或 15:05 之后才新建事件的漏落定。
cron.schedule('10 15 * * 1-5', () => runIfTradingDay('stock-trace-settle', async () => {
    try {
        const { StockTraceService } = await import('./modules/stock-trace/StockTraceService');
        const settled = await StockTraceService.settleActiveEvents();
        console.log(`[StockTraceCron] 收盘落定完成 settled=${settled}`);
    } catch (err: unknown) {
        console.error('[StockTraceCron] 收盘落定失败:', err instanceof Error ? err.message : String(err));
    }
}), { timezone: 'Asia/Shanghai' });

// stock-trace outbox 冲刷兜底（每分钟）：发布失败（如 Redis 连接中断）会让 outbox 停在 pending，
// 而 publishPending 只在 enqueue / scheduleEnriched 完成等事件路径被顺带调用 → 失败行可能永久滞留
// （2026-08-25、2026-09-18 两次实测：err='Error'，attempt_count 停在 3 且再无重试入口）。
cron.schedule('* * * * *', async () => {
    try {
        const { StockTraceJobService } = await import('./modules/stock-trace/StockTraceJobService');
        const r = await StockTraceJobService.publishPending();
        if (r.published > 0 || r.failed > 0) {
            console.log(`[StockTraceOutboxCron] published=${r.published} failed=${r.failed}`);
        }
    } catch (err: unknown) {
        console.error('[StockTraceOutboxCron] outbox 冲刷失败:', err instanceof Error ? err.message : String(err));
    }
}, { timezone: 'Asia/Shanghai' });

// 11:50 补抓停用：stocktrace 以 revision 机制处理盘中变化，2026-08-15 迁移决策
// cron.schedule('50 11 * * 1-5', async () => {
//     try {
//         const { PriceMoveService } = await import('./modules/insight/PriceMoveService');
//         const r = await PriceMoveService.refetchMiddayEvidence();
//         console.log(`[PriceMoveCron] refetch 完成 events=${r.events}`);
//     } catch (err) {
//         console.error('[PriceMoveCron] refetch 失败:', err instanceof Error ? err.message : String(err));
//     }
// }, { timezone: 'Asia/Shanghai' });

// 飞书消息千问分析：每分钟串行处理少量待分析记录。
cron.schedule('* * * * *', async () => {
    if (!FeishuMessageAiService.isConfigured()) return;
    try {
        const result = await FeishuMessageAiService.processPending(
            Number(process.env.QWEN_BATCH_SIZE || 3),
        );
        if (result.claimed > 0) {
            console.log(
                `[FeishuAI] 完成: claimed=${result.claimed}, succeeded=${result.succeeded}, failed=${result.failed}`,
            );
        }
    } catch (err: unknown) {
        console.error('[FeishuAI] 批处理失败:', err instanceof Error ? err.message : String(err));
    }
}, { timezone: 'Asia/Shanghai' });

// 每日 04:30 刷新个股-板块映射表
cron.schedule('30 4 * * *', async () => {
    console.log('[StockConceptMappingCron] 开始刷新个股-板块映射');
    try {
        const count = await syncStockConceptMapping();
        console.log(`[StockConceptMappingCron] 刷新完成: ${count} 条记录`);
    } catch (err: unknown) {
        console.error('[StockConceptMappingCron] 刷新失败:', err instanceof Error ? err.message : String(err));
    }
}, { timezone: 'Asia/Shanghai' });

// 重大事件时间线：Calendar 事件由 EventTimelinePublicRouter 读时直查
// market_calendar_events（2026-10-01 物化方案废弃，见 EventTimelinePublicRouter 注释）。
// 原 Calendar → Event Entity 物化 cron（06:40/12:40/18:40）已移除，不再依赖 event_entities 物化。

// 个股资讯爬虫+实时推送：每天 8:00 和 15:00（包括节假日）
// runCycle = 抓取 + AI研判 + 入库 + 触发自选股异动实时推送（飞书卡片+微信模板）
cron.schedule('0 8 * * *', async () => {
    console.log('[CrawlCron] 开始早盘爬虫周期');
    try {
        const result = await StockInfoCrawlService.runCycle('morning', { source: 'favorites', limit: 200 });
        console.log(`[CrawlCron] 早盘完成: 抓取${result.crawler.submitted}条, 推送候选${result.push.candidates}条`);
    } catch (err: unknown) {
        console.error('[CrawlCron] 早盘失败:', err instanceof Error ? err.message : String(err));
    }
}, { timezone: 'Asia/Shanghai' });

cron.schedule('0 15 * * *', async () => {
    console.log('[CrawlCron] 开始尾盘爬虫周期');
    try {
        const result = await StockInfoCrawlService.runCycle('closing', { source: 'favorites', limit: 200 });
        console.log(`[CrawlCron] 尾盘完成: 抓取${result.crawler.submitted}条, 推送候选${result.push.candidates}条`);
    } catch (err: unknown) {
        console.error('[CrawlCron] 尾盘失败:', err instanceof Error ? err.message : String(err));
    }
}, { timezone: 'Asia/Shanghai' });

cron.schedule('30 15 * * *', async () => {
    console.log('[PushHistoryPriceUpdateCron] update push history prices');
    try {
        await WindLeaderService.ensurePushHistoryPricesCurrent();
    } catch (err: unknown) {
        console.error('[PushHistoryPriceUpdateCron] failed:', err instanceof Error ? err.message : String(err));
    }
}, { timezone: 'Asia/Shanghai' });

// 板块轮动榜增量：交易日 15:35 收盘后同步当日轮动榜（幂等，回填缺口）
// 交易日判定统一由守卫负责（原内部 isAShareTradingDay 判断块已移除，避免双重判断）
cron.schedule('35 15 * * *', () => runIfTradingDay('rotation-board-sync', async () => {
    console.log('[RotationBoardCron] 开始同步板块轮动榜');
    try {
        const count = await RotationBoardStore.syncRotationHistory();
        console.log(`[RotationBoardCron] 同步完成: ${count} 条`);
    } catch (err: unknown) {
        console.error('[RotationBoardCron] 同步失败:', err instanceof Error ? err.message : String(err));
    }
}), { timezone: 'Asia/Shanghai' });

// 今日风口榜预热：交易日盘中每小时（09:05~15:05）刷新 wind_leaders_today_v1 缓存，
// 供 GET /api/cn/wind-leaders/today 读缓存（不落库，不改 15:35 轮动榜同步）。
// 非交易日 / 午休 11:30-13:00 / 15:00 后由 isAShareTradingTime 统一挡掉（直接 return，不发请求）。
let todayHotRefreshing = false;
cron.schedule('5 9-15 * * 1-5', async () => {
    const { isAShareTradingTime } = await import('./shared/utils/tradingTime');
    if (!(await isAShareTradingTime())) return;
    if (todayHotRefreshing) {
        console.log('[TodayHot] previous refresh still running, skip');
        return;
    }
    todayHotRefreshing = true;
    try {
        console.log('[TodayHot] refresh start');
        let result = await WindLeaderService.warmTodayHotSpots();
        if (!result) {
            console.warn('[TodayHot] refresh failed, retry once');
            result = await WindLeaderService.warmTodayHotSpots();
        }
        if (!result) {
            console.warn('[TodayHot] refresh failed after retry, keep previous cache');
            return;
        }
        console.log(`[TodayHot] refreshed at ${result.update_time}, trading_date=${result.trading_date}, live=${result.is_live}, count=${result.count}`);
    } catch (err: unknown) {
        console.warn('[TodayHot] refresh error:', err instanceof Error ? err.message : String(err));
    } finally {
        todayHotRefreshing = false;
    }
}, { timezone: 'Asia/Shanghai' });

// 事件影响存活度：交易日 15:50 收盘后计算（判断已推送重大消息的影响是否仍在传递，如 10/1 摩根新闻）
// 落表 event_impact_vitality_daily + 内部只读接口（GET /internal/event-vitality/:eventId）+ 经 /api/agent/event(list/:eventId) 标注给前端；
// VITALITY_ENABLED 总开关默认 true（生产启用），显式设 VITALITY_ENABLED=false 可关闭计算。
cron.schedule('50 15 * * 1-5', () => runIfTradingDay('event-impact-vitality', async () => {
    try {
        const r = await runVitalityDaily();
        console.log(`[EventImpactVitalityCron] ${r.stat_date} 快照=${r.snapshotted} 计算=${r.computed} no_observation=${r.no_observation}`);
    } catch (err: unknown) {
        console.error('[EventImpactVitalityCron] 失败:', err instanceof Error ? err.message : String(err));
    }
}), { timezone: 'Asia/Shanghai' });

// 恐贪指数：盘前 09:15 / 正午 11:30 / 盘后 15:30（周一至周五，跳过节假日）
// 盘前用前日收盘数据预计算，正午更新盘中实时，盘后用最终收盘数据定版
// 各时段落库到 fear_greed_snapshot.time_slot，供前端绘制 intraday 短热度线
// 交易日判定统一由守卫负责（原内部 isAShareTradingDay 判断块已移除，避免双重判断）
const runFearGreedRefresh = async (label: string, timeSlot: 'pre' | 'noon' | 'post') => {
    console.log(`[FearGreedCron] ${label}刷新恐贪指数 (time_slot=${timeSlot})`);
    try {
        await refreshJq(timeSlot);
        console.log(`[FearGreedCron] ${label}刷新完成`);
    } catch (err: unknown) {
        console.error(`[FearGreedCron] ${label}刷新失败:`, err instanceof Error ? err.message : String(err));
    }
};
cron.schedule('15 9 * * 1-5', () => runIfTradingDay('fear-greed-pre', () => runFearGreedRefresh('盘前', 'pre')), { timezone: 'Asia/Shanghai' });
cron.schedule('30 11 * * 1-5', () => runIfTradingDay('fear-greed-noon', () => runFearGreedRefresh('正午', 'noon')), { timezone: 'Asia/Shanghai' });
cron.schedule('30 15 * * 1-5', () => runIfTradingDay('fear-greed-post', () => runFearGreedRefresh('盘后', 'post')), { timezone: 'Asia/Shanghai' });

// App 通知补投：每 5 分钟消费一次 notification_outbox（写失败的通知不至于永久丢失）
cron.schedule('*/5 * * * *', async () => {
    try {
        const result = await NotificationRetryService.run();
        if (result.flushed || result.delivered || result.retrying || result.dropped) {
            console.log(`[NotificationRetry] flushed=${result.flushed}, delivered=${result.delivered}, retrying=${result.retrying}, dropped=${result.dropped}`);
        }
    } catch (err: unknown) {
        console.error('[NotificationRetry] 执行失败:', err instanceof Error ? err.message : String(err));
    }
}, { timezone: 'Asia/Shanghai' });

// 业绩预测自动更新：每天凌晨 00:00 执行
cron.schedule('0 0 * * *', async () => {
    console.log('[ProfitForecastAutoUpdateCron] 开始执行业绩预测自动更新');
    try {
        const result = await ProfitForecastAutoUpdateService.run();
        console.log(`[ProfitForecastAutoUpdateCron] 完成: method=${result.method}, updated=${result.updated}, skipped=${result.skipped}, errors=${result.errors}`);
    } catch (err: unknown) {
        console.error('[ProfitForecastAutoUpdateCron] 执行失败:', err instanceof Error ? err.message : String(err));
    }
}, { timezone: 'Asia/Shanghai' });

// 业绩报告自动更新：每天凌晨 00:00 执行（快报+正式报告）
cron.schedule('0 0 * * *', async () => {
    console.log('[PerformanceReportCron] 开始执行业绩报告自动更新');
    try {
        const result = await PerformanceReportAutoUpdateService.run();
        console.log(`[PerformanceReportCron] 完成: updated=${result.updated}, skipped=${result.skipped}, errors=${result.errors}`);
    } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error('[PerformanceReportCron] 执行失败:', msg);
    }
}, { timezone: 'Asia/Shanghai' });

// 股票基础数据同步：每天凌晨 00:05 执行（同步新股、更新行业等）
cron.schedule('5 0 * * *', async () => {
    console.log('[StockSyncCron] 开始同步股票基础数据');
    try {
        const result = await StockSyncService.sync();
        console.log(`[StockSyncCron] 完成: 新增=${result.inserted}, 更新=${result.updated}, 总计=${result.total}`);
    } catch (err: unknown) {
        console.error('[StockSyncCron] 执行失败:', err instanceof Error ? err.message : String(err));
    }
}, { timezone: 'Asia/Shanghai' });

// Agent 分析报告清理：每天凌晨 03:00 清理过期报告（expires_at < NOW()）
cron.schedule('0 3 * * *', async () => {
    console.log('[ReportCleanupCron] 开始清理过期的 Agent 分析报告');
    try {
        const result = await pool.query(
            `DELETE FROM agent_analysis_reports WHERE expires_at < NOW() RETURNING id`
        );
        console.log(`[ReportCleanupCron] 完成: 删除 ${result.rows.length} 条过期报告`);
    } catch (err: unknown) {
        console.error('[ReportCleanupCron] 执行失败:', err instanceof Error ? err.message : String(err));
    }

    // 播报缓存清理：删除过期 podcast_cache 行及对应音频文件，避免孤儿文件堆积
    try {
        const expired = await pool.query(
            `SELECT cache_key, audio_path FROM podcast_cache WHERE expires_at < NOW()`
        );
        const audioDir = process.env.AGENT_AUDIO_DIR || '/home/aistock/aistock-agent-py/data/audio'
        for (const row of expired.rows as { cache_key: string; audio_path: string }[]) {
            // audio_path 形如 /api/agent/audio/podcast-{key}.mp3，仅清理本模块生成的播报文件
            const match = /\/podcast-[a-zA-Z0-9_-]+\.mp3$/.exec(row.audio_path)
            if (match) {
                const filePath = path.join(audioDir, match[0].replace(/^\//, ''))
                fs.promises.unlink(filePath).catch(() => undefined)
            }
        }
        await pool.query(`DELETE FROM podcast_cache WHERE expires_at < NOW()`)
        console.log(`[ReportCleanupCron] 播报缓存清理: 删除 ${expired.rows.length} 条过期缓存`);
    } catch (err: unknown) {
        console.error('[ReportCleanupCron] 播报缓存清理失败:', err instanceof Error ? err.message : String(err));
    }
}, { timezone: 'Asia/Shanghai' });

// 进程心跳：每10分钟输出一次进程状态，便于排查定时任务停止时间点
cron.schedule('*/10 * * * *', () => {
    const mem = process.memoryUsage();
    const uptime = Math.floor(process.uptime() / 3600);
    console.log(
        `[Heartbeat] uptime=${uptime}h rss=${Math.round(mem.rss / 1024 / 1024)}MB heap=${Math.round(mem.heapUsed / 1024 / 1024)}/${Math.round(mem.heapTotal / 1024 / 1024)}MB`
    );
}, { timezone: 'Asia/Shanghai' });

// 自选股洞察：交易时段（周一至周五 9:00-15:59）每 10 分钟轮询采集
cron.schedule('*/10 9-15 * * 1-5', () => runIfTradingDay('insight-collect', async () => {
    try {
        const { collected, events } = await runInsightCycle();
        console.log(`[insight] 采集完成 collected=${collected} events=${events}`);
    } catch (err: unknown) {
        console.error('[insight] 采集失败:', err instanceof Error ? err.message : String(err));
    }
}), { timezone: 'Asia/Shanghai' });

// 恐贪指数：每日 16:30 收盘后自动刷新（幂等，覆盖当日快照）
cron.schedule('30 16 * * *', () => runIfTradingDay('fear-greed-daily', async () => {
    console.log('[FearGreedCron] 开始刷新恐贪指数');
    try {
        await refreshJq();
        console.log('[FearGreedCron] 恐贪指数刷新完成');
    } catch (err: unknown) {
        console.error('[FearGreedCron] 刷新失败:', err instanceof Error ? err.message : String(err));
    }
}), { timezone: 'Asia/Shanghai' });
}

async function start() {
    try {
        await pool.query('SELECT 1');
        console.log('[PG] Connected successfully');
    } catch (err: unknown) {
        console.error('[PG] Connection failed:', err instanceof Error ? err.message : String(err));
    }

    // 交易日历预热：异步执行，不阻塞服务启动（Tushare 慢不应导致起不来）
    const calendarWarmup: Promise<void> = (async () => {
        try {
            await TradingCalendarRefreshService.refresh();
            await tradingCalendarStore.load();
            console.log('[TradingCalendar] 预热完成', tradingCalendarStore.getHealth());
        } catch (err: unknown) {
            console.error('[TradingCalendar] 预热失败（降级链生效）:', err instanceof Error ? err.message : String(err));
        }
    })();
    void calendarWarmup;

    try {
        await NotificationService.ensureSchemaAtStartup();
        console.log('[DB] user_notifications table ready');
        // 启动补投：进程上次退出时 outbox 里可能还有没投递成功的通知
        NotificationRetryService.run()
            .then(result => {
                if (result.delivered || result.retrying || result.dropped) {
                    console.log(`[NotificationRetry] 启动补投: delivered=${result.delivered}, retrying=${result.retrying}, dropped=${result.dropped}`);
                }
            })
            .catch(err => console.error('[NotificationRetry] 启动补投失败:', err instanceof Error ? err.message : String(err)));
    } catch (err: unknown) {
        console.error('[Notification] CRITICAL: user_notifications schema unavailable:', err instanceof Error ? err.message : String(err));
    }

    try {
        await ensureAiStockSelectionSchema();
    } catch (err: unknown) {
        console.error('[AiStockSelection] schema unavailable:', err instanceof Error ? err.message : String(err));
    }

    try {
        await ensureStockSelectionSchema();
        if (BACKGROUND_JOBS_ENABLED) void calendarWarmup.then(() => triggerStockSelection())
            .then(r => console.log('[StockSelection] startup recovery:', r))
            .catch(e => console.error('[StockSelection] startup recovery failed:', e));
    } catch (e) {
        console.error('[StockSelection] schema unavailable:', e);
    }

    try {
        await ForecastVersionStore.ensureSchema();
        console.log('[DB] earnings_forecast_versions table ready');
    } catch (err: unknown) {
        console.error('[ForecastVersion] CRITICAL: earnings_forecast_versions schema unavailable:', err instanceof Error ? err.message : String(err));
    }

    try {
        await PerformanceAiScoreVersionStore.ensureSchema();
        console.log('[DB] performance_ai_score_versions table ready');
    } catch (err: unknown) {
        console.error('[PerformanceAiScoreVersion] CRITICAL: performance_ai_score_versions schema unavailable:', err instanceof Error ? err.message : String(err));
    }

    try {
        await pool.query(`ALTER TABLE stocks ADD COLUMN IF NOT EXISTS industry TEXT DEFAULT ''`);
        console.log('[DB] stocks.industry column ready');
    } catch (err: unknown) {
        console.warn('[DB] stocks.industry column check:', err instanceof Error ? err.message : String(err));
    }

    try {
        await ensureFeishuMessageSchema();
        console.log('[DB] feishu_messages AI columns ready');
    } catch (err: unknown) {
        console.warn('[DB] feishu_messages schema check:', err instanceof Error ? err.message : String(err));
    }

    try {
        // 恐贪指数快照表 + 市场宽度表（此前未建表，dashboard 查询会失败）
        await ensureFearGreedSchema();
        console.log('[DB] fear_greed tables ready');
    } catch (err: unknown) {
        console.warn('[DB] fear_greed schema check:', err instanceof Error ? err.message : String(err));
    }

    // 恐贪指数启动预热（非阻塞）：首跑需逐日拉取全市场 daily（500 交易日 × ~5400 只），
    // 若等首个 HTTP 请求再算会超时；后台预热填充 limit_daily/内存缓存，之后请求走缓存。
    // 必须等交易日历预热完成后再跑：恐贪窗口在日历未加载时 fail-closed（避免节假日被写成占位）。
    calendarWarmup
        .then(() => refreshJq('post'))
        .then((r) => console.log(`[FearGreedCron] 启动预热完成: 恐贪指数=${r.composite}`))
        .catch((err: unknown) => console.error('[FearGreedCron] 启动预热失败:', err instanceof Error ? err.message : String(err)));

    try {
        await pool.query(`
            CREATE TABLE IF NOT EXISTS stock_concept_mapping (
                id SERIAL PRIMARY KEY,
                symbol VARCHAR(20) NOT NULL,
                sector_name VARCHAR(100) NOT NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                UNIQUE(symbol, sector_name)
            )
        `);
        await pool.query('ALTER TABLE stock_concept_mapping ADD COLUMN IF NOT EXISTS sector_code TEXT');
        console.log('[DB] stock_concept_mapping table ready');
    } catch (err: unknown) {
        console.warn('[DB] stock_concept_mapping table check:', err instanceof Error ? err.message : String(err));
    }

    try {
        // 板块轮动榜表（网页同款口径：每日涨幅/跌幅前10），风口龙头与趋势股评分共用
        await RotationBoardStore.ensureRotationSchema();
        console.log('[DB] board_rotation_daily table ready');
    } catch (err: unknown) {
        console.warn('[DB] board_rotation_daily schema check:', err instanceof Error ? err.message : String(err));
    }

    try {
        // 事件影响存活度表（一期只算不干扰：baseline chain 快照 + 每日存活度）
        await ensureVitalitySchema();
        console.log('[DB] event_impact_vitality_* tables ready');
    } catch (err: unknown) {
        console.warn('[DB] event_impact_vitality schema check:', err instanceof Error ? err.message : String(err));
    }

    try {
        // 兼容旧表名：逐级重命名 hot_burst_history → media_attention_history → institution_research_history
        await pool.query(`
            DO $$
            BEGIN
                IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'hot_burst_history') THEN
                    ALTER TABLE hot_burst_history RENAME TO institution_research_history;
                    ALTER INDEX IF EXISTS idx_hot_burst_history_time RENAME TO idx_institution_research_history_time;
                    RAISE NOTICE 'Renamed hot_burst_history to institution_research_history';
                END IF;
                IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'media_attention_history') THEN
                    ALTER TABLE media_attention_history RENAME TO institution_research_history;
                    ALTER INDEX IF EXISTS idx_media_attention_history_time RENAME TO idx_institution_research_history_time;
                    RAISE NOTICE 'Renamed media_attention_history to institution_research_history';
                END IF;
            END $$;
        `);
        await pool.query(`
            CREATE TABLE IF NOT EXISTS institution_research_history (
                id SERIAL PRIMARY KEY,
                detected_at TIMESTAMP NOT NULL, -- UTC墙上时间；读写显式转换，见HotBurstService
                symbol VARCHAR(20) NOT NULL,
                stock_name VARCHAR(50) NOT NULL,
                resonance_score INT NOT NULL,
                resonance_level VARCHAR(20) NOT NULL,
                price NUMERIC(10,2),
                change_pct NUMERIC(8,2),
                sector_info TEXT DEFAULT '',
                keywords TEXT DEFAULT '',
                news_count INT DEFAULT 0,
                feishu_count INT DEFAULT 0,
                ths_verified BOOLEAN DEFAULT false
            )
        `);
        await pool.query('CREATE INDEX IF NOT EXISTS idx_institution_research_history_time ON institution_research_history(detected_at DESC)');
        // 迁移：添加 resonance_count 列（记录通过的共振数量 0-4）
        await pool.query(`
            ALTER TABLE institution_research_history
            ADD COLUMN IF NOT EXISTS resonance_count INT DEFAULT 0
        `);
        await pool.query('ALTER TABLE institution_research_history ADD COLUMN IF NOT EXISTS source_details JSONB');
        console.log('[DB] institution_research_history table ready');
    } catch (err: unknown) {
        console.warn('[DB] institution_research_history table check:', err instanceof Error ? err.message : String(err));
    }

    // P10 线 2：chat_token_usage 计费表（user_id 维度；session_id 预留外键，
    // 线 4 补会话维度不返工表结构）
    try {
        await pool.query(`
            CREATE TABLE IF NOT EXISTS chat_token_usage (
                id BIGSERIAL PRIMARY KEY,
                user_id VARCHAR(50) NOT NULL,
                session_id VARCHAR(64),
                prompt_tokens INTEGER NOT NULL DEFAULT 0,
                completion_tokens INTEGER NOT NULL DEFAULT 0,
                total_tokens INTEGER NOT NULL DEFAULT 0,
                question TEXT,
                created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
            )
        `);
        await pool.query(
            'CREATE INDEX IF NOT EXISTS idx_chat_token_usage_user ON chat_token_usage(user_id, created_at DESC)'
        );
        await pool.query(
            'CREATE INDEX IF NOT EXISTS idx_chat_token_usage_session ON chat_token_usage(user_id, session_id, created_at DESC)'
        );
        console.log('[DB] chat_token_usage table ready');
    } catch (err: unknown) {
        console.warn('[DB] chat_token_usage table check:', err instanceof Error ? err.message : String(err));
    }

    // 预测能力：prediction_records 表（大盘溯源预测 + 到期验证历史）
    try {
        await pool.query(`
            CREATE TABLE IF NOT EXISTS prediction_records (
                id BIGSERIAL PRIMARY KEY,
                source_type TEXT NOT NULL,
                source_id TEXT NOT NULL,
                schema_version TEXT NOT NULL DEFAULT '1.0',
                prediction JSONB NOT NULL,
                verification JSONB NOT NULL DEFAULT '{}'::jsonb,
                status TEXT NOT NULL DEFAULT 'pending',
                due_dates JSONB NOT NULL DEFAULT '{}'::jsonb,
                created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
            )
        `);
        await pool.query(
            'CREATE INDEX IF NOT EXISTS idx_prediction_records_status ON prediction_records(status)'
        );
        await pool.query(
            'CREATE UNIQUE INDEX IF NOT EXISTS idx_prediction_records_source ON prediction_records(source_type, source_id)'
        );
        console.log('[DB] prediction_records table ready');
    } catch (err: unknown) {
        console.warn('[DB] prediction_records table check:', err instanceof Error ? err.message : String(err));
    }

    // 节奏大师：market_calendar_events（L1-L4 事件日历，spec §4.4；启动自动建表对齐 prediction_records 先例）
    try {
        await pool.query(DDL_MARKET_CALENDAR_EVENTS);
        await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS ux_market_calendar_events_dedup ON market_calendar_events(event_date, dedup_hash)');
        await pool.query('CREATE INDEX IF NOT EXISTS idx_market_calendar_events_date ON market_calendar_events(event_date)');
        // result_source/result_attempted_at 增列（预期差闭环结果来源标注 + 日内重试时点；IF NOT EXISTS 幂等，可重复执行）
        await pool.query(`ALTER TABLE market_calendar_events ADD COLUMN IF NOT EXISTS result_source TEXT`);
        await pool.query(`ALTER TABLE market_calendar_events ADD COLUMN IF NOT EXISTS result_attempted_at TIMESTAMPTZ`);
        // 回填（仅首次增列时生效）：存量已落 result 的行标为 manual（G4/裁决 C8）
        await pool.query(`UPDATE market_calendar_events SET result_source = 'manual' WHERE result IS NOT NULL AND result_source IS NULL`);
        console.log('[DB] market_calendar_events table ready');
    } catch (err: unknown) {
        console.warn('[DB] market_calendar_events table check:', err instanceof Error ? err.message : String(err));
    }

    // Phase 4-3：user_profiles 用户画像表（user_id 主键，均允许 NULL；投资偏好 JSONB 数组整体替换）
    try {
        await pool.query(`
            CREATE TABLE IF NOT EXISTS user_profiles (
                user_id TEXT PRIMARY KEY,
                nickname TEXT,
                investment_preferences JSONB,
                risk_tolerance TEXT,
                updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
            )
        `);
        console.log('[DB] user_profiles table ready');
    } catch (err: unknown) {
        console.warn('[DB] user_profiles table check:', err instanceof Error ? err.message : String(err));
    }

    // 用户画像自动挖掘（一期）：user_profile_inferences 推断表
    // 与显式画像 user_profiles 分立，PRIMARY KEY (user_id, dimension) 唯一 upsert；
    // confidence CHECK [0, 1] 由 DB 兜底。建表失败仅 warning（不阻断启动，对齐既有先例）。
    try {
        await pool.query(USER_PROFILE_INFERENCES_DDL);
        console.log('[DB] user_profile_inferences table ready');
    } catch (err: unknown) {
        console.warn('[DB] user_profile_inferences table check:', err instanceof Error ? err.message : String(err));
    }

    // is_vip 会员标记（2026-08-24 报告导出会员解锁用；默认 false）
    try {
        await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS is_vip BOOLEAN NOT NULL DEFAULT false`);
        console.log('[DB] users.is_vip ready');
    } catch (err: unknown) {
        console.warn('[DB] users.is_vip migration:', err instanceof Error ? err.message : String(err));
    }

    // password_hash 密码登录（2026-09-26 登录防刷 + 注册密码；NULL 表示未设置密码）
    // 关键列：注册/登录强依赖。历史教训（2026-09-27）：应用以非 users 表 owner 的角色连库时，
    // 该 ALTER 会抛 "must be owner of table users" 被静默吞掉，导致列缺失、注册/登录 500。
    // 故此处失败升级为 error 级，并在下方做显式自检，避免再次静默带旧 schema 运行。
    try {
        await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS password_hash TEXT`);
        console.log('[DB] users.password_hash ready');
    } catch (err: unknown) {
        console.error(
            '[DB] ⛔ users.password_hash 迁移失败（密码注册/登录将不可用）:',
            err instanceof Error ? err.message : String(err),
        );
    }

    // 关键 schema 自检：即使上面的 ALTER 因权限问题失败，也在此显式暴露，便于快速定位
    try {
        const col = await pool.query<{ exist: boolean }>(
            `SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'users' AND column_name = 'password_hash') AS exist`,
        );
        if (!col.rows[0]?.exist) {
            console.error(
                '[DB] ⛔ 自检失败：users.password_hash 列不存在。请以 users 表 owner 或超级用户执行：ALTER TABLE users ADD COLUMN IF NOT EXISTS password_hash TEXT;',
            );
        }
    } catch (err: unknown) {
        console.error('[DB] users.password_hash 自检查询失败:', err instanceof Error ? err.message : String(err));
    }

    // users 统一账户模型（2026-08-25 短信登录 + 微信双向绑定；幂等 ALTER，与 is_vip 风格一致）
    // 主键从 openid 切换为不可变 id(UUID)；openid/phone/unionid 均可空唯一。
    // 切主键前必须摘除所有 REFERENCES users(openid) 的外键（user_notifications/user_subscriptions/user_stocks），
    // 否则 DROP CONSTRAINT users_pkey 会被依赖拦截；重建后由 openid 非空唯一索引承载，保持既有语义零破坏。
    try {
        // ① 摘除引用 users(openid) 的外键（记录定义与 ON DELETE 语义，重建时还原）
        const fkRows = await pool.query<{ name: string; table_name: string; columns: string[]; on_delete: string }>(`
            SELECT
                c.conname AS name,
                ct.relname AS table_name,
                c.confdeltype::text AS on_delete,
                array_agg(att.attname ORDER BY ord.ordinality)::text[] AS columns
            FROM pg_constraint c
            JOIN pg_class ct ON ct.oid = c.conrelid
            JOIN pg_class rt ON rt.oid = c.confrelid
            CROSS JOIN LATERAL unnest(c.conkey) WITH ORDINALITY AS ord(attnum, ordinality)
            JOIN pg_attribute att ON att.attrelid = c.conrelid AND att.attnum = ord.attnum
            WHERE c.contype = 'f'
              AND rt.relname = 'users'
              AND (SELECT a.attnum FROM pg_attribute a
                   WHERE a.attrelid = rt.oid AND a.attname = 'openid') = ANY(c.confkey)
            GROUP BY c.conname, ct.relname, c.confdeltype::text
        `);
        const fks = fkRows.rows;
        for (const fk of fks) {
            await pool.query(`ALTER TABLE ${fk.table_name} DROP CONSTRAINT IF EXISTS ${fk.name}`);
        }
        if (fks.length > 0) {
            console.log('[DB] users: 摘除引用 openid 的外键', fks.map(f => `${f.table_name}(${f.columns.join(',')})`).join('; '));
        }

        // ② users 新增不可变主键 id（UUID）并回填存量行
        await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS id UUID');
        await pool.query('UPDATE users SET id = gen_random_uuid() WHERE id IS NULL');
        await pool.query('ALTER TABLE users ALTER COLUMN id SET NOT NULL');

        // ③ openid 建立非空唯一索引（承载被摘除外键的引用；允许多个 NULL 手机号账户）
        await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS users_openid_key ON users (openid)');

        // ④ 主键切换 openid → id（约束名可能非默认，按 pg_constraint 实测名删除）
        const pkRow = await pool.query<{ conname: string }>(
            `SELECT conname FROM pg_constraint WHERE conrelid = 'users'::regclass AND contype = 'p' LIMIT 1`,
        );
        const pkName = pkRow.rows[0]?.conname;
        if (pkName) await pool.query(`ALTER TABLE users DROP CONSTRAINT IF EXISTS ${pkName}`);
        await pool.query('ALTER TABLE users ALTER COLUMN openid DROP NOT NULL');
        await pool.query('ALTER TABLE users ADD CONSTRAINT users_pkey PRIMARY KEY (id)');

        // ⑤ 重建被摘除的外键（仍指向 users(openid)，由 ③ 的唯一索引承载）
        const odMap: Record<string, string> = { c: 'CASCADE', n: 'SET NULL', r: 'RESTRICT', a: 'NO ACTION', d: 'SET DEFAULT' };
        for (const fk of fks) {
            const onDelete = odMap[fk.on_delete] || 'NO ACTION';
            const cols = fk.columns.join(', ');
            await pool.query(
                `ALTER TABLE ${fk.table_name} ADD CONSTRAINT ${fk.name} FOREIGN KEY (${cols}) REFERENCES users(openid) ON DELETE ${onDelete}`,
            );
        }

        // ⑥ phone / unionid（可空唯一；unionid 预留跨 appid 合并）
        await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS phone VARCHAR(20)');
        await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS users_phone_key ON users (phone)');
        await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS unionid VARCHAR(128)');
        await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS users_unionid_key ON users (unionid)');

        // ⑦ email（可空唯一；邮箱验证码登录）
        await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS email VARCHAR(254)');
        await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS users_email_key ON users (email)');

        console.log('[DB] users 统一账户模型 ready');
    } catch (err: unknown) {
        console.warn('[DB] users 统一账户模型 migration:', err instanceof Error ? err.message : String(err));
    }

    // user_stocks：手机号用户自选股（openid 可空 + user_id 双通道）
    try {
        const stockTable = await pool.query(
            `SELECT 1 FROM information_schema.tables WHERE table_name = 'user_stocks' LIMIT 1`,
        );
        if (stockTable.rows.length > 0) {
            await pool.query('ALTER TABLE user_stocks ADD COLUMN IF NOT EXISTS user_id UUID');
            // 旧主键 (openid, symbol) 强制 openid NOT NULL 且无法承载手机号用户 → 先摘除再放宽
            const pkRow2 = await pool.query<{ conname: string }>(
                `SELECT conname FROM pg_constraint WHERE conrelid = 'user_stocks'::regclass AND contype = 'p' LIMIT 1`,
            );
            const pkName2 = pkRow2.rows[0]?.conname;
            if (pkName2) await pool.query(`ALTER TABLE user_stocks DROP CONSTRAINT IF EXISTS ${pkName2}`);
            await pool.query('ALTER TABLE user_stocks ALTER COLUMN openid DROP NOT NULL');
            // 微信用户（openid 非空）与手机号用户（user_id 非空）各自去重
            await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS uq_user_stocks_openid_symbol ON user_stocks (openid, symbol) WHERE openid IS NOT NULL');
            await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS uq_user_stocks_userid_symbol ON user_stocks (user_id, symbol) WHERE user_id IS NOT NULL');
            // 回填：老微信自选股挂到对应 user_id，实现按 id 统一读取
            await pool.query(`UPDATE user_stocks us SET user_id = u.id FROM users u WHERE us.openid = u.openid AND us.user_id IS NULL`);
            console.log('[DB] user_stocks.user_id ready');
        } else {
            console.warn('[DB] user_stocks 表不存在，跳过 user_id 迁移（待手工建表后重跑）');
        }
    } catch (err: unknown) {
        console.warn('[DB] user_stocks.user_id migration:', err instanceof Error ? err.message : String(err));
    }

    // 业绩预测表
    try {
        await pool.query(`
            CREATE TABLE IF NOT EXISTS earnings_forecast (
                id SERIAL PRIMARY KEY,
                symbol VARCHAR(20) NOT NULL,
                update_time VARCHAR(30) NOT NULL,
                summary TEXT DEFAULT '',
                forecast_detail JSONB DEFAULT '[]',
                forecast_netprofit_yoy NUMERIC(10,2)
            )
        `);
        await pool.query('CREATE INDEX IF NOT EXISTS idx_earnings_forecast_symbol ON earnings_forecast(symbol)');
        // 迁移：为 symbol 添加 UNIQUE 约束，支持 upsert（每次爬取替换旧数据，避免数据堆积）
        try {
            await pool.query('ALTER TABLE earnings_forecast ADD CONSTRAINT earnings_forecast_symbol_unique UNIQUE (symbol)');
            console.log('[DB] earnings_forecast: added UNIQUE constraint on symbol');
        } catch (e: unknown) {
            // 约束已存在则忽略
            if (!/already exists|duplicate/i.test(e instanceof Error ? e.message : String(e))) {
                console.warn('[DB] earnings_forecast UNIQUE constraint migration:', e instanceof Error ? e.message : String(e));
            }
        }
        // 迁移：添加排序专用列（净利润预测金额、EPS预测、EPS同比）
        try {
            await pool.query('ALTER TABLE earnings_forecast ADD COLUMN IF NOT EXISTS forecast_netprofit NUMERIC(20,2)');
            await pool.query('ALTER TABLE earnings_forecast ADD COLUMN IF NOT EXISTS forecast_eps NUMERIC(10,3)');
            await pool.query('ALTER TABLE earnings_forecast ADD COLUMN IF NOT EXISTS forecast_eps_yoy NUMERIC(10,2)');
            console.log('[DB] earnings_forecast: added sort columns (forecast_netprofit, forecast_eps, forecast_eps_yoy)');
        } catch (e: unknown) {
            console.warn('[DB] earnings_forecast sort column migration:', e instanceof Error ? e.message : String(e));
        }
        console.log('[DB] earnings_forecast table ready');
    } catch (err: unknown) {
        console.warn('[DB] earnings_forecast table check:', err instanceof Error ? err.message : String(err));
    }

    // 业绩报告表
    try {
        await pool.query(`
            CREATE TABLE IF NOT EXISTS performance_reports (
                id SERIAL PRIMARY KEY,
                symbol VARCHAR(20) NOT NULL,
                stock_name VARCHAR(50) DEFAULT '',
                report_type VARCHAR(20) NOT NULL,
                ann_date VARCHAR(10) NOT NULL,
                end_date VARCHAR(10) DEFAULT '',
                forecast_eps NUMERIC(10,3),
                rating VARCHAR(20) DEFAULT '',
                org_name VARCHAR(100) DEFAULT '',
                summary TEXT DEFAULT '',
                total_revenue NUMERIC(20,2),
                n_income NUMERIC(20,2),
                n_income_attr_p NUMERIC(20,2),
                basic_eps NUMERIC(10,3),
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )
        `);
        await pool.query('CREATE INDEX IF NOT EXISTS idx_performance_reports_symbol ON performance_reports(symbol)');
        await pool.query('CREATE INDEX IF NOT EXISTS idx_performance_reports_ann_date ON performance_reports(ann_date DESC)');
        try {
            await pool.query('ALTER TABLE performance_reports ADD CONSTRAINT performance_reports_unique UNIQUE (symbol, report_type, ann_date)');
        } catch (e: unknown) {
            if (!/already exists|duplicate/i.test(e instanceof Error ? e.message : String(e))) {
                console.warn('[DB] performance_reports UNIQUE constraint migration:', e instanceof Error ? e.message : String(e));
            }
        }
        console.log('[DB] performance_reports table ready');

        // 确保 ai_tag 列存在（后续迁移）
        try {
            const hasAiTag = await pool.query(`
                SELECT column_name FROM information_schema.columns
                WHERE table_name = 'performance_reports' AND column_name = 'ai_tag'
            `);
            if (hasAiTag.rows.length === 0) {
                await pool.query('ALTER TABLE performance_reports ADD COLUMN ai_tag VARCHAR(20) DEFAULT NULL');
                console.log('[DB] performance_reports.ai_tag column added');
            }
        } catch (e: unknown) {
            console.warn('[DB] ai_tag column migration:', e instanceof Error ? e.message : String(e));
        }

        // 创建 stock_ai_scores 表（存储四维评分缓存）
        try {
            await pool.query(`
                CREATE TABLE IF NOT EXISTS stock_ai_scores (
                    symbol VARCHAR(20) PRIMARY KEY,
                    total_score NUMERIC(5,1),
                    rating VARCHAR(10),
                    dimensions JSONB DEFAULT '[]',
                    strengths TEXT[] DEFAULT '{}',
                    risks TEXT[] DEFAULT '{}',
                    data_period VARCHAR(50) DEFAULT '',
                    report_count INT DEFAULT 0,
                    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
                )
            `);
            console.log('[DB] stock_ai_scores table ready');
        } catch (e: unknown) {
            console.warn('[DB] stock_ai_scores table:', e instanceof Error ? e.message : String(e));
        }
    } catch (err: unknown) {
        console.warn('[DB] performance_reports table check:', err instanceof Error ? err.message : String(err));
    }

    try {
        await pool.query(`
            CREATE TABLE IF NOT EXISTS wind_leader_push_history (
                id SERIAL PRIMARY KEY,
                push_id VARCHAR(100) NOT NULL,
                push_batch_id VARCHAR(50) NOT NULL,
                push_date DATE NOT NULL,
                push_time VARCHAR(30) NOT NULL,
                push_rank INT DEFAULT 0,
                stock_code VARCHAR(20) NOT NULL,
                stock_name VARCHAR(50) NOT NULL,
                theme VARCHAR(100) NOT NULL,
                reason TEXT DEFAULT '',
                strategy_name VARCHAR(50) DEFAULT '',
                score NUMERIC(10,2) DEFAULT 0,
                chain_position VARCHAR(20) DEFAULT '',
                source VARCHAR(50) DEFAULT '',
                reason_tag VARCHAR(50) DEFAULT '',
                push_price NUMERIC(12,4) DEFAULT 0,
                latest_price NUMERIC(12,4) DEFAULT 0,
                latest_trade_date VARCHAR(20) DEFAULT '',
                latest_change_pct NUMERIC(8,4) DEFAULT 0,
                raw_analysis_price NUMERIC(12,4) DEFAULT 0,
                price_basis VARCHAR(50) DEFAULT '',
                realtime_return_pct NUMERIC(8,4) DEFAULT 0,
                realtime_time TIMESTAMP,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                UNIQUE(push_id)
            )
        `);
        await pool.query('CREATE INDEX IF NOT EXISTS idx_wind_leader_push_date ON wind_leader_push_history(push_date DESC)');
        await pool.query('CREATE INDEX IF NOT EXISTS idx_wind_leader_stock_code ON wind_leader_push_history(stock_code)');
        console.log('[DB] wind_leader_push_history table ready');
    } catch (err: unknown) {
        console.warn('[DB] wind_leader_push_history table check:', err instanceof Error ? err.message : String(err));
    }

    // 趋势股评分表 — 建表 + 补列（ma60_excluded 迁移自动修复，避免漏执行 SQL 文件导致评分写入/查询全部失败）
    try {
        await pool.query(`
            CREATE TABLE IF NOT EXISTS trend_scores (
                symbol VARCHAR(20) NOT NULL,
                score_date DATE NOT NULL,
                score NUMERIC(5,1) NOT NULL DEFAULT 0,
                label VARCHAR(4) NOT NULL DEFAULT '',
                expected_multiple VARCHAR(20) NOT NULL DEFAULT '',
                description TEXT,
                ai_conclusion TEXT,
                dim_scores JSON NOT NULL,
                dimensions JSON NOT NULL,
                raw_data JSON,
                ma60_excluded BOOLEAN NOT NULL DEFAULT FALSE,
                updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                UNIQUE(symbol, score_date)
            )
        `);
        // 补列：旧表可能缺少 ma60_excluded（幂等，已有则跳过）
        await pool.query(`ALTER TABLE trend_scores ADD COLUMN IF NOT EXISTS ma60_excluded BOOLEAN DEFAULT FALSE`);
        await pool.query('CREATE INDEX IF NOT EXISTS idx_trend_scores_date ON trend_scores(score_date)');
        await pool.query('CREATE INDEX IF NOT EXISTS idx_trend_scores_symbol ON trend_scores(symbol)');
        console.log('[DB] trend_scores table ready (ma60_excluded column ensured)');
    } catch (err: unknown) {
        console.warn('[DB] trend_scores table check:', err instanceof Error ? err.message : String(err));
    }

    // 中长线 AI 洞见表
    try {
        await pool.query(`
            CREATE TABLE IF NOT EXISTS stock_mid_long_analysis (
                id SERIAL PRIMARY KEY,
                symbol VARCHAR(10) NOT NULL,
                timeframe VARCHAR(10) NOT NULL CHECK (timeframe IN ('mid', 'long')),
                analysis_time VARCHAR(30) NOT NULL,
                conclusion VARCHAR(100) NOT NULL,
                core_logic TEXT NOT NULL DEFAULT '',
                risk_warning TEXT NOT NULL DEFAULT '',
                advice TEXT NOT NULL DEFAULT '',
                created_at TIMESTAMP DEFAULT NOW()
            )
        `);
        // 迁移旧表结构：删除旧字段，添加新字段
        try {
            await pool.query(`ALTER TABLE stock_mid_long_analysis DROP COLUMN IF EXISTS logic`);
            await pool.query(`ALTER TABLE stock_mid_long_analysis DROP COLUMN IF EXISTS basis`);
            await pool.query(`ALTER TABLE stock_mid_long_analysis DROP COLUMN IF EXISTS advice`);
            await pool.query(`ALTER TABLE stock_mid_long_analysis DROP COLUMN IF EXISTS risk_tips`);
            await pool.query(`ALTER TABLE stock_mid_long_analysis ADD COLUMN IF NOT EXISTS core_logic TEXT NOT NULL DEFAULT ''`);
            await pool.query(`ALTER TABLE stock_mid_long_analysis ADD COLUMN IF NOT EXISTS risk_warning TEXT NOT NULL DEFAULT ''`);
            await pool.query(`ALTER TABLE stock_mid_long_analysis ADD COLUMN IF NOT EXISTS advice TEXT NOT NULL DEFAULT ''`);
        } catch {}
        await pool.query('CREATE INDEX IF NOT EXISTS idx_mid_long_symbol_timeframe ON stock_mid_long_analysis(symbol, timeframe)');
        console.log('[DB] stock_mid_long_analysis table ready');
    } catch (err: unknown) {
        console.warn('[DB] stock_mid_long_analysis table check:', err instanceof Error ? err.message : String(err));
    }

    // 自选股洞察：建表由 016_watchlist_insights.sql 负责，这里仅验证已执行
    try {
        await pool.query('SELECT 1 FROM watchlist_insight_sources LIMIT 1');
        console.log('[DB] watchlist_insight_sources table ready');
    } catch (err: unknown) {
        console.warn('[insight] watchlist_insight_sources 表不存在，请先执行 016_watchlist_insights.sql', err);
    }

    // 恐贪指数：建表（fear_greed_snapshot + breadth_daily，幂等）
    try {
        await ensureFearGreedSchema();
        console.log('[DB] fear_greed_snapshot / breadth_daily tables ready');
    } catch (err: unknown) {
        console.warn('[DB] fear-greed schema check:', err instanceof Error ? err.message : String(err));
    }

    // 播报缓存表（podcast_cache）— 通用播报文本/音频缓存（8.1会议需求：文本先生成存库）
    try {
        await pool.query(`
            CREATE TABLE IF NOT EXISTS podcast_cache (
                id SERIAL PRIMARY KEY,
                cache_key VARCHAR(100) NOT NULL UNIQUE,
                text TEXT NOT NULL,
                audio_path VARCHAR(255) NOT NULL DEFAULT '',
                status VARCHAR(20) NOT NULL DEFAULT 'pending',
                error_message TEXT,
                created_at TIMESTAMP DEFAULT NOW(),
                expires_at TIMESTAMP DEFAULT NOW() + INTERVAL '7 days'
            )
        `);
        await pool.query('CREATE INDEX IF NOT EXISTS idx_podcast_cache_expires_at ON podcast_cache(expires_at)');
        console.log('[DB] podcast_cache table ready');
    } catch (err: unknown) {
        console.warn('[DB] podcast_cache table check:', err instanceof Error ? err.message : String(err));
    }

    // 会话元数据表（P9 会话管理）：消息仍前端本地存储，服务端只存会话标题/时间
    try {
        await pool.query(`
            CREATE TABLE IF NOT EXISTS chat_sessions (
                id VARCHAR(64) PRIMARY KEY,
                user_id VARCHAR(50) NOT NULL,
                title VARCHAR(200) NOT NULL DEFAULT '新会话',
                last_message_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
                created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
            )
        `);
        await pool.query('CREATE INDEX IF NOT EXISTS idx_chat_sessions_user ON chat_sessions(user_id, last_message_at DESC)');
        console.log('[DB] chat_sessions table ready');
    } catch (err: unknown) {
        console.warn('[DB] chat_sessions table check:', err instanceof Error ? err.message : String(err));
    }

    try {
        await redis.ping();
        console.log('[Redis] Connected successfully');
    } catch (err: unknown) {
        console.error('[Redis] Connection failed:', err instanceof Error ? err.message : String(err));
    }

    // 安全加固（2026-09-16）：默认仅监听 loopback。对外仅经 Caddy 反代
    // （gupiao-api.yaozhineng.com → 127.0.0.1:56790）暴露，杜绝外部直连绕过网关盗用
    // 高成本 OCR / LLM 分析接口。若确需被其他机器直连，显式设 HOST env。
    const HOST = process.env.HOST || '127.0.0.1';
    const server = app.listen(PORT, HOST, () => {
        console.log(`[Server] aistock-app-api running on http://${HOST}:${PORT}`);
        if (!BACKGROUND_JOBS_ENABLED) {
            console.log('[Server] QA_MODE=true，后台调度和启动同步已禁用');
            return;
        }
        // 启动飞书定时推送调度器
        MessagePushService.startScheduler();
        // stock_trace 实时价格检测（盘中每 5 秒轮询自选股行情）：
        // 2026-08-30 决策：自选股洞察仅保留午尾盘打点（11:30/15:05）与涨停雷达，实时检测默认停用——
        // 盘中假动作多（产生 9:15/9:16 等盘中任意时间戳事件）。改为 opt-in：显式
        // STOCK_TRACE_TRIGGER_ENABLED === 'true' 才启动；手动触发接口（/detect）保留作应急调试。
        if (process.env.STOCK_TRACE_TRIGGER_ENABLED === 'true') {
            PriceTriggerDetector.start();
            console.log('[StockTrace] PriceTriggerDetector 已启动（实时价格异动，opt-in）');
        }
        StockSyncService.sync().catch((err: unknown) => {
            console.error('[Startup] stock basic data sync failed:', err instanceof Error ? err.message : err);
        });
        // 异步同步个股-板块映射（不阻塞启动，首次启动时填充空表）
        syncStockConceptMapping().catch(err => {
            console.error('[Startup] stock_concept_mapping 同步失败:', err instanceof Error ? err.message : String(err));
        });
        // 启动时：如果是交易日，清除可能残留的旧行情缓存，确保开盘后获取最新数据
        (async () => {
            try {
                const { isAShareTradingDay } = await import('./shared/utils/tradingTime');
                const isTradingDay = await isAShareTradingDay();
                if (isTradingDay) {
                    const { CacheService } = await import('./shared/utils/CacheService');
                    // 清除行情相关缓存键前缀（Redis keys 命令对性能有影响，但启动时执行一次可接受）
                    const patterns = ['stock_quote:core:*', 'stock_quote:activity:*', 'stock_quote:fundamental:*'];
                    let cleared = 0;
                    for (const pattern of patterns) {
                        try {
                            const keys = await redis.keys(pattern);
                            if (keys.length > 0) {
                                await redis.del(...keys);
                                cleared += keys.length;
                            }
                        } catch { /* Redis不可用时跳过 */ }
                    }
                    if (cleared > 0) {
                        console.log(`[Startup] 交易日启动，已清除 ${cleared} 个旧行情缓存条目`);
                    } else {
                        console.log('[Startup] 交易日启动，无旧行情缓存需清除');
                    }
                }
            } catch (err) {
                console.warn('[Startup] 交易日缓存清理失败:', (err as Error)?.message || err);
            }
        })();
        // 启动时检查风口龙头数据，如果为空则自动触发一次分析（不阻塞启动）
        WindLeaderService.getAnalysis().then(data => {
            if (!data || !data.hot_sectors || data.hot_sectors.length === 0) {
                console.log('[Startup] 风口龙头数据为空，自动触发一次分析...');
                WindLeaderAnalyzerService.runFullAnalysis().then(result => {
                    console.log(`[Startup] 风口龙头自动分析完成: ${result.hot_sectors?.length || 0} 个板块`);
                }).catch(err => {
                    console.error('[Startup] 风口龙头自动分析失败:', err instanceof Error ? err.message : String(err));
                });
            }
        }).catch(err => {
            console.warn('[Startup] 风口龙头数据检查失败:', err instanceof Error ? err.message : String(err));
        });
        // Compensate a missed post-close settlement after restarts or deployments.
        WindLeaderService.ensurePushHistoryPricesCurrent().catch(err => {
            console.warn('[Startup] 推送历史收盘结算补偿失败:', err instanceof Error ? err.message : String(err));
        });
        // 启动时同步板块轮动榜（首次回填近140个交易日，之后每日增量；不阻塞启动）
        RotationBoardStore.syncRotationHistory().then(count => {
            console.log(`[Startup] 板块轮动榜同步完成: ${count} 条`);
        }).catch(err => {
            console.warn('[Startup] 板块轮动榜同步失败:', err instanceof Error ? err.message : String(err));
        });
    });

    // 初始化 WebSocket 服务（用于实时行情推送、异动提醒、对话流式输出）
    initWebSocket(server);

    // P0 身份鉴权：接管 /api/agent/ws/chat（前端 WS 直连 agent-py 改为经 app-api 桥接，验签 + 覆写 user_id）
    initChatBridge(server, {
        agentPyTarget: process.env.AGENT_PY_URL || process.env.PYTHON_AGENT_URL || 'http://localhost:8080',
        internalToken: process.env.INTERNAL_API_TOKEN || process.env.INTERNAL_TOKEN || 'change-me-in-production',
        jwtSecret: process.env.JWT_SECRET || '',
    });
}

start();

// 进程退出时清理 HTTP 连接池
function gracefulShutdown() {
    closeAllAgents();
}
process.on('SIGINT', () => { gracefulShutdown(); process.exit(0); });
process.on('SIGTERM', () => { gracefulShutdown(); process.exit(0); });
process.on('exit', gracefulShutdown);

// 防止未捕获的异常/Promise rejection导致进程崩溃
// 这是定时任务在第三天停止的关键原因之一：DB断连等异常未被正确捕获时，Node.js v15+默认退出进程
process.on('unhandledRejection', (reason: unknown) => {
    console.error('[Process] unhandledRejection:', reason);
    // 不退出进程，只记录日志——让cron任务的try/catch自行处理
});
process.on('uncaughtException', (err: Error) => {
    console.error('[Process] uncaughtException:', err.message, err.stack);
    // 记录日志但不退出，避免pm2 restart计数器递增
    // 如果是致命错误（如OOM），pm2会通过max_memory_restart自动重启
});

export { app, pool, redis };
