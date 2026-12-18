/**
 * 宏观预期追加式台账 —— 单次采集（V1-M1 真实采集验收用）
 *
 * 用途：CPI 发布前后各抓一次，落新表 + 冻结原始响应 + 立刻按本次 observed_at 读 PIT，
 * 把「这个时点能看到什么」变成可复核的输出。日常调度仍走 20:30 cron，本脚本不改调度。
 *
 * 用法：
 *   # 发布前（public_date - 30min）
 *   node --import tsx scripts/capture-macro-snapshot.ts --tag pre --date 2027-01-09
 *   # 发布后（public_date + 5min）
 *   node --import tsx scripts/capture-macro-snapshot.ts --tag post --date 2027-01-09
 *
 *   # 只看能抓到什么、不写库
 *   node --import tsx scripts/capture-macro-snapshot.ts --tag pre --date 2027-01-09 --dry-run
 *
 * 前置：
 *   1) 041、042、045 已执行；
 *   2) 环境变量 MACRO_SNAPSHOT_WRITE=1（默认关；关着时加 --force 才写，
 *      避免在「已回滚」状态下误写）。
 *
 * 原始响应冻结到 `data/macro-captures/raw_<date>_<HHMM>_<tag>.json`，含上游整条 JSON，
 * 用于事后核对字段（不依赖库里的结构化列）。
 */

import fs from 'node:fs';
import path from 'node:path';

import pool from '../src/core/db';
import { fetchCalendar } from '../src/modules/causal/macroExpectationService';
import {
    buildSnapshotRows,
    captureSnapshots,
    isSnapshotWriteEnabled,
    isValidCalendarDate,
    queryExpectationPit,
} from '../src/modules/causal/macroSnapshotService';

interface Options {
    indicator: string;
    tag: 'pre' | 'post' | 'manual';
    date: string;
    outDir: string;
    dryRun: boolean;
    force: boolean;
}

function parseArgs(argv: string[]): Options {
    const options: Options = {
        indicator: 'CN_CPI_YOY',
        tag: 'manual',
        date: new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10),
        outDir: path.resolve(process.cwd(), 'data', 'macro-captures'),
        dryRun: false,
        force: false,
    };
    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        const next = (): string => {
            const value = argv[i + 1];
            if (value === undefined) throw new Error(`${arg} 需要取值`);
            i += 1;
            return value;
        };
        if (arg === '--indicator') options.indicator = next().trim().toUpperCase();
        else if (arg === '--tag') {
            const tag = next().trim();
            if (tag !== 'pre' && tag !== 'post' && tag !== 'manual') {
                throw new Error('--tag 只接受 pre | post | manual');
            }
            options.tag = tag;
        } else if (arg === '--date') {
            const date = next().trim();
            if (!isValidCalendarDate(date)) throw new Error('--date 需为 YYYY-MM-DD');
            options.date = date;
        } else if (arg === '--out-dir') options.outDir = next();
        else if (arg === '--dry-run') options.dryRun = true;
        else if (arg === '--force') options.force = true;
        else if (arg === '--help' || arg === '-h') {
            console.log(
                '用法: node --import tsx scripts/capture-macro-snapshot.ts ' +
                    '[--indicator CN_CPI_YOY] [--tag pre|post|manual] [--date YYYY-MM-DD] ' +
                    '[--out-dir DIR] [--dry-run] [--force]',
            );
            process.exit(0);
        } else {
            throw new Error(`未知参数: ${arg}`);
        }
    }
    return options;
}

function dayWindow(date: string): { start: string; end: string } {
    const start = date;
    const end = new Date(Date.parse(date) + 86_400_000).toISOString().slice(0, 10);
    return { start, end };
}

function stamp(date: Date): string {
    const shanghai = new Date(date.getTime() + 8 * 3600_000);
    const day = shanghai.toISOString().slice(0, 10).replace(/-/g, '');
    const time = shanghai.toISOString().slice(11, 16).replace(':', '');
    return `${day}_${time}`;
}

async function main(): Promise<void> {
    const options = parseArgs(process.argv.slice(2));

    if (!options.dryRun && !isSnapshotWriteEnabled() && !options.force) {
        throw new Error(
            'MACRO_SNAPSHOT_WRITE 不是 1（新表写入默认关闭）。确认要写请显式加 --force。',
        );
    }

    const { start, end } = dayWindow(options.date);
    console.log(`[capture] indicator=${options.indicator} tag=${options.tag} window=[${start}, ${end})`);

    if (options.dryRun) {
        const items = await fetchCalendar(start, end);
        const observedAt = new Date();
        const { rows, skipped } = buildSnapshotRows(items, observedAt, 'dry-run');
        console.log(
            JSON.stringify(
                {
                    dry_run: true,
                    observed_at: observedAt.toISOString(),
                    upstream_items: items.length,
                    rows: rows.map((row) => ({
                        item_id: row.itemId,
                        series_key: row.seriesKey,
                        indicator: row.indicator,
                        period: row.period,
                        unit: row.unit,
                        forecast: row.forecast,
                        actual: row.actual,
                        revised: row.revised,
                        public_date: row.publicDate?.toISOString() ?? null,
                    })),
                    skipped: skipped.filter((item) => item.reason !== 'not_target_indicator'),
                },
                null,
                2,
            ),
        );
        return;
    }

    // 手工补采和回抓过去日期不能进入历史回放。仅当天 pre/post 留作实时验收。
    const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
    const isBackfill = options.tag === 'manual' || start !== today;
    const captured = await captureSnapshots({ start, end, isBackfill });
    const observedAt = new Date(captured.observedAt);

    fs.mkdirSync(options.outDir, { recursive: true });
    const rawPath = path.join(
        options.outDir,
        `raw_${stamp(observedAt)}_${options.tag}.json`,
    );
    // 冻结**本次落库那一份响应**的原文（整条条目，不裁剪）：字段争议时以它为准。
    fs.writeFileSync(
        rawPath,
        JSON.stringify(
            {
                captured_at: captured.observedAt,
                batch_id: captured.batchId,
                is_backfill: isBackfill,
                tag: options.tag,
                indicator: options.indicator,
                window: { start, end },
                items: captured.items,
            },
            null,
            2,
        ),
        'utf8',
    );

    // 立刻按本次 observed_at 读 PIT：证明「这一刻能看到什么」，且不是事后补算。
    const { rows } = buildSnapshotRows(captured.items, observedAt, captured.batchId);
    const periods = new Set(
        rows.filter((row) => row.indicator === options.indicator).map((row) => row.period),
    );
    const pits: unknown[] = [];
    for (const period of periods) {
        pits.push(
            await queryExpectationPit({
                indicator: options.indicator,
                period,
                cutoff: observedAt,
            }),
        );
    }

    console.log(
        JSON.stringify(
            {
                tag: options.tag,
                batch_id: captured.batchId,
                is_backfill: isBackfill,
                observed_at: captured.observedAt,
                candidate_rows: captured.candidateRows,
                written: captured.written,
                skipped: captured.skipped.filter((item) => item.reason !== 'not_target_indicator'),
                raw_file: rawPath,
                pit_at_observed_at: pits,
            },
            null,
            2,
        ),
    );
}

main()
    .catch((error: unknown) => {
        console.error('采集失败:', error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
    })
    .finally(() => {
        void pool.end();
    });
