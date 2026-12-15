/**
 * V1-M4 服务器端自动留档（build-market-insight upsert 成功后触发）。
 *
 * 设计要点：
 * 1. 与主链写入共用同一个 PostgreSQL client；
 * 2. upsert 用 `RETURNING computed_at` 拿写入成功时刻；
 * 3. 随后**一次**只读 SELECT 同时取出两表原始行、两表 computed_at 与数据库读取时刻；
 * 4. 读取时刻保留微秒与 +08:00；
 * 5. 归档目录按 trade_date / state_row_version / payload_computed_at 分版本保存；
 * 6. 先写临时目录，manifest 最后落盘，成功后再改名为正式目录；
 * 7. 归档失败只记录结构化错误，绝不阻断市场洞见主链。
 */

import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { PoolClient } from 'pg';

import { buildRowVersionId, formatShanghaiTime } from './rowVersion';

export const M4_ARCHIVE_SCHEMA = 'm4.archive.manifest.v1';
export const M4_ARCHIVE_ROOT_ENV = 'AISTOCK_M4_ARCHIVE_ROOT';
export const M4_NOMINAL_CUTOFF = '19:00';

export type M4CaptureStatus = 'captured' | 'failed';
export type M4AdmissionStatus = 'qualified' | 'rejected';

export interface M4ArchiveManifest {
    schema_version: string;
    trade_date: string;
    fixture_kind: 'real';
    source: string;
    nominal_cutoff: string;
    state_row_version: string | null;
    payload_row_version: string | null;
    state_computed_at: string;
    payload_computed_at: string;
    read_at: string;
    write_succeeded_at: string;
    files: string[];
    sha256: {
        'state_daily.json': string;
        'market_insight_daily.json': string;
    };
    aux_sha256: {
        'case.json': string;
        'slot.json': string;
    };
    capture_status: M4CaptureStatus;
    admission_status: M4AdmissionStatus;
    failure_reason: string | null;
    reasons: string[];
}

export interface M4ArchiveResult {
    ok: boolean;
    captureStatus: M4CaptureStatus;
    admissionStatus: M4AdmissionStatus;
    archiveDir?: string;
    manifestPath?: string;
    manifest?: M4ArchiveManifest;
    failureReason?: string;
    reasons: string[];
    /** 同版本已有归档被保留（未覆盖首次合格归档）时为 true */
    duplicateKept?: boolean;
}

export interface M4ArchiveLogger {
    info?: (message: string, fields?: Record<string, unknown>) => void;
    error?: (message: string, fields?: Record<string, unknown>) => void;
}

export interface M4WriteInput {
    tradeDate: string;
    payload: Record<string, unknown>;
    specVersion: string;
}

const defaultLogger: Required<M4ArchiveLogger> = {
    info: (message, fields) => {
        console.log(JSON.stringify({ component: 'M4Archive', level: 'info', event: message, ...fields }));
    },
    error: (message, fields) => {
        console.error(JSON.stringify({ component: 'M4Archive', level: 'error', event: message, ...fields }));
    },
};

/** 读取生产可配置的共享归档根；未配置返回 null（由调用方结构化报错，不硬编码路径）。 */
export function resolveM4ArchiveRoot(env: NodeJS.ProcessEnv = process.env): string | null {
    const raw = env[M4_ARCHIVE_ROOT_ENV];
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    return trimmed === '' ? null : trimmed;
}

const PG_TIME =
    /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(Z|[+-]\d{2}(?::?\d{2})?)?$/;

/** 时间文本 → epoch 微秒（纯整数，保留微秒，避免 JS Date 截断毫秒）。 */
export function instantMicros(value: string | null | undefined): number | null {
    if (!value) return null;
    const matched = PG_TIME.exec(String(value).trim());
    if (matched === null) return null;
    let offsetMinutes = 0;
    const off = matched[8];
    if (off !== undefined && off !== '') {
        if (off === 'Z') {
            offsetMinutes = 0;
        } else {
            const offMatched = /^([+-])(\d{2}):?(\d{2})?$/.exec(off);
            if (offMatched === null) return null;
            const sign = offMatched[1] === '-' ? -1 : 1;
            const hh = Number(offMatched[2]);
            const mm = offMatched[3] === undefined ? 0 : Number(offMatched[3]);
            offsetMinutes = sign * (hh * 60 + mm);
        }
    }
    const millis = Date.UTC(
        Number(matched[1]),
        Number(matched[2]) - 1,
        Number(matched[3]),
        Number(matched[4]),
        Number(matched[5]),
        Number(matched[6]),
    );
    const microsPart = matched[7] === undefined ? 0 : Number(matched[7].padEnd(6, '0'));
    return millis * 1000 + microsPart - offsetMinutes * 60 * 1_000_000;
}

function normalizeShanghai(value: string): string {
    return formatShanghaiTime(value) ?? value;
}

/** 把 epoch 毫秒 + 毫秒内微秒（0..999）格式化为 Asia/Shanghai 的 ISO 微秒时间。 */
export function formatShanghaiMicros(epochMs: number, microsWithinMs: number): string {
    const shifted = new Date(epochMs + 8 * 3600 * 1000);
    const base = shifted.toISOString().slice(0, 19);
    const msPart = ((epochMs % 1000) + 1000) % 1000;
    const micros = msPart * 1000 + Math.max(0, Math.min(999, Math.trunc(microsWithinMs)));
    return `${base}.${String(micros).padStart(6, '0')}+08:00`;
}

/** 现场记录读取时刻：两行成功返回并解析完成后由应用侧调用（微秒 +08:00）。 */
export function nowShanghaiMicros(): string {
    const epochMs = Date.now();
    const subMsMicros = Number((process.hrtime.bigint() % 1_000_000n) / 1000n);
    return formatShanghaiMicros(epochMs, subMsMicros);
}

function toJsonBytes(value: unknown): Buffer {
    return Buffer.from(`${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function sha256(bytes: Buffer): string {
    return createHash('sha256').update(bytes).digest('hex');
}

/** 生成与 agent-py 采集脚本同构的 case.json / slot.json（19:00 名义截面）。 */
export function buildM4CaseAndSlot(tradeDate: string): {
    caseJson: Record<string, unknown>;
    slotJson: Record<string, unknown>;
} {
    const datePart = tradeDate.slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(datePart)) {
        throw new Error(`非法 trade_date: ${tradeDate}`);
    }
    const [y, m, d] = datePart.split('-').map(Number);
    const next = new Date(Date.UTC(y, m - 1, d + 1));
    const targetDate = next.toISOString().slice(0, 10);
    const caseId = `case_${datePart.replace(/-/g, '')}_market_insight_market_ALL_1d`;
    return {
        caseJson: {
            case_id: caseId,
            profile: 'market_insight',
            subject: { type: 'market', code: 'ALL', name: 'A股市场' },
            anchor_date: datePart,
            horizon: '1d',
            baseline: '前一交易日收盘与近20日状态',
            trigger: 'scheduled_review',
            created_at: `${datePart}T19:00:00+08:00`,
        },
        slotJson: {
            case_id: caseId,
            slot: 'daily_chain',
            run_date: datePart,
            target_date: targetDate,
            as_of: `${datePart}T19:00:00+08:00`,
            started_at: `${datePart}T19:00:30+08:00`,
            backfilled: true,
            data_cutoff: `${datePart}T19:00:00+08:00`,
            purpose: 'explain_market_window',
            market_window_end: `${datePart}T15:00:00+08:00`,
            expected_judgment_refs: [],
            available_judgments: [],
            judgment_reads: [],
            rerun_count: 0,
        },
    };
}

interface ArchiveReadRow {
    state_daily: Record<string, unknown> | null;
    market_insight_daily: Record<string, unknown> | null;
    state_computed_at: string | null;
    payload_computed_at: string | null;
    read_at: string;
}

function payloadRowVersionId(payload: Record<string, unknown>): string {
    const provenance = payload.provenance;
    if (!provenance || typeof provenance !== 'object') return '';
    const state = (provenance as Record<string, unknown>).state;
    if (!state || typeof state !== 'object') return '';
    const s = state as Record<string, unknown>;
    return String(s.row_version_id ?? s.row_version ?? '');
}

/** 准入判定（只表示是否可进入 formal 打包，不等于 formal 打包成功）。 */
export function evaluateM4Admission(args: {
    tradeDate: string;
    stateRowVersion: string | null;
    payloadRowVersion: string | null;
    stateComputedAt: string;
    payloadComputedAt: string;
    readAt: string;
}): { qualified: boolean; reasons: string[] } {
    const reasons: string[] = [];
    const stateAt = instantMicros(args.stateComputedAt);
    const payloadAt = instantMicros(args.payloadComputedAt);
    const readAt = instantMicros(args.readAt);
    const cutoff = instantMicros(`${args.tradeDate.slice(0, 10)}T${M4_NOMINAL_CUTOFF}:00+08:00`);

    if (!args.payloadRowVersion) {
        reasons.push('baseline_row_version_missing');
    } else if (!args.stateRowVersion) {
        reasons.push('state_row_version_missing');
    } else if (args.payloadRowVersion !== args.stateRowVersion) {
        reasons.push('baseline_row_version_mismatch');
    }

    if (stateAt === null) reasons.push('state_computed_at_unparsable');
    if (payloadAt === null) reasons.push('payload_computed_at_unparsable');
    if (readAt === null) reasons.push('read_at_unparsable');
    if (cutoff === null) reasons.push('cutoff_unparsable');
    if (stateAt !== null && readAt !== null && stateAt > readAt) {
        reasons.push('state_computed_after_read');
    }
    if (payloadAt !== null && readAt !== null && payloadAt > readAt) {
        reasons.push('payload_computed_after_read');
    }
    if (readAt !== null && cutoff !== null && readAt > cutoff) {
        reasons.push('read_after_cutoff');
    }
    return { qualified: reasons.length === 0, reasons };
}

function safePathSegment(value: string): string {
    return encodeURIComponent(value);
}

function writeFailureManifest(
    root: string,
    fields: Record<string, unknown>,
): string | null {
    try {
        const stamp = new Date().toISOString().replace(/[^0-9]/g, '');
        const dir = path.join(
            root,
            String(fields.trade_date ?? 'unknown'),
            'failed',
            `${stamp}-${process.pid}-${randomBytes(3).toString('hex')}`,
        );
        fs.mkdirSync(dir, { recursive: true });
        const manifestPath = path.join(dir, 'manifest.json');
        const body = {
            schema_version: M4_ARCHIVE_SCHEMA,
            capture_status: 'failed',
            admission_status: 'rejected',
            ...fields,
        };
        fs.writeFileSync(manifestPath, toJsonBytes(body));
        return manifestPath;
    } catch {
        return null;
    }
}

/**
 * 在 upsert 成功之后执行一次只读 SELECT 并原子落盘。
 * 本函数**永不抛出**：失败只返回结果并打结构化日志。
 */
export async function archiveMarketInsightAfterUpsert(options: {
    client: PoolClient;
    tradeDate: string;
    /** upsert RETURNING computed_at 的原值（PG timestamptz 文本） */
    upsertComputedAt: string;
    archiveRoot?: string | null;
    logger?: M4ArchiveLogger;
    /** 可注入读取时刻时钟（测试用）；默认在解析两行后现场取 nowShanghaiMicros() */
    readAtClock?: () => string;
}): Promise<M4ArchiveResult> {
    const logger = { ...defaultLogger, ...(options.logger ?? {}) };
    const tradeDate = options.tradeDate;
    const writeSucceededAt = normalizeShanghai(options.upsertComputedAt);
    let tmpDir: string | null = null;
    let readAt: string | null = null;
    let stateComputedAt = '';
    let payloadComputedAt = '';
    let stateRowVersion: string | null = null;
    let payloadRowVersion: string | null = null;

    const root = options.archiveRoot ?? null;
    if (!root) {
        const failureReason = 'archive_root_unconfigured';
        logger.error('m4_archive_failed', {
            trade_date: tradeDate,
            failure_reason: failureReason,
            write_succeeded_at: writeSucceededAt,
        });
        return {
            ok: false,
            captureStatus: 'failed',
            admissionStatus: 'rejected',
            failureReason,
            reasons: [failureReason],
        };
    }

    try {
        // 一次只读 SELECT：两张表原始行 + 两表 computed_at + 数据库读取时刻（微秒 +08:00）
        const result = await options.client.query<{ archive: string }>(
            `SELECT json_build_object(
                'state_daily', (
                    SELECT row_to_json(s) FROM (
                        SELECT * FROM state_daily WHERE trade_date = $1::date
                    ) s
                ),
                'market_insight_daily', (
                    SELECT row_to_json(m) FROM (
                        SELECT * FROM market_insight_daily WHERE trade_date = $1::date
                    ) m
                ),
                'state_computed_at', (
                    SELECT computed_at::text FROM state_daily WHERE trade_date = $1::date
                ),
                'payload_computed_at', (
                    SELECT computed_at::text FROM market_insight_daily WHERE trade_date = $1::date
                ),
                'read_at', to_char(
                    statement_timestamp() AT TIME ZONE 'Asia/Shanghai',
                    'YYYY-MM-DD"T"HH24:MI:SS.US"+08:00"'
                )
            )::text AS archive`,
            [tradeDate],
        );
        const rawText = result.rows[0]?.archive;
        if (typeof rawText !== 'string' || rawText === '') {
            throw new Error('m4_archive_read_empty');
        }
        const read = JSON.parse(rawText) as ArchiveReadRow;
        if (!read.state_daily || !read.market_insight_daily) {
            throw new Error('m4_archive_rows_missing');
        }
        const stateRow = read.state_daily;
        const insightRow = read.market_insight_daily;
        const stateRawComputedAt = String(read.state_computed_at ?? stateRow.computed_at ?? '');
        const payloadRawComputedAt = String(
            read.payload_computed_at ?? insightRow.computed_at ?? '',
        );
        stateComputedAt = normalizeShanghai(stateRawComputedAt);
        payloadComputedAt = normalizeShanghai(payloadRawComputedAt);

        stateRowVersion = buildRowVersionId({
            tradeDate: String(stateRow.trade_date ?? tradeDate),
            specVersion: String(stateRow.spec_version ?? ''),
            computedAt: stateRawComputedAt,
        });
        const payloadObj =
            insightRow.payload && typeof insightRow.payload === 'object'
                ? (insightRow.payload as Record<string, unknown>)
                : {};
        payloadRowVersion = payloadRowVersionId(payloadObj) || null;

        // 成功取得并解析两行后**现场**记录 read_at（不是查询发起/数据库 statement 时间）：
        // 查询 19:00 前发起但 19:00 后才完成时，read_at 落在 19:00 后 → 拒绝准入。
        const candidateReadAt = (options.readAtClock ?? nowShanghaiMicros)();
        if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}\+08:00$/.test(candidateReadAt)) {
            throw new Error(`m4_archive_read_at_invalid:${candidateReadAt}`);
        }
        readAt = candidateReadAt;

        const admission = evaluateM4Admission({
            tradeDate,
            stateRowVersion,
            payloadRowVersion,
            stateComputedAt,
            payloadComputedAt,
            readAt,
        });

        const { caseJson, slotJson } = buildM4CaseAndSlot(tradeDate);
        const stateBytes = toJsonBytes(stateRow);
        const insightBytes = toJsonBytes(insightRow);
        const caseBytes = toJsonBytes(caseJson);
        const slotBytes = toJsonBytes(slotJson);

        const manifest: M4ArchiveManifest = {
            schema_version: M4_ARCHIVE_SCHEMA,
            trade_date: tradeDate,
            fixture_kind: 'real',
            source: 'app-api build-market-insight upsert 后自动留档',
            nominal_cutoff: M4_NOMINAL_CUTOFF,
            state_row_version: stateRowVersion,
            payload_row_version: payloadRowVersion,
            state_computed_at: stateComputedAt,
            payload_computed_at: payloadComputedAt,
            read_at: readAt,
            write_succeeded_at: writeSucceededAt,
            files: ['state_daily.json', 'market_insight_daily.json', 'case.json', 'slot.json'],
            sha256: {
                'state_daily.json': sha256(stateBytes),
                'market_insight_daily.json': sha256(insightBytes),
            },
            aux_sha256: {
                'case.json': sha256(caseBytes),
                'slot.json': sha256(slotBytes),
            },
            capture_status: 'captured',
            admission_status: admission.qualified ? 'qualified' : 'rejected',
            failure_reason: admission.qualified ? null : admission.reasons[0],
            reasons: admission.reasons,
        };
        const manifestBytes = toJsonBytes(manifest);

        const versionDirName = safePathSegment(stateRowVersion ?? 'unknown');
        const payloadDirName = safePathSegment(payloadComputedAt || 'unknown');
        const finalDir = path.join(root, tradeDate, versionDirName, payloadDirName);
        const manifestPath = path.join(finalDir, 'manifest.json');

        // 同版本保留首次合格归档：已有合格归档（或首个非合格归档且本次仍非合格）不覆盖。
        if (fs.existsSync(finalDir)) {
            let existing: M4ArchiveManifest | null = null;
            try {
                existing = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as M4ArchiveManifest;
            } catch {
                existing = null;
            }
            if (existing !== null && existing.capture_status === 'captured') {
                const existingQualified = existing.admission_status === 'qualified';
                if (existingQualified || manifest.admission_status !== 'qualified') {
                    logger.info('m4_archive_existing_kept', {
                        trade_date: tradeDate,
                        archive_dir: finalDir,
                        reason: existingQualified ? 'existing_qualified_kept' : 'existing_first_kept',
                        read_at: existing.read_at,
                        admission_status: existing.admission_status,
                    });
                    return {
                        ok: true,
                        captureStatus: 'captured',
                        admissionStatus: existing.admission_status,
                        archiveDir: finalDir,
                        manifestPath,
                        manifest: existing,
                        reasons: existing.reasons ?? [],
                        duplicateKept: true,
                    };
                }
            }
        }

        const finalParent = path.dirname(finalDir);
        fs.mkdirSync(finalParent, { recursive: true });
        tmpDir = fs.mkdtempSync(path.join(finalParent, '.tmp-'));

        fs.writeFileSync(path.join(tmpDir, 'state_daily.json'), stateBytes);
        fs.writeFileSync(path.join(tmpDir, 'market_insight_daily.json'), insightBytes);
        fs.writeFileSync(path.join(tmpDir, 'case.json'), caseBytes);
        fs.writeFileSync(path.join(tmpDir, 'slot.json'), slotBytes);
        // manifest 最后落盘
        fs.writeFileSync(path.join(tmpDir, 'manifest.json'), manifestBytes);

        // 成功后原子改名到正式目录（同版本重算时保留旧版本目录语义：
        // 新内容放新版本目录；同 key 碰撞仅在旧归档非合格而新归档合格时替换）
        if (fs.existsSync(finalDir)) {
            const backup = `${finalDir}.old-${Date.now()}-${process.pid}`;
            fs.renameSync(finalDir, backup);
            try {
                fs.renameSync(tmpDir, finalDir);
                tmpDir = null;
                fs.rmSync(backup, { recursive: true, force: true });
            } catch (renameErr) {
                if (!fs.existsSync(finalDir) && fs.existsSync(backup)) {
                    fs.renameSync(backup, finalDir);
                }
                throw renameErr;
            }
        } else {
            fs.renameSync(tmpDir, finalDir);
            tmpDir = null;
        }

        logger.info('m4_archive_captured', {
            trade_date: tradeDate,
            archive_dir: finalDir,
            capture_status: manifest.capture_status,
            admission_status: manifest.admission_status,
            read_at: readAt,
            write_succeeded_at: writeSucceededAt,
            reasons: manifest.reasons,
        });
        return {
            ok: true,
            captureStatus: 'captured',
            admissionStatus: manifest.admission_status,
            archiveDir: finalDir,
            manifestPath,
            manifest,
            reasons: manifest.reasons,
        };
    } catch (err) {
        if (tmpDir !== null) {
            try {
                fs.rmSync(tmpDir, { recursive: true, force: true });
            } catch {
                // ignore cleanup failure
            }
        }
        const failureReason = err instanceof Error ? err.message : String(err);
        const failureManifest = writeFailureManifest(root, {
            trade_date: tradeDate,
            fixture_kind: 'real',
            source: 'app-api build-market-insight upsert 后自动留档',
            nominal_cutoff: M4_NOMINAL_CUTOFF,
            write_succeeded_at: writeSucceededAt,
            read_at: readAt,
            state_computed_at: stateComputedAt,
            payload_computed_at: payloadComputedAt,
            state_row_version: stateRowVersion,
            payload_row_version: payloadRowVersion,
            failure_reason: failureReason,
            reasons: [failureReason],
        });
        try {
            logger.error('m4_archive_failed', {
                trade_date: tradeDate,
                failure_reason: failureReason,
                write_succeeded_at: writeSucceededAt,
                read_at: readAt,
                failure_manifest: failureManifest,
            });
        } catch {
            // 日志失败也不能阻断主链
        }
        return {
            ok: false,
            captureStatus: 'failed',
            admissionStatus: 'rejected',
            failureReason,
            manifestPath: failureManifest ?? undefined,
            reasons: [failureReason],
        };
    }
}

/**
 * upsert + 自动留档：**同一个 client** 先写 market_insight_daily（RETURNING computed_at），
 * 成功后再执行归档读取；归档失败不抛异常，不影响主链。
 */
export async function writeMarketInsightAndArchive(
    client: PoolClient,
    input: M4WriteInput,
    options: {
        archiveRoot?: string | null;
        logger?: M4ArchiveLogger;
        readAtClock?: () => string;
    } = {},
): Promise<M4ArchiveResult> {
    const upsert = await client.query<{ computed_at: string }>(
        `INSERT INTO market_insight_daily (trade_date, payload, spec_version)
         VALUES ($1::date, $2::jsonb, $3)
         ON CONFLICT (trade_date) DO UPDATE
            SET payload = EXCLUDED.payload,
                spec_version = EXCLUDED.spec_version,
                computed_at = now()
         RETURNING computed_at::text AS computed_at`,
        [input.tradeDate, JSON.stringify(input.payload), input.specVersion],
    );
    const upsertComputedAt = String(upsert.rows[0]?.computed_at ?? '');
    if (upsertComputedAt === '') {
        throw new Error('market_insight_daily upsert 未返回 computed_at');
    }
    const archiveRoot =
        options.archiveRoot === undefined ? resolveM4ArchiveRoot() : options.archiveRoot;
    return archiveMarketInsightAfterUpsert({
        client,
        tradeDate: input.tradeDate,
        upsertComputedAt,
        archiveRoot,
        logger: options.logger,
        readAtClock: options.readAtClock,
    });
}
