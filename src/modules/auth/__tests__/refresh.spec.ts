/**
 * POST /api/auth/refresh 测试（滑动续期，2026-12-24）
 *
 * 校验：缺 token / 无效 / 过期 / 已撤销 → 401；有效 token → 200 + 新 token
 * （保留 id/openid 身份、新 jti、有效期 = JWT_TTL_SECONDS）。
 * Mock strategy 同 logout.spec.ts：临时替换 CacheService.get 控制黑名单命中。
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'http';
import type { AddressInfo } from 'net';
import express, { type Express } from 'express';
import { CacheService, TOKEN_BLACKLIST_PREFIX } from '../../../shared/utils/CacheService';
import redis from '../../../core/redis';
import { signJwt, verifyJwt, JWT_TTL_SECONDS } from '../../../shared/utils/jwt';
import { AuthController } from '../controller';

const origGet = CacheService.get.bind(CacheService) as unknown;

function buildApp(): Express {
    const app = express();
    app.use(express.json());
    app.post('/api/auth/refresh', (req, res, next) => AuthController.refresh(req, res, next));
    return app;
}

function call(app: Express, headers: http.OutgoingHttpHeaders = {}): Promise<{ status: number; json: any }> {
    return new Promise((resolve, reject) => {
        const server = app.listen(0, '127.0.0.1', () => {
            const addr = server.address() as AddressInfo;
            const req = http.request(
                { method: 'POST', hostname: '127.0.0.1', port: addr.port, path: '/api/auth/refresh', headers },
                (res) => {
                    const chunks: Buffer[] = [];
                    res.on('data', (c: Buffer) => chunks.push(c));
                    res.on('end', () => {
                        server.close();
                        const text = Buffer.concat(chunks).toString('utf8');
                        let json: any = null;
                        try { json = JSON.parse(text); } catch { /* 非 JSON */ }
                        resolve({ status: res.statusCode ?? 0, json });
                    });
                }
            );
            req.on('error', reject);
            req.end();
        });
    });
}

before(() => {
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
    (CacheService as unknown as { get: unknown }).get = async () => null;
});

after(() => {
    (CacheService as unknown as { get: unknown }).get = origGet;
    // 关闭真实 Redis 连接，避免事件循环被保活导致测试进程挂起（仓库惯例）
    redis.disconnect();
});

describe('POST /api/auth/refresh（滑动续期）', () => {
    it('无 token → 401', async () => {
        const r = await call(buildApp());
        assert.strictEqual(r.status, 401);
    });

    it('无效 token → 401', async () => {
        const r = await call(buildApp(), { authorization: 'Bearer garbage.token.value' });
        assert.strictEqual(r.status, 401);
    });

    it('过期 token → 401', async () => {
        const now = Math.floor(Date.now() / 1000);
        const expired = signJwt({ id: 'u-1', openid: 'o_1', nickname: 't', iat: now - 7200, exp: now - 3600 }, process.env.JWT_SECRET!);
        const r = await call(buildApp(), { authorization: `Bearer ${expired}` });
        assert.strictEqual(r.status, 401);
    });

    it('已撤销（黑名单命中）token → 401', async () => {
        const now = Math.floor(Date.now() / 1000);
        const token = signJwt({ id: 'u-1', openid: 'o_1', nickname: 't', iat: now, exp: now + 3600 }, process.env.JWT_SECRET!);
        (CacheService as unknown as { get: unknown }).get = async (key: string): Promise<unknown> => {
            return key.startsWith(TOKEN_BLACKLIST_PREFIX) ? { openid: 'o_1', revokedAt: Date.now() } : null;
        };
        const r = await call(buildApp(), { authorization: `Bearer ${token}` });
        assert.strictEqual(r.status, 401);
    });

    it('有效 token → 200 并签发新 token（保留身份 / 新 jti / 30 天有效期）', async () => {
        (CacheService as unknown as { get: unknown }).get = async () => null;
        const now = Math.floor(Date.now() / 1000);
        const oldToken = signJwt(
            { id: 'u-1', openid: 'o_1', nickname: '张三', iat: now - 100, exp: now + 100 },
            process.env.JWT_SECRET!,
        );
        const oldPayload = verifyJwt(oldToken, process.env.JWT_SECRET!);
        const r = await call(buildApp(), { authorization: `Bearer ${oldToken}` });
        assert.strictEqual(r.status, 200);
        const newToken = r.json?.data?.token as string;
        assert.ok(newToken);
        assert.notStrictEqual(newToken, oldToken);
        const next = verifyJwt(newToken, process.env.JWT_SECRET!);
        assert.ok(next);
        assert.strictEqual(next.id, 'u-1');
        assert.strictEqual(next.openid, 'o_1');
        assert.strictEqual(next.nickname, '张三');
        assert.notStrictEqual(next.jti, oldPayload!.jti);
        assert.strictEqual(JWT_TTL_SECONDS, 30 * 24 * 3600);
        assert.strictEqual(next.exp - next.iat, JWT_TTL_SECONDS);
        assert.ok(next.exp > now + 29 * 24 * 3600);
        assert.ok(typeof r.json?.data?.expiresAt === 'string');
    });
});
