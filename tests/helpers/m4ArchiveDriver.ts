/**
 * 本地端到端测试驱动：用 app-api 真实 m4Archive 代码把给定行落成 M4 自动归档。
 * 输入：JSON 文件路径，{ archive_root, scenarios: [{ trade_date, upsert_computed_at, read_payload }] }
 * 输出：stdout JSON 结果数组（供 agent-py 集成用例校验）。
 */
import fs from 'node:fs';
import type { PoolClient } from 'pg';

import { writeMarketInsightAndArchive } from '../../src/modules/insight/m4Archive';

interface DriverScenario {
    trade_date: string;
    upsert_computed_at: string;
    read_payload: Record<string, unknown>;
    payload_for_upsert?: Record<string, unknown>;
}

interface DriverInput {
    archive_root: string;
    scenarios: DriverScenario[];
}

async function main(): Promise<void> {
    const inputPath = process.argv[2];
    if (!inputPath) throw new Error('missing input json path');
    const input = JSON.parse(fs.readFileSync(inputPath, 'utf8')) as DriverInput;
    const results: unknown[] = [];
    for (const scenario of input.scenarios) {
        const client = {
            query: async (sql: string) => {
                if (sql.includes('INSERT INTO market_insight_daily')) {
                    return { rows: [{ computed_at: scenario.upsert_computed_at }] };
                }
                if (sql.includes('SELECT json_build_object')) {
                    return { rows: [{ archive: JSON.stringify(scenario.read_payload) }] };
                }
                throw new Error('unexpected SQL in driver');
            },
        } as unknown as PoolClient;
        const res = await writeMarketInsightAndArchive(
            client,
            {
                tradeDate: scenario.trade_date,
                payload: scenario.payload_for_upsert ?? {},
                specVersion: 'v1',
            },
            {
                archiveRoot: input.archive_root,
                readAtClock: () =>
                    String(
                        (scenario as { read_at_clock?: string }).read_at_clock ??
                            (scenario.read_payload.read_at as string | undefined) ??
                            '',
                    ),
            },
        );
        results.push({
            ok: res.ok,
            captureStatus: res.captureStatus,
            admissionStatus: res.admissionStatus,
            archiveDir: res.archiveDir ?? null,
            failureReason: res.failureReason ?? null,
            reasons: res.reasons,
            duplicateKept: res.duplicateKept === true,
            readAt: res.manifest?.read_at ?? null,
            stateRowVersion: res.manifest?.state_row_version ?? null,
        });
    }
    process.stdout.write(JSON.stringify(results));
}

main().catch((err) => {
    console.error(err instanceof Error ? err.stack ?? err.message : String(err));
    process.exit(1);
});
