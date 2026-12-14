import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

const ROOT = path.resolve(__dirname, '..');

describe('M4 自动留档脚本边界', () => {
    it('build-market-insight.ts 在 upsert 后接入同 client 自动留档', () => {
        const src = fs.readFileSync(
            path.join(ROOT, 'scripts', 'build-market-insight.ts'),
            'utf8',
        );
        assert.match(src, /writeMarketInsightAndArchive/);
        assert.match(src, /pool\.connect\(\)/);
        assert.match(src, /client\.release\(\)/);
        // 原 pool.query upsert 必须移除，避免出现两条写入路径
        assert.doesNotMatch(src, /await pool\.query\(\s*`INSERT INTO market_insight_daily/);
    });

    it('backfill-market-insight.ts 不生成正式 M4 样本（不调用留档模块/不读归档根）', () => {
        const src = fs.readFileSync(
            path.join(ROOT, 'scripts', 'backfill-market-insight.ts'),
            'utf8',
        );
        assert.match(src, /不生成正式 M4 样本/);
        assert.doesNotMatch(src, /from\s+['"][^'"]*m4Archive['"]/);
        assert.doesNotMatch(src, /(?:writeMarketInsightAndArchive|archiveMarketInsightAfterUpsert)\s*\(/);
        assert.doesNotMatch(src, /process\.env\s*(?:\.\s*AISTOCK_M4_ARCHIVE_ROOT|\[\s*['"]AISTOCK_M4_ARCHIVE_ROOT)/);
    });
});
