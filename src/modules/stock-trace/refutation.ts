import { z } from 'zod';

const text = z.string().trim().min(1).max(1000);
const time = z.string().datetime({ offset: true });
const citations = z.array(text).max(100);
const report = z.object({
    overall_verdict: z.enum(['overturned','weakened','upheld','inconclusive']),
    overall_reason: text,
    evidence_ids: citations,
    claim_refutations: z.array(z.object({
        claim_id: z.string().uuid(),
        verdict: z.enum(['overturned','weakened','unknown']),
        reason: text,
        evidence_ids: citations.min(1),
        alternative: text.nullable(),
        invalid_if: z.object({condition: text, window: text, verify_at: time}).strict().nullable(),
    }).strict()).max(50),
    coverage: z.object({
        total: z.number().int().nonnegative(), admitted: z.number().int().nonnegative(),
        excluded: z.record(z.number().int().nonnegative()),
        start: time.nullable(), end: time.nullable(), cutoff: time,
    }).strict(),
}).strict();

export const submission = z.object({
    run_id: z.string().uuid(), result_id: z.string().uuid(), snapshot_id: z.string().uuid(), event_id: text,
    engine_version: z.literal('stock-refutation-v1'), model: text, result: report.nullable(),
}).strict();

const paths = new Map([
    ['trigger_fact/stock_trace_detector','trigger:'], ['quote_fact/tencent_quote','quote:'],
    ['news/cls','cls:'], ['sector_fact/ths','ths-board:'], ['market_fact/tencent_index','market:'],
    ['capital_fact/tushare_moneyflow','capital:'], ['technical_fact/eastmoney_kline','technical:'],
    ['insight_article/ths_limit_up_radar','ths-radar:'],
]);

type Source = {
    source_id: string; provider: string; kind: string; title: string; content_excerpt: string;
    captured_at: Date; occurred_at: Date | null; window_start?: Date; window_end?: Date; payload: unknown;
};

export function closedBars(payload: unknown, cutoff: number): string {
    const rows = (payload as {kline?: unknown})?.kline;
    if (!Array.isArray(rows)) return '';
    const bars: [string, ...number[]][] = [];
    for (const row of rows) {
        if (typeof row?.t !== 'string' || !/^\d{4}-\d\d-\d\d \d\d:\d\d$/.test(row.t)) return '';
        const local = Date.parse(row.t.replace(' ', 'T') + ':00Z');
        if (!Number.isFinite(local) || new Date(local).toISOString().slice(0,16).replace('T',' ') !== row.t) return '';
        if (local - 8 * 3600000 > cutoff) continue;
        const values = [row.o, row.h, row.l, row.c, row.v];
        if (!values.every(Number.isFinite)) return '';
        bars.push([row.t, ...values]);
    }
    if (!bars.length) return '';
    bars.sort((a,b) => a[0].localeCompare(b[0]));
    return '30分钟K线（北京时间结束、开、高、低、收、量）' + JSON.stringify(bars.slice(-16));
}

export function bindReport(data: z.infer<typeof report>, sources: Source[], frozen: Date,
    trigger: Date, candidates: {candidateId: string; verdict: string}[], primary?: string) {
    const eligible = sources.map(s => s.kind === 'technical_fact'
        ? {...s, title: '已结束的30分钟K线', content_excerpt: closedBars(s.payload, Math.min(+trigger, +s.captured_at))}
        : s).filter(s => {
        const prefix = paths.get(s.kind + '/' + s.provider);
        return prefix && s.source_id.startsWith(prefix) && s.occurred_at && s.occurred_at <= trigger
            && s.occurred_at <= s.captured_at && s.captured_at <= frozen
            && (!s.window_end || s.window_end <= trigger && s.window_end <= frozen)
            && (!s.window_start || s.window_start <= (s.window_end || s.occurred_at))
            && (s.kind === 'technical_fact' ? s.content_excerpt : s.title || s.content_excerpt)
            && !JSON.stringify(s.payload ?? {}).includes('published_at_precision_unverified');
    });
    const c = data.coverage;
    const times = eligible.map(s => s.captured_at.getTime());
    if (new Set(sources.map(s => s.source_id)).size !== sources.length
        || c.total !== sources.length || c.admitted !== eligible.length || Date.parse(c.cutoff) !== frozen.getTime()
        || Object.values(c.excluded).reduce((a,b) => a+b,0) !== c.total-c.admitted
        || (times.length ? !c.start || !c.end || Date.parse(c.start) !== Math.min(...times)
            || Date.parse(c.end) !== Math.max(...times) : c.start || c.end)) throw new Error('coverage');
    const ids = new Set([...data.evidence_ids,...data.claim_refutations.flatMap(i => i.evidence_ids)]);
    const evidence = eligible.filter(s => ids.has(s.source_id)).map(s => ({
        source_id:s.source_id, title:s.title, content:s.content_excerpt, captured_at:s.captured_at, occurred_at:s.occurred_at,
    }));
    if (ids.size !== evidence.length || (!data.evidence_ids.length && data.overall_verdict !== 'inconclusive'))
        throw new Error('citation');
    const seen = new Set<string>();
    const issues = data.claim_refutations.map(i => {
        const original = candidates.find(x => x.candidateId === i.claim_id);
        if (!original || seen.has(i.claim_id)) throw new Error('claim');
        seen.add(i.claim_id);
        return {...i, statement:original.verdict};
    });
    const main = issues.find(i => i.claim_id === primary);
    if ((!primary && data.overall_verdict !== 'inconclusive') ||
        (main ? (main.verdict === 'unknown' ? 'inconclusive' : main.verdict) !== data.overall_verdict
            : ['overturned','weakened'].includes(data.overall_verdict))) throw new Error('primary');
    return {...data, claim_refutations:issues, evidence};
}
