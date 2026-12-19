import {createHash,randomUUID} from 'node:crypto';
import {mkdtempSync} from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import type {RepaymentDrill,RepaymentOffers,RepaymentSeries} from '@datapilot/contracts';
import {repoRoot} from '../src/paths.js';
import {createTestRuntime,type TestRuntime} from './helpers.js';
const fromScript=(file:string)=>import(pathToFileURL(path.join(repoRoot,'scripts',file)).href);
const fixture=await fromScript('repayment-seed.mjs'),ratio=await fromScript('ratio-seed.mjs');
const sha=(x:string)=>createHash('sha256').update(x).digest('hex');
const pots=['pair_ratio_definitions','pair_ratio_receipts','metric_local_publications','audit_events','project_events','tasks','permission_grants'];

describe('0.9.6 双表累计回款分析 · 从原回执取证',()=>{
  let rt:TestRuntime;
  beforeEach(async()=>{
    const root=mkdtempSync(path.join(repoRoot,'evidence','codex','checks','repayment-analysis-'));
    rt=await createTestRuntime({}, {dataRoot:root,cleanup:false});
  });
  afterEach(async()=>{if(rt)await rt.close();});
  const packet=(url:string,payload?:object,headers?:Record<string,string>)=>rt.app.inject({
    url,payload,method:payload===undefined?'GET':'POST',headers:{'idempotency-key':randomUUID(),
      ...(Buffer.isBuffer(payload)?{'content-type':'application/octet-stream'}:{}),...headers}
  });
  async function api(url:string,payload?:object,status?:number){
    const result=await packet(url,payload);
    if(status!==undefined)expect(result.statusCode,url+' '+result.body.slice(0,420)).toBe(status);
    else expect(result.statusCode,url+' '+result.body.slice(0,420)).toBeLessThan(300);
    return result.statusCode<400?result.json().data:result.json().error;
  }
  const counts=(p:string)=>pots.map(t=>Number(rt.db.db.prepare('SELECT count(*) AS n FROM '+t+' WHERE project_id=?').get(p)!.n));

  it('累计截止日、独立复算、JSON/HTML 与分组下钻使用同一组原回执，完全不写入',async()=>{
    const s=await fixture.seedRepaymentAnalysis(api,repoRoot),before=counts(s.p);
    const offers:RepaymentOffers=await api(s.analysis);
    expect(offers.items.map(x=>x.asOf)).toEqual(['2026-06-30','2026-07-31']);
    expect(offers.items[0]!.cohortHash).toBe(offers.items[1]!.cohortHash);
    const input={receipts:[s.july.ref,s.june.ref],group:null};
    const result:RepaymentSeries=await api(s.analysis+'/series',input);
    const {viewHash,groups:_choices,groupCount:_count,...payload}=result;
    expect(viewHash).toBe(sha(JSON.stringify(payload)));
    expect(result.points.map(x=>[x.asOf,x.value?.contractYuan,x.value?.receiptYuan,x.value?.percent,x.basis])).toEqual([
      ['2026-06-30','180.00','52.00','28.89','aligned'],['2026-07-31','180.00','62.00','34.44','aligned']
    ]);
    for(const [v,x] of [[result.points[0],s.june],[result.points[1],s.july]] as const){
      expect(v?.value).toEqual(x.trial.total);expect(v?.reference).toEqual(x.trial.reference.total);expect(v?.ref).toEqual(x.ref);
      expect(v?.auditId).toBe(x.receipt.summary.auditId);
    }
    const req={series:s.series,viewHash};
    const json=await api(s.analysis+'/report',{...req,format:'json'});
    expect(JSON.parse(json.body)).toEqual({...payload,viewHash});
    expect(JSON.parse(json.body)).not.toHaveProperty('groups');
    const html=await api(s.analysis+'/report',{...req,format:'html'});
    for(const v of ['28.89%','34.44%','180.00 元',s.june.ref.fingerprint,s.july.ref.definitionHash,s.left.versionId,s.right.versionId])
      expect(html.body).toContain(v);
    expect(html.body).toContain("default-src 'none'");expect(html.body).not.toContain('<script');
    expect(html.body).not.toContain('P003');expect(html.body).not.toContain('SELECT ');
    const group={receipts:s.series.receipts,group:'001'},subset:RepaymentSeries=await api(s.analysis+'/series',group);
    expect(subset.points.map(x=>x.value?.percent)).toEqual(['33.33','40.00']);
    const payload0={receipt:s.july.ref,group:'001'};
    const drill:RepaymentDrill=await api(s.analysis+'/drill',payload0);
    expect(drill.total).toBe(2);expect(drill.nextOffset).toBeNull();
    const row=drill.rows.find(x=>x.value.key==='C002')!;
    expect(row.reference.receiptYuan).toBe('10.00');
    const c=row.coordinates.find(x=>x.label==='P003')!;
    expect(c).toMatchObject({part:1,row:4,versionId:s.right.versionId});
    const raw=await api(s.analysis+'/rows',{...payload0,contract:'C002',selection:[c]});
    expect(raw.items[0]).toMatchObject({status:'present',coordinate:c});
    expect(raw.items[0].values).toContainEqual({field:'col_amount',raw:'10.00',truncated:false});
    expect(counts(s.p)).toEqual(before);
  });

  it('缺失、无分组、零分母、真实零和有退款等情况逐期保留，不补造或把零改空',async()=>{
    const s=await ratio.seedRatio(api,repoRoot,{
      contracts:'contract_id,subject_id,amount,start_day\nC1,ZERO,100,2026-06-01\nC2,MISS,50,2026-06-02\nC3,D0,0,2026-06-02\nC4,NEW,20,2026-07-10\nC5,NEG,50,2026-06-07\n',
      receipts:'receipt_id,contract_id,amount,paid_day\nP1,C1,0,2026-06-05\nP2,C2,12,2026-07-05\nP3,C3,5,2026-06-23\nP4,C4,10,2026-07-20\nP5,C5,-3,2026-06-15\n'
    });
    const from='/api/v1/projects/'+s.p+'/metrics/analysis/repayment';
    const j=await fixture.saveAnalysisPeriod(api,s,'2026-06-30','六月',{noReceipts:'missing'}),
      k=await fixture.saveAnalysisPeriod(api,s,'2026-07-31','七月',{noReceipts:'missing'});
    const before=counts(s.p);
    async function group(name:string|null){
      const out:RepaymentSeries=await api(from+'/series',{receipts:[j.ref,k.ref],group:name});
      return out.points.map(x=>[x.valueState,x.value?.percent,x.value?.receiptYuan]);
    }
    expect(await group(null)).toEqual([['incomplete',null,'2.00'],['verified','10.91','24.00']]);
    expect(await group('MISS')).toEqual([['incomplete',null,null],['verified','24.00','12.00']]);
    expect(await group('ZERO')).toEqual([['verified','0.00','0.00'],['verified','0.00','0.00']]);
    expect(await group('D0')).toEqual([['undefined-ratio',null,'5.00'],['undefined-ratio',null,'5.00']]);
    expect(await group('NEG')).toEqual([['verified','-6.00','-3.00'],['verified','-6.00','-3.00']]);
    expect(await group('NEW')).toEqual([['missing-group',undefined,undefined],['verified','50.00','10.00']]);
    expect(counts(s.p)).toEqual(before);
  });

  it('项目、截止日、范围及口径严格绑定；错误请求、未运行和跨日原行不写入',async()=>{
    const s=await fixture.seedRepaymentAnalysis(api,repoRoot);
    const changed=await fixture.saveAnalysisPeriod(api,s,'2026-07-31','不同开始日',{from:'2026-06-02'});
    const policy=await fixture.saveAnalysisPeriod(api,s,'2026-07-31','无流水保留缺失',{noReceipts:'missing'});
    const noRun=await fixture.saveAnalysisPeriod(api,s,'2026-06-29','尚未复算',{},false);
    const repeat=(await api(s.archive+'/'+s.june.definition.id+'/execute',
      {definitionHash:s.june.definition.definitionHash,requestId:randomUUID()},201)).receipt;
    const other=await fixture.seedRepaymentAnalysis(api,repoRoot);
    const before=counts(s.p),there=counts(other.p);
    const map=(refs:object[])=>({receipts:refs,group:null});
    const from=s.analysis+'/series';
    for(const ref of [changed.ref,policy.ref,fixture.analysisRef(repeat)])
      await api(from,map([s.june.ref,ref]),400);
    await api(from,map([s.june.ref,s.june.ref]),400);
    await api(from,map([]),400);
    await api(from,map(Array(9).fill(s.june.ref)),400);
    await api(from,{...map([s.june.ref]),from:'2026-06-01'},400);
    await api(from,map([s.june.ref,other.july.ref]),404);
    await api(from,map([{...s.july.ref,receiptHash:'a'.repeat(64)}]),409);
    await api(from,map([{...s.july.ref,definitionHash:'d'.repeat(64)}]),409);
    await api(from,map([{...s.july.ref,definitionId:noRun.definition.id,definitionHash:noRun.definition.definitionHash}]),404);
    const drill:RepaymentDrill=await api(s.analysis+'/drill',{receipt:s.july.ref,group:'001'});
    const c=drill.rows.flatMap(x=>x.coordinates).find(x=>x.label==='P003')!;
    await api(s.analysis+'/rows',{receipt:s.june.ref,group:'001',contract:'C002',selection:[c]},400);
    await api(s.analysis+'/rows',{receipt:s.july.ref,group:'003',contract:'C002',selection:[c]},404);
    await api(s.analysis+'/drill',{receipt:other.june.ref,group:'001'},404);
    const foreign=await packet(s.analysis,undefined,{'sec-fetch-site':'cross-site'});
    expect(foreign.statusCode).toBe(403);expect(foreign.headers['cache-control']).toBe('no-store');
    expect(counts(s.p)).toEqual(before);expect(counts(other.p)).toEqual(there);
  });

  it('签认重定版只改历史状态；旧视图不能导出成新视图，已重新确认的历史报告仍可下载',async()=>{
    const s=await fixture.seedRepaymentAnalysis(api,repoRoot);
    const before:RepaymentSeries=await api(s.analysis+'/series',s.series);
    await s.sign(s.left,'col_amount','万元',2);
    const tally=counts(s.p);
    await api(s.analysis+'/report',{series:s.series,viewHash:before.viewHash,format:'json'},409);
    const now:RepaymentSeries=await api(s.analysis+'/series',s.series);
    expect(now.viewHash).not.toBe(before.viewHash);
    expect(now.points.every(x=>x.basis==='drift'&&x.basisReason)).toBe(true);
    expect(now.points.map(x=>x.value)).toEqual(before.points.map(x=>x.value));
    const copy=await api(s.analysis+'/report',{series:s.series,viewHash:now.viewHash,format:'html'});
    expect(copy.body.match(/依据已变 · 历史回执/g)).toHaveLength(2);
    expect(copy.body).toContain('34.44%');
    expect(counts(s.p)).toEqual(tally);
  });

  it('可打印 HTML 对回执名和分组原文转义，无运行代码或原始流水暴露',async()=>{
    const s=await ratio.seedRatio(api,repoRoot,{
      contracts:'contract_id,subject_id,amount,start_day\nA,<svg onload=bad>,10,2026-06-01\n',
      receipts:'receipt_id,contract_id,amount,paid_day\nR,A,1,2026-06-18\n'
    });
    const x=await fixture.saveAnalysisPeriod(api,s,'2026-06-30','<script>no</script>');
    const root=s.metrics+'analysis/repayment',series={receipts:[x.ref],group:'<svg onload=bad>'};
    const r=await api(root+'/series',series),out=await api(root+'/report',{series,viewHash:r.viewHash,format:'html'});
    expect(out.body).toContain('&lt;script&gt;no&lt;/script&gt;');expect(out.body).toContain('&lt;svg onload=bad&gt;');
    expect(out.body).not.toMatch(/<script|<svg onload/u);expect(out.body).toContain('10.00%');
  });
});
