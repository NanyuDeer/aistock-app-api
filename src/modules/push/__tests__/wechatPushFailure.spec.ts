import { mock } from 'node:test';
import assert from 'node:assert/strict';
import { describe, it, afterEach } from 'node:test';
import pool from '../../../core/db';
import { ScanLoginController } from '../../auth/scanLoginController';
import {
    WechatPushService,
    classifyWechatFailure,
} from '../WechatPushService';

/**
 * 微信推送失败治理（2026-11-30）。
 *
 * 生产事实：单日 2 条 market_event，每条 11 人成功 / 37 人失败，
 * 失败全部是 40003 invalid openid（23 人）与 43004 require subscribe（14 人）；
 * 但日志按 openid 逐条打（148 行）+ DB 逐条写，造成「555 条失败」的观感。
 */
describe('classifyWechatFailure', () => {
    it('识别 40003 invalid openid 为永久失败', () => {
        assert.equal(
            classifyWechatFailure('wechat template send failed: invalid openid rid: 6b0cca9e-70'),
            'invalid_openid',
        );
    });

    it('识别 43004 require subscribe 为未关注', () => {
        assert.equal(
            classifyWechatFailure('wechat template send failed: require subscribe rid: 6b0cca95'),
            'require_subscribe',
        );
    });

    it('其他错误归类为 other', () => {
        assert.equal(classifyWechatFailure('wechat template send failed: system error'), 'other');
    });
});

describe('dispatchMarketEventPush 失败去噪 + 脏 openid 过滤', () => {
    afterEach(() => {
        mock.restoreAll();
        delete process.env.WECHAT_TEMPLATE_ID;
        delete process.env.WECHAT_TEMPLATE_MARKET_EVENT;
    });

    it('推送对象查询排除近 7 天返回 invalid openid 的账号', async () => {
        const sqls: string[] = [];
        mock.method(pool, 'query', (async (text: string) => {
            sqls.push(text);
            return { rows: [] };
        }) as never);

        await WechatPushService.dispatchMarketEventPush({
            market: 'A股', direction: 'up', indices: '上证指数', change_pct: 2.31,
            cause: '纳指大涨', evidence_url: '', evidence_summary: '', title: '测试',
            event_time: '2026-11-30 09:00:00',
        });

        const openidQuery = sqls.find((sql) => sql.includes('FROM users u'));
        assert.ok(openidQuery, '应查询推送对象');
        assert.ok(openidQuery!.includes('invalid openid'), 'SQL 应排除近期无效 openid');
        assert.ok(openidQuery!.includes('7 days'), '排除窗口应为 7 天（过期后重试一次）');
    });

    it('失败按 errcode 汇总为一条日志，不逐 openid 打日志', async () => {
        process.env.WECHAT_TEMPLATE_ID = 'tpl-test';
        mock.method(pool, 'query', (async (text: string) => {
            if (text.includes('FROM users u')) {
                return { rows: [{ openid: 'u_ok' }, { openid: 'u_bad' }] };
            }
            return { rowCount: 0, rows: [] };
        }) as never);
        mock.method(ScanLoginController, 'getServerAccessToken', (async () => 'tok') as never);
        mock.method(global, 'fetch', (async (_url: string | URL | Request, init?: RequestInit) => {
            const body = JSON.parse(String(init?.body ?? '{}')) as { touser?: string };
            const data = body.touser === 'u_bad'
                ? { errcode: 40003, errmsg: 'invalid openid rid: abc' }
                : { errcode: 0, msgid: 1 };
            return { json: async () => data } as unknown as Response;
        }) as never);
        const logSpy = mock.method(console, 'log', () => undefined);

        const result = await WechatPushService.dispatchMarketEventPush({
            market: 'A股', direction: 'up', indices: '上证指数', change_pct: 2.31,
            cause: '纳指大涨', evidence_url: '', evidence_summary: '', title: '测试',
            event_time: '2026-11-30 09:00:00',
        });

        const lines = logSpy.mock.calls.map((call) => String(call.arguments[0] ?? ''));
        assert.equal(lines.filter((line) => line.includes('template send failed')).length, 0,
            '不应再逐 openid 打失败日志');
        assert.equal(lines.filter((line) => line.includes('market_event') && line.includes('dispatch done')).length, 1,
            '应输出一条汇总日志');
        assert.equal(result.sent, 1);
        assert.equal(result.failed, 1);
        assert.equal(result.errcode_counts?.invalid_openid, 1);
    });
});
