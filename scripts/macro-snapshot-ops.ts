import pool from '../src/core/db';
import { isSnapshotWriteEnabled, isValidCalendarDate } from '../src/modules/causal/macroSnapshotService';
import { checkSnapshotDay, runSnapshotJob, shanghaiDay, snapshotReport } from '../src/modules/causal/macroSnapshotJob';

async function main() {
    const [action, date, ...rest] = process.argv.slice(2);
    if (action === 'check' && !date) return checkSnapshotDay();
    if (action === 'report' && !date) {
        const report = await snapshotReport();
        console.log(JSON.stringify(report, null, 2));
        return report.passed;
    }
    if (action === 'backfill' && date && !rest.length && isValidCalendarDate(date) && date <= shanghaiDay()) {
        if (!isSnapshotWriteEnabled()) throw new Error('补跑需 MACRO_SNAPSHOT_WRITE=1');
        return Boolean(await runSnapshotJob(date, true));
    }
    throw new Error('用法：node --import tsx scripts/macro-snapshot-ops.ts check | report | backfill YYYY-MM-DD');
}

main().then(ok => { if (!ok) process.exitCode = 1; })
    .catch(error => { console.error('[ALERT] [MacroSnapshot]', error); process.exitCode = 1; })
    .finally(() => pool.end());
