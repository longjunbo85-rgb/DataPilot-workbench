import { describe, expect, it } from 'vitest';
import type { AssetDetail, QualityBatch } from '@datapilot/contracts';
import { qualityStep } from '../src/lib/qualityGuide';

const asset = {
  id:'table', projectId:'project', activeVersionId:'v2', recordCount:2, rejectedCount:0,
  completeness:'complete', activeVersion:{version:{id:'v2', versionNumber:2, assetId:'table',
    coverage:{missingParts:0, rejectedRows:0, unreadRanges:[]}}}
} as unknown as AssetDetail;
const record = {
  id:'last', projectId:'project', assetId:'table', assetVersionId:'v2', ruleCount:1,
  status:'completed', finishedAt:'2026-12-17T00:00:00Z', cancelRequestedAt:null,
  counts:{scannedRows:2, rejectedRows:0, issueCount:0, issueRows:0}, progress:{totalRows:2}
} as QualityBatch;
type State = Parameters<typeof qualityStep>[0];
const read=(batch=record, rest:Partial<State>={})=>qualityStep({
  projectId:'project',assetId:'table',asset,batches:[batch],batchId:batch.id,batch,loading:false,
  failed:false,mapped:1,seenBatch:'',...rest
});
describe('任务引导只认当前核对依据',()=>{
  it('限定到当前范围，未声明分片总数时强调范围',()=>{
    expect(read().complete).toBe(true);
    expect(read(record,{asset:{...asset,completeness:'unknown'}}).warning).toContain('仅限');
  });
  it('异常需要实际查看当前批次的来源，不表示修复',()=>{
    const bad={...record,counts:{...record.counts,issueCount:1,issueRows:1}};
    expect(read(bad).complete).toBeFalsy();
    expect(read(bad,{seenBatch:'prior'}).complete).toBeFalsy();
    expect(read(bad,{seenBatch:bad.id})).toMatchObject({complete:false,scanLabel:'扫描完成',note:expect.stringContaining('不表示问题已修复')});
  });
  it('拒绝其他项目、版本、批次及旧结果',()=>{
    for(const context of [{projectId:'x'}, {assetId:'x'}, {batchId:'x'}, {batches:[]}, {loading:true}, {failed:true},
      {batches:[{...record,id:'new',status:'failed'} as QualityBatch,record]}]) expect(read(record,context).complete).toBeFalsy();
    expect(read({...record,assetVersionId:'v1'}).warning).toContain('历史');
  });
  it('失败、排队、取消、未核实或无规则不得宣告完成',()=>{
    for(const status of ['queued','running','failed','cancelled'] as const)expect(read({...record,status}).complete).toBeFalsy();
    for(const more of [{finishedAt:null},{ruleCount:0},{cancelRequestedAt:'2026-12-17T01:00:00Z'}]){
      expect(read({...record,...more}).complete).toBeFalsy();
    }
  });
  it('拒绝行、截断、缺片和范围不完整不按全量无异常处理',()=>{
    for(const counts of [{issueCount:-1},{scannedRows:0},{scannedRows:1},{rejectedRows:1},{truncated:true},{legacyTruncatedStats:true}]){
      expect(read({...record,counts:{...record.counts,...counts}}).complete).toBeFalsy();
    }
    expect(read(record,{asset:{...asset,completeness:'incomplete'}}).warning).toContain('不完整');
    const excluded = structuredClone(asset);
    excluded.activeVersion!.version.coverage.unreadRanges=['2-3'];
    expect(read(record,{asset:excluded}).complete).toBeFalsy();
  });
});

describe('P01 · 扫描、处理、复检各有独立依据',()=>{
  const plan={id:'p',projectId:'project',assetId:'table',assetVersionId:'v1',resultVersionId:'v2',executedAt:'2026-12-18T01:00:00Z',status:'executed',recheck:{assetVersionId:'v2',batchId:'last',after:{batchId:'last',issueCount:0,rowCount:2},coverage:{canConclude:true}}};
  const withPlan = (change: Record<string,unknown>={}) => read(record,{plans:[{...plan,...change} as unknown as NonNullable<State['plans']>[number]]});
  it('当前版本的真实复检与普通扫描、预览不同',()=>{
    expect(withPlan().followUp?.recheck).toContain('复检在本次规则');
    expect(withPlan({status:'previewed',assetVersionId:'v2'}).followUp?.handled).toContain('原表未改');
    expect(read().followUp?.recheck).toContain('未见');
  });
  it('拒绝串项目、历史、删失或相矛盾的复检记录',()=>{
    for (const change of [{projectId:'another'},{assetId:'other'},{resultVersionId:'old'},{executedAt:null},{recheck:null},
      {recheck:{...plan.recheck,batchId:'old'}},{recheck:{...plan.recheck,after:{...plan.recheck.after,issueCount:1}}}]) expect(withPlan(change).followUp?.recheck).toContain('未见');
    expect(withPlan({recheck:{...plan.recheck,coverage:{canConclude:false}}}).followUp?.recheck).toContain('覆盖不足');
  });
  it('问题条目与物理行区分；异常比涉及行数少时不推断为零',()=>{
    const b={...record,counts:{...record.counts,issueCount:3,issueRows:2}};
    expect(read(b,{seenBatch:b.id})).toMatchObject({complete:false,note:expect.stringContaining('3 条异常，涉及 2 行')});
    expect(read({...record,counts:{...record.counts,issueRows:2}}).title).toContain('统计不足');
    expect(read({...b,counts:{...b.counts,truncated:true}},{seenBatch:b.id})).toMatchObject({complete:false,warning:expect.stringContaining('部分')});
  });
});
