import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import type { PoolClient } from 'pg';

import { buildRowVersionId, formatShanghaiTime } from '../rowVersion';
import {
    archiveMarketInsightAfterUpsert,
    buildM4CaseAndSlot,
    M4_ARCHIVE_SCHEMA,
    writeMarketInsightAndArchive,
    type M4ArchiveLogger,
} from '../m4Archive';

function sha256File(p: string): string {
    return createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

function tempRoot(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'm4-archive-'));
}

interface ArchiveFixtureOptions {
    tradeDate?: string;
    stateComputedRaw?: string;
    payloadComputedRaw?: string;
    upsertComputedRaw?: string;
    readAt?: string;
    payloadRowVersionId?: string | null;
}

function makeArchiveObjects(opts: ArchiveFixtureOptions = {}): {
    stateRow: Record<string, unknown>;
    insightRow: Record<string, unknown>;
    readPayload: Record<string, unknown>;
    stateComputedRaw: string;
    payloadComputedRaw: string;
    upsertComputedRaw: string;
    readAt: string;
    expectedStateVersion: string;
} {
    const tradeDate = opts.tradeDate ?? '2026-12-14';
    const stateComputedRaw = opts.stateComputedRaw ?? '2026-12-14 10:24:46.60099+00';
    const payloadComputedRaw = opts.payloadComputedRaw ?? '2026-12-14 10:25:19.235463+00';
    const upsertComputedRaw = opts.upsertComputedRaw ?? payloadComputedRaw;
    const readAt = opts.readAt ?? '2026-12-14T18:30:12.123456+08:00';
    const expectedStateVersion =
        buildRowVersionId({
            tradeDate,
            specVersion: 'v1',
            computedAt: stateComputedRaw,
        }) ?? '';
    const declared =
        opts.payloadRowVersionId === undefined
            ? expectedStateVersion
            : (opts.payloadRowVersionId ?? '');
    const stateRow: Record<string, unknown> = {
        trade_date: tradeDate,
        computed_at: stateComputedRaw,
        spec_version: 'v1',
        traded_count: 5580,
        breadth_up_ratio: 0.28,
    };
    const insightRow: Record<string, unknown> = {
        trade_date: tradeDate,
        payload: {
            date: tradeDate,
            phenomenon: '测试现象',
            snapshot_id: `state_daily:${tradeDate}@v1`,
            provenance: {
                state: {
                    table: 'state_daily',
                    trade_date: tradeDate,
                    spec_version: 'v1',
                    row_version_id: declared || null,
                    computed_at: formatShanghaiTime(stateComputedRaw),
                },
            },
        },
        spec_version: 'v1',
        computed_at: payloadComputedRaw,
    };
    const readPayload = {
        state_daily: stateRow,
        market_insight_daily: insightRow,
        state_computed_at: stateComputedRaw,
        payload_computed_at: payloadComputedRaw,
        read_at: readAt,
    };
    return {
        stateRow,
        insightRow,
        readPayload,
        stateComputedRaw,
        payloadComputedRaw,
        upsertComputedRaw,
        readAt,
        expectedStateVersion,
    };
}

function makeFakeClient(
    fixture: ReturnType<typeof makeArchiveObjects>,
): { client: PoolClient; calls: Array<{ sql: string; values: unknown[] | undefined }> } {
    const calls: Array<{ sql: string; values: unknown[] | undefined }> = [];
    const client = {
        query: async (sql: string, values?: unknown[]) => {
            calls.push({ sql, values });
            if (sql.includes('INSERT INTO market_insight_daily')) {
                return { rows: [{ computed_at: fixture.upsertComputedRaw }] };
            }
            if (sql.includes('SELECT json_build_object')) {
                return { rows: [{ archive: JSON.stringify(fixture.readPayload) }] };
            }
            throw new Error(`unexpected SQL: ${sql.slice(0, 50)}`);
        },
    } as unknown as PoolClient;
    return { client, calls };
}

function collectingLogger(): {
    logger: M4ArchiveLogger;
    logs: Array<{ level: string; message: string; fields?: Record<string, unknown> }>;
} {
    const logs: Array<{ level: string; message: string; fields?: Record<string, unknown> }> = [];
    return {
        logs,
        logger: {
            info: (message, fields) => logs.push({ level: 'info', message, fields }),
            error: (message, fields) => logs.push({ level: 'error', message, fields }),
        },
    };
}

describe('writeMarketInsightAndArchive — 同 client / 单次只读 SELECT / 原子落盘', () => {
    it('同一 client 先 upsert RETURNING computed_at，再执行一次只读 SELECT', async () => {
        const root = tempRoot();
        const fixture = makeArchiveObjects();
        const { client, calls } = makeFakeClient(fixture);
        const { logger } = collectingLogger();

        const result = await writeMarketInsightAndArchive(
            client,
            { tradeDate: '2026-12-14', payload: { date: '2026-12-14' }, specVersion: 'v1' },
            { archiveRoot: root, logger, readAtClock: () => fixture.readAt },
        );

        assert.equal(result.ok, true);
        assert.equal(result.captureStatus, 'captured');
        assert.equal(result.admissionStatus, 'qualified');
        assert.equal(calls.length, 2);
        assert.match(calls[0].sql, /INSERT INTO market_insight_daily/);
        assert.match(calls[0].sql, /RETURNING computed_at/);
        assert.equal(calls[0].values?.[0], '2026-12-14');
        assert.match(calls[1].sql, /SELECT json_build_object/);
        assert.doesNotMatch(calls[1].sql, /INSERT|UPDATE|DELETE/i);
        assert.deepEqual(calls[1].values, ['2026-12-14']);

        const manifestPath = result.manifestPath as string;
        const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        assert.equal(manifest.schema_version, M4_ARCHIVE_SCHEMA);
        assert.equal(manifest.capture_status, 'captured');
        assert.equal(manifest.admission_status, 'qualified');
        assert.equal(manifest.trade_date, '2026-12-14');
        assert.equal(manifest.state_row_version, fixture.expectedStateVersion);
        assert.equal(manifest.payload_row_version, fixture.expectedStateVersion);
        assert.match(manifest.read_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}\+08:00$/);
        assert.equal(manifest.read_at, fixture.readAt);
        assert.equal(manifest.write_succeeded_at, formatShanghaiTime(fixture.upsertComputedRaw));
        assert.equal(manifest.state_computed_at, '2026-12-14T18:24:46.600990+08:00');
        assert.equal(manifest.payload_computed_at, '2026-12-14T18:25:19.235463+08:00');
        assert.equal(manifest.reasons.length, 0);
        assert.equal(manifest.failure_reason, null);

        const archiveDir = result.archiveDir as string;
        for (const name of [
            'state_daily.json',
            'market_insight_daily.json',
            'case.json',
            'slot.json',
            'manifest.json',
        ]) {
            assert.equal(fs.existsSync(path.join(archiveDir, name)), true, `${name} 应存在`);
        }
        // 哈希按实际写入字节复算一致
        assert.equal(
            manifest.sha256['state_daily.json'],
            sha256File(path.join(archiveDir, 'state_daily.json')),
        );
        assert.equal(
            manifest.sha256['market_insight_daily.json'],
            sha256File(path.join(archiveDir, 'market_insight_daily.json')),
        );
        assert.equal(manifest.aux_sha256['case.json'], sha256File(path.join(archiveDir, 'case.json')));
        assert.equal(manifest.aux_sha256['slot.json'], sha256File(path.join(archiveDir, 'slot.json')));

        const caseJson = JSON.parse(fs.readFileSync(path.join(archiveDir, 'case.json'), 'utf8'));
        const slotJson = JSON.parse(fs.readFileSync(path.join(archiveDir, 'slot.json'), 'utf8'));
        assert.deepEqual(caseJson, buildM4CaseAndSlot('2026-12-14').caseJson);
        assert.deepEqual(slotJson, buildM4CaseAndSlot('2026-12-14').slotJson);
        assert.equal(slotJson.data_cutoff, '2026-12-14T19:00:00+08:00');

        // 版本路径：trade_date / state_row_version / payload_computed_at
        const rel = path.relative(root, archiveDir).split(path.sep);
        assert.equal(rel[0], '2026-12-14');
        assert.equal(decodeURIComponent(rel[1]), fixture.expectedStateVersion);
        assert.equal(decodeURIComponent(rel[2]), '2026-12-14T18:25:19.235463+08:00');
        // 临时目录已清理
        const parentEntries = fs.readdirSync(path.join(root, '2026-12-14', rel[1]));
        assert.equal(parentEntries.some((n) => n.startsWith('.tmp-')), false);
    });

    it('查询 19:00 前发起、19:00 后完成：现场 read_at 超 19:00 必须拒绝准入', async () => {
        const root = tempRoot();
        // 数据库查询时间戳（readPayload.read_at）落在 19:00 前，表示查询在 19:00 前发起；
        // 应用侧在解析完成后现场记录 read_at = 19:00:10 → 必须拒绝准入。
        const fixture = makeArchiveObjects({ readAt: '2026-12-14T18:59:50.000000+08:00' });
        const { client } = makeFakeClient(fixture);
        let queryReturned = false;
        const originalQuery = client.query.bind(client);
        const wrappedClient = {
            query: async (sql: string, values?: unknown[]) => {
                const out = await originalQuery(sql as never, values as never);
                if (sql.includes('SELECT json_build_object')) queryReturned = true;
                return out;
            },
        } as unknown as PoolClient;
        const { logger } = collectingLogger();
        let clockCalls = 0;
        const result = await writeMarketInsightAndArchive(
            wrappedClient,
            { tradeDate: '2026-12-14', payload: { date: '2026-12-14' }, specVersion: 'v1' },
            {
                archiveRoot: root,
                logger,
                readAtClock: () => {
                    clockCalls += 1;
                    assert.equal(queryReturned, true, 'read_at 必须在查询返回并解析后记录');
                    return '2026-12-14T19:00:10.000000+08:00';
                },
            },
        );
        assert.equal(clockCalls, 1);
        assert.equal(result.ok, true);
        assert.equal(result.captureStatus, 'captured');
        assert.equal(result.admissionStatus, 'rejected');
        assert.ok(result.reasons.includes('read_after_cutoff'));
        const manifest = JSON.parse(
            fs.readFileSync(result.manifestPath as string, 'utf8'),
        );
        assert.equal(manifest.read_at, '2026-12-14T19:00:10.000000+08:00');
        assert.equal(manifest.admission_status, 'rejected');
    });

    it('同日重算保留旧版本和新版本两个目录', async () => {
        const root = tempRoot();
        const { logger } = collectingLogger();

        const first = makeArchiveObjects();
        const firstRun = await writeMarketInsightAndArchive(
            makeFakeClient(first).client,
            { tradeDate: '2026-12-14', payload: { date: '2026-12-14' }, specVersion: 'v1' },
            { archiveRoot: root, logger, readAtClock: () => first.readAt },
        );
        assert.equal(firstRun.ok, true);
        const firstDir = firstRun.archiveDir as string;
        const firstManifestBytes = fs.readFileSync(path.join(firstDir, 'manifest.json'));

        const second = makeArchiveObjects({
            stateComputedRaw: '2026-12-14 11:24:46.600999+00',
            payloadComputedRaw: '2026-12-14 11:25:19.235463+00',
            upsertComputedRaw: '2026-12-14 11:25:19.235463+00',
            readAt: '2026-12-14T19:25:19.999999+08:00',
        });
        const secondRun = await writeMarketInsightAndArchive(
            makeFakeClient(second).client,
            { tradeDate: '2026-12-14', payload: { date: '2026-12-14' }, specVersion: 'v1' },
            { archiveRoot: root, logger, readAtClock: () => second.readAt },
        );
        assert.equal(secondRun.ok, true);
        const secondDir = secondRun.archiveDir as string;
        assert.notEqual(firstDir, secondDir);
        assert.equal(fs.existsSync(firstDir), true);
        assert.equal(fs.existsSync(secondDir), true);
        assert.deepEqual(fs.readFileSync(path.join(firstDir, 'manifest.json')), firstManifestBytes);

        const firstManifest = JSON.parse(firstManifestBytes.toString('utf8'));
        const secondManifest = JSON.parse(fs.readFileSync(path.join(secondDir, 'manifest.json'), 'utf8'));
        assert.notEqual(firstManifest.state_row_version, secondManifest.state_row_version);
        assert.equal(firstManifest.admission_status, 'qualified');
        // 第二次 read_at 晚于 19:00 → 可留档但不可准入
        assert.equal(secondManifest.capture_status, 'captured');
        assert.equal(secondManifest.admission_status, 'rejected');
        assert.ok(secondManifest.reasons.includes('read_after_cutoff'));
    });
});

describe('evaluate / 归档失败与准入拒绝', () => {
    it('版本错配 → admission_status=rejected 且记录原因', async () => {
        const root = tempRoot();
        const fixture = makeArchiveObjects({
            payloadRowVersionId:
                'state_daily_row:2026-12-14@v1#2026-12-14T18:20:00.000000+08:00',
        });
        const { logger } = collectingLogger();
        const result = await writeMarketInsightAndArchive(
            makeFakeClient(fixture).client,
            { tradeDate: '2026-12-14', payload: { date: '2026-12-14' }, specVersion: 'v1' },
            { archiveRoot: root, logger, readAtClock: () => fixture.readAt },
        );
        assert.equal(result.ok, true);
        assert.equal(result.captureStatus, 'captured');
        assert.equal(result.admissionStatus, 'rejected');
        assert.ok(result.reasons.includes('baseline_row_version_mismatch'));
        const manifest = JSON.parse(fs.readFileSync(result.manifestPath as string, 'utf8'));
        assert.equal(manifest.admission_status, 'rejected');
        assert.equal(manifest.reasons.includes('baseline_row_version_mismatch'), true);
        assert.equal(manifest.failure_reason, 'baseline_row_version_mismatch');
    });

    it('read_at 晚于 19:00 → read_after_cutoff 拒绝', async () => {
        const root = tempRoot();
        const fixture = makeArchiveObjects({ readAt: '2026-12-14T19:00:00.000001+08:00' });
        const result = await archiveMarketInsightAfterUpsert({
            client: makeFakeClient(fixture).client,
            tradeDate: '2026-12-14',
            upsertComputedAt: fixture.upsertComputedRaw,
            archiveRoot: root,
            logger: collectingLogger().logger,
            readAtClock: () => fixture.readAt,
        });
        assert.equal(result.ok, true);
        assert.equal(result.admissionStatus, 'rejected');
        assert.ok(result.reasons.includes('read_after_cutoff'));
    });

    it('computed_at 晚于 read_at → 拒绝', async () => {
        const root = tempRoot();
        const fixture = makeArchiveObjects({
            payloadComputedRaw: '2026-12-14 10:31:00.000000+00',
            readAt: '2026-12-14T18:30:00.000000+08:00',
        });
        const result = await archiveMarketInsightAfterUpsert({
            client: makeFakeClient(fixture).client,
            tradeDate: '2026-12-14',
            upsertComputedAt: '2026-12-14 10:31:00.000000+00',
            archiveRoot: root,
            logger: collectingLogger().logger,
            readAtClock: () => fixture.readAt,
        });
        assert.equal(result.ok, true);
        assert.equal(result.admissionStatus, 'rejected');
        assert.ok(result.reasons.includes('payload_computed_after_read'));
    });

    it('归档失败只记录结构化错误，不抛异常、不阻断主链', async () => {
        const tmp = tempRoot();
        const rootIsFile = path.join(tmp, 'not-a-dir');
        fs.writeFileSync(rootIsFile, 'x');
        const fixture = makeArchiveObjects();
        const { client } = makeFakeClient(fixture);
        const { logger, logs } = collectingLogger();

        const result = await writeMarketInsightAndArchive(
            client,
            { tradeDate: '2026-12-14', payload: { date: '2026-12-14' }, specVersion: 'v1' },
            { archiveRoot: rootIsFile, logger, readAtClock: () => fixture.readAt },
        );
        assert.equal(result.ok, false);
        assert.equal(result.captureStatus, 'failed');
        assert.equal(result.admissionStatus, 'rejected');
        assert.ok(result.failureReason);
        assert.equal(logs.some((l) => l.level === 'error' && l.message === 'm4_archive_failed'), true);
        const failureLog = logs.find((l) => l.message === 'm4_archive_failed');
        assert.equal(failureLog?.fields?.trade_date, '2026-12-14');
        assert.ok(failureLog?.fields?.failure_reason);
    });

    it('未配置归档根 → 结构化报错 archive_root_unconfigured，不抛异常', async () => {
        const fixture = makeArchiveObjects();
        const { logger, logs } = collectingLogger();
        const result = await writeMarketInsightAndArchive(
            makeFakeClient(fixture).client,
            { tradeDate: '2026-12-14', payload: { date: '2026-12-14' }, specVersion: 'v1' },
            { archiveRoot: null, logger, readAtClock: () => fixture.readAt },
        );
        assert.equal(result.ok, false);
        assert.equal(result.failureReason, 'archive_root_unconfigured');
        assert.equal(logs.some((l) => l.message === 'm4_archive_failed'), true);
    });

    it('同版本晚到重试保留首次合格归档（不覆盖/不降级）', async () => {
        const root = tempRoot();
        const first = makeArchiveObjects();
        const { logger, logs } = collectingLogger();
        const firstRun = await writeMarketInsightAndArchive(
            makeFakeClient(first).client,
            { tradeDate: '2026-12-14', payload: { date: '2026-12-14' }, specVersion: 'v1' },
            { archiveRoot: root, logger, readAtClock: () => first.readAt },
        );
        assert.equal(firstRun.ok, true);
        assert.equal(firstRun.admissionStatus, 'qualified');
        const archiveDir = firstRun.archiveDir as string;
        const manifestPath = path.join(archiveDir, 'manifest.json');
        const originalManifest = fs.readFileSync(manifestPath);
        const originalState = fs.readFileSync(path.join(archiveDir, 'state_daily.json'));

        // 同一版本（相同 state_row_version + payload_computed_at），晚到 19:10 重试
        const retry = makeArchiveObjects({ readAt: '2026-12-14T19:10:00.123456+08:00' });
        const retryResult = await writeMarketInsightAndArchive(
            makeFakeClient(retry).client,
            { tradeDate: '2026-12-14', payload: { date: '2026-12-14' }, specVersion: 'v1' },
            { archiveRoot: root, logger, readAtClock: () => retry.readAt },
        );
        assert.equal(retryResult.ok, true);
        assert.equal(retryResult.duplicateKept, true);
        assert.equal(retryResult.admissionStatus, 'qualified');
        assert.equal(retryResult.archiveDir, archiveDir);
        assert.deepEqual(fs.readFileSync(manifestPath), originalManifest);
        assert.deepEqual(fs.readFileSync(path.join(archiveDir, 'state_daily.json')), originalState);
        const kept = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        assert.equal(kept.read_at, '2026-12-14T18:30:12.123456+08:00');
        assert.ok(
            logs.some((l) => l.message === 'm4_archive_existing_kept' && l.fields?.reason === 'existing_qualified_kept'),
        );
    });

    it('成功解析两行前失败：记录 captured=failed 且 read_at 为 null', async () => {
        const root = tempRoot();
        const fixture = makeArchiveObjects();
        const brokenPayload = {
            ...fixture.readPayload,
            market_insight_daily: null,
        };
        const client = {
            query: async (sql: string) => {
                if (sql.includes('INSERT INTO market_insight_daily')) {
                    return { rows: [{ computed_at: fixture.upsertComputedRaw }] };
                }
                if (sql.includes('SELECT json_build_object')) {
                    return { rows: [{ archive: JSON.stringify(brokenPayload) }] };
                }
                throw new Error('unexpected SQL');
            },
        } as unknown as PoolClient;
        const { logger, logs } = collectingLogger();
        const res = await writeMarketInsightAndArchive(
            client,
            { tradeDate: '2026-12-14', payload: { date: '2026-12-14' }, specVersion: 'v1' },
            { archiveRoot: root, logger, readAtClock: () => fixture.readAt },
        );
        assert.equal(res.ok, false);
        assert.equal(res.captureStatus, 'failed');
        assert.match(String(res.failureReason), /m4_archive_rows_missing/);
        assert.ok(logs.some((l) => l.message === 'm4_archive_failed'));
        const failedManifestPath = res.manifestPath as string;
        assert.ok(failedManifestPath && fs.existsSync(failedManifestPath));
        const failed = JSON.parse(fs.readFileSync(failedManifestPath, 'utf8'));
        assert.equal(failed.capture_status, 'failed');
        assert.equal(failed.read_at, null);
    });

    it('主链 upsert 失败仍然抛出（只有归档失败才吞异常）', async () => {
        const fixture = makeArchiveObjects();
        const client = {
            query: async () => {
                throw new Error('upsert boom');
            },
        } as unknown as PoolClient;
        await assert.rejects(
            () =>
                writeMarketInsightAndArchive(
                    client,
                    { tradeDate: '2026-12-14', payload: {}, specVersion: 'v1' },
                    { archiveRoot: tempRoot(), logger: collectingLogger().logger, readAtClock: () => fixture.readAt },
                ),
            /upsert boom/,
        );
    });
});
