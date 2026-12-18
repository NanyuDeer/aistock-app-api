import test from 'node:test';
import assert from 'node:assert/strict';
import { bindReport, closedBars, submission } from '../refutation';

test('only closed candles are visible, never aggregate values from later bars', () => {
    const bar = {t:'2026-11-09 10:00',o:15.6,h:16.11,l:14.94,c:14.95,v:75235};
    const cutoff = Date.parse('2026-11-09T02:00:00Z');
    const content = closedBars({kline:[bar,{...bar,t:'2026-11-09 10:30',c:999}],vol_ratio:999},cutoff);
    assert.match(content,/15.6/);
    assert.doesNotMatch(content,/999|10:30/);
    assert.equal(closedBars({kline:[bar]},cutoff-1),'');
    assert.equal(closedBars({kline:[{}]},cutoff),'');
});

const id = '2fdedc13-a9b2-440c-8059-8a97b674aac5';
const now = new Date('2026-12-16T01:00:00Z');
const t = now.toISOString();
const source = {source_id:'cls:1',provider:'cls',kind:'news',title:'公告',content_excerpt:'内容',
    captured_at:now,occurred_at:now,payload:{}};
const claim = {claim_id:id,verdict:'weakened',reason:'证据有限',evidence_ids:['cls:1'],alternative:null,invalid_if:null};
const input = {run_id:id,result_id:id,event_id:'event',snapshot_id:id,engine_version:'stock-refutation-v1',
    model:'test',result:{overall_verdict:'weakened',overall_reason:'证据有限',evidence_ids:['cls:1'],claim_refutations:[claim],
        coverage:{total:1,admitted:1,start:t,end:t,cutoff:t,excluded:{}}}};
const report = submission.parse(input).result!;
const candidates = [{candidateId:id,verdict:'原句'}];

test('attaches only frozen evidence and persisted statements', () => {
    const saved = bindReport(report,[source],now,now,candidates,id);
    assert.equal(saved.claim_refutations[0].statement,'原句');
    assert.equal(saved.evidence[0].content,'内容');
    assert.equal(submission.safeParse({...input,result:{...input.result,evidence:[]}}).success,false);
});
test('rejects search, duplicate, future and unverified sources', () => {
    for (const sources of [[{...source,provider:'search'}],[source,source],
        [{...source,captured_at:new Date(+now+1)}],[{...source,payload:{reason:'published_at_precision_unverified'}}]]) {
        assert.throws(() => bindReport(report,sources,now,now,candidates,id));
    }
});
test('rejects unknown original, fabricated reference or inconsistent verdict', () => {
    assert.throws(() => bindReport(report,[source],now,now,[],id));
    assert.throws(() => bindReport({...report,evidence_ids:['fake']},[source],now,now,candidates,id));
    assert.throws(() => bindReport({...report,overall_verdict:'upheld'},[source],now,now,candidates,id));
});
