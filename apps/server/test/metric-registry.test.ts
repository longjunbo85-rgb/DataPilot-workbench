import Fastify, { type FastifyInstance } from 'fastify';
import { registerErrorHandling } from '../src/http/error-handler.js';
import { registerMetricRegistryRoutes } from '../src/modules/metric-registry/routes.js';
import { AuditRepository } from '../src/modules/audit/repository.js';
import { TaskEventRepository } from '../src/modules/tasks/events.js';
import { ProjectRepository } from '../src/modules/projects/repository.js';
import { AssetService } from '../src/modules/assets/service.js';
import { AssetStorage } from '../src/modules/assets/storage.js';
import { AssetRepository } from '../src/modules/assets/repository.js';
import { createHash, randomUUID } from 'node:crypto';
import AdmZip from 'adm-zip';
import { mkdtempSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { repoRoot } from '../src/paths.js';
import { createTestRuntime, type TestRuntime } from './helpers.js';

type Asset={id:string;version:string;sourceId:string};
const fixture=(name:string)=>readFileSync(path.join(repoRoot,'fixtures','synthetic','a03-workbench',name+'.csv'),'utf8');

describe('T6 版本登记与签认 · 隔离项目 SQLite、实际三表核验',()=>{
  let rt:TestRuntime,root:string,project:string;
  let subjects:Asset,contracts:Asset,receipts:Asset;
  let first:string,second:string;
  const api=(p=project)=>'/api/v1/projects/'+p;
  const query=()=>({relationshipIds:[first,second],from:'2026-01-01',asOf:'2026-06-30',
    contractAmount:'col_amount',contractDate:'col_start_day',receiptId:'col_receipt_id',
    receiptAmount:'col_amount',receiptDate:'col_paid_day',status:'all-effective',mode:'contract-grain'});
  async function request(url:string,body?:object,code?:number) {
    const app=url.includes('/metrics/definitions')?registry:rt.app;
    const response=await app.inject({method:body===undefined?'GET':'POST',url,payload:body,headers:{'idempotency-key':randomUUID()}});
    const message=url+' '+response.body.slice(0,400);
    if (code) expect(response.statusCode,message).toBe(code);
    else expect(response.statusCode,message).toBeLessThan(300);
    if (url.includes('/metrics/') && response.statusCode<300) expect(response.headers['cache-control']).toBe('no-store');
    if (code && code>=400) return response.json().error;
    return response.json().data;
  }
  function check(extra:Record<string,unknown>={},code=200,p=project) {
    return request(api(p)+'/metrics/verify',{...query(),...extra},code);
  }
  async function upload(name:string,csv=fixture(name),target?:Asset):Promise<Asset> {
    const sourceId=target?.sourceId??(await request(api()+'/data-sources',{name})).id;
    const b=api()+'/ingest/batches/'+(await request(api()+'/ingest/batches',{sourceId})).id;
    const up=await rt.app.inject({method:'POST',url:b+'/files?name='+name+'.csv',
      payload:Buffer.from(csv),headers:{'content-type':'application/octet-stream'}});
    expect(up.statusCode).toBe(201);
    const body=target?{groups:[{groupId:up.json().data.groups[0].id,targetAssetId:target.id}]}:{};
    const row=(await request(b+'/commit',body)).assets[0];
    return {id:row.assetId,version:row.versionId,sourceId};
  }
  async function pair(a:Asset,b:Asset,key:string,sign=true) {
    const rel=await request(api()+'/relationships',{
      leftAssetId:a.id,leftVersionId:a.version,leftKeys:[key],
      rightAssetId:b.id,rightVersionId:b.version,rightKeys:[key],cardinality:'1:N'
    });
    if (sign) await request(api()+'/relationships/'+rel.id+'/confirm',{reason:'使用合成业务编号核验'});
    return rel.id as string;
  }
  async function sign(asset:Asset,fieldKey='col_amount',unit='元',expectedRevision=0,confirm=true) {
    const identity={assetId:asset.id,assetVersionId:asset.version,fieldKey};
    const c=await request(api()+'/knowledge/candidates',{...identity,expectedRevision,definition:'测试口径 '+fieldKey,
      unit,sourceRef:'合成说明 '+expectedRevision});
    if (confirm) await request(api()+'/knowledge/decisions',{...identity,candidateId:c.candidates.at(-1).id,
      expectedRevision:expectedRevision+1,reason:'合成核对'});
  }
  async function allFields() {
    await sign(subjects,'col_subject_id','');
    for (const key of ['col_contract_id','col_subject_id','col_start_day']) await sign(contracts,key,'');
    for (const key of ['col_receipt_id','col_contract_id','col_paid_day']) await sign(receipts,key,'');
  }
  let registry:FastifyInstance;
  async function start() {
    rt=await createTestRuntime({},{dataRoot:root,cleanup:false});
    const db=rt.db.db;
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='metric_registry_definitions'").get()) {
      db.exec(readFileSync(path.join(repoRoot,'apps/server/src/modules/metric-registry/schema.sql'),'utf8'));
    }
    // Use canonical HTTP registration once integrated. Until then mount only the new routes on a local test adapter.
    if (rt.app.hasRoute({method:'POST',url:'/api/v1/projects/:projectId/metrics/definitions'})) {
      registry=rt.app;
      return;
    }
    const audit=new AuditRepository(db),events=new TaskEventRepository(db);
    const projects=new ProjectRepository(db,events,audit);
    const storage=new AssetStorage(path.join(root,'projects'));
    const assets=new AssetService({db,projects,storage,events,audit,repo:new AssetRepository(db)});
    registry=Fastify() as unknown as FastifyInstance;
    registerErrorHandling(registry);
    registerMetricRegistryRoutes(registry,{db,assets,projects,storage,events,audit});
    await registry.ready();
  }
  async function close() {
    if (registry && registry!==rt.app) await registry.close();
    await rt.close();
  }
  const base=(p=project)=>api(p)+'/metrics/definitions';
  const route=(id:string,p=project)=>base(p)+'/'+id;
  const at=(id:string,receiptId:string,p=project)=>route(id,p)+'/receipts/'+receiptId;
  function counts() {
    return rt.db.db.prepare('SELECT (SELECT count(*) FROM metric_registry_definitions) AS definitions,'+
      '(SELECT count(*) FROM metric_registry_receipts) AS receipts,(SELECT count(*) FROM metric_registry_reviews) AS reviews,'+
      '(SELECT count(*) FROM metric_registry_requests) AS requests,(SELECT count(*) FROM assets) AS assets').get();
  }
  async function draft(extra:Record<string,unknown>={},name='合同回款率') {
    const result=await check(extra);
    return {name,query:result.query,expectedFingerprint:result.fingerprint,expectedRevision:0,requestId:randomUUID()};
  }
  async function ready(extra:Record<string,unknown>={}) {
    const save=await draft(extra);
    const {definition}=await request(base(),save,201);
    const execute={revision:definition.revision,definitionHash:definition.definitionHash,requestId:randomUUID()};
    const {receipt}=await request(route(definition.id)+'/execute',execute,201);
    const url=at(definition.id,receipt.id);
    const review={confirm:true,expectedFingerprint:receipt.fingerprint,requestId:randomUUID(),reason:'独立核对签认测试'};
    return {definition,receipt,save,execute,url,review};
  }
  beforeEach(async()=>{
    root=mkdtempSync(path.join(repoRoot,'evidence','codex','checks','metrics-registry-fixture-'));
    await start();
    project=(await request('/api/v1/projects',{name:'合成三表指标'})).id;
    subjects=await upload('hosts'); contracts=await upload('contracts'); receipts=await upload('receipts');
    first=await pair(subjects,contracts,'col_subject_id');
    second=await pair(contracts,receipts,'col_contract_id');
    await sign(contracts); await sign(receipts);
  });
  afterEach(async()=>{if (rt) await close();});


  const catalogPath=(p=project)=>api(p)+'/metrics/catalog';
  const openCatalog=(kind:string,def:{id:string;definitionHash:string},p=project)=>
    catalogPath(p)+'/'+kind+'/'+def.id+'?hash='+def.definitionHash;
  const catalogCounts=async()=> (await request(catalogPath())).counts;
  async function nonTriple(){
    await allFields();
    const metrics=api()+'/metrics/',name='合同回款率';
    const key='col_subject_id',group={assetId:subjects.id,versionId:subjects.version,group:{key,revision:2},amount:null};
    const trial=await request(metrics+'group-check',group);
    const input={name,meaning:'合成主体计数',query:group,definitionId:null,expectedDefinitionHash:null,expectedRevision:0,
      requestId:randomUUID(),expectedFingerprint:trial.fingerprint};
    const g=metrics+'group-definitions',v1=(await request(g,input,201)).definition;
    await request(g+'/'+v1.id+'/execute',{revision:1,definitionHash:v1.definitionHash,requestId:randomUUID()},201);
    const revise={...input,expectedRevision:1,definitionId:v1.id,expectedDefinitionHash:v1.definitionHash,
      requestId:randomUUID(),meaning:'合成主体笔数（修订口径）'};
    const v2=(await request(g,revise,201)).definition;
    expect((await request(g,revise,200)).definition).toEqual(v2);
    const pin=(a:Asset,k:string)=>({key:k,revision:2,knowledgeId:rt.db.db.prepare(
      "SELECT candidate_id FROM t4_knowledge_events WHERE project_id=? AND asset_id=? AND asset_version_id=? AND field_key=? AND kind='decision' AND revision=2"
    ).get(project,a.id,a.version,k)!.candidate_id});
    const pairQuery={relationId:first,leftVersionId:subjects.version,rightVersionId:contracts.version,
      master:pin(subjects,key),detail:pin(contracts,key),amount:pin(contracts,'col_amount')};
    const t=await request(metrics+'pair-check',pairQuery);
    const z=metrics+'pair-definitions';
    const {definition:pairDef}=await request(z,{name,query:pairQuery,requestId:randomUUID(),
      expectedFingerprint:t.fingerprint,originAuditId:t.auditId},201);
    const execute={requestId:randomUUID(),definitionHash:pairDef.definitionHash};
    const run=z+'/'+pairDef.id+'/execute';
    await request(run,execute,201);
    await request(run,execute,200);
    await request(run,{...execute,requestId:randomUUID()},201);
    return {v1,v2,pairDef};
  }
  async function inventory(controlled:boolean,version?:2) {
    const root=api()+'/agent/'+(controlled?'control-runs':'runs');
    const scope=controlled?{generation:1}:{};
    const plan=(await request(root,{requestId:randomUUID(),countsVersion:version,...(controlled?{confirmRead:true}:{})},201)).run;
    const path=root+'/'+plan.id;
    const suggestion=(await request(path+'/suggest',{...scope,requestId:randomUUID(),revision:1},201)).run;
    const body={...scope,requestId:randomUUID(),revision:3,confirm:true,tool:'project.counts',suggestionId:suggestion.suggestionId};
    const run=(await request(path+'/execute',body,201)).run;
    expect((await request(path+'/execute',body,200)).run).toEqual(run);
    if(controlled)expect((await request(path+'/evidence')).record.entries.at(-1).result).toEqual(run.timeline.at(-1).result);
    return {result:run.timeline.at(-1).result,path};
  }
  it('目录盘点 v2：0→2→3，旧盘点结果不变，单表重试修订、双表多回执和重启均按定义去重',async()=>{
    expect(await catalogCounts()).toEqual({definitions:0,versions:0,receipts:0,history:0,assistant:0,group:0,pair:0,triple:0});
    const {v1,v2,pairDef}=await nonTriple();
    const two={definitions:2,versions:3,receipts:3,history:0,assistant:0,group:1,pair:1,triple:0};
    expect(await catalogCounts()).toEqual(two);
    const old=await inventory(true);
    expect(old.result).toEqual({assetCount:3,metricCount:0});
    const run=await inventory(false,2);
    expect(run.result).toEqual({countsVersion:2,assetCount:3,metricCount:2,catalog:two});
    const stored=await request(catalogPath());
    expect(stored.items[0]).toMatchObject({kind:'group',id:v2.id,revision:2,source:'valid',verification:'unrun',latest:{revision:1}});
    expect(stored.items[1]).toMatchObject({kind:'pair',id:pairDef.id,revision:null,source:'valid',verification:'matched',receiptCount:2});
    await request(openCatalog('group',v1),undefined,409);
    const {definition}=await ready();
    const all={...two,definitions:3,versions:4,receipts:4,triple:1,assistant:1};
    expect((await inventory(true,2)).result).toEqual({countsVersion:2,assetCount:3,metricCount:3,catalog:all});
    const before=Number(rt.db.db.prepare('SELECT count(*) AS n FROM audit_events').get()?.n);
    for(const [kind,x] of [['group',v2],['pair',pairDef],['triple',definition]]as const){
      const detail=await request(openCatalog(kind,x));
      expect(detail.item).toMatchObject({projectId:project,kind,source:'valid',assistant:kind==='triple'});
      expect(detail.definition).toEqual(x);
    }
    expect(await catalogCounts()).toEqual(all);
    expect(rt.db.db.prepare('SELECT count(*) AS n FROM audit_events').get()?.n).toBe(before);
    await close();await start();
    expect(await catalogCounts()).toEqual(all);
    for(const x of [old,run])expect((await request(x.path)).run.timeline.at(-1).result).toEqual(x.result);
  });
  it('目录：同名三类稳定游标、状态筛选、项目隔离及受控工具拒绝非三表引用',async()=>{
    const {v2,pairDef}=await nonTriple();
    const {definition:def}=await ready();
    const path=catalogPath(),q='?limit=1&q='+encodeURIComponent(def.name);
    const a=await request(path+q),b=await request(path+q+'&cursor='+a.nextCursor),c=await request(path+q+'&cursor='+b.nextCursor);
    expect([a.items[0].id,b.items[0].id,c.items[0].id]).toEqual([v2.id,pairDef.id,def.id]);
    expect(c.nextCursor).toBeNull();
    expect(JSON.stringify(a)).not.toMatch(/report_json|reference|subjectId|col_subject_id/);
    expect((await request(path+'?kind=pair&source=valid&archive=unsupported&verification=matched')).total).toBe(1);
    expect((await request(path+'?assistant=yes')).items).toEqual(c.items);
    const other=(await request('/api/v1/projects',{name:'隔离项目'})).id;
    expect((await request(catalogPath(other))).total).toBe(0);
    await request(openCatalog('triple',def,other),undefined,404);
    await request(openCatalog('pair',pairDef,other),undefined,404);
    await request(openCatalog('group',v2,other),undefined,404);
    for(const bad of [path+'?limit=0',path+'?kind=sql',path+'?cursor='+a.nextCursor,catalogPath(other)+q+'&cursor='+a.nextCursor])
      await request(bad,undefined,400);
    for(const x of [pairDef,v2])await request(api()+'/agent/control-runs',{countsVersion:2,confirmRead:true,requestId:randomUUID(),
      metric:{definitionId:x.id,definitionHash:x.definitionHash,revision:x.revision??1}},404);
    await request(api()+'/agent/runs',{countsVersion:3,requestId:randomUUID()},400);
  });
  it('目录：只影响实际引用，合同金额冲突、同单位重签后旧回执可查，归档不冒充有效',async()=>{
    const {pairDef}=await nonTriple();
    const {url,review,definition:def}=await ready();
    const {receipt}=await request(url+'/review',review,201);
    expect((await request(openCatalog('triple',def))).item.archive).toBe('signed');
    await request(url+'/publish',{requestId:randomUUID(),confirm:true,expectedFingerprint:receipt.fingerprint,
      expectedReviewHash:receipt.review.reviewHash,reason:'本项目合成验收'},201);
    expect((await request(catalogPath()+'?archive=published')).total).toBe(1);
    await sign(contracts,'col_amount','万元',2,false);
    const conflicts=(await request(catalogPath()+'?source=conflict')).items;
    expect(conflicts.map((i:{kind:string})=>i.kind)).toEqual(['pair','triple']);
    const identity={assetId:contracts.id,assetVersionId:contracts.version,fieldKey:'col_amount'};
    await request(api()+'/knowledge/decisions',{...identity,candidateId:pairDef.query.amount.knowledgeId,expectedRevision:3,reason:'重新签认原单位'});
    const items=(await request(catalogPath())).items;
    expect(items.map((i:{source:string})=>i.source)).toEqual(['valid','drift','drift']);
    expect((await catalogCounts()).assistant).toBe(0);
    for(const [kind,x] of [['pair',pairDef],['triple',def]]as const)
      expect((await request(openCatalog(kind,x))).item).toMatchObject({source:'drift',assistant:false,latest:{verification:'matched'}});
    expect((await request(url)).receipt.current).toBe(false);
  });
  it('目录：未签非金额字段不显示来源有效，核验差异与来源独立展示，拒绝把旧版结果当成新版',async()=>{
    const {definition:def}=await ready({mode:'detail-join'});
    expect((await request(catalogPath())).items[0]).toMatchObject({source:'unchecked',verification:'different',assistant:true});
    const v2=await request(base(),{...await draft(),definitionId:def.id,expectedRevision:1},201);
    expect((await request(openCatalog('triple',v2.definition))).item).toMatchObject({verification:'unrun',latest:{revision:1}});
    await upload('receipts',fixture('receipts').replace('20.00','21.00'),receipts);
    expect((await request(catalogPath())).items[0]).toMatchObject({source:'drift',assistant:false});
  });

  it('备份只读核验历史保留旧版、证据与三表映射，不复活指标；拒绝缺件、跨项目和错误版本',async()=>{
    await allFields();
    const first=await ready();
    await request(first.url+'/review',first.review,201);
    const next={...await draft({mode:'detail-join'},'仅供教学 123'),definitionId:first.definition.id,expectedRevision:1};
    const rev2=(await request(base(),next,201)).definition;
    const second=(await request(route(rev2.id)+'/execute',{requestId:randomUUID(),revision:2,definitionHash:rev2.definitionHash},201)).receipt;
    await request(base(),{...await draft({},'仅草稿'),definitionId:rev2.id,expectedRevision:2},201);
    const zipPath='history/metric-verifications.json', sha=(b:Buffer|string)=>createHash('sha256').update(b).digest('hex');
    async function backup(p=project,config=false) {
      const b=await request(api(p)+'/backups'+(config?'?scope=configuration':''),{},201);
      const reply=await rt.app.inject({url:api(p)+'/backups/'+b.id+'/download'});
      expect(reply.statusCode).toBe(200);
      return reply.rawPayload;
    }
    const bytes=await backup();
    const zip=new AdmZip(bytes);
    const archive=zip.readFile(zipPath)!;
    const json=JSON.parse(archive.toString('utf8'));
    expect(json.items).toHaveLength(2);
    const historical=json.items.find((x:any)=>x.original.revision===1);
    expect(historical.original).toMatchObject({definitionId:first.definition.id,definitionHash:first.definition.definitionHash,
      receiptId:first.receipt.id,fingerprint:first.receipt.fingerprint,status:'matched'});
    expect(json.items.find((x:any)=>x.original.revision===2).original).toMatchObject({fingerprint:second.fingerprint,mode:'detail-join'});
    expect(archive.toString()).not.toMatch(/report_json|reference|actorId|activeValue|仅供教学|独立核对签认测试/);
    expect(new AdmZip(await backup(project,true)).getEntry(zipPath)).toBeNull();
    async function restore(payload:Buffer,preview=false) {
      return await rt.app.inject({method:'POST',url:'/api/v1/projects/restores'+(preview?'/preview':''),
        headers:{'content-type':'application/zip','idempotency-key':randomUUID()},payload});
    }
    const restored=await restore(bytes);
    expect(restored.statusCode,restored.body).toBe(201);
    const target=restored.json().data.project.id;
    const list=(await request(api(target)+'/backup-metric-history')).items;
    const history=await request(catalogPath(target));
    expect(history.counts).toMatchObject({history:2,definitions:0,versions:0,receipts:0,assistant:0});
    const entry=history.items.find((x:{id:string})=>x.id===first.receipt.id);
    expect((await request(openCatalog('history',entry,target))).item).toMatchObject({archive:'foreign',source:'unchecked',assistant:false});
    const saved=list.find((x:any)=>x.original.revision===1);
    expect(saved.original).toEqual(historical.original);
    expect(saved.originalHash).toBe(historical.originalHash);
    expect(saved.mapped.projectId).toBe(target);
    expect(saved.mapped.inputs.map((p:any)=>p.versionId)).not.toEqual(saved.original.inputs.map((p:any)=>p.versionId));
    expect(saved.mapped.inputs.map((p:any)=>p.contentHash)).toEqual(saved.original.inputs.map((p:any)=>p.contentHash));
    expect((await request(base(target))).items).toEqual([]);
    await request(at(first.definition.id,first.receipt.id,target),undefined,404);
    expect((await request(api()+'/backup-metric-history')).items).toEqual([]);
    const again=JSON.parse(new AdmZip(await backup(target)).readFile(zipPath)!.toString());
    expect(again.items).toEqual(list);
    async function reject(change:(modified:AdmZip)=>void){
      const modified=new AdmZip(bytes);change(modified);
      const result=await restore(modified.toBuffer(),true);
      expect(result.statusCode,result.body).toBe(400);
      expect(result.json().error.code).toBe('BACKUP_INVALID');
    }
    function rewrite(z:AdmZip,mutate:(v:any)=>void) {
      const manifest=JSON.parse(z.readFile('manifest.json')!.toString());
      const body=JSON.parse(z.readFile(zipPath)!.toString());
      mutate(body.items[0]);
      const out=Buffer.from(JSON.stringify(body));
      manifest.metricHistory.sizeBytes=out.length;manifest.metricHistory.sha256=sha(out);
      z.updateFile(zipPath,out);z.updateFile('manifest.json',Buffer.from(JSON.stringify(manifest)));
    }
    await reject(z=>z.deleteFile(zipPath));
    await reject(z=>rewrite(z,x=>{x.mapped.projectId=target;}));
    await reject(z=>rewrite(z,x=>{
      x.mapped.inputs[0].versionId=randomUUID();
      x.original.inputs[0].versionId=x.mapped.inputs[0].versionId;
      x.originalHash=sha(JSON.stringify(x.original));
    }));
    await reject(z=>rewrite(z,x=>{x.original.fingerprint='0'.repeat(64);}));
  });

  it('预览只读；按版本重新核验，未签字段可追溯而不可签认，重放不新增记录',async()=>{
    const start=counts();
    const save=await draft();
    expect(start).toEqual({definitions:0,receipts:0,reviews:0,requests:0,assets:3});
    expect(counts()).toEqual(start);
    await request(base(),{...save,expectedFingerprint:'f'.repeat(64)},409);
    await request(base(),{...save,expectedRevision:'0'},400);
    await request(base(),{...save,approved:true},400);
    expect(counts()).toEqual(start);
    const {definition:def}=await request(base(),save,201);
    expect(def).toMatchObject({projectId:project,revision:1,query:save.query,expectedFingerprint:save.expectedFingerprint});
    expect((await request(base(),save,200)).definition).toEqual(def);
    await request(base(),{...save,name:'改名'},409);
    expect((await request(base())).items).toEqual([def]);
    expect((await request(route(def.id))).receipts).toEqual([]);
    const execute={requestId:randomUUID(),revision:1,definitionHash:def.definitionHash};
    const run=route(def.id)+'/execute';
    await request(run,{...execute,requestId:save.requestId},409);
    await request(run,{...execute,rows:[]},400);
    await request(run,{...execute,definitionHash:'1'.repeat(64)},409);
    const result=await request(run,execute,201);
    const receipt=result.receipt;
    expect(receipt).toMatchObject({current:true,published:false,review:null,verified:true,
      canReview:false,eligibleForReview:false,report:{status:'matched',fingerprint:save.expectedFingerprint}});
    expect(receipt.report.missingSignatures).toHaveLength(7);
    expect(receipt.report.rows[0]).toMatchObject({subjectId:'001',contractAmount:'150.00',ratePct:'33.33'});
    expect((await request(run,execute,200)).receipt).toEqual(receipt);
    expect((await request(run,{...execute,requestId:randomUUID()},200)).receipt.id).toBe(receipt.id);
    const url=at(def.id,receipt.id);
    await request(url+'/review',{requestId:randomUUID(),confirm:true,reason:'字段未签',expectedFingerprint:receipt.fingerprint},409);
    expect(counts()).toEqual({definitions:1,receipts:1,reviews:0,requests:3,assets:3});
    await allFields();
    expect((await request(url)).receipt).toMatchObject({current:false,reviewCurrent:false,canReview:false,report:receipt.report});
    await request(run,{...execute,requestId:randomUUID()},409);
    expect((await request(run,execute,200)).receipt.current).toBe(false);
  });

  it('全字段签认后可本地人工签认；重启后验证，活动版本变更不抹旧证据、不沿用旧结论',async()=>{
    await allFields();
    const {definition,receipt,url,review}=await ready();
    expect(receipt).toMatchObject({current:true,canReview:true,reviewCurrent:false,published:false,review:null});
    await request(url+'/review',{...review,confirm:'true'},400);
    await request(url+'/review',{...review,reason:'  '},400);
    await request(url+'/review',{...review,expectedFingerprint:'a'.repeat(64)},409);
    const signed=await request(url+'/review',review,201);
    expect(signed.receipt).toMatchObject({canReview:false,published:false,reviewCurrent:true,
      review:{actorId:'local-user',reason:review.reason,receiptId:receipt.id}});
    expect((await request(url+'/review',review,200)).receipt).toEqual(signed.receipt);
    await request(url+'/review',{...review,reason:'新理由'},409);
    await request(url+'/review',{...review,requestId:randomUUID()},409);
    expect(counts()).toEqual({definitions:1,receipts:1,reviews:1,requests:3,assets:3});
    const audit=rt.db.db.prepare("SELECT action,safe_metadata FROM audit_events WHERE action LIKE 'metric.registry.%'").all();
    expect(audit).toHaveLength(3);
    expect(JSON.stringify(audit)).not.toContain(review.reason);
    expect(JSON.stringify(audit)).not.toContain('150.00');
    expect(rt.db.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    await close(); await start();
    expect((await request(url)).receipt).toEqual(signed.receipt);
    expect((await request(route(definition.id))).receipts).toMatchObject([{id:receipt.id}]);
    await upload('receipts',fixture('receipts').replace('20.00','21.00'),receipts);
    const historical=(await request(url)).receipt;
    expect(historical).toMatchObject({current:false,reviewCurrent:false,canReview:false,published:false,
      report:receipt.report,review:signed.receipt.review});
    expect(historical.staleReason).toContain('历史');
    expect((await request(url+'/review',review,200)).receipt.reviewCurrent).toBe(false);
  });

  it('定义乐观并发、按期修订与跨项目隔离；上版签认资格不继承',async()=>{
    await allFields();
    const {definition,receipt,execute,url,review}=await ready();
    const other=(await request('/api/v1/projects',{name:'隔离对照'})).id;
    await request(route(definition.id,other),undefined,404);
    await request(at(definition.id,receipt.id,other),undefined,404);
    await request(at(definition.id,receipt.id,other)+'/review',review,404);
    await request(route(definition.id,other)+'/execute',execute,404);
    expect((await request(base(other))).items).toEqual([]);
    const next={...await draft({asOf:'2026-07-31'}),definitionId:definition.id,expectedRevision:1};
    const updated=(await request(base(),next,201)).definition;
    expect(updated.revision).toBe(2);
    expect(updated.id).toBe(definition.id);
    expect(updated.definitionHash).not.toBe(definition.definitionHash);
    await request(base(),{...next,requestId:randomUUID()},409);
    await request(route(definition.id)+'/execute',{...execute,requestId:randomUUID()},409);
    expect((await request(url)).receipt).toMatchObject({current:false,canReview:false,report:receipt.report});
    await request(url+'/review',review,409);
    const july=(await request(route(updated.id)+'/execute',{
      revision:2,definitionHash:updated.definitionHash,requestId:randomUUID()
    },201)).receipt;
    expect(july.report.rows[0].ratePct).toBe('40.00');
    expect(july.fingerprint).not.toBe(receipt.fingerprint);
    expect(july.review).toBeNull();
    const list=await request(route(definition.id));
    expect(list.versions).toEqual([updated,definition]);
    expect(list.receipts.map((x:{revision:number})=>x.revision)).toEqual([2,1]);
    expect(list.receipts[0]).not.toHaveProperty('report');
    expect(list.snapshotOnly).toBe(true);
    await request(base()+'?offset=-1',undefined,400);
  });

  it('明细错例与偶然相等的教学模式都保留诊断，均不可签认',async()=>{
    await allFields();
    for (const [date,status] of [['2026-01-01','mismatch'],['2026-06-19','teaching-only']]) {
      const {url,review,receipt}=await ready({mode:'detail-join',from:date});
      expect(receipt).toMatchObject({status,verified:false,canReview:false,published:false,review:null});
      if (status==='mismatch') {
        expect(receipt.report.rows[0].contractAmount).toBe('250.00');
        expect(receipt.report.reference[0].contractAmount).toBe('150.00');
      }
      await request(url+'/review',review,409);
    }
    expect(counts()).toMatchObject({receipts:2,reviews:0,assets:3});
  });

  it('审计中断让整个执行回滚；保留同一请求号重试，旧回执和定义不可原地更新',async()=>{
    const save=await draft();
    const def=(await request(base(),save,201)).definition;
    const body={requestId:randomUUID(),revision:1,definitionHash:def.definitionHash};
    const run=route(def.id)+'/execute';
    rt.db.db.exec("CREATE TEMP TRIGGER fail_registry BEFORE INSERT ON main.audit_events "+
      "WHEN NEW.action='metric.registry.execute' BEGIN SELECT RAISE(ABORT,'fixture rollback'); END;");
    const before=counts();
    await request(run,body,500);
    expect(counts()).toEqual(before);
    await close(); await start();
    const receipt=(await request(run,body,201)).receipt;
    expect(receipt.current).toBe(true);
    expect(()=>rt.db.db.prepare('UPDATE metric_registry_receipts SET created_at=? WHERE id=?').run('bad',receipt.id))
      .toThrow('immutable');
    expect(()=>rt.db.db.prepare('UPDATE metric_registry_definitions SET name=? WHERE definition_id=?').run('bad',def.id))
      .toThrow('immutable');
    expect((await request(at(def.id,receipt.id))).receipt).toEqual(receipt);
    expect(rt.db.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });
});
