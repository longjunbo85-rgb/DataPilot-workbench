import {createHash,randomUUID} from 'node:crypto';
import {mkdtempSync} from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import type {TripleRepaymentDetail,TripleRepaymentOffers,TripleRepaymentSeries} from '@datapilot/contracts';
import {repoRoot} from '../src/paths.js';
import {AssetService} from '../src/modules/assets/service.js';
import {createTestRuntime,type TestRuntime} from './helpers.js';

const f=await import(pathToFileURL(path.join(repoRoot,'scripts','triple-repayment-seed.mjs')).href);
const sha=(x:unknown)=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const tables=['metric_registry_definitions','metric_registry_receipts','metric_registry_reviews','audit_events',
  'project_events','tasks','permission_grants','metric_local_publications'];

describe('三表累计分析 · 两条独立路径和来源封存',()=>{
  let rt:TestRuntime;
  beforeEach(async()=>{
    const root=mkdtempSync(path.join(repoRoot,'evidence','codex','checks','triple-repayment-'));
    rt=await createTestRuntime({}, {dataRoot:root,cleanup:false});
  });
  afterEach(async()=>{vi.restoreAllMocks();if(rt)await rt.close();});
  async function api(url:string,payload?:object,status?:number){
    const result=await rt.app.inject({url,payload,method:payload===undefined?'GET':'POST',
      headers:{'idempotency-key':randomUUID(),...(Buffer.isBuffer(payload)?{'content-type':'application/octet-stream'}:{})}});
    if(status!==undefined)expect(result.statusCode,url+' '+result.body.slice(0,520)).toBe(status);
    else expect(result.statusCode,url+' '+result.body.slice(0,520)).toBeLessThan(300);
    return result.statusCode<400?result.json().data:result.json().error;
  }
  const tally=(p:string)=>tables.map(t=>Number(rt.db.db.prepare('SELECT count(*) AS n FROM '+t+' WHERE project_id=?').get(p)!.n));

  it('原三表 v1/v2 同一口径：两期逐主体计算、原输入与独立数值一致；没有可证明物理行时拒绝还原；报告与页面相同',async()=>{
    const s=await f.seedTripleAnalysis(api,repoRoot),before=tally(s.p);
    const spy=vi.spyOn(AssetService.prototype,'iterateVersionRows').mockImplementation(()=>{throw Error('analysis must not rescan');});
    const offers:TripleRepaymentOffers=await api(s.analysis);
    expect(offers.items.map(x=>[x.revision,x.state])).toEqual([[1,'eligible'],[2,'eligible']]);
    const q0={...s.series,subjectId:null};
    const prepare:TripleRepaymentSeries=await api(s.analysis+'/series',q0);
    expect(prepare.subjects).toEqual(['001','002','003']);
    expect(prepare.points.map(x=>[x.valueState,x.value])).toEqual([['choose-subject',null],['choose-subject',null]]);
    await api(s.analysis+'/report',{series:q0,viewHash:prepare.viewHash,format:'json'},400);
    const result:TripleRepaymentSeries=await api(s.analysis+'/series',{...s.series,receipts:s.series.receipts.toReversed()});
    expect(result.points.map(v=>[v.asOf,v.ref.revision,v.value?.contractYuan,v.value?.receiptYuan,v.value?.percent,
      v.supersededRevision,v.basis])).toEqual([
      ['2026-06-30',1,'150.00','50.00','33.33',true,'aligned'],['2026-07-31',2,'150.00','60.00','40.00',false,'aligned']
    ]);
    expect(result.points.every(v=>sha(v.value)===sha(v.reference))).toBe(true);
    expect(result.cohort.sources.map(v=>v.versionId)).toEqual([s.assets.hosts.versionId,s.assets.contracts.versionId,s.assets.receipts.versionId]);
    expect(result.cohort.relationshipHashes).toEqual(s.july.trial.relationshipHashes);
    const {subjectCount:_qty,subjects:_subjects,viewHash,...body}=result;
    expect(viewHash).toBe(sha(body));
    const evidence:TripleRepaymentDetail=await api(s.analysis+'/detail',{receipt:s.series.receipts[1],subjectId:'001'});
    expect(evidence.point).toEqual(result.points[1]);
    expect(evidence.rowProvenance.status).toBe('no-certified-coordinates');expect(evidence).not.toHaveProperty('coordinates');
    expect(evidence.sources).toEqual(result.cohort.sources);
    await api(s.analysis+'/rows',{receipt:s.series.receipts[1],subjectId:'001'},404);
    const file=await api(s.analysis+'/report',{series:s.series,viewHash,format:'json'});
    expect(JSON.parse(file.body)).toEqual({...body,viewHash});expect(file.body).not.toContain('"subjects": [');
    expect(file.body).not.toContain('contract_id =');expect(file.body).not.toContain('"subjectId": "003"');
    const html=await api(s.analysis+'/report',{series:s.series,viewHash,format:'html'});
    for(const v of ['33.33%','40.00%',s.assets.receipts.versionId,s.series.receipts[0].fingerprint,s.series.receipts[1].evidenceHash])
      expect(html.body).toContain(v);
    expect(html.body).toContain("default-src 'none'");expect(html.body).not.toContain('P003');
    expect(spy).not.toHaveBeenCalled();expect(tally(s.p)).toEqual(before);
  });

  it('零分母留空、保留零元，不输出虚构总计；缺签、教学、未运行三个状态均不能当作候选',async()=>{
    const s=await f.seedTripleAnalysis(api,repoRoot);
    const z:TripleRepaymentSeries=await api(s.analysis+'/series',{...s.series,subjectId:'002'});
    expect(z.points.map(p=>[p.valueState,p.value?.contractYuan,p.value?.receiptYuan,p.value?.percent])).toEqual([
      ['undefined-ratio','0.00','0.00',null],['undefined-ratio','0.00','0.00',null]
    ]);
    await api(s.analysis+'/series',{...s.series,subjectId:'不在原回执'},404);
    const voidDef=await f.triplePeriod(api,s,{asOf:'2026-06-29'},null,'尚未复算',false);
    const wrong=await f.triplePeriod(api,s,{mode:'detail-join'},null,'教学错例');
    const one=await f.tripleSeed(api,repoRoot,{omit:'receipts.col_paid_day'});
    const scant=await f.triplePeriod(api,one,{},null,'故意缺日期签认');
    expect(scant.trial.verified).toBe(true);expect(scant.trial.eligibleForReview).toBe(false);
    expect((await api(one.analysis)).items[0]).toMatchObject({revision:1,state:'unverified',receipt:null});
    const list:TripleRepaymentOffers=await api(s.analysis);
    expect(list.items.find(x=>x.definitionId===voidDef.definition.id)).toMatchObject({state:'unrun',receipt:null});
    expect(list.items.find(x=>x.definitionId===wrong.definition.id)).toMatchObject({state:'not-contract-grain',receipt:null});
    const unsupported={kind:'triple',definitionId:wrong.definition.id,revision:wrong.definition.revision,
      definitionHash:wrong.definition.definitionHash,receiptId:wrong.receipt.id,fingerprint:wrong.receipt.fingerprint,evidenceHash:'c'.repeat(64)};
    await api(s.analysis+'/series',{receipts:[unsupported],subjectId:'001'},409);
  });

  it('将项目、期间、输入和版本锁定；同日两份、另一起日、伪指纹、他项目和错误类型一律拒绝',async()=>{
    const s=await f.seedTripleAnalysis(api,repoRoot),other=await f.seedTripleAnalysis(api,repoRoot);
    const edit=await f.triplePeriod(api,s,{from:'2026-06-02',asOf:'2026-07-31'},null,'不同起日');
    const dup=await f.triplePeriod(api,s,{},null,'另一份六月回执');
    const before=tally(s.p),there=tally(other.p);
    const options:TripleRepaymentOffers=await api(s.analysis);
    const changed=options.items.find(x=>x.definitionId===edit.definition.id)!.receipt!.ref;
    const sameDate=options.items.find(x=>x.definitionId===dup.definition.id)!.receipt!.ref;
    const [first,last]=s.series.receipts;
    const input=(refs:object[])=>({receipts:refs,subjectId:'001'});
    await api(s.analysis+'/series',input([first,last,changed]),400);
    await api(s.analysis+'/series',input([first,sameDate]),400);
    await api(s.analysis+'/series',input([first,first]),400);
    await api(s.analysis+'/series',input([first,other.series.receipts[1]]),404);
    await api(s.analysis+'/series',input([{...first,evidenceHash:'0'.repeat(64)}]),409);
    await api(s.analysis+'/series',input([{...first,fingerprint:'0'.repeat(64)}]),409);
    await api(s.analysis+'/series',input([{...first,revision:2}]),404);
    await api(s.analysis+'/series',input([{...first,kind:'ratio'}]),400);
    await api(s.analysis+'/detail',{receipt:first,subjectId:'001',coordinate:{row:1}},400);
    expect(tally(s.p)).toEqual(before);expect(tally(other.p)).toEqual(there);
  });

  it('改签单位后旧视图不重新发布；定版可查历史，但不同封存签认不得作为一条趋势',async()=>{
    const s=await f.seedTripleAnalysis(api,repoRoot),old:TripleRepaymentSeries=await api(s.analysis+'/series',s.series);
    await s.sign(s.assets.contracts,'col_amount','万元',2);
    const checked=tally(s.p);
    await api(s.analysis+'/report',{series:s.series,viewHash:old.viewHash,format:'json'},409);
    const past:TripleRepaymentSeries=await api(s.analysis+'/series',s.series);
    expect(past.points.every(p=>p.basis==='drift')).toBe(true);
    expect(past.points.map(p=>p.value)).toEqual(old.points.map(p=>p.value));
    expect(tally(s.p)).toEqual(checked);
    await api(s.analysis+'/report',{series:s.series,viewHash:past.viewHash,format:'html'},200);
    await s.sign(s.assets.contracts,'col_amount','元',4);
    const changed=await f.triplePeriod(api,s,{asOf:'2026-08-31'},s.july.definition,'重签后的口径');
    const list:TripleRepaymentOffers=await api(s.analysis);
    const newRef=list.items.find(p=>p.asOf==='2026-08-31')!.receipt!.ref;
    expect(newRef.revision).toBe(changed.definition.revision);
    await api(s.analysis+'/series',{...s.series,receipts:[s.series.receipts[0],newRef]},400);
  });
});
