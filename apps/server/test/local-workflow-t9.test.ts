import Fastify, { type FastifyInstance } from 'fastify';
import { registerErrorHandling } from '../src/http/error-handler.js';
import { registerLocalWorkflowRoutes } from '../src/modules/local-workflow/routes.js';
import type { Run, Workflow } from '../src/modules/local-workflow/model.js';
import * as gate from '../src/modules/local-workflow-gate/index.js';
import * as tools from '../src/modules/local-agent/model.js';
import * as engine from '../src/modules/metrics/bindings.js';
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
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { repoRoot } from '../src/paths.js';
import { createTestRuntime, type TestRuntime } from './helpers.js';

type Asset={id:string;version:string;sourceId:string};
const fixture=(name:string)=>readFileSync(path.join(repoRoot,'fixtures','synthetic','a03-workbench',name+'.csv'),'utf8');

describe('T9 手动本机工作流 · 模板、资源、依赖、只读核验和持久回执',()=>{
  let rt:TestRuntime,root:string,project:string;
  let subjects:Asset,contracts:Asset,receipts:Asset;
  let first:string,second:string;
  const api=(p=project)=>'/api/v1/projects/'+p;
  const query=()=>({relationshipIds:[first,second],from:'2026-01-01',asOf:'2026-06-30',
    contractAmount:'col_amount',contractDate:'col_start_day',receiptId:'col_receipt_id',
    receiptAmount:'col_amount',receiptDate:'col_paid_day',status:'all-effective',mode:'contract-grain'});
  function call(url:string,body?:object) {
    const server=url.includes('/workflows')?workbench:rt.app;
    return server.inject({method:body===undefined?'GET':'POST',url,payload:body,headers:{'idempotency-key':randomUUID()}});
  }
  async function request(url:string,body?:object,code?:number) {
    const response=await call(url,body);
    const message=url+' '+response.body.slice(0,400);
    if (code) expect(response.statusCode,message).toBe(code);
    else expect(response.statusCode,message).toBeLessThan(300);
    if (url.includes('/workflows') && response.statusCode<300) expect(response.headers['cache-control']).toBe('no-store');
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
  let workbench:FastifyInstance;
  async function start() {
    rt=await createTestRuntime({},{dataRoot:root,cleanup:false});
    const db=rt.db.db;
    // Canonical registrations take precedence after integration; no migration is
    // installed by the product module or on the user's working database.
    const version=Number(db.prepare('PRAGMA user_version').get()?.user_version);
    if (version>11) {
      expect(rt.app.hasRoute({method:'POST',url:'/api/v1/projects/:projectId/workflows'})).toBe(true);
      expect(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' "+
        "AND name IN ('local_workflow_definitions','local_workflow_runs','local_workflow_receipts')").get()).toMatchObject({n:3});
      workbench=rt.app;
      return;
    }
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='local_workflow_definitions'").get()) {
      db.exec(readFileSync(path.join(repoRoot,'apps/server/src/modules/local-workflow/schema.sql'),'utf8'));
    }
    const audit=new AuditRepository(db),events=new TaskEventRepository(db);
    const projects=new ProjectRepository(db,events,audit);
    const storage=new AssetStorage(path.join(root,'projects'));
    const assets=new AssetService({db,projects,storage,events,audit,repo:new AssetRepository(db)});
    workbench=Fastify() as unknown as FastifyInstance;
    registerErrorHandling(workbench);
    registerLocalWorkflowRoutes(workbench,{db,assets,projects,storage,events,audit});
    await workbench.ready();
  }
  async function close() {
    if (workbench && workbench!==rt.app) await workbench.close();
    await rt.close();
  }
  const base=(p=project)=>api(p)+'/workflows';
  const at=(r:Run,p=project)=>base(p)+'/runs/'+r.id;
  const payload=(r:Run)=>({requestId:randomUUID(),revision:r.revision});
  const exec=(r:Run)=>({...payload(r),tool:r.nextTool,confirm:true});
  const open=async(r:Run):Promise<Run>=>(await request(at(r))).run;
  const execute=async(r:Run):Promise<Run>=>(await request(at(r)+'/execute',exec(r),201)).run;
  const saveBody=(metric:object)=>({requestId:randomUUID(),template:'metric-check-v1',metric});
  const savePlan=async(metric:object):Promise<Workflow>=>(await request(base(),saveBody(metric),201)).workflow;
  const expandBody=(w:Workflow)=>({requestId:randomUUID(),planHash:w.planHash,confirmRead:true});
  const expand=async(w:Workflow):Promise<Run>=>(await request(base()+'/'+w.id+'/expand',expandBody(w),201)).run;
  const startRun=async(metric:object):Promise<Run>=>expand(await savePlan(metric));
  async function ready(mode='contract-grain',input?:{contracts:string;receipts:string}) {
    subjects=await upload('hosts'); contracts=await upload('contracts',input?.contracts); receipts=await upload('receipts',input?.receipts);
    first=await pair(subjects,contracts,'col_subject_id');
    second=await pair(contracts,receipts,'col_contract_id');
    await sign(contracts); await sign(receipts);
    const report=await check({mode});
    const save={name:'合成合同回款率',query:report.query,expectedFingerprint:report.fingerprint,expectedRevision:0,requestId:randomUUID()};
    const {definition:def}=await request(api()+'/metrics/definitions',save,201);
    const metric={definitionId:def.id as string,revision:def.revision as number,definitionHash:def.definitionHash as string};
    return {report,save,metric};
  }
  function business() {
    return rt.db.db.prepare('SELECT (SELECT count(*) FROM metric_registry_definitions) AS definitions,'+
      '(SELECT count(*) FROM metric_registry_receipts) AS receipts,(SELECT count(*) FROM metric_registry_reviews) AS reviews,'+
      '(SELECT count(*) FROM metric_registry_requests) AS requests,(SELECT count(*) FROM assets) AS assets,'+
      '(SELECT count(*) FROM metric_local_publications) AS publications,(SELECT count(*) FROM etl_artifacts) AS artifacts').get();
  }
  beforeEach(async()=>{
    root=mkdtempSync(path.join(repoRoot,'evidence','codex','checks','local-workflow-t9-fixture-'));
    await start();
    project=(await request('/api/v1/projects',{name:'独立只读项目'})).id;
  });
  afterEach(async()=>{vi.restoreAllMocks();if (rt) await close();});


  it('项目 ZIP 复核完成回执链，恢复为只读且拒绝改写依赖；忽略未完成运行',async()=>{
    const {metric}=await ready();
    const draft=await startRun(metric),done=await execute(await execute(await execute(await startRun(metric))));
    expect(draft.state).toBe('ready');expect(done.state).toBe('completed');
    const file='history/workflow-completions.json';
    async function pack(p:string,scope='project'){
      const b=await request(api(p)+'/backups?scope='+scope,{});
      const r=await rt.app.inject({url:api(p)+'/backups/'+b.id+'/download'});
      expect(r.statusCode).toBe(200);
      return r.rawPayload;
    }
    const payload=await pack(project),zip=new AdmZip(payload),raw=zip.readAsText(file),items=JSON.parse(raw).items;
    expect(new AdmZip(await pack(project,'configuration')).getEntry(file)).toBeNull();
    expect(items).toHaveLength(1);
    expect(items[0].original).toMatchObject({projectId:project,runId:done.id,workflowId:done.workflow.id,metric,subjectCount:3});
    expect(items[0].original.nodes.map((x:{receiptHash:string})=>x.receiptHash))
      .toEqual(done.timeline.slice(1).map(x=>x.receiptHash));
    for(const value of ['gateJson','basisJson','contractAmount','receiptAmount','C001',draft.id])expect(raw).not.toContain(value);
    const headers={'content-type':'application/zip','idempotency-key':randomUUID()};
    const received=await rt.app.inject({method:'POST',url:'/api/v1/projects/restores',payload,headers});
    expect(received.statusCode,received.body).toBe(201);
    const p=received.json().data.project.id;
    expect(p).not.toBe(project);
    expect(await request(api(p)+'/backup-workflow-history')).toEqual({items});
    expect((await request(base(p)+'/runs')).items).toHaveLength(0);
    expect((await request(base(p))).items).toHaveLength(0);
    expect(new AdmZip(await pack(p)).readAsText(file)).toBe(raw);
    for(const tamper of ['dependency','source','missing']){
      const bad=new AdmZip(payload);
      if(tamper==='missing')bad.deleteFile(file);
      else {
        const rows=JSON.parse(raw), o=rows.items[0].original;
        if(tamper==='dependency')o.nodes[1].dependencyHash='0'.repeat(64);
        else o.projectId=randomUUID();
        rows.items[0].archiveHash=createHash('sha256').update(JSON.stringify(o)).digest('hex');
        const bytes=Buffer.from(JSON.stringify(rows));
        const manifest=JSON.parse(bad.readAsText('manifest.json'));
        manifest.workflowHistory.sha256=createHash('sha256').update(bytes).digest('hex');
        manifest.workflowHistory.sizeBytes=bytes.length;
        bad.updateFile(file,bytes);bad.updateFile('manifest.json',Buffer.from(JSON.stringify(manifest)));
      }
      const r=await rt.app.inject({method:'POST',url:'/api/v1/projects/restores/preview',payload:bad.toBuffer(),headers});
      expect(r.statusCode,tamper).toBe(400);
      expect(r.json().error.code).toBe('BACKUP_INVALID');
    }
  });

  it('合成三表真实复算；逐个消费前置回执；半途重启、丢响应和完成后重放均不重复执行',async()=>{
    const {metric,report}=await ready();
    const original=business();
    const verify=vi.spyOn(engine,'verifyProjectMetrics'),count=vi.spyOn(tools,'counts');
    const save=saveBody(metric);
    const w:Workflow=(await request(base(),save,201)).workflow;
    expect((await request(base(),save,200)).workflow).toEqual(w);
    expect(w.nodes).toEqual([{tool:'project.counts',dependsOn:[]},{tool:'metric.verify',dependsOn:['project.counts']},
      {tool:'reference.summary',dependsOn:['metric.verify']}]);
    expect((await request(base()+'/'+w.id)).workflow).toEqual(w);
    expect((await request(base(),{...saveBody(metric),nodes:w.nodes.slice().reverse()},201)).workflow).toEqual(w);
    expect((await request(base())).items).toEqual([w]);
    const body=expandBody(w),url=base()+'/'+w.id+'/expand';
    const draft:Run=(await request(url,body,201)).run;
    expect((await request(url,body,200)).run).toEqual(draft);
    expect(draft).toMatchObject({state:'ready',nextTool:'project.counts',revision:1,
      timeline:[{kind:'expanded',requestId:body.requestId,tool:null,gate:null,dependencyHash:null}]});
    expect(count).not.toHaveBeenCalled();expect(verify).not.toHaveBeenCalled();
    const a=await execute(draft);
    expect(a.timeline.at(-1)).toMatchObject({kind:'executed',tool:'project.counts',dependencyHash:null,
      result:{assetCount:3,metricCount:1},gate:{allowed:true,source:'local',state:'fresh'}});
    const check=exec(a),endpoint=at(a)+'/execute';
    const b:Run=(await request(endpoint,check,201)).run;
    expect(b.timeline.at(-1)).toMatchObject({kind:'executed',tool:'metric.verify',dependencyHash:a.timeline.at(-1)!.receiptHash,
      result:{verified:true,subjectCount:3,differenceCount:0,fingerprint:report.fingerprint}});
    expect(JSON.stringify(b)).not.toContain('contractAmount');
    await close();await start();
    expect(await open(b)).toEqual(b);
    expect((await request(endpoint,check,200)).run).toEqual(b);
    const summary=exec(b);
    const done:Run=(await request(endpoint,summary,201)).run;
    expect(done).toMatchObject({state:'completed',revision:4,nextTool:null});
    expect(done.timeline.at(-1)).toMatchObject({kind:'executed',tool:'reference.summary',
      dependencyHash:b.timeline.at(-1)!.receiptHash,result:{snapshotOnly:true,subjectCount:3,contractCount:4,
        contractAmount:'180.00',receiptCount:3,receiptAmount:'52.00',nullRateSubjects:1,ratePct:'28.89',
        from:'2026-01-01',asOf:'2026-06-30',fingerprint:report.fingerprint}});
    expect((await request(base()+'/runs?offset=0')).items).toEqual([done]);
    await close();await start();
    expect((await request(endpoint,summary,200)).run).toEqual(done);
    expect((await request(url,body,200)).run).toEqual(done);
    await request(endpoint,{...check,requestId:randomUUID()},409);
    await request(at(done)+'/stop',payload(done),409);
    expect(count).toHaveBeenCalledTimes(1);expect(verify).toHaveBeenCalledTimes(1);
    expect(business()).toEqual(original);
    const db=rt.db.db;
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    const events=db.prepare('SELECT cursor,safe_payload FROM project_events WHERE task_id=? ORDER BY cursor').all(done.id);
    const audits=db.prepare("SELECT safe_metadata FROM audit_events WHERE subject=? ORDER BY seq").all('workflow:'+done.id);
    expect(events.map(row=>row.cursor)).toEqual(done.timeline.map(item=>item.cursor));
    expect(events.map(row=>row.safe_payload)).toEqual(audits.map(row=>row.safe_metadata));
    expect(JSON.stringify({events,audits,done})).not.toMatch(/企业 A|合成合同回款率|subjectId|col_|"150\.00"|\bSELECT\b|apiKey/i);
    expect(db.prepare('SELECT count(*) AS n FROM agent_provider_calls').get()).toMatchObject({n:0});
    expect(()=>db.exec("UPDATE local_workflow_receipts SET reason=NULL WHERE kind='executed'")).toThrow(/immutable/);
  });

  it('拒绝环、改写依赖、远程节点、外来采样、跳步和缺少独立确认',async()=>{
    const {metric}=await ready(),save=saveBody(metric);
    const a={tool:'project.counts',dependsOn:[]},b={tool:'metric.verify',dependsOn:[a.tool]},
      c={tool:'reference.summary',dependsOn:[b.tool]};
    for (const nodes of [[],[a,b],[a,a,c],[a,b,c,c],[{...a,dependsOn:[c.tool]},b,c],[a,b,{...c,dependsOn:[a.tool]}],
      [a,b,{...c,dependsOn:[a.tool,b.tool]}],[a,b,{...c,dependsOn:[b.tool,b.tool]}],[a,b,{...c,tool:'spark'}],
      [a,{...b,sql:'not accepted'},c]]) await request(base(),{...save,nodes},400);
    for (const extra of [{template:'mysql'},{target:'remote'},{metric:undefined},{mode:'write'},{confirmRead:true}]) {
      await request(base(),{...save,...extra},400);
    }
    const w:Workflow=(await request(base(),save,201)).workflow;
    const body=expandBody(w),url=base()+'/'+w.id+'/expand';
    await request(url,{...body,confirmRead:false},400);
    await request(url,{...body,planHash:'0'.repeat(64)},409);
    await request(url,{...body,requestId:save.requestId},409);
    const r:Run=(await request(url,body,201)).run;
    const executeUrl=at(r)+'/execute';
    await request(executeUrl,{...exec(r),tool:'reference.summary'},409);
    for (const extra of [{confirm:false},{tool:'hive'},{gate:{allowed:true}},{target:'external'},{dependsOn:[]},{revision:0}]) {
      await request(executeUrl,{...exec(r),...extra},400);
    }
    expect(await open(r)).toEqual(r);
    const overview=await request(base()+'/gate');
    expect(overview).toMatchObject({template:'metric-check-v1',maxConcurrent:1,mode:'local-read-only'});
    expect(overview.capabilities.slice(1).every((v:{state:string})=>v.state==='authorization-required')).toBe(true);
    await request(base()+'/gate?mock=true',undefined,400);
    await request(base()+'?offset=-1',undefined,400);
  });

  it('未知、过期、模拟、低资源和伪造的通过回执均不可派发；重启不自动重试',async()=>{
    const r=await startRun((await ready()).metric);
    const count=vi.spyOn(tools,'counts');
    const sample={parallelism:8,freeMemoryMiB:4096,freeDiskMiB:2048,rssMiB:128,sampledAt:Date.now()};
    const tool='project.counts';
    const inspect=vi.spyOn(gate,'inspectLocalGate');
    let last=r;
    for (const g of [gate.inspectSyntheticGate(tool,{}),gate.inspectSyntheticGate(tool,{...sample,sampledAt:1}),
        gate.inspectSyntheticGate(tool,sample),gate.inspectSyntheticGate(tool,{...sample,freeMemoryMiB:1}),
        {...(await request(base()+'/gate')).gates[0]}]) {
      inspect.mockReturnValueOnce(g);
      const cmd=exec(last),url=at(last)+'/execute';
      last=(await request(url,cmd,201)).run;
      expect(last.state).toBe('waiting');
      expect(last.nextTool).toBe(tool);
      expect(last.timeline.at(-1)).toMatchObject({kind:'waiting',reason:'resource',result:null,
        gate:{allowed:false,reason:g.allowed?'stale':g.reason}});
      expect((await request(url,cmd,200)).run).toEqual(last);
    }
    expect(count).not.toHaveBeenCalled();expect(inspect).toHaveBeenCalledTimes(5);
    await close();await start();
    expect(await open(last)).toEqual(last);
    expect(inspect).toHaveBeenCalledTimes(5);
    const active=await execute(last);
    expect(active.nextTool).toBe('metric.verify');
    expect(count).toHaveBeenCalledTimes(1);
    const before=active.timeline.at(-1)!.receiptHash;
    inspect.mockReturnValueOnce(gate.inspectSyntheticGate('metric.verify',{...sample,freeDiskMiB:1}));
    const waiting=await execute(active);
    expect(waiting.timeline.at(-1)).toMatchObject({kind:'waiting',dependencyHash:before,gate:{reason:'disk'}});
    expect((await execute(waiting)).timeline.at(-1)).toMatchObject({kind:'executed',dependencyHash:before});
    expect(count).toHaveBeenCalledTimes(1);
  });

  it('跨项目与其他入口互斥；停止后不能继续，重放不得更改已关闭的状态',async()=>{
    const {metric}=await ready();
    const w=await savePlan(metric),r=await expand(w);
    const other=(await request('/api/v1/projects',{name:'第二个工作区'})).id;
    for (const target of [base(other)+'/'+w.id,at(r,other)]) await request(target,undefined,404);
    await request(base(other),saveBody(metric),404);
    await request(base(other)+'/'+w.id+'/expand',expandBody(w),404);
    await request(at(r,other)+'/execute',exec(r),404);
    await request(at(r,other)+'/stop',payload(r),404);
    for (const agent of ['/agent/runs','/agent/control-runs']) await request(api()+agent+'/'+r.id,undefined,404);
    expect((await request(base(other)+'/runs')).items).toEqual([]);
    const wait=vi.spyOn(gate,'inspectLocalGate').mockReturnValueOnce(gate.inspectSyntheticGate('project.counts',{}));
    const waiting=await execute(r);
    const cmd=payload(waiting);
    const stopped:Run=(await request(at(r)+'/stop',cmd,201)).run;
    expect(stopped).toMatchObject({state:'stopped',nextTool:null});
    expect((await request(at(r)+'/stop',cmd,200)).run).toEqual(stopped);
    await request(at(r)+'/stop',payload(stopped),409);
    await request(at(r)+'/execute',{...exec(stopped),tool:'project.counts'},409);
    expect(wait).toHaveBeenCalledTimes(1);
    const archived=await rt.app.inject({method:'PATCH',url:api()+'/status',payload:{status:'archived',expectedRevision:1}});
    expect(archived.statusCode).toBe(200);
    for (const url of [base(),base()+'/gate',base()+'/'+w.id,at(r)]) await request(url,undefined,409);
    await request(base()+'/'+w.id+'/expand',expandBody(w),409);
  });

  it('旧指标版本不能再展开或产生摘要，先前已落账结果仅保留历史快照',async()=>{
    const {metric,save}=await ready();
    const w=await savePlan(metric);
    const verified=await execute(await execute(await expand(w)));
    const done=await execute(verified);
    const old=await execute(await execute(await expand(w)));
    await request(api()+'/metrics/definitions',{...save,name:'测试新版',definitionId:metric.definitionId,
      expectedRevision:1,requestId:randomUUID()},201);
    await request(base(),saveBody(metric),409);
    await request(base()+'/'+w.id+'/expand',expandBody(w),409);
    const blocked=await execute(old);
    expect(blocked).toMatchObject({state:'blocked',nextTool:null});
    expect(blocked.timeline.at(-1)).toMatchObject({kind:'blocked',tool:'reference.summary',reason:'stale',result:null});
    expect(await open(done)).toEqual(done);
    expect(done.timeline.at(-1)!.result).toMatchObject({snapshotOnly:true,contractAmount:'180.00'});
    const other=(await request('/api/v1/projects',{name:'外部项目'})).id;
    await request(at(done,other),undefined,404);
    await request(at(old,other)+'/execute',exec(old),404);
  });

  it.each(['asset','knowledge'] as const)('复算后 %s 变化阻断未落账摘要，不重跑核验',async(kind)=>{
    const {metric}=await ready();
    const verify=vi.spyOn(engine,'verifyProjectMetrics');
    const checked=await execute(await execute(await startRun(metric)));
    expect(checked.nextTool).toBe('reference.summary');
    if (kind==='asset') await upload('receipts',fixture('receipts').replace('20.00','21.00'),receipts);
    else await sign(contracts,'col_start_day','日',0,false);
    const blocked=await execute(checked);
    expect(blocked.state).toBe('blocked');
    expect(blocked.timeline.at(-1)).toMatchObject({reason:'stale',result:null,
      dependencyHash:checked.timeline.at(-1)!.receiptHash});
    expect(verify).toHaveBeenCalledTimes(1);
    expect(business()).toMatchObject({receipts:0,reviews:0,publications:0,artifacts:0});
  });

  it('明细错例真实不一致，不生成摘要；错误和非授权工具均不可重试为成功',async()=>{
    const {metric}=await ready('detail-join');
    const r=await execute(await startRun(metric));
    const blocked=await execute(r);
    expect(blocked).toMatchObject({state:'blocked',nextTool:null});
    expect(blocked.timeline.at(-1)).toMatchObject({kind:'blocked',reason:'mismatch',
      result:{status:'mismatch',verified:false}});
    await request(at(r)+'/execute',{...exec(blocked),tool:'reference.summary'},409);
    await request(at(r)+'/stop',payload(blocked),409);
    expect(JSON.stringify(blocked)).not.toContain('contractAmount');
    const second=await execute(await expand(r.workflow));
    vi.spyOn(engine,'verifyProjectMetrics').mockImplementationOnce(()=>{throw new Error('sensitive test data');});
    const failed=await execute(second);
    expect(failed.timeline.at(-1)).toMatchObject({kind:'blocked',reason:'unavailable',result:null});
    expect(JSON.stringify(failed)).not.toContain('sensitive');
  });

  it('并发同请求幂等，不同请求冲突；回执写故障整体回滚，原 ID 可恢复',async()=>{
    const {metric}=await ready();
    const w=await savePlan(metric),create=expandBody(w),url=base()+'/'+w.id+'/expand';
    const opens=await Promise.all([call(url,create),call(url,create)]);
    expect(opens.map(v=>v.statusCode).sort()).toEqual([200,201]);
    const r:Run=opens[0]!.json().data.run;
    expect(opens[1]!.json().data.run).toEqual(r);
    const endpoint=at(r)+'/execute',step=exec(r);
    const count=vi.spyOn(tools,'counts');
    const pair=await Promise.all([call(endpoint,step),call(endpoint,step)]);
    expect(pair.map(v=>v.statusCode).sort()).toEqual([200,201]);
    expect(count).toHaveBeenCalledTimes(1);
    const current=await open(r);
    const race=await Promise.all([call(endpoint,exec(current)),call(endpoint,exec(current))]);
    expect(race.map(v=>v.statusCode).sort()).toEqual([201,409]);
    const checked=await open(r),body=exec(checked),db=rt.db.db;
    db.exec("CREATE TEMP TRIGGER simulated_fault BEFORE INSERT ON local_workflow_receipts WHEN NEW.tool='reference.summary' "+
      "BEGIN SELECT RAISE(ABORT,'simulated'); END");
    try {await request(endpoint,body,500);} finally {db.exec('DROP TRIGGER simulated_fault');}
    expect(await open(r)).toEqual(checked);
    expect(db.prepare('SELECT count(*) AS n FROM project_events WHERE task_id=?').get(r.id)).toMatchObject({n:3});
    expect(db.prepare('SELECT count(*) AS n FROM audit_events WHERE subject=?').get('workflow:'+r.id)).toMatchObject({n:3});
    expect((await request(endpoint,body,201)).run.state).toBe('completed');
    expect(db.prepare('SELECT count(*) AS n FROM local_workflow_receipts WHERE run_id=?').get(r.id)).toMatchObject({n:4});
  });

  it.each([
    ['0.00','0.00',null],['32.00','-0.04','-0.13'],
    ['999999999999999999999999999999999999.99','0.01','0.00']
  ])('以分精确计算组合比率：%s 元 / 收款 %s 元 → %s',async(contract,receipt,rate)=>{
    const {metric}=await ready('contract-grain',{
      contracts:'contract_id,subject_id,amount,start_day\nC001,001,'+contract+',2026-01-03\n',
      receipts:'receipt_id,contract_id,amount,paid_day\nP001,C001,'+receipt+',2026-02-03\n'
    });
    const done=await execute(await execute(await execute(await startRun(metric))));
    expect(done.state).toBe('completed');
    expect(done.timeline.at(-1)!.result).toMatchObject({contractAmount:contract,receiptAmount:receipt,ratePct:rate,
      nullRateSubjects:rate===null?3:2,snapshotOnly:true});
  });
});
