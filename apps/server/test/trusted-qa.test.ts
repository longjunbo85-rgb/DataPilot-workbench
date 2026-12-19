import {createHash,randomUUID} from 'node:crypto';
import {mkdtempSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import type {EvidenceCoordinate,ProjectSearchRef,TrustedQaResult,TrustedRepairDetail,TrustedRepairRef} from '@datapilot/contracts';
import {repoRoot} from '../src/paths.js';
import {createTestRuntime,type TestRuntime} from './helpers.js';

const script=(name:string)=>import(pathToFileURL(path.join(repoRoot,'scripts',name)).href);
const {seedCatalog}=await script('catalog-seed.mjs');
const {seedRatio,archiveRatio}=await script('ratio-seed.mjs');
const qa='/knowledge/trusted-qa',original='/knowledge/project-search/reference',repair='/metrics/repair/';
const projects='/api/v1/projects';
const sha=(x:string)=>createHash('sha256').update(x).digest('hex');
const asked='为什么是 150 元，我查出来是 250 元？';
const distinct=(x:TrustedRepairDetail)=>{
  const {coordinates:_coordinates,coordinatesLimited:_limited,reference:_reference,confirmedAt:_at,state:_state,usedForExecution:_used,...payload}=x;
  return payload;
};
function getPointer(o:object,field:string):unknown{
  if(!field.startsWith('/'))throw Error('Not a JSON pointer');
  return field.slice(1).split('/').reduce<unknown>((part,key)=>
    (part as Record<string,unknown>)[key.replaceAll('~1','/').replaceAll('~0','~')],o);
}
describe('preview.11 可信问答 · 只解释精确元数据与真正运行的纠偏证据',()=>{
  let rt:TestRuntime,root:string;
  beforeEach(async()=>{
    root=mkdtempSync(path.join(repoRoot,'evidence','codex','checks','trusted-qa-'));
    rt=await createTestRuntime({}, {dataRoot:root,cleanup:false});
  });
  afterEach(async()=>{if(rt)await rt.close();});
  async function api(url:string,payload?:object,status?:number,headers:Record<string,string>={}){
    const res=await rt.app.inject({url,method:payload===undefined?'GET':'POST',payload,
      headers:{'idempotency-key':randomUUID(),...(Buffer.isBuffer(payload)?{'content-type':'application/octet-stream'}:{}),...headers}});
    if(status===undefined)expect(res.statusCode,url+' '+res.body.slice(0,480)).toBeLessThan(300);
    else expect(res.statusCode,url+' '+res.body.slice(0,480)).toBe(status);
    if(url.includes(qa))expect(res.headers['cache-control']).toBe('no-store');
    return res.statusCode>=400?res.json().error:res.json().data;
  }
  const tallies=()=>['metric_registry_receipts','group_metric_receipts','pair_metric_receipts','pair_ratio_receipts',
    'metric_local_publications','audit_events','tasks','permission_grants','trusted_metric_repair_receipts']
    .map(t=>rt.db.db.prepare('SELECT count(*) AS n FROM '+t).get()!.n);
  const ask=(base:string,extra:object={}):Promise<TrustedQaResult>=>
    api(base+qa,{entry:'explain',question:asked,...extra},200);
  const receive=(base:string,ref:TrustedRepairRef):Promise<TrustedRepairDetail>=>api(base+qa+'/repairs/'+ref.id+'?sha256='+ref.sha256,undefined,200);
  const project=async(name:string)=>projects+'/'+(await api(projects,{name},201)).id;
  async function plan(s:{project:string;triple:{query:object}}){
    const q={...s.triple.query,mode:'detail-join'};
    const before=await api(s.project+'/metrics/verify',q,200);
    const propose=await api(s.project+repair+'diagnose',{query:q,beforeFingerprint:before.fingerprint},200);
    return {before,body:{query:q,beforeFingerprint:before.fingerprint,planHash:propose.planHash,confirmRead:true}};
  }

  it('实际运行基础 A03 三表，用户确认留档；逐个断言 250−100=150、C001 两笔与 C002 50 和原坐标',async()=>{
    const s=await seedCatalog(api,repoRoot),base=s.project;
    const before=tallies();
    const absent=await ask(base,{subjectId:'001'});
    expect(absent).toMatchObject({state:'missing',models:false,usedForExecution:false});
    expect(absent.statements.map(s=>s.text).join(' ')).not.toMatch(/150|250/);
    expect(tallies()).toEqual(before);
    const {body,before:wrong}=await plan(s);
    expect(wrong.rows.find((r:{subjectId:string})=>r.subjectId==='001').contractAmount).toBe('250.00');
    const legacy=await api(base+repair+'verify',body,200);
    expect(legacy).not.toHaveProperty('evidence');
    expect(await api(base+qa+'/repairs',undefined,200)).toMatchObject({items:[],readOnly:true});
    await api(base+repair+'verify',{...body,confirmRead:false,recordEvidence:true},400);
    expect(tallies()).toEqual(before);
    const explicit={...body,recordEvidence:true};
    const result=await api(base+repair+'verify',explicit,200);
    const ref=result.evidence as TrustedRepairRef;
    expect(ref.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect((await api(base+repair+'verify',explicit,200)).evidence).toEqual(ref);
    const frozen=tallies();
    expect(frozen.slice(0,-1)).toEqual(before.slice(0,-1));
    expect(Number(frozen.at(-1))).toBe(1);
    const list=await api(base+qa+'/repairs',undefined,200);
    expect(list.items).toMatchObject([{...ref,from:'2026-06-01',asOf:'2026-06-30',subjects:['001','002','003']}]);
    const detail=await receive(base,ref);
    expect(sha(JSON.stringify(distinct(detail)))).toBe(ref.sha256);
    const download=await rt.app.inject({url:base+qa+'/repairs/'+ref.id+'/download?sha256='+ref.sha256});
    expect(download.statusCode).toBe(200);expect(download.headers['cache-control']).toBe('no-store');
    expect(download.headers['content-disposition']).toMatch(/^attachment/);
    expect(sha(download.body)).toBe(ref.sha256);
    expect(download.json()).toEqual(distinct(detail));
    expect(detail.beforeFingerprint).toBe(wrong.fingerprint);
    expect(detail.afterFingerprint).toBe(result.report.fingerprint);
    expect(detail.state).toBe('historical');
    const s1=detail.subjects.find(v=>v.subjectId==='001')!;
    expect(s1).toMatchObject({before:{contractAmount:'250.00'},after:{contractAmount:'150.00',ratePct:'33.33'},extraAmount:'100.00'});
    expect(s1.contracts.map(c=>[c.id,c.contractAmount,c.receiptCount,c.extraCopies,c.receipts.map(r=>r.id)]))
      .toEqual([['C001','100.00',2,1,['P001','P002']],['C002','50.00',0,0,[]]]);
    const answer=await ask(base,{subjectId:'001',repair:ref});
    expect(answer.state).toBe('historical');
    expect(answer.models).toBe(false);
    const statements=answer.statements.map(x=>x.text).join('\n');
    expect(statements).toContain('250.00 − 100.00 = 150.00 元');
    expect(statements).toMatch(/C001.+2 笔.+多计 1 次/);
    expect(statements).toMatch(/C002.+50.00 元仍参与/);
    expect(statements).not.toMatch(/C003|280\.00/);
    const facts=answer.statements.flatMap(s=>s.values);
    expect(facts).toHaveLength(9);
    for(const v of facts){
      expect(v.basis).toMatchObject({type:'repair',...ref});
      expect(String(getPointer(download.json(),v.field))).toBe(v.value);
    }
    expect(answer.coordinates.map(c=>[c.role,c.label,c.part,c.row])).toEqual([
      ['主体','001',1,2],['合同','C001',1,2],['合同','C002',1,3],['回款','P001',1,2],['回款','P002',1,3]
    ]);
    const raw=await api(base+qa+'/repair-rows',{repair:ref,subjectId:'001',selection:answer.coordinates},200);
    expect(raw.items.every((r:{status:string})=>r.status==='present')).toBe(true);
    expect(raw.items[1].values).toContainEqual({field:'col_amount',raw:'100.00',truncated:false});
    expect(raw.items[2].values).toContainEqual({field:'col_amount',raw:'50.00',truncated:false});
    expect(raw.items[3].values).toContainEqual({field:'col_receipt_id',raw:'P001',truncated:false});
    for(const r of detail.relationships)expect((await api(base+original,{reference:r},200)).item.state).toBe('current');
    const differential=await ask(base,{entry:'difference',subjectId:'001',repair:ref});
    expect(differential.statements.flatMap(s=>s.values)).toEqual(facts);
    expect((await ask(base,{entry:'definition',repair:ref})).statements[1]?.text).toMatch(/先汇总/);
    expect(tallies()).toEqual(frozen);
    writeFileSync(path.join(root,'a03-original-evidence.json'),JSON.stringify({answer,detail,raw},null,2),{flag:'wx'});
    console.log('trusted A03 evidence',root,'250.00 − 100.00 = 150.00',facts.length+' exact values',raw.items.length+' exact raw rows');
  });

  it('错误版本、跨项目、任意原行、未确认留档拦截；重新签认后只解释历史原件，重启不新增',async()=>{
    const s=await seedCatalog(api,repoRoot), base=s.project,other=await project('合成另一个 QA 项目');
    const {body}=await plan(s);
    await api(base+repair+'verify',{...body,planHash:'f'.repeat(64),recordEvidence:true},409);
    expect((await api(base+qa+'/repairs',undefined,200)).items).toEqual([]);
    const explicit={...body,recordEvidence:true},ref=(await api(base+repair+'verify',explicit,200)).evidence as TrustedRepairRef;
    const answer=await ask(base,{subjectId:'001',repair:ref}),copy={...answer,checkedAt:''};
    const before=tallies();
    expect((await ask(base,{repair:ref})).state).toBe('missing');
    expect((await ask(base,{subjectId:'001-不存在',repair:ref})).state).toBe('missing');
    await api(other+qa,{entry:'explain',subjectId:'001',repair:ref},404);
    await api(base+qa,{entry:'explain',repair:{...ref,sha256:'0'.repeat(64)}},409);
    await api(base+qa,{entry:'explain',target:{kind:'triple',origin:'trial',query:{}},approved:true},400);
    await api(base+qa,{entry:'explain',target:{kind:'triple',origin:'trial',query:{},fingerprint:'a'.repeat(64)}},400);
    const selection:[EvidenceCoordinate]=[answer.coordinates[1]!];
    await api(base+qa+'/repair-rows',{repair:ref,subjectId:'003',selection},400);
    await api(base+qa+'/repair-rows',{repair:ref,subjectId:'001',selection:[{...selection[0],row:50000}]},400);
    await api(base+qa+'/repair-rows',{repair:ref,subjectId:'001',selection:[...selection,...selection]},400);
    await api(base+qa+'/repairs/'+ref.id+'?sha256='+ref.sha256,undefined,403,{'sec-fetch-site':'cross-site'});
    expect(tallies()).toEqual(before);
    const testTrigger='CREATE TEMP TRIGGER fail_repair_capture BEFORE INSERT ON main.trusted_metric_repair_receipts '+
      "BEGIN SELECT RAISE(ABORT,'synthetic rollback'); END;";
    const later={...s.triple.query,mode:'detail-join',from:'2026-06-02'};
    const pre=await api(base+'/metrics/verify',later,200);
    const diagnosis=await api(base+repair+'diagnose',{query:later,beforeFingerprint:pre.fingerprint},200);
    rt.db.db.exec(testTrigger);
    const write=await rt.app.inject({url:base+repair+'verify',method:'POST',payload:{query:later,beforeFingerprint:pre.fingerprint,
      recordEvidence:true,confirmRead:true,planHash:diagnosis.planHash}});
    expect(write.statusCode).toBeGreaterThanOrEqual(400);
    expect(tallies()).toEqual(before);
    rt.db.db.exec('DROP TRIGGER temp.fail_repair_capture');
    await rt.close();rt=await createTestRuntime({}, {dataRoot:root,cleanup:false});
    expect({...await ask(base,{subjectId:'001',repair:ref}),checkedAt:''}).toEqual(copy);
    expect(tallies()).toEqual(before);
    await s.change();
    expect({...await ask(base,{subjectId:'001',repair:ref}),checkedAt:''}).toEqual(copy);
    await api(base+repair+'verify',explicit,409);
    const archived=await rt.app.inject({url:base+'/status',method:'PATCH',payload:{status:'archived',expectedRevision:1}});
    expect(archived.statusCode,archived.body).toBe(200);
    expect((await ask(base,{subjectId:'001',repair:ref})).state).toBe('historical');
    await api(base+repair+'verify',explicit,409);
    expect(tallies().at(-1)).toBe(1);
  });

  it('单表、双表、三表与比率按原值查读，影响引用仅查签认依赖，不自动运行或猜缺失',async()=>{
    const s=await seedCatalog(api,repoRoot),r=await seedRatio(api,repoRoot);
    await archiveRatio(api,r);
    const before=tallies(),checks=await api(s.catalog),rChecks=await api(r.catalog);
    for(const kind of ['group','pair','triple','ratio'] as const){
      const base=kind==='ratio'?r.project:s.project,entry=(kind==='ratio'?rChecks:checks).items.find((x:{kind:string})=>x.kind===kind);
      const target={kind,origin:'receipt',definitionId:entry.id,receiptId:entry.latest.id,fingerprint:entry.latest.fingerprint};
      const response=await ask(base,{target,subjectId:'001'});
      expect(response.state).toBe('historical');
      const wanted={group:'1',pair:'150.00',triple:'33.33',ratio:'33.33'}[kind];
      const facts=response.statements.flatMap(x=>x.values);
      expect(facts.some(v=>v.value===wanted)).toBe(true);
      expect(facts.every(v=>v.basis.type==='evidence'&&v.basis.target.origin==='receipt'&&v.basis.target.fingerprint===target.fingerprint)).toBe(true);
      await api(base+qa,{entry:'explain',target:{...target,fingerprint:'c'.repeat(64)},subjectId:'001'},409);
      expect((await ask(base,{target,subjectId:'不存在的精确键'})).state).toBe('missing');
      const t={kind,origin:'definition',definitionHash:entry.definitionHash,definitionId:entry.id,revision:entry.revision};
      const def=await ask(base,{entry:'definition',target:t});
      expect(def.statements[0]?.kind).toBe('fact');expect(def.statements[0]?.values).toEqual([]);
      expect((await ask(base,{target:t})).state).toBe('missing');
    }
    const impact=await ask(s.project,{entry:'impact',impact:{kind:'field',assetId:s.c.assetId,versionId:s.c.versionId,fieldKey:'col_amount',revision:2}});
    expect(impact.state).toBe('verified');
    const metrics=impact.statements.flatMap(x=>x.references).filter(ref=>ref.type==='evidence').map(ref=>ref.target.kind);
    expect([...new Set(metrics)].sort()).toEqual(['pair','triple']);
    const history=await api(s.project+qa+'/repairs',undefined,200);
    expect(history.items).toEqual([]);
    expect(tallies()).toEqual(before);
    const cites=impact.statements.flatMap(s=>s.references).filter(v=>v.type==='search').map(v=>v.reference as ProjectSearchRef);
    expect(cites).toEqual([]);
  });
});
