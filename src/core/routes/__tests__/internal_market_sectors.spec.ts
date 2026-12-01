/**
 * GET /internal/market/sectors — 盘内板块快照（午间报机会/风险候选源）
 *
 * 用例：
 * 1. 正常四源 → 200，indexes[].code 归一化为 6 位（去 .SH/.SZ），close 原样透传
 * 2. indexes[] 上游缺 close 时输出 null（不得缺键、不得用 pct_chg 反推）
 * 3. breadth.advance_ratio 由 advance_count/total_count 现算
 * 4. gainers[].pct_change 由 Tencent zdf 映射（toSectorFact）
 * 5. main_force 契约：fflow 为空 → net_yuan=null / history_yuan=[] / unavailable；
 *    有序列时 net_yuan_date 透出末日、history_yuan 取前 20 日（不含当日）；
 *    末日非今天（序列滞后）→ 仍为 unavailable(reason=stale_fflow:<date>)，不拿过期序列冒充当日；
 *    breadth.limit_down_count 上游缺失为 null 不伪造 0
 *
 * Mock 策略：路由在请求时 dynamic-import TencentSnapshotService，测试直接
 * 重赋值其 static 方法（class 静态属性可写），命中同一模块实例。
 * EmSnapshotService 是静态 import（fflow 取数），同样重赋值其 static 方法，
 * 保证全部用例不触网。
 */
import { describe, it, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'http';
import type { AddressInfo } from 'net';
import express, { type Express } from 'express';
import redis from '../../redis';
import internalRouter from '../internal';
import { TencentSnapshotService } from '../../../modules/quote/TencentSnapshotService';
import { EmSnapshotService } from '../../../modules/quote/EmSnapshotService';
import { shanghaiDateStr } from '../../../shared/utils/shanghaiTime';
import type { CloseIndexFact } from '../../../modules/quote/MarketSnapshotService';

const INTERNAL_TOKEN =
    process.env.INTERNAL_API_TOKEN || process.env.INTERNAL_TOKEN || 'change-me-in-production';

// ── app 装配（同 market_close_snapshot.spec.ts） ──
function buildApp(): Express {
    const app = express();
    app.use(express.json());
    app.use('/internal', internalRouter);
    return app;
}

interface CallResult {
    status: number;
    text: string;
    json: unknown;
}

function call(app: Express, path: string): Promise<CallResult> {
    return new Promise((resolve, reject) => {
        const server = app.listen(0, '127.0.0.1', () => {
            const addr = server.address() as AddressInfo;
            const req = http.request(
                {
                    method: 'GET',
                    hostname: '127.0.0.1',
                    port: addr.port,
                    path,
                    headers: { 'X-Internal-Token': INTERNAL_TOKEN },
                },
                (res) => {
                    const chunks: Buffer[] = [];
                    res.on('data', (c: Buffer) => chunks.push(c));
                    res.on('end', () => {
                        server.close();
                        const text = Buffer.concat(chunks).toString('utf8');
                        let json: unknown = null;
                        try {
                            json = JSON.parse(text);
                        } catch {
                            /* not JSON */
                        }
                        resolve({ status: res.statusCode ?? 0, text, json });
                    });
                    res.on('error', (err) => {
                        server.close();
                        reject(err);
                    });
                },
            );
            req.on('error', (err) => {
                server.close();
                reject(err);
            });
            req.end();
        });
        server.on('error', reject);
    });
}

const ORIG = {
    fetchIndexes: TencentSnapshotService.fetchIndexes,
    fetchMarketBreadth: TencentSnapshotService.fetchMarketBreadth,
    fetchTencentBoardRank: TencentSnapshotService.fetchTencentBoardRank,
    getMainForceFflow: EmSnapshotService.getMainForceFflow,
};

// 默认 stub：fflow 空序列（= 东财不可用），所有用例都不触网。
before(() => {
    EmSnapshotService.getMainForceFflow = async () => [];
});

afterEach(() => {
    TencentSnapshotService.fetchIndexes = ORIG.fetchIndexes;
    TencentSnapshotService.fetchMarketBreadth = ORIG.fetchMarketBreadth;
    TencentSnapshotService.fetchTencentBoardRank = ORIG.fetchTencentBoardRank;
    EmSnapshotService.getMainForceFflow = async () => [];
});

after(() => {
    EmSnapshotService.getMainForceFflow = ORIG.getMainForceFflow;
    // 防进程挂起：redis.disconnect()（CacheService 在模块加载时创建未 unref 的 setInterval）
    redis.disconnect();
});

describe('GET /internal/market/sectors', () => {
    it('returns code 200 with normalized indexes and computed advance_ratio', async () => {
        TencentSnapshotService.fetchIndexes = async () =>
            ([{ ts_code: '000001.SH', name: '上证指数', trade_date: '', close: 3400, pct_chg: 0.35, amount: 1e8, source: 'tushare:index_daily' }] satisfies CloseIndexFact[]);
        TencentSnapshotService.fetchMarketBreadth = async () =>
            ({ breadth: { total_count: 5000, advance_count: 3100, avg_change_pct: 0.4 } as never, availability: { state: 'available' } });
        TencentSnapshotService.fetchTencentBoardRank = async (_boardType, direct) =>
            ([{ code: 'BK001', name: '半导体', zdf: '3.2', zljlr: '12.3', lzg: { name: '中芯' } }]);

        const app = buildApp();
        const res = await call(app, '/internal/market/sectors');

        assert.strictEqual(res.status, 200);
        const body = res.json as { code: number; data: { indexes: { code: string; close: number | null }[]; breadth: { advance_ratio: number }; gainers: { pct_change: number }[]; availability: { state: string } } };
        assert.strictEqual(body.code, 200);
        assert.strictEqual(body.data.indexes[0].code, '000001'); // ts_code 归一化去 .SH
        assert.strictEqual(body.data.indexes[0].close, 3400); // CloseIndexFact.close 原样透传（盘中点位）
        assert.ok(Math.abs(body.data.breadth.advance_ratio - 0.62) < 1e-9); // 3100/5000 现算
        assert.strictEqual(body.data.gainers[0].pct_change, 3.2); // zdf → pct_change
        assert.strictEqual(body.data.availability.state, 'available');
    });

    it('skips full-market breadth when include_breadth=false', async () => {
        // 宽度要逐股批量拉全市场（实测 ~31.7s）；V4 午报只消费 indexes/gainers/losers。
        let breadthCalls = 0;
        TencentSnapshotService.fetchIndexes = async () =>
            ([{ ts_code: '000001.SH', name: '上证指数', trade_date: '', close: 3400, pct_chg: 0.35, amount: 1e8, source: 'tushare:index_daily' }] satisfies CloseIndexFact[]);
        TencentSnapshotService.fetchMarketBreadth = async () => {
            breadthCalls += 1;
            throw new Error('fetchMarketBreadth must not be called when include_breadth=false');
        };
        TencentSnapshotService.fetchTencentBoardRank = async (_boardType, direct) =>
            ([{ code: 'BK001', name: '半导体', zdf: '3.2', zljlr: '12.3', lzg: { name: '中芯' } }]);

        const app = buildApp();
        const res = await call(app, '/internal/market/sectors?include_breadth=false');

        assert.strictEqual(res.status, 200);
        const body = res.json as { code: number; data: { breadth: unknown; availability: { state: string } } };
        assert.strictEqual(body.code, 200);
        assert.strictEqual(breadthCalls, 0);
        assert.strictEqual(body.data.breadth, null); // 未请求 ≠ 0 家上涨
        assert.strictEqual(body.data.availability.state, 'available'); // 只统计实际请求的 3 个源
    });

    it('emits close: null when the upstream index fact has no close', async () => {
        // 上游缺字段时不得用 pct_chg 反推，也不得缺键
        TencentSnapshotService.fetchIndexes = async () =>
            ([{ ts_code: '000001.SH', name: '上证指数', trade_date: '', pct_chg: 0.35, amount: 1e8, source: 'tushare:index_daily' } as unknown as CloseIndexFact]);
        TencentSnapshotService.fetchMarketBreadth = async () =>
            ({ breadth: { total_count: 5000, advance_count: 3100, avg_change_pct: 0.4 } as never, availability: { state: 'available' } });
        TencentSnapshotService.fetchTencentBoardRank = async (_boardType, direct) =>
            ([{ code: 'BK001', name: '半导体', zdf: '3.2', zljlr: '12.3', lzg: { name: '中芯' } }]);

        const app = buildApp();
        const res = await call(app, '/internal/market/sectors');

        assert.strictEqual(res.status, 200);
        const body = res.json as { code: number; data: { indexes: Record<string, unknown>[] } };
        assert.strictEqual(body.data.indexes[0].close, null);
        assert.ok(Object.prototype.hasOwnProperty.call(body.data.indexes[0], 'close')); // 键必须存在
        assert.strictEqual(body.data.indexes[0].code, '000001');
    });

    it('returns partial availability when some sources reject', async () => {
        TencentSnapshotService.fetchIndexes = async () => {
            throw new Error('index fetch failed');
        };
        TencentSnapshotService.fetchMarketBreadth = async () =>
            ({ breadth: { total_count: 5000, advance_count: 3100, avg_change_pct: 0.4 } as never, availability: { state: 'available' } });
        TencentSnapshotService.fetchTencentBoardRank = async () =>
            ([{ code: 'BK001', name: '半导体', zdf: '3.2', zljlr: '12.3', lzg: { name: '中芯' } }]);

        const app = buildApp();
        const res = await call(app, '/internal/market/sectors');

        assert.strictEqual(res.status, 200);
        const body = res.json as { code: number; data: { availability: { state: string } } };
        assert.strictEqual(body.code, 200);
        assert.strictEqual(body.data.availability.state, 'partial');
    });

    it('exposes main_force series contract and never fabricates limit_down_count', async () => {
        // 节奏大师消费：main_force = 当日主力净额 + 前 20 个交易日序列（算 20 日 z 值）；
        // breadth.limit_down_count = 跌停家数（算「市场体温」恐慌项），上游缺失必须 null 而非 0。
        TencentSnapshotService.fetchIndexes = async () =>
            ([{ ts_code: '000001.SH', name: '上证指数', trade_date: '', close: 3400, pct_chg: 0.35, amount: 1e8, source: 'tushare:index_daily' }] satisfies CloseIndexFact[]);
        TencentSnapshotService.fetchMarketBreadth = async () =>
            ({ breadth: { total_count: 5000, advance_count: 3100, avg_change_pct: 0.4 } as never, availability: { state: 'available' } }); // 上游未给 limit_down_count
        TencentSnapshotService.fetchTencentBoardRank = async (_boardType, direct) =>
            ([{ code: 'BK001', name: '半导体', zdf: '3.2', zljlr: '12.3', lzg: { name: '中芯' } }]);

        interface MainForceBody {
            data: {
                main_force: {
                    net_yuan: number | null;
                    net_yuan_date: string | null;
                    history_yuan: number[];
                    source: string;
                    availability: { state: string; reason?: string };
                };
                breadth: { limit_down_count: number | null };
            };
        }

        // ① fflow 取不到 → 显式 unavailable，net_yuan=null、history_yuan=[]（不是 0）
        EmSnapshotService.getMainForceFflow = async () => [];
        const res = await call(buildApp(), '/internal/market/sectors');
        assert.strictEqual(res.status, 200);
        const body = res.json as MainForceBody;
        assert.strictEqual(body.data.main_force.net_yuan, null);
        assert.strictEqual(body.data.main_force.net_yuan_date, null);
        assert.deepEqual(body.data.main_force.history_yuan, []);
        assert.strictEqual(body.data.main_force.source, 'em_fflow_hs');
        assert.strictEqual(body.data.main_force.availability.state, 'unavailable');
        // 上游 breadth 无 limit_down_count：必须 null，不得伪造 0
        assert.strictEqual(body.data.breadth.limit_down_count, null);

        // ② fflow 末日=今天 → 当日值取最后一天，history 为其前 20 个交易日（不含当日）
        const today = shanghaiDateStr();
        const rows = [
            ...Array.from({ length: 24 }, (_, i) => ({ date: `2026-11-${String(i + 1).padStart(2, '0')}`, netYuan: (i - 12) * 1e8 })),
            { date: today, netYuan: 7e8 },
        ];
        EmSnapshotService.getMainForceFflow = async () => rows;
        const res2 = await call(buildApp(), '/internal/market/sectors');
        assert.strictEqual(res2.status, 200);
        const body2 = res2.json as MainForceBody;
        assert.strictEqual(body2.data.main_force.net_yuan, 7e8);
        assert.strictEqual(body2.data.main_force.net_yuan_date, today);
        assert.deepEqual(body2.data.main_force.history_yuan, rows.slice(-21, -1).map((r) => r.netYuan));
        assert.strictEqual(body2.data.main_force.history_yuan.length, 20);
        assert.strictEqual(body2.data.main_force.availability.state, 'available');

        // ③ fflow 末日=昨天（当日行缺 f52 或两市交集吞掉今日）→ 必须降级，不得拿过期序列冒充当日
        const staleRows = Array.from({ length: 25 }, (_, i) => ({ date: `2020-01-${String(i + 1).padStart(2, '0')}`, netYuan: -(i + 1) * 1e8 }));
        EmSnapshotService.getMainForceFflow = async () => staleRows;
        const res3 = await call(buildApp(), '/internal/market/sectors');
        assert.strictEqual(res3.status, 200);
        const body3 = res3.json as MainForceBody;
        assert.strictEqual(body3.data.main_force.net_yuan, null);
        assert.deepEqual(body3.data.main_force.history_yuan, []);
        assert.strictEqual(body3.data.main_force.net_yuan_date, '2020-01-25'); // 保留原值供审计
        assert.strictEqual(body3.data.main_force.availability.state, 'unavailable');
        assert.ok(body3.data.main_force.availability.reason?.startsWith('stale_fflow:'));
    });
});
