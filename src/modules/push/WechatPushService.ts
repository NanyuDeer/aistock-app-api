import pool from '../../core/db';
import { ScanLoginController } from '../auth/scanLoginController';
import { shanghaiDateStr, shanghaiDateTimeStr } from '../../shared/utils/shanghaiTime';
// 注意：微信 API 调用必须使用原生 fetch，不能用 sessionFetch（自定义 https.Agent keepAlive），
// 否则微信服务器会返回 HTTP 412 Precondition Failed。详见 project_memory.md。

export interface MonitorEvent {
    event_id: string;
    symbol: string;
    stock_code: string;
    stock_name: string;
    股票异动: string;
    event_type: string;
    level: string;
    summary: string;
    event_time: string;
    detail_url: string;
}

/** 微信模板消息发送 API 响应体 */
interface WechatSendResponse {
    errcode: number;
    errmsg?: string;
    msgid?: number;
}

/** 微信模板消息中单个字段的值对象 */
interface WechatTemplateValue {
    value: string;
    color?: string;
}

/** user_settings 表行（推送设置查询用） */
interface UserSettingRow {
    setting_type: string;
    enabled: unknown;
}

/** users 表行（仅需 openid 字段） */
interface UserOpenidRow {
    openid: string;
}

export interface PushLogItem {
    openid: string;
    status: 'sent' | 'skipped' | 'failed';
    reason: string | null;
    wechat_response?: unknown;
}

export interface PushResult {
    matched_users: number;
    sent: number;
    skipped: number;
    failed: number;
    logs: PushLogItem[];
    /** 失败按原因归类的计数（市场事件推送填充；未填充时缺省 undefined） */
    errcode_counts?: Record<string, number>;
}

/** 微信永久失败分类。
 *
 * - `invalid_openid`（40003）：openid 不属于本公众号/已失效，重试永远失败；
 * - `require_subscribe`（43004）：用户未关注公众号，模板消息无法送达；
 * - `other`：可重试的临时错误（系统繁忙、频率限制等）。
 */
export type WechatFailureKind = 'invalid_openid' | 'require_subscribe' | 'other';

export function classifyWechatFailure(message: string): WechatFailureKind {
    const text = String(message || '').toLowerCase();
    if (text.includes('invalid openid') || text.includes('40003')) return 'invalid_openid';
    if (text.includes('require subscribe') || text.includes('43004')) return 'require_subscribe';
    return 'other';
}

export interface EnqueueResult {
    queued: boolean;
    reason: string | null;
    queue_size: number;
    event_id: string;
}

export interface StockInfoPushEvent {
    id: number;
    symbol: string;
    stock_name: string | null;
    info_type: string;
    title: string;
    url: string;
    published_at: string | Date;
    ai_impact: string;
    ai_horizon: string;
    ai_keywords: string[];
    ai_summary: string;
}

export interface LeaderStockPushItem {
    name: string;
    code: string;
    industry: string;
    change_pct: number;
    reason: string;
}

export interface OutbreakPushItem {
    name: string;
    code: string;
    sector: string;
    resonance_score: number;
    resonance_level: string;
    trigger_reason: string;
}

export class WechatPushService {
    private static readonly DAILY_LIMIT = 5;
    private static readonly STOCK_COOLDOWN_MINUTES = 30;
    private static readonly QUEUE_MAX = Number(process.env.WECHAT_PUSH_QUEUE_MAX || 5000);
    private static readonly QUEUE_INTERVAL_MS = Number(process.env.WECHAT_PUSH_QUEUE_INTERVAL_MS || 300);
    private static readonly LEVEL_RANK: Record<string, number> = {
        L1: 1,
        L2: 2,
        L3: 3,
        L4: 4,
    };
    private static readonly EVENT_TYPE_SETTING_MAP: Record<string, string> = {
        '短线异动': 'push_tag_short_term',
        '中线异动': 'push_tag_mid_term',
        '长线异动': 'push_tag_long_term',
    };
    private static pushQueue: MonitorEvent[] = [];
    private static queuedEventIds = new Set<string>();
    private static processingQueue = false;

    private static log(stage: string, message: string, data?: unknown): void {
        const ts = new Date().toISOString();
        const detail = data !== undefined ? ` | ${JSON.stringify(data)}` : '';
        console.log(`[WechatPush][${stage}] ${ts} ${message}${detail}`);
    }

    private static buildDetailUrl(detailUrl: string): string {
        if (/^https?:\/\//i.test(detailUrl)) return detailUrl;
        const base = process.env.FRONTEND_URL || '';
        if (!base) return detailUrl;
        return `${base.replace(/\/+$/, '')}/${detailUrl.replace(/^\/+/, '')}`;
    }

    private static formatEventTime(eventTime: string): string {
        if (!eventTime) return '';
        const normalized = eventTime.replace('T', ' ');
        const match = normalized.match(/^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2})/);
        return match ? `${match[1]} ${match[2]}` : eventTime;
    }

    private static async isPushEnabled(openid: string): Promise<boolean> {
        const result = await pool.query(
            `SELECT enabled
             FROM user_settings
             WHERE openid = $1 AND setting_type = 'stock_push'
             LIMIT 1`,
            [openid],
        );
        const setting = result.rows[0];
        return !setting || Number(setting.enabled) !== 0;
    }

    private static async isEventTypeMatched(openid: string, eventType: string): Promise<boolean> {
        const requiredSetting = WechatPushService.EVENT_TYPE_SETTING_MAP[eventType];
        if (!requiredSetting) return true;

        const result = await pool.query(
            `SELECT setting_type, enabled
             FROM user_settings
             WHERE openid = $1
               AND setting_type IN ('push_tag_short_term', 'push_tag_mid_term', 'push_tag_long_term')`,
            [openid],
        );

        const settings = result.rows || [];
        if (settings.length === 0) {
            return true;
        }

        return settings.some((item: UserSettingRow) =>
            item.setting_type === requiredSetting && Number(item.enabled) === 1,
        );
    }

    private static async hasPushed(eventId: string, openid: string): Promise<boolean> {
        const result = await pool.query(
            `SELECT id
             FROM wechat_push_logs
             WHERE event_id = $1 AND openid = $2 AND status = 'sent'
             LIMIT 1`,
            [eventId, openid],
        );
        return (result.rowCount || 0) > 0;
    }

    private static async isOverDailyLimit(openid: string): Promise<boolean> {
        const result = await pool.query(
            `SELECT COUNT(*)::int AS count
             FROM wechat_push_logs
             WHERE openid = $1
               AND status = 'sent'
               AND sent_at::date = CURRENT_DATE`,
            [openid],
        );
        return Number(result.rows[0]?.count || 0) >= WechatPushService.DAILY_LIMIT;
    }

    private static getLevelRank(level: string): number {
        return WechatPushService.LEVEL_RANK[String(level || '').toUpperCase()] || 0;
    }

    private static isLowPriorityLevel(level: string): boolean {
        return WechatPushService.getLevelRank(level) <= WechatPushService.LEVEL_RANK.L1;
    }

    private static async isInStockCooldown(event: MonitorEvent, openid: string): Promise<boolean> {
        const result = await pool.query(
            `SELECT level
             FROM wechat_push_logs
             WHERE openid = $1
               AND symbol = $2
               AND status = 'sent'
               AND sent_at >= CURRENT_TIMESTAMP - ($3::text || ' minutes')::interval
             ORDER BY sent_at DESC
             LIMIT 1`,
            [openid, event.symbol, WechatPushService.STOCK_COOLDOWN_MINUTES],
        );

        const lastSent = result.rows[0];
        if (!lastSent) return false;

        const currentRank = WechatPushService.getLevelRank(event.level);
        const lastRank = WechatPushService.getLevelRank(lastSent.level);
        return currentRank <= lastRank;
    }

    private static async insertPushLog(
        event: MonitorEvent,
        openid: string,
        status: PushLogItem['status'],
        errorMsg: string | null,
        responseJson: unknown,
    ): Promise<void> {
        await pool.query(
            `INSERT INTO wechat_push_logs (
                event_id,
                openid,
                symbol,
                stock_name,
                event_type,
                level,
                summary,
                template_id,
                status,
                error_msg,
                wechat_response_json,
                click_url
             )
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12)
             ON CONFLICT(event_id, openid) DO NOTHING`,
            [
                event.event_id,
                openid,
                event.symbol,
                event.stock_name,
                event.event_type,
                event.level,
                event.summary,
                process.env.WECHAT_TEMPLATE_ID || '',
                status,
                errorMsg,
                responseJson ? JSON.stringify(responseJson) : null,
                WechatPushService.buildDetailUrl(event.detail_url),
            ],
        );
    }

    private static async sendTemplateMessage(event: MonitorEvent, openid: string): Promise<WechatSendResponse> {
        if (!process.env.WECHAT_TEMPLATE_ID) {
            throw new Error('WECHAT_TEMPLATE_ID is not configured');
        }

        const accessToken = await ScanLoginController.getServerAccessToken();
        const detailUrl = WechatPushService.buildDetailUrl(event.detail_url);
        const res = await fetch(
            `https://api.weixin.qq.com/cgi-bin/message/template/send?access_token=${accessToken}`,
            {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    touser: openid,
                    template_id: process.env.WECHAT_TEMPLATE_ID,
                    url: detailUrl,
                    data: {
                        stock: { value: `${event.stock_name} (${event.symbol})` },
                        event_type: { value: event.event_type },
                        level: { value: event.level },
                        summary: { value: event.summary },
                        time: { value: WechatPushService.formatEventTime(event.event_time) },
                    },
                }),
            },
        );
        const data = await res.json() as WechatSendResponse;
        if (data.errcode && data.errcode !== 0) {
            throw new Error(`wechat template send failed: ${data.errmsg || data.errcode}`);
        }
        return data;
    }

    static enqueueMonitorEvent(event: MonitorEvent): EnqueueResult {
        if (WechatPushService.queuedEventIds.has(event.event_id)) {
            return {
                queued: false,
                reason: 'duplicate_in_queue',
                queue_size: WechatPushService.pushQueue.length,
                event_id: event.event_id,
            };
        }

        if (WechatPushService.pushQueue.length >= WechatPushService.QUEUE_MAX) {
            WechatPushService.log('queue', 'queue is full, drop event', {
                event_id: event.event_id,
                queue_size: WechatPushService.pushQueue.length,
                queue_max: WechatPushService.QUEUE_MAX,
            });
            return {
                queued: false,
                reason: 'queue_full',
                queue_size: WechatPushService.pushQueue.length,
                event_id: event.event_id,
            };
        }

        WechatPushService.pushQueue.push(event);
        WechatPushService.queuedEventIds.add(event.event_id);
        WechatPushService.startQueueProcessor();

        return {
            queued: true,
            reason: null,
            queue_size: WechatPushService.pushQueue.length,
            event_id: event.event_id,
        };
    }

    private static startQueueProcessor(): void {
        if (WechatPushService.processingQueue) return;
        WechatPushService.processingQueue = true;
        setTimeout(() => {
            void WechatPushService.processNextQueueItem();
        }, 0);
    }

    private static async processNextQueueItem(): Promise<void> {
        const event = WechatPushService.pushQueue.shift();
        if (!event) {
            WechatPushService.processingQueue = false;
            return;
        }

        try {
            await WechatPushService.dispatchMonitorEvent(event);
        } catch (err: unknown) {
            WechatPushService.log('queue', 'dispatch failed', {
                event_id: event.event_id,
                error: err instanceof Error ? err.message : String(err),
            });
        } finally {
            WechatPushService.queuedEventIds.delete(event.event_id);
        }

        setTimeout(() => {
            void WechatPushService.processNextQueueItem();
        }, WechatPushService.QUEUE_INTERVAL_MS);
    }

    static async dispatchMonitorEvent(event: MonitorEvent): Promise<PushResult> {
        // 自选股归属双通道：user_id 优先（统一账户主键），openid 兜底老微信数据（合并账户会把 openid 置 NULL）
        const result = await pool.query(
            `SELECT DISTINCT u.openid
             FROM users u
             INNER JOIN user_stocks us ON (u.id = us.user_id OR (us.user_id IS NULL AND u.openid = us.openid))
             WHERE us.symbol = $1 AND u.openid IS NOT NULL AND u.openid != ''`,
            [event.symbol],
        );

        const users = result.rows || [];
        const pushResult: PushResult = {
            matched_users: users.length,
            sent: 0,
            skipped: 0,
            failed: 0,
            logs: [],
        };

        for (const user of users) {
            const openid = String(user.openid || '');
            if (!openid) continue;

            if (await WechatPushService.hasPushed(event.event_id, openid)) {
                pushResult.skipped += 1;
                pushResult.logs.push({ openid, status: 'skipped', reason: 'duplicate_event' });
                continue;
            }

            if (!(await WechatPushService.isPushEnabled(openid))) {
                await WechatPushService.insertPushLog(event, openid, 'skipped', 'stock_push_disabled', null);
                pushResult.skipped += 1;
                pushResult.logs.push({ openid, status: 'skipped', reason: 'stock_push_disabled' });
                continue;
            }

            if (!(await WechatPushService.isEventTypeMatched(openid, event.event_type))) {
                await WechatPushService.insertPushLog(event, openid, 'skipped', 'tag_mismatch', null);
                pushResult.skipped += 1;
                pushResult.logs.push({ openid, status: 'skipped', reason: 'tag_mismatch' });
                continue;
            }

            if (WechatPushService.isLowPriorityLevel(event.level)) {
                await WechatPushService.insertPushLog(event, openid, 'skipped', 'low_level', null);
                pushResult.skipped += 1;
                pushResult.logs.push({ openid, status: 'skipped', reason: 'low_level' });
                continue;
            }

            if (await WechatPushService.isOverDailyLimit(openid)) {
                await WechatPushService.insertPushLog(event, openid, 'skipped', 'daily_limit_reached', null);
                pushResult.skipped += 1;
                pushResult.logs.push({ openid, status: 'skipped', reason: 'daily_limit_reached' });
                continue;
            }

            if (await WechatPushService.isInStockCooldown(event, openid)) {
                await WechatPushService.insertPushLog(event, openid, 'skipped', 'stock_cooldown', null);
                pushResult.skipped += 1;
                pushResult.logs.push({ openid, status: 'skipped', reason: 'stock_cooldown' });
                continue;
            }

            try {
                const wxResponse = await WechatPushService.sendTemplateMessage(event, openid);
                await WechatPushService.insertPushLog(event, openid, 'sent', null, wxResponse);
                pushResult.sent += 1;
                pushResult.logs.push({ openid, status: 'sent', reason: null, wechat_response: wxResponse });
            } catch (err: unknown) {
                const errorMsg = err instanceof Error ? err.message : String(err);
                WechatPushService.log('send', 'template send failed', {
                    openid,
                    event_id: event.event_id,
                    error: errorMsg,
                });
                await WechatPushService.insertPushLog(event, openid, 'failed', errorMsg, { error: errorMsg });
                pushResult.failed += 1;
                pushResult.logs.push({ openid, status: 'failed', reason: errorMsg });
            }
        }

        return pushResult;
    }

    // ==================== 资讯研判推送（changer 分支） ====================

    private static async insertStockInfoPushLog(
        event: StockInfoPushEvent,
        openid: string,
        status: PushLogItem['status'],
        errorMsg: string | null,
        responseJson: unknown,
    ): Promise<void> {
        await pool.query(
            `INSERT INTO wechat_push_logs (
                event_id,
                openid,
                symbol,
                stock_name,
                event_type,
                level,
                summary,
                template_id,
                status,
                error_msg,
                wechat_response_json,
                click_url
             )
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12)
             ON CONFLICT(event_id, openid) DO NOTHING`,
            [
                `stock_info:${event.id}`,
                openid,
                event.symbol,
                event.stock_name || event.symbol,
                event.info_type,
                event.ai_impact,
                event.ai_summary,
                process.env.WECHAT_TEMPLATE_ID || '',
                status,
                errorMsg,
                responseJson ? JSON.stringify(responseJson) : null,
                WechatPushService.buildDetailUrl(event.url),
            ],
        );
    }

    private static async sendStockInfoTemplateMessage(event: StockInfoPushEvent, openid: string): Promise<WechatSendResponse> {
        if (!process.env.WECHAT_TEMPLATE_ID) {
            throw new Error('WECHAT_TEMPLATE_ID is not configured');
        }

        const accessToken = await ScanLoginController.getServerAccessToken();
        const detailUrl = WechatPushService.buildDetailUrl(event.url);
        const title = event.title.length > 40 ? `${event.title.slice(0, 40)}...` : event.title;
        const res = await fetch(
            `https://api.weixin.qq.com/cgi-bin/message/template/send?access_token=${accessToken}`,
            {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    touser: openid,
                    template_id: process.env.WECHAT_TEMPLATE_ID,
                    url: detailUrl,
                    data: {
                        stock: { value: `${event.stock_name || event.symbol} (${event.symbol})` },
                        event_type: { value: `${event.info_type === 'announcement' ? '公告' : '新闻'}研判` },
                        level: { value: `${event.ai_impact}/${event.ai_horizon}` },
                        summary: { value: event.ai_summary || title },
                        // 用上海墙钟展示（勿用 `new Date(x).toISOString()`：那是 **UTC** 墙钟，
                        // 会比北京时间早 8 小时）。与同模块 MessagePushService:325 口径一致。
                        time: { value: WechatPushService.formatEventTime(shanghaiDateTimeStr(new Date(event.published_at).getTime())) },
                    },
                }),
            },
        );
        const data = await res.json() as WechatSendResponse;
        if (data.errcode && data.errcode !== 0) {
            throw new Error(`wechat template send failed: ${data.errmsg || data.errcode}`);
        }
        return data;
    }

    static async dispatchStockInfoJudgement(event: StockInfoPushEvent): Promise<PushResult> {
        // 自选股归属双通道：user_id 优先（统一账户主键），openid 兜底老微信数据（合并账户会把 openid 置 NULL）
        const result = await pool.query(
            `SELECT DISTINCT u.openid
             FROM users u
             INNER JOIN user_stocks us ON (u.id = us.user_id OR (us.user_id IS NULL AND u.openid = us.openid))
             WHERE us.symbol = $1 AND u.openid IS NOT NULL AND u.openid != ''`,
            [event.symbol],
        );

        const users = result.rows || [];
        const pushResult: PushResult = {
            matched_users: users.length,
            sent: 0,
            skipped: 0,
            failed: 0,
            logs: [],
        };

        const eventId = `stock_info:${event.id}`;
        for (const user of users) {
            const openid = String(user.openid || '');
            if (!openid) continue;

            if (await WechatPushService.hasPushed(eventId, openid)) {
                pushResult.skipped += 1;
                pushResult.logs.push({ openid, status: 'skipped', reason: 'duplicate_event' });
                continue;
            }

            if (!(await WechatPushService.isPushEnabled(openid))) {
                await WechatPushService.insertStockInfoPushLog(event, openid, 'skipped', 'stock_push_disabled', null);
                pushResult.skipped += 1;
                pushResult.logs.push({ openid, status: 'skipped', reason: 'stock_push_disabled' });
                continue;
            }

            try {
                const wxResponse = await WechatPushService.sendStockInfoTemplateMessage(event, openid);
                await WechatPushService.insertStockInfoPushLog(event, openid, 'sent', null, wxResponse);
                pushResult.sent += 1;
                pushResult.logs.push({ openid, status: 'sent', reason: null, wechat_response: wxResponse });
            } catch (err: unknown) {
                const errorMsg = err instanceof Error ? err.message : String(err);
                WechatPushService.log('sendStockInfo', 'template send failed', {
                    openid,
                    event_id: eventId,
                    error: errorMsg,
                });
                await WechatPushService.insertStockInfoPushLog(event, openid, 'failed', errorMsg, { error: errorMsg });
                pushResult.failed += 1;
                pushResult.logs.push({ openid, status: 'failed', reason: errorMsg });
            }
        }

        return pushResult;
    }

    // ==================== 龙头股推送 ====================

    private static async getAllWechatOpenids(): Promise<string[]> {
        // 推送给所有已注册的微信用户。
        // 排除近 7 天返回过 40003 invalid openid 的账号：这类 openid 不属于当前公众号，
        // 重试永远失败，只会制造日志噪音（2026-11-30：单条推送 37 人失败中 23 人是此因）。
        // 7 天窗口给用户重新授权/重新关注留出恢复机会，过期后自动重试一次。
        const result = await pool.query(
            `SELECT DISTINCT u.openid
             FROM users u
             WHERE u.openid IS NOT NULL
               AND u.openid <> ''
               AND NOT EXISTS (
                   SELECT 1 FROM wechat_push_logs l
                   WHERE l.openid = u.openid
                     AND l.status = 'failed'
                     AND l.error_msg ILIKE '%invalid openid%'
                     AND l.sent_at >= NOW() - INTERVAL '7 days'
               )`,
        );
        return result.rows.map((r: UserOpenidRow) => String(r.openid));
    }

    /** 获取订阅了指定推送类型的微信用户 */
    private static async getSubscribedWechatOpenids(settingType: string): Promise<string[]> {
        const result = await pool.query(
            `SELECT DISTINCT u.openid
             FROM users u
             INNER JOIN user_settings us ON u.openid = us.openid
             WHERE u.openid IS NOT NULL
               AND u.openid <> ''
               AND us.setting_type = $1
               AND COALESCE(us.enabled, 1) != 0`,
            [settingType],
        );
        return result.rows.map((r: UserOpenidRow) => String(r.openid));
    }

    private static formatChangePct(pct: number): string {
        if (pct > 0) return `+${pct.toFixed(2)}%`;
        return `${pct.toFixed(2)}%`;
    }

    static async dispatchLeaderStocks(stocks: LeaderStockPushItem[], force: boolean = false): Promise<PushResult> {
        // 只推送给订阅了龙头股推送的用户
        const openids = await WechatPushService.getSubscribedWechatOpenids('leader_push');
        const today = shanghaiDateStr();
        const eventId = `leader:${today}`;

        const pushResult: PushResult = {
            matched_users: openids.length,
            sent: 0,
            skipped: 0,
            failed: 0,
            logs: [],
        };

        for (const openid of openids) {
            if (!force && await WechatPushService.hasPushed(eventId, openid)) {
                pushResult.skipped += 1;
                pushResult.logs.push({ openid, status: 'skipped', reason: 'duplicate_event' });
                continue;
            }

            try {
                const wxResponse = await WechatPushService.sendLeaderTemplateMessage(stocks, openid);
                await WechatPushService.insertLeaderPushLog(eventId, openid, 'sent', null, wxResponse, stocks);
                pushResult.sent += 1;
                pushResult.logs.push({ openid, status: 'sent', reason: null, wechat_response: wxResponse });
            } catch (err: unknown) {
                const errorMsg = err instanceof Error ? err.message : String(err);
                WechatPushService.log('leader', 'template send failed', { openid, event_id: eventId, error: errorMsg });
                await WechatPushService.insertLeaderPushLog(eventId, openid, 'failed', errorMsg, null, stocks);
                pushResult.failed += 1;
                pushResult.logs.push({ openid, status: 'failed', reason: errorMsg });
            }
        }

        return pushResult;
    }

    private static async sendLeaderTemplateMessage(stocks: LeaderStockPushItem[], openid: string): Promise<WechatSendResponse> {
        const templateId = process.env.WECHAT_TEMPLATE_LEADER;
        if (!templateId) throw new Error('WECHAT_TEMPLATE_LEADER is not configured');

        const accessToken = await ScanLoginController.getServerAccessToken();
        const sectors = [...new Set(stocks.map(s => s.industry))].join(' / ');

        const data: Record<string, WechatTemplateValue> = {
            first: { value: '今日风口板块及龙头股推荐', color: '#173177' },
            sector: { value: sectors },
            remark: { value: '点击查看完整龙头股一览', color: '#009688' },
        };

        for (let i = 0; i < 3; i++) {
            const stock = stocks[i];
            const stockKey = `stock${i + 1}`;
            const reasonKey = `reason${i + 1}`;
            if (stock) {
                data[stockKey] = { value: `${stock.name}(${stock.code})  ${WechatPushService.formatChangePct(stock.change_pct)}` };
                data[reasonKey] = { value: stock.reason || '暂无' };
            } else {
                data[stockKey] = { value: '暂无' };
                data[reasonKey] = { value: '暂无' };
            }
        }

        const res = await fetch(
            `https://api.weixin.qq.com/cgi-bin/message/template/send?access_token=${accessToken}`,
            {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ touser: openid, template_id: templateId, url: 'https://gupiao.yaozhineng.com/', data }),
            },
        );
        const resData = await res.json() as WechatSendResponse;
        if (resData.errcode && resData.errcode !== 0) {
            throw new Error(`wechat template send failed: ${resData.errmsg || resData.errcode}`);
        }
        return resData;
    }

    private static async insertLeaderPushLog(
        eventId: string,
        openid: string,
        status: PushLogItem['status'],
        errorMsg: string | null,
        responseJson: unknown,
        stocks: LeaderStockPushItem[],
    ): Promise<void> {
        const firstStock = stocks[0] || {} as LeaderStockPushItem;
        await pool.query(
            `INSERT INTO wechat_push_logs (
                event_id, openid, symbol, stock_name, event_type, level, summary,
                template_id, status, error_msg, wechat_response_json, click_url, push_type
             )
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12, $13)
             ON CONFLICT(event_id, openid) DO NOTHING`,
            [
                eventId,
                openid,
                firstStock.code || '',
                firstStock.name || '',
                '龙头股日报',
                '',
                stocks.map(s => `${s.name}(${s.code})`).join('; '),
                process.env.WECHAT_TEMPLATE_LEADER || '',
                status,
                errorMsg,
                responseJson ? JSON.stringify(responseJson) : null,
                '',
                'leader',
            ],
        );
    }

    // ==================== 机构调研推荐热门股推送 ====================

    static async dispatchOutbreakStocks(stocks: OutbreakPushItem[], force: boolean = false): Promise<PushResult> {
        // 只推送给订阅了机构调研推荐热门股推送的用户
        const openids = await WechatPushService.getSubscribedWechatOpenids('outbreak_push');
        const today = shanghaiDateStr();

        const pushResult: PushResult = {
            matched_users: openids.length,
            sent: 0,
            skipped: 0,
            failed: 0,
            logs: [],
        };

        if (stocks.length === 0) return pushResult;

        // 合并为一条消息：每只股票一个 eventId，但只发一条合并消息
        const eventId = `outbreak:${today}:${stocks.map(s => s.code).join(',')}`;
        const stockSummary = stocks.map(s => `${s.name}(${s.code})`).join('、');
        const sectorSummary = stocks.map(s => s.sector).join('；');

        for (const openid of openids) {
            if (!force && await WechatPushService.hasPushed(eventId, openid)) {
                pushResult.skipped += 1;
                pushResult.logs.push({ openid, status: 'skipped', reason: 'duplicate_event' });
                continue;
            }

            try {
                const wxResponse = await WechatPushService.sendOutbreakTemplateMessage(stocks, openid);
                await WechatPushService.insertOutbreakPushLog(eventId, openid, 'sent', null, wxResponse, stocks[0], stockSummary, sectorSummary);
                pushResult.sent += 1;
                pushResult.logs.push({ openid, status: 'sent', reason: null, wechat_response: wxResponse });
            } catch (err: unknown) {
                const errorMsg = err instanceof Error ? err.message : String(err);
                WechatPushService.log('outbreak', 'template send failed', { openid, event_id: eventId, error: errorMsg });
                await WechatPushService.insertOutbreakPushLog(eventId, openid, 'failed', errorMsg, null, stocks[0], stockSummary, sectorSummary);
                pushResult.failed += 1;
                pushResult.logs.push({ openid, status: 'failed', reason: errorMsg });
            }
        }

        return pushResult;
    }

    private static async sendOutbreakTemplateMessage(stocks: OutbreakPushItem[], openid: string): Promise<WechatSendResponse> {
        const templateId = process.env.WECHAT_TEMPLATE_OUTBREAK;
        if (!templateId) throw new Error('WECHAT_TEMPLATE_OUTBREAK is not configured');

        const accessToken = await ScanLoginController.getServerAccessToken();

        // 合并所有股票信息为一条消息
        const stockLines = stocks.map((s, i) =>
            `${i + 1}. ${s.name}(${s.code}) [${s.resonance_level} ${s.resonance_score}分] ${s.sector}`
        ).join('\n');
        const triggerLines = stocks.map((s, i) =>
            `${i + 1}. ${s.trigger_reason}`
        ).join('\n');

        const res = await fetch(
            `https://api.weixin.qq.com/cgi-bin/message/template/send?access_token=${accessToken}`,
            {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    touser: openid,
                    template_id: templateId,
                    data: {
                        first: { value: `机构调研推荐热门股检测到${stocks.length}只共振信号`, color: '#FF5722' },
                        stocks: { value: stockLines },
                        trigger: { value: triggerLines },
                        remark: { value: '三步验证通过，点击查看详情', color: '#009688' },
                    },
                }),
            },
        );
        const resData = await res.json() as WechatSendResponse;
        if (resData.errcode && resData.errcode !== 0) {
            throw new Error(`wechat template send failed: ${resData.errmsg || resData.errcode}`);
        }
        return resData;
    }

    private static async insertOutbreakPushLog(
        eventId: string,
        openid: string,
        status: PushLogItem['status'],
        errorMsg: string | null,
        responseJson: unknown,
        stock: OutbreakPushItem,
        stockSummary?: string,
        sectorSummary?: string,
    ): Promise<void> {
        await pool.query(
            `INSERT INTO wechat_push_logs (
                event_id, openid, symbol, stock_name, event_type, level, summary,
                template_id, status, error_msg, wechat_response_json, click_url, push_type
             )
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12, $13)
             ON CONFLICT(event_id, openid) DO NOTHING`,
            [
                eventId,
                openid,
                stock.code,
                stockSummary || stock.name,
                '机构调研推荐热门股',
                stock.resonance_level,
                stock.trigger_reason,
                process.env.WECHAT_TEMPLATE_OUTBREAK || '',
                status,
                errorMsg,
                responseJson ? JSON.stringify(responseJson) : null,
                '',
                'outbreak',
            ],
        );
    }

    // ==================== 市场事件推送 ====================

    /** 市场事件推送载荷 */
    static marketEventPayload?: {
        market: string;
        direction: string;
        indices: string;
        change_pct: number;
        cause: string;
        evidence_url: string;
        evidence_summary: string;
        title: string;
        event_time: string;
    };

    static async dispatchMarketEventPush(payload: typeof WechatPushService.marketEventPayload): Promise<PushResult> {
        // 推送给所有已注册的微信用户（市场事件属重大行情，全量推送）
        const openids = await WechatPushService.getAllWechatOpenids();
        const today = shanghaiDateStr();
        const eventId = `market_event:${today}:${payload?.title?.slice(0, 30) || 'unknown'}`;

        const pushResult: PushResult = {
            matched_users: openids.length,
            sent: 0,
            skipped: 0,
            failed: 0,
            logs: [],
            errcode_counts: {},
        };

        if (!payload || !payload.title) return pushResult;

        for (const openid of openids) {
            if (await WechatPushService.hasPushed(eventId, openid)) {
                pushResult.skipped += 1;
                pushResult.logs.push({ openid, status: 'skipped', reason: 'duplicate_event' });
                continue;
            }

            try {
                const wxResponse = await WechatPushService.sendMarketEventTemplateMessage(payload, openid);
                await WechatPushService.insertMarketEventPushLog(eventId, openid, 'sent', null, wxResponse, payload);
                pushResult.sent += 1;
                pushResult.logs.push({ openid, status: 'sent', reason: null, wechat_response: wxResponse });
            } catch (err: unknown) {
                const errorMsg = err instanceof Error ? err.message : String(err);
                // 不逐 openid 打日志：单条推送 37 人失败会刷 37 行（2026-11-30 日志 148 行）。
                // 明细仍逐条落库（wechat_push_logs），循环结束后只打一条按 errcode 汇总的日志。
                const kind = classifyWechatFailure(errorMsg);
                pushResult.errcode_counts![kind] = (pushResult.errcode_counts![kind] || 0) + 1;
                await WechatPushService.insertMarketEventPushLog(eventId, openid, 'failed', errorMsg, null, payload);
                pushResult.failed += 1;
                pushResult.logs.push({ openid, status: 'failed', reason: errorMsg });
            }
        }

        WechatPushService.log('market_event', 'dispatch done', {
            event_id: eventId,
            matched: pushResult.matched_users,
            sent: pushResult.sent,
            skipped: pushResult.skipped,
            failed: pushResult.failed,
            reasons: pushResult.errcode_counts,
        });

        return pushResult;
    }

    private static async sendMarketEventTemplateMessage(
        payload: NonNullable<typeof WechatPushService.marketEventPayload>,
        openid: string,
    ): Promise<WechatSendResponse> {
        const templateId = process.env.WECHAT_TEMPLATE_MARKET_EVENT || process.env.WECHAT_TEMPLATE_ID;
        if (!templateId) throw new Error('WECHAT_TEMPLATE_MARKET_EVENT or WECHAT_TEMPLATE_ID is not configured');

        const accessToken = await ScanLoginController.getServerAccessToken();
        const directionLabel = payload.direction === 'up' ? '大涨' : payload.direction === 'down' ? '重挫' : '异动';
        const changeStr = payload.change_pct
            ? (payload.change_pct > 0 ? `+${payload.change_pct.toFixed(2)}%` : `${payload.change_pct.toFixed(2)}%`)
            : '';

        // 组装推送正文："原因：...；结果：..."
        const pushContent = `原因：${payload.cause}；结果：${payload.indices}${changeStr ? ` ${changeStr}` : ''}`;

        const res = await fetch(
            `https://api.weixin.qq.com/cgi-bin/message/template/send?access_token=${accessToken}`,
            {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    touser: openid,
                    template_id: templateId,
                    url: payload.evidence_url || '',
                    data: {
                        stock: { value: `${payload.market} ${payload.indices}` },
                        event_type: { value: `市场${directionLabel}` },
                        level: { value: `${changeStr} - 重磅事件` },
                        summary: { value: pushContent },
                        time: { value: WechatPushService.formatEventTime(payload.event_time) },
                    },
                }),
            },
        );
        const data = await res.json() as WechatSendResponse;
        if (data.errcode && data.errcode !== 0) {
            throw new Error(`wechat template send failed: ${data.errmsg || data.errcode}`);
        }
        return data;
    }

    private static async insertMarketEventPushLog(
        eventId: string,
        openid: string,
        status: PushLogItem['status'],
        errorMsg: string | null,
        responseJson: unknown,
        payload: NonNullable<typeof WechatPushService.marketEventPayload>,
    ): Promise<void> {
        // ON CONFLICT DO UPDATE 允许失败记录在重试成功后升级为 sent
        await pool.query(
            `INSERT INTO wechat_push_logs (
                event_id, openid, symbol, stock_name, event_type, level, summary,
                template_id, status, error_msg, wechat_response_json, click_url, push_type
             )
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12, $13)
             ON CONFLICT(event_id, openid)
             DO UPDATE SET
                status = EXCLUDED.status,
                error_msg = EXCLUDED.error_msg,
                wechat_response_json = EXCLUDED.wechat_response_json,
                sent_at = CASE WHEN EXCLUDED.status = 'sent' THEN NOW() ELSE wechat_push_logs.sent_at END`,
            [
                eventId,
                openid,
                '',
                payload.indices || payload.market,
                `市场${payload.direction === 'up' ? '大涨' : payload.direction === 'down' ? '重挫' : '异动'}`,
                '重磅',
                payload.title,
                process.env.WECHAT_TEMPLATE_MARKET_EVENT || process.env.WECHAT_TEMPLATE_ID || '',
                status,
                errorMsg,
                responseJson ? JSON.stringify(responseJson) : null,
                payload.evidence_url || '',
                'market_event',
            ],
        );
    }

    // ==================== 自选股洞察推送 ====================

    /** 自选股洞察推送：复用 WECHAT_TEMPLATE_ID 模板发送自定义文案（eventId 仅用于日志定位） */
    static async dispatchInsightPush(openid: string, content: string, eventId: string): Promise<boolean> {
        try {
            const wxResponse = await WechatPushService.sendInsightTemplateMessage(openid, content);
            WechatPushService.log('insight', 'sent', { openid, event_id: eventId, msgid: wxResponse.msgid });
            return true;
        } catch (err: unknown) {
            const errorMsg = err instanceof Error ? err.message : String(err);
            WechatPushService.log('insight', 'template send failed', { openid, event_id: eventId, error: errorMsg });
            return false;
        }
    }

    private static async sendInsightTemplateMessage(openid: string, content: string): Promise<WechatSendResponse> {
        const templateId = process.env.WECHAT_TEMPLATE_ID;
        if (!templateId) throw new Error('WECHAT_TEMPLATE_ID is not configured');

        const accessToken = await ScanLoginController.getServerAccessToken();
        // 复用 stock 模板的既有字段结构（stock/event_type/level/summary/time），仅替换文案
        const res = await fetch(
            `https://api.weixin.qq.com/cgi-bin/message/template/send?access_token=${accessToken}`,
            {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    touser: openid,
                    template_id: templateId,
                    data: {
                        stock: { value: '自选股洞察' },
                        event_type: { value: 'AI 归因' },
                        level: { value: '首次生成' },
                        summary: { value: content },
                        // 同上：取当前时刻的**上海墙钟**，不用 toISOString()（UTC，早 8 小时）。
                        time: { value: WechatPushService.formatEventTime(shanghaiDateTimeStr()) },
                    },
                }),
            },
        );
        const data = await res.json() as WechatSendResponse;
        if (data.errcode && data.errcode !== 0) {
            throw new Error(`wechat template send failed: ${data.errmsg || data.errcode}`);
        }
        return data;
    }
}
