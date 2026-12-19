import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import AdmZip from 'adm-zip';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PairRatioDefinition, PairRatioQuery, PairRatioReceipt, PairRatioReport } from '@datapilot/contracts';
import { repoRoot } from '../src/paths.js';
import { createTestRuntime, type TestRuntime } from './helpers.js';

const fromScript=(file:string)=>import(pathToFileURL(path.join(repoRoot,'scripts',file)).href);
const fixture=await fromScript('ratio-seed.mjs');
const archives=await fromScript('check-pair-ratio-isolated.mjs');
const projects='/api/v1/projects',index='history/metric-artifacts/index.json',manifest='manifest.json';
const digest=(body:Buffer)=>createHash('sha256').update(body).digest('hex');
const json=(x:unknown)=>Buffer.from(JSON.stringify(x));
const pins={contracts:['contract_id','subject_id','amount','start_day'],receipts:['receipt_id','contract_id','amount','paid_day']};
const csv=(kind:keyof typeof pins,rows:string[])=>pins[kind].join(',')+'\n'+rows.join('\n')+'\n';

describe('preview.8 合同-流水比率：真实签认、独立复算与只读迁入',()=>{
  let rt:TestRuntime,root:string;
  beforeEach(async()=>{
    root=mkdtempSync(path.join(repoRoot,'evidence','codex','checks','pair-ratio-registry-'));
    rt=await createTestRuntime({}, {dataRoot:root,cleanup:false});
  });
  afterEach(async()=>{if(rt)await rt.close();});
  function packet(url:string,payload?:object,key:string=randomUUID()) {
    return rt.app.inject({url,method:payload===undefined?'GET':'POST',payload,headers:{'idempotency-key':key,
      ...(Buffer.isBuffer(payload)?{'content-type':url.startsWith(projects+'/restores')?'application/zip':'application/octet-stream'}:{})}});
  }
  async function api(url:string,payload?:object,status?:number,key?:string) {
    const response=await packet(url,payload,key);
    const why=url+' '+response.body.slice(0,650);
    if(status!==undefined)expect(response.statusCode,why).toBe(status);
    else expect(response.statusCode,why).toBeLessThan(300);
    return response.statusCode<400?response.json().data:response.json().error;
  }
  async function raw(url:string) {
    const r=await packet(url);
    expect(r.statusCode,url).toBe(200);
    expect(r.headers['cache-control']).toBe('no-store');
    return r.rawPayload;
  }
  const seed=(x?:object)=>fixture.seedRatio(api,repoRoot,x);
  const tally=(p:string)=>{
    return ['pair_ratio_definitions','pair_ratio_receipts','pair_metric_definitions','pair_metric_receipts','tasks',
      'permission_grants','metric_local_publications','audit_events','project_events']
      .map(t=>Number(rt.db.db.prepare('SELECT count(*) AS n FROM '+t+' WHERE project_id=?').get(p)!.n));
  };
  const backup=async(project:string)=>{
    const b=await api(project+'/backups',{},201);
    const r=await packet(project+'/backups/'+b.id+'/download');
    expect(r.statusCode).toBe(200);expect(digest(r.rawPayload)).toBe(b.sha256);
    return r.rawPayload;
  };
  const savedBody=(d:PairRatioDefinition)=>({requestId:randomUUID(),definitionHash:d.definitionHash});
  const certificate=(r:PairRatioReport)=>{ const {fingerprint,...proof}=r;expect(digest(json(proof))).toBe(fingerprint);return proof; };

  it('June / June-July 金标比率、合同只计一次、同额异合同不合并；七月不套用六月合同，试算无写入',async()=>{
    const s=await seed(),before=tally(s.p);
    const june:PairRatioReport=await api(s.check,s.query,200);
    fixture.verifyRatioMath(june);
    certificate(june);
    const july:PairRatioReport=await api(s.check,{...s.query,asOf:'2026-07-31'},200);
    fixture.verifyRatioMath(july,true);
    expect(july.fingerprint).not.toBe(june.fingerprint);
    expect(june.groups.some(g=>g.key==='002')).toBe(false);
    // Reconstruct the known wrong "contract amounts repeated per detailed row". It overstates
    // the denominator for 001 and the total even while receipts remain 52.00.
    const naive=june.trace.reduce((n,row,i)=>n+Math.max(1,row.receipts.length)*Number(june.rows[i]!.contractYuan),0);
    const naive001=june.trace.reduce((n,row,i)=>row.group==='001'?n+Math.max(1,row.receipts.length)*Number(june.rows[i]!.contractYuan):n,0);
    expect([naive001,naive]).toEqual([250,280]);
    expect([june.groups[0]!.contractYuan,june.total.contractYuan]).toEqual(['150.00','180.00']);
    const julOnly:PairRatioReport=await api(s.check,{...s.query,from:'2026-07-01',asOf:'2026-07-31'},200);
    expect(julOnly).toMatchObject({rows:[],groups:[],trace:[],coverageComplete:false,
      total:{contracts:0,receipts:0,percent:null,coverageComplete:false,numeratorStatus:'empty',denominatorStatus:'empty'},
      excluded:{contracts:4,receiptsOutOfPeriod:3,receiptsOutsideCohort:1}});
    const ungrouped:PairRatioReport=await api(s.check,{...s.query,group:null},200);
    expect(ungrouped.groups).toEqual([]);
    expect(ungrouped.total).toEqual(june.total);
    expect(ungrouped.trace.every(x=>x.group===null)).toBe(true);
    expect(tally(s.p)).toEqual(before);
  });

  it('不把缺值当零；零分母、真零、退款及相消可区分；负半分位、正半分位和业务首尾按上海自然日',async()=>{
    const s=await seed({
      contracts:csv('contracts',[
        'C01,a,,2026-06-01','C02,b,20,2026-06-01','C03,c,20,2026-06-01','C04,d,30,2026-06-01',
        'C05,e,20,2026-06-01','C06,f,20,2026-06-04','C07,g,32,2026-06-07','C08,h,32,2026-06-08',
        'C09,i,0,2026-06-08','C10,j,,2026-06-01','C11,j,25,2026-06-01','C12,k,10,2026-06-30'
      ]),
      receipts:csv('receipts',[
        'P01,C01,3.00,2026-06-01','P02,C02,,2026-06-01','P03,C03,4,2026-06-03','P04,C03,,2026-06-03',
        'P05,C05,0,2026-06-05','P06,C06,5,2026-06-06','P07,C06,-5,2026-06-07','P08,C07,-1,2026-06-07',
        'P09,C08,1,2026-06-08','P10,C09,1,2026-06-09','P11,C10,1,2026-06-01','P12,C11,1,2026-06-01',
        'P13,C12,3,2026-06-30','P14,C12,4,2026-07-01'
      ])
    });
    const before=tally(s.p);
    const input={...s.query,noReceipts:'missing'};
    const missing:PairRatioReport=await api(s.check,input);
    const map=Object.fromEntries(missing.rows.map(x=>[x.key,x]));
    expect(map.C01).toMatchObject({contractYuan:null,receiptYuan:'3.00',denominatorStatus:'all-missing',percent:null,coverageComplete:false});
    expect(map.C02).toMatchObject({contractYuan:'20.00',receiptYuan:null,numeratorStatus:'all-missing',percent:null,coverageComplete:false});
    expect(map.C03).toMatchObject({contractYuan:'20.00',receiptYuan:'4.00',numeratorStatus:'partial',percent:null,coverageComplete:false,missingReceipts:1});
    expect(map.C04).toMatchObject({contractYuan:'30.00',receiptYuan:null,numeratorStatus:'no-receipts',percent:null,coverageComplete:false});
    expect(map.C05).toMatchObject({receiptYuan:'0.00',numeratorStatus:'zero',percent:'0.00',coverageComplete:true});
    expect(map.C06).toMatchObject({receiptYuan:'0.00',numeratorStatus:'offset',refunds:1,receipts:2,percent:'0.00',coverageComplete:true});
    expect(map.C07).toMatchObject({receiptYuan:'-1.00',numeratorStatus:'negative',refunds:1,percent:'-3.13',coverageComplete:true});
    expect(map.C08).toMatchObject({receiptYuan:'1.00',percent:'3.13',coverageComplete:true});
    expect(map.C09).toMatchObject({contractYuan:'0.00',denominatorStatus:'zero',receiptYuan:'1.00',percent:null,coverageComplete:true});
    expect(missing.groups.find(x=>x.key==='j')).toMatchObject({contractYuan:'25.00',denominatorStatus:'partial',receiptYuan:'2.00',percent:null,coverageComplete:false});
    expect(map.C12).toMatchObject({contractYuan:'10.00',receiptYuan:'3.00',percent:'30.00'});
    expect(missing).toMatchObject({coverageComplete:false,total:{percent:null,refunds:2},excluded:{receiptsOutOfPeriod:1}});
    const x:PairRatioReport=await api(s.check,{...input,from:'2026-06-30',asOf:'2026-06-30'});
    expect(x.rows.map(y=>[y.key,y.receiptYuan,y.percent])).toEqual([['C12','3.00','30.00']]);
    const confirmed:PairRatioReport=await api(s.check,s.query);
    expect(confirmed.fingerprint).not.toBe(missing.fingerprint);
    expect(confirmed.rows.find(y=>y.key==='C04')).toMatchObject({receiptYuan:'0.00',percent:'0.00',numeratorStatus:'confirmed-zero',coverageComplete:true});
    expect(confirmed.rows.find(y=>y.key==='C02')).toEqual(map.C02);
    expect(confirmed.rows.find(y=>y.key==='C03')).toEqual(map.C03);
    expect(confirmed.total.percent).toBeNull();
    expect(confirmed.coverageComplete).toBe(false);
    expect(tally(s.p)).toEqual(before);
  });

  it('错主体仍可能总额相同：等总额异分组保留不同证据和签名',async()=>{
    const a=await seed();
    const source=fixture.ratioCsv(repoRoot,'contracts').toString('utf8').replace('C002,001,50.00','C002,003,50.00');
    const b=await seed({contracts:source});
    const r:PairRatioReport=await api(a.check,a.query),m:PairRatioReport=await api(b.check,b.query);
    expect(r.total).toEqual(m.total);
    expect(r.groups.map(x=>[x.key,x.contractYuan,x.percent])).toEqual([['001','150.00','33.33'],['003','30.00','6.67']]);
    expect(m.groups.map(x=>[x.key,x.contractYuan,x.percent])).toEqual([['001','100.00','50.00'],['003','80.00','2.50']]);
    expect(r.trace[1]!.group).toBe('001');
    expect(m.trace[1]!.group).toBe('003');
    expect(r.source.left.contentHash).not.toBe(m.source.left.contentHash);
    expect(r.fingerprint).not.toBe(m.fingerprint);
  });

  it('在任何期间过滤之前拦住重复流水号、坏日期、三位小数、负合同和合同前到账，证据不落库',async()=>{
    // The duplicate can sit outside the selected June window. The whole frozen input is validated.
    const src=fixture.ratioCsv(repoRoot,'receipts').toString('utf8');
    const ct=fixture.ratioCsv(repoRoot,'contracts').toString('utf8');
    for(const [options,message] of [
      [{receipts:src+'P001,C003,1.00,2026-07-31\n'},/流水|编号|主键/],
      [{receipts:src+'PA01,C001,1.00,2026-07-32\n'},/日期|自然日/],
      [{receipts:src+'PA01,C001,1.001,2026-07-31\n'},/金额|两位/],
      [{contracts:ct.replace('C001,001,100.00','C001,001,-100.00')},/合同|金额/],
      [{receipts:src+'PA01,C002,1.00,2026-06-04\n'},/生效|预付|早于/]
    ] as const) {
      const s=await seed(options), before=tally(s.p);
      const r=await api(s.check,s.query,422);
      expect(r.code).toBe('VALIDATION_FAILED');
      expect(r.message).toMatch(message);
      expect((await api(s.archive)).items).toEqual([]);
      expect(tally(s.p)).toEqual(before);
    }
  });

  it('授权及输入范围校验：无签认、非元、其他项目、字段复用、无效期间都不能产生可执行口径',async()=>{
    const s=await seed(), other=await seed({rightUnit:'万元'});
    const unsigned=await seed({confirm:false});
    const pre=[tally(s.p),tally(other.p),tally(unsigned.p)];
    for(const [point,query] of [[s.check,other.query],[other.check,other.query],[unsigned.check,unsigned.query],
      [s.check,{...s.query,receiptDate:{...s.query.receiptDate,revision:999}}]]) {
      const r=await packet(point,query);
      expect([404,409],r.body).toContain(r.statusCode);
    }
    for(const q of [
      {...s.query,receiptId:s.query.receiptKey}, {...s.query,group:s.query.contractKey},
      {...s.query,from:'2026-02-30'}, {...s.query,asOf:'2026-05-31'},
      {...s.query,noReceipts:true}, {...s.query,rule:'left-1n-yuan-v1'}, {...s.query,status:'all-effective'}
    ]) {
      const r=await packet(s.check,q);
      expect([400,422],r.body).toContain(r.statusCode);
    }
    const windowed=await seed({window:{leftKey:'col_start_day',rightKey:'col_paid_day',minDays:0,maxDays:366}});
    const r=await packet(windowed.check,windowed.query);
    expect([400,409,422],r.body).toContain(r.statusCode);
    expect(r.json().error.message).toMatch(/窗|关系/);
    expect([tally(s.p),tally(other.p),tally(unsigned.p)]).toEqual(pre);
  });

  it('定义/执行显式保存，冲突和重试不重复；重启、字段重签和换版不会激活旧回执',async()=>{
    const s=await seed(), q=s.query as PairRatioQuery;
    const trial=fixture.verifyRatioMath(await api(s.check,q));
    const create={name:'合成 · 按合同回款比例',query:q,expectedFingerprint:trial.fingerprint,requestId:randomUUID()};
    expect((await api(s.archive)).items).toEqual([]);
    await api(s.archive,{...create,expectedFingerprint:'a'.repeat(64)},409);
    const d:PairRatioDefinition=(await api(s.archive,create,201)).definition;
    expect((await api(s.archive,create,200)).definition).toEqual(d);
    await api(s.archive,{...create,name:'请求重放不能换名称'},409);
    await api(s.archive,{...create,requestId:randomUUID()},409);
    expect((await api(s.archive)).items).toEqual([{definition:d,receipts:[]}]);
    expect(tally(s.p).slice(0,7)).toEqual([1,0,0,0,0,0,0]);
    const run=s.archive+'/'+d.id+'/execute',input=savedBody(d);
    await api(run,{...input,definitionHash:'a'.repeat(64)},409);
    const r:PairRatioReceipt=(await api(run,input,201)).receipt;
    fixture.verifyRatioMath(r.report);
    expect(r.definition).toEqual(d);
    expect(certificate(r.report)).toEqual(certificate(trial));
    expect((await api(run,input,200)).receipt).toEqual(r);
    const next:PairRatioReceipt=(await api(run,savedBody(d),201)).receipt;
    expect([next.summary.id,next.summary.auditId,next.summary.receiptHash].every((x,i)=>
      x!==[r.summary.id,r.summary.auditId,r.summary.receiptHash][i])).toBe(true);
    expect(next.report).toEqual(r.report);
    const receipts=await api(s.archive);
    const hashes=rt.db.db.prepare('SELECT id,report_json FROM pair_ratio_receipts WHERE project_id=? ORDER BY id')
      .all(s.p).map(x=>[x.id,digest(Buffer.from(String(x.report_json)))]);
    expect(hashes).toHaveLength(2);expect(hashes[0]?.[1]).toBe(hashes[1]?.[1]);
    const audit=rt.db.db.prepare('SELECT project_id,safe_metadata FROM audit_events WHERE id=?').get(next.summary.auditId);
    expect(audit?.project_id).toBe(s.p);
    expect(String(audit?.safe_metadata)).toContain(d.id);
    expect(String(audit?.safe_metadata)).not.toMatch(/P001|C001|150\.00/);
    const untouched=tally(s.p);
    await rt.close();rt=await createTestRuntime({}, {dataRoot:root,cleanup:false});
    expect(await api(s.archive)).toEqual(receipts);
    const snap=s.archive+'/'+d.id+'/receipts/'+r.summary.id;
    expect(await api(snap)).toMatchObject({receipt:r,snapshotOnly:true});
    expect(tally(s.p)).toEqual(untouched);
    let catalog=await api(s.catalog);
    expect(catalog.counts).toMatchObject({definitions:1,ratio:1,receipts:2,assistant:0});
    expect(catalog.items[0]).toMatchObject({kind:'ratio',id:d.id,source:'valid',assistant:false});
    await s.sign(s.right,q.receiptDate.key,'',q.receiptDate.revision);
    catalog=await api(s.catalog);
    expect(catalog.items[0]).toMatchObject({source:'drift',assistant:false});
    const previous=tally(s.p);
    await api(s.check,q,409);
    await api(run,input,409);
    await api(run,savedBody(d),409);
    expect(await api(snap)).toMatchObject({receipt:r,snapshotOnly:true});
    expect(tally(s.p)).toEqual(previous);
    await s.asset('ratio-contracts',fixture.ratioCsv(repoRoot,'contracts').toString('utf8').replace('100.00','100.01'),s.left);
    await api(run,savedBody(d),409);
    expect(await api(snap)).toMatchObject({receipt:r,snapshotOnly:true});
    expect(tally(s.p).slice(0,7)).toEqual([1,2,0,0,0,0,0]);
  });

  it('执行提交异常时不留审计或半回执，原请求恢复后可重试；5,001 行完整拒绝',async()=>{
    const s=await seed(),trial=await api(s.check,s.query);
    const d:PairRatioDefinition=(await api(s.archive,{name:'合成提交回滚',query:s.query,
      expectedFingerprint:trial.fingerprint,requestId:randomUUID()},201)).definition;
    const before=tally(s.p),q=savedBody(d),url=s.archive+'/'+d.id+'/execute';
    rt.db.db.exec("CREATE TEMP TRIGGER ratio_abort BEFORE INSERT ON main.pair_ratio_receipts BEGIN SELECT RAISE(ABORT,'simulated ratio rollback'); END;");
    try{
      const r=await packet(url,q);
      expect(r.statusCode).toBeGreaterThanOrEqual(400);
      expect(tally(s.p)).toEqual(before);
    }finally{rt.db.db.exec('DROP TRIGGER temp.ratio_abort');}
    const once=(await api(url,q,201)).receipt;
    expect((await api(url,q,200)).receipt).toEqual(once);
    expect(rt.db.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    const many=Array.from({length:5001},(_,i)=>'C'+(i+1)+',A,1.00,2026-06-01');
    const large=await seed({contracts:csv('contracts',many),receipts:csv('receipts',['R1,C1,0.00,2026-06-01'])});
    const rejects=await api(large.check,large.query,422);
    expect(rejects.message).toMatch(/5,000|5000|上限|行数/);
    expect((await api(large.archive)).items).toEqual([]);
  });

  it('v16 ZIP：旧签认变化不改封存原文；重复报告共用同一对象，恢复后保留版本、坐标和签认但不激活',async()=>{
    const s=await seed(),archived=await fixture.archiveRatio(api,s);
    await s.sign(s.left,'col_amount','元',s.query.contractAmount.revision);
    const captured=tally(s.p), bytes=await backup(s.project);
    const proof=archives.verifyRatioZip(bytes,s,archived);
    expect(proof.objects.size).toBe(2);
    const preview=await api(projects+'/restores/preview',bytes,200);
    expect(preview.metricArtifacts).toMatchObject({ratioDefinitions:1,ratioReceipts:2});
    const key=randomUUID(),input=await api(projects+'/restores',bytes,201,key);
    const target=projects+'/'+input.project.id;
    expect((await api(projects+'/restores',bytes,201,key)).project.id).toBe(input.project.id);
    const item=await archives.verifyRatioReadOnly(api,raw,target,s,archived,proof);
    expect(tally(input.project.id).slice(0,7)).toEqual([0,0,0,0,0,0,0]);
    await api(target+'/metrics/pair-ratio-definitions/'+archived.definition.id+'/execute',savedBody(archived.definition),404);
    const rebind=await packet(target+'/metrics/pair-ratio-definitions',{name:'不能继承执行资格',query:s.query,
      historyId:item.id,expectedFingerprint:archived.trial.fingerprint,requestId:randomUUID()});
    expect([400,409,422],rebind.body).toContain(rebind.statusCode);
    const copy=await backup(target);
    const same=archives.verifyRatioZip(copy,s,archived);
    expect(same.objects).toEqual(proof.objects);
    expect(same.item.origin).toEqual(proof.item.origin);
    expect(same.item.mapped).toEqual(item.mapped);
    const fullIndex=JSON.parse(new AdmZip(copy).readAsText(index));
    expect(fullIndex.items).toHaveLength(1);
    const light=await api(s.project+'/backups?scope=project-light',{},201);
    const lite=(await packet(s.project+'/backups/'+light.id+'/download')).rawPayload;
    const skipped=await api(projects+'/restores/preview',lite);
    expect(skipped.omittedMetricArtifacts).toEqual([{kind:'ratio',projectId:s.p,definitionId:archived.definition.id,
      revision:null,receiptIds:expect.arrayContaining(archived.receipts.map((r:PairRatioReceipt)=>r.summary.id))}]);
    const after=tally(s.p);
    expect(after.slice(0,7)).toEqual(captured.slice(0,7));
    expect(after.slice(7).map((x,i)=>x-captured[i+7]!)).toEqual([2,2]); // only the two intended backup records
    expect(rt.db.db.prepare("SELECT count(*) AS n FROM project_backups WHERE project_id=?").get(s.p)?.n).toBe(2);
    expect(rt.db.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('覆盖不足的回执只是诊断：目录标记阻断，不发布、不给助手或授权入口',async()=>{
    const s=await seed(),q={...s.query,noReceipts:'missing'};
    const trial:PairRatioReport=await api(s.check,q,200);
    expect(trial).toMatchObject({verified:true,published:false,coverageComplete:false,total:{percent:null}});
    const d:PairRatioDefinition=(await api(s.archive,{name:'缺流水诊断',query:q,expectedFingerprint:trial.fingerprint,
      requestId:randomUUID()},201)).definition;
    const execution:PairRatioReceipt=(await api(s.archive+'/'+d.id+'/execute',savedBody(d),201)).receipt;
    expect(execution.summary.coverageComplete).toBe(false);
    expect(execution.report).toEqual(trial);
    const entry=(await api(s.catalog)).items[0];
    expect(entry).toMatchObject({kind:'ratio',assistant:false,verification:'blocked',archive:'unsupported',source:'valid'});
    expect(entry.reason).toContain('覆盖不完整');
    expect(tally(s.p).slice(2,7)).toEqual([0,0,0,0,0]);
    const bytes=await backup(s.project);
    const restored=await api(projects+'/restores',bytes,201);
    const target=projects+'/'+restored.project.id;
    const history=(await api(target+'/backup-metric-artifacts')).items[0];
    expect(history.receipts[0].coverageComplete).toBe(false);
    expect(JSON.parse((await raw(target+'/backup-metric-artifacts/'+history.id+'/receipts/'+history.receipts[0].id+'/download')).toString()))
      .toEqual(trial);
    expect(tally(restored.project.id).slice(0,7)).toEqual([0,0,0,0,0,0,0]);
  });

  it('篡改比率正文、覆盖标记或降级冒充 v15 即使 ZIP 摘要重算也拒绝，目标目录无半成品',async()=>{
    const s=await seed(),original=await fixture.archiveRatio(api,s);
    const bytes=await backup(s.project);
    const footprints=()=>({
      projects:readdirSync(path.join(root,'projects')).sort(),
      rows:['projects','assets','asset_versions','evidence_records','audit_events','project_events','pair_ratio_receipts']
        .map(t=>Number(rt.db.db.prepare('SELECT count(*) AS n FROM '+t).get()!.n))
    });
    const before=footprints();
    async function damaged(change:(z:AdmZip,detail:any,m:any)=>void){
      const z=new AdmZip(bytes),m=JSON.parse(z.readAsText(manifest)),d=JSON.parse(z.readAsText(index));
      change(z,d,m);
      const encoded=json(d);z.updateFile(index,encoded);
      m.metricArtifacts.sha256=digest(encoded);m.metricArtifacts.sizeBytes=encoded.length;
      z.updateFile(manifest,json(m));
      const b=z.toBuffer();
      for(const url of [projects+'/restores/preview',projects+'/restores'])
        expect((await api(url,b,400)).code).toBe('BACKUP_INVALID');
      expect(footprints()).toEqual(before);
    }
    await damaged((_,d)=>{d.items[0].receipts[0].coverageComplete=false;});
    await damaged((_,__,m)=>{m.schemaVersion=15;});
    await damaged((_,d)=>{d.items[0].mapped[0].schemaHash='0'.repeat(64);});
    await damaged((z,d,m)=>{
      const raw=d.items[0].receipts[0], old='history/metric-artifacts/objects/'+raw.sha256+'.json';
      const proof=JSON.parse(z.readAsText(old));
      proof.trace[0].contract.row+=10;
      const changed=json(proof),sha=digest(changed);
      z.deleteFile(old);z.addFile('history/metric-artifacts/objects/'+sha+'.json',changed);
      m.metricArtifacts.totalBytes+=changed.length-raw.sizeBytes;
      for(const r of d.items[0].receipts){r.sha256=sha;r.sizeBytes=changed.length;}
    });
    // The synthetic evidence is internally consistent after recomputing every checksum.
    // ZIP preflight can validate only the archive shape; the restored sealed row store is the
    // independent source that must contradict the impossible physical row index.
    const z=new AdmZip(bytes),m=JSON.parse(z.readAsText(manifest)),idx=JSON.parse(z.readAsText(index));
    const [item]=idx.items,[first]=item.receipts;
    const object=(sha:string)=>'history/metric-artifacts/objects/'+sha+'.json';
    const defPath=object(item.definition.sha256),rawPath=object(first.sha256);
    const {fingerprint:oldFp,...forgedReport}=JSON.parse(z.readAsText(rawPath));
    expect(oldFp).toBe(first.fingerprint);
    forgedReport.trace[0].contract.row=99999;
    const fingerprint=digest(json(forgedReport)),body=json({...forgedReport,fingerprint}),bodyHash=digest(body);
    const {definitionHash:oldDefHash,...def}=JSON.parse(z.readAsText(defPath));
    expect(oldDefHash).toBe(item.origin.definitionHash);
    def.expectedFingerprint=fingerprint;
    const definitionHash=digest(json(def)),defBytes=json({...def,definitionHash}),defHash=digest(defBytes);
    m.metricArtifacts.totalBytes+=body.length-first.sizeBytes+defBytes.length-item.definition.sizeBytes;
    item.definition={sha256:defHash,sizeBytes:defBytes.length};item.origin.definitionHash=definitionHash;
    for(const r of item.receipts){
      const summary={id:r.id,projectId:item.origin.projectId,definitionId:item.origin.definitionId,
        definitionHash,fingerprint,auditId:r.audit.id,createdAt:r.createdAt,coverageComplete:r.coverageComplete};
      r.fingerprint=fingerprint;r.sha256=bodyHash;r.sizeBytes=body.length;r.receiptHash=digest(json(summary));
    }
    z.deleteFile(rawPath);z.deleteFile(defPath);
    z.addFile(object(bodyHash),body);z.addFile(object(defHash),defBytes);
    const newIndex=json(idx);m.metricArtifacts.sha256=digest(newIndex);m.metricArtifacts.sizeBytes=newIndex.length;
    z.updateFile(index,newIndex);z.updateFile(manifest,json(m));
    const consistent=z.toBuffer();
    const warm=await api(projects+'/restores/preview',consistent,200);
    expect(warm.metricArtifacts).toMatchObject({ratioDefinitions:1,ratioReceipts:2});
    const stop=await api(projects+'/restores',consistent,400);
    expect(stop.code).toBe('BACKUP_INVALID');
    expect(stop.message).toMatch(/来源|坐标|原始|记录/);
    expect(footprints()).toEqual(before);
    const persisted=(await api(s.archive)).items;
    expect(persisted[0].definition).toEqual(original.definition);
    expect(persisted[0].receipts).toHaveLength(2);
  });
});
