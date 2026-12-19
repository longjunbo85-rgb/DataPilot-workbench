import Fastify, { type FastifyInstance } from 'fastify';
import { registerErrorHandling } from '../src/http/error-handler.js';
import { registerLocalAgentControlRoutes } from '../src/modules/local-agent-control/routes.js';
import type { Run } from '../src/modules/local-agent-control/store.js';
import { createDraftRun } from '../src/modules/local-agent-control/service.js';
import * as store from '../src/modules/local-agent-control/store.js';
import * as provider from '../src/modules/agent-provider/index.js';
import * as tools from '../src/modules/local-agent/model.js';
import * as policy from '../src/modules/local-agent-control/tool-policy.js';
import { sha } from '../src/modules/etl/engine.js';
import * as engine from '../src/modules/metrics/bindings.js';
import { AuditRepository } from '../src/modules/audit/repository.js';
import { TaskEventRepository } from '../src/modules/tasks/events.js';
import { ProjectRepository } from '../src/modules/projects/repository.js';
import { AssetService } from '../src/modules/assets/service.js';
import { AssetStorage } from '../src/modules/assets/storage.js';
import { AssetRepository } from '../src/modules/assets/repository.js';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { repoRoot } from '../src/paths.js';
import { createTestRuntime, type TestRuntime } from './helpers.js';

type Asset={id:string;version:string;sourceId:string};
const fixture=(name:string)=>readFileSync(path.join(repoRoot,'fixtures','synthetic','a03-workbench',name+'.csv'),'utf8');

describe('T8 持久控制 · 暂停、授权、幂等、选步竞态和真实复算',()=>{
  let rt:TestRuntime,root:string,project:string;
  let subjects:Asset,contracts:Asset,receipts:Asset;
  let first:string,second:string;
  const api=(p=project)=>'/api/v1/projects/'+p;
  const query=()=>({relationshipIds:[first,second],from:'2026-01-01',asOf:'2026-06-30',
    contractAmount:'col_amount',contractDate:'col_start_day',receiptId:'col_receipt_id',
    receiptAmount:'col_amount',receiptDate:'col_paid_day',status:'all-effective',mode:'contract-grain'});
  function call(url:string,body?:object) {
    const server=url.includes('/agent/control-runs')?agent:rt.app;
    return server.inject({method:body===undefined?'GET':'POST',url,payload:body,headers:{'idempotency-key':randomUUID()}});
  }
  async function request(url:string,body?:object,code?:number) {
    const response=await call(url,body);
    const message=url+' '+response.body.slice(0,400);
    if (code) expect(response.statusCode,message).toBe(code);
    else expect(response.statusCode,message).toBeLessThan(300);
    if (url.includes('/agent/control-runs') && response.statusCode<300) expect(response.headers['cache-control']).toBe('no-store');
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
  let agent:FastifyInstance;
  async function start() {
    rt=await createTestRuntime({},{dataRoot:root,cleanup:false});
    const db=rt.db.db;
    // Canonical registrations take precedence after integration; no migration is
    // installed by the product module or on the user's working database.
    const version=Number(db.prepare('PRAGMA user_version').get()?.user_version);
    if (version>10) {
      expect(rt.app.hasRoute({method:'POST',url:'/api/v1/projects/:projectId/agent/control-runs'})).toBe(true);
      expect(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' "+
        "AND name IN ('agent_handoff_leases','agent_control_runs','agent_control_steps')").get()).toMatchObject({n:3});
      agent=rt.app;
      return;
    }
    for (const [table,dir] of [['agent_handoff_leases','agent-handoff'],['agent_control_runs','local-agent-control']] as const) {
      if (!db.prepare('SELECT 1 FROM sqlite_master WHERE name=?').get(table)) {
        db.exec(readFileSync(path.join(repoRoot,'apps/server/src/modules',dir,'schema.sql'),'utf8'));
      }
    }
    const audit=new AuditRepository(db),events=new TaskEventRepository(db);
    const projects=new ProjectRepository(db,events,audit);
    const storage=new AssetStorage(path.join(root,'projects'));
    const assets=new AssetService({db,projects,storage,events,audit,repo:new AssetRepository(db)});
    agent=Fastify() as unknown as FastifyInstance;
    registerErrorHandling(agent);
    registerLocalAgentControlRoutes(agent,{db,assets,projects,storage,events,audit});
    await agent.ready();
  }
  async function close() {
    if (agent && agent!==rt.app) await agent.close();
    await rt.close();
  }
  const base=(p=project)=>api(p)+'/agent/control-runs';
  const at=(r:Run,p=project)=>base(p)+'/'+r.id;
  const payload=(r:Run)=>({requestId:randomUUID(),generation:r.lease.generation,revision:r.revision});
  const exec=(r:Run)=>({...payload(r),tool:r.nextTool,suggestionId:r.suggestionId,confirm:true});
  const open=async(r:Run):Promise<Run>=>(await request(at(r))).run;
  const next=async(r:Run):Promise<Run>=>(await request(at(r)+'/suggest',payload(r),201)).run;
  const execute=async(r:Run):Promise<Run>=>(await request(at(r)+'/execute',exec(r),201)).run;
  const create=async(extra:object={}):Promise<Run>=>(await request(base(),{requestId:randomUUID(),confirmRead:true,...extra},201)).run;
  const control=async(r:Run,op:'pause'|'resume'|'revoke'|'grant'|'stop'):Promise<Run>=>
    (await request(at(r)+'/'+op,{...payload(r),...(op==='grant'?{confirmRead:true}:{})},201)).run;
  async function ready(mode='contract-grain') {
    subjects=await upload('hosts'); contracts=await upload('contracts'); receipts=await upload('receipts');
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
    root=mkdtempSync(path.join(repoRoot,'evidence','codex','checks','local-agent-t8-fixture-'));
    await start();
    project=(await request('/api/v1/projects',{name:'独立只读项目'})).id;
  });
  afterEach(async()=>{vi.restoreAllMocks();if (rt) await close();});

  it('真实 A05：盘点后暂停、重启、显式重新选步，已完成工具及已确认回执不会重复执行',async()=>{
    const {metric,report}=await ready();
    const original=business();
    const verify=vi.spyOn(engine,'verifyProjectMetrics'),perform=vi.spyOn(tools,'perform');
    const originalCreate={requestId:randomUUID(),confirmRead:true,metric};
    const draft:Run=(await request(base(),originalCreate,201)).run;
    expect((await request(base(),originalCreate,200)).run).toEqual(draft);
    expect(draft).toMatchObject({state:'planned',revision:1,plan:['project.counts','metric.verify'],
      lease:{revision:1,generation:1,granted:true,paused:false,canDispatch:true},budget:{callLimit:4,calls:0}});
    const step1=await next(draft), step1Body=exec(step1);
    const checkpoint:Run=(await request(at(step1)+'/execute',step1Body,201)).run;
    const second=await next(checkpoint),obsolete=exec(second);
    expect(second.timeline.filter(e=>e.kind==='executed')[0]!.result).toEqual({assetCount:3,metricCount:1});
    const paused=await control(second,'pause');
    expect(paused).toMatchObject({state:'paused',nextTool:null,suggestionId:null,pending:null,
      lease:{generation:2,granted:true,paused:true,canDispatch:false},budget:{calls:2}});
    await close();await start();
    expect(await open(paused)).toEqual(paused);
    await request(at(paused)+'/execute',obsolete,409);
    await request(at(paused)+'/suggest',payload(paused),409);
    await request(at(paused)+'/execute',step1Body,409);
    const resumed=await control(paused,'resume');
    expect(resumed).toMatchObject({state:'planned',nextTool:'metric.verify',suggestionId:null,
      lease:{generation:3,canDispatch:true},budget:{calls:2}});
    expect(verify).not.toHaveBeenCalled();
    const fresh=await next(resumed);
    expect(fresh.suggestionId).not.toBe(second.suggestionId);
    await request(base(),originalCreate,409);
    await request(at(fresh)+'/execute',{...exec(fresh),suggestionId:obsolete.suggestionId},409);
    await request(at(fresh)+'/execute',{...exec(fresh),generation:1},409);
    await request(at(fresh)+'/execute',{...exec(fresh),tool:'project.counts'},409);
    const receipt=exec(fresh);
    const done:Run=(await request(at(fresh)+'/execute',receipt,201)).run;
    expect(done).toMatchObject({state:'completed',revision:11,nextTool:null,lease:{generation:3,canDispatch:false},
      budget:{calls:3,spentTokens:0,reservedTokens:0,tokenLimit:0}});
    expect(done.timeline.at(-1)!.result).toMatchObject({verified:true,subjectCount:3,differenceCount:0,fingerprint:report.fingerprint});
    expect(done.timeline.map(e=>e.kind)).toEqual(['planned','selecting','suggested','executed','selecting','suggested',
      'paused','resumed','selecting','suggested','executed']);
    expect(done.timeline.map(e=>e.generation)).toEqual([1,1,1,1,1,1,2,3,3,3,3]);
    await close();await start();
    expect((await request(at(done)+'/execute',receipt,200)).run).toEqual(done);
    expect(perform.mock.calls.map(c=>c[2])).toEqual(['project.counts','metric.verify']);
    expect(verify).toHaveBeenCalledTimes(1);
    expect(business()).toEqual(original);
    expect((await request(base())).items).toEqual([done]);
    const db=rt.db.db;
    const events=db.prepare('SELECT cursor,safe_payload FROM project_events WHERE task_id=? ORDER BY cursor').all(done.id);
    const audit=db.prepare("SELECT safe_metadata FROM audit_events WHERE action LIKE 'agent.control.%' ORDER BY seq").all();
    expect(events.map(e=>e.cursor)).toEqual(done.timeline.map(e=>e.cursor));
    expect(events.map(e=>e.safe_payload)).toEqual(audit.map(e=>e.safe_metadata));
    expect(JSON.stringify({events,audit,done})).not.toMatch(/合成合同回款率|企业 A|\bSELECT\b|col_|"150\.00"|subjectId|apiKey/i);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('撤回即失效，重新授权不自动恢复；控制命令按代次幂等，不复活旧建议',async()=>{
    const begin=await create(),ticket=await next(begin),old=exec(ticket);
    const revoke=payload(ticket);
    const blocked:Run=(await request(at(ticket)+'/revoke',revoke,201)).run;
    expect(blocked).toMatchObject({state:'paused',suggestionId:null,
      lease:{generation:2,granted:false,paused:true,canDispatch:false}});
    expect((await request(at(ticket)+'/revoke',revoke,200)).run).toEqual(blocked);
    await request(at(blocked)+'/resume',payload(blocked),409);
    await request(at(blocked)+'/execute',old,409);
    await request(at(blocked)+'/grant',payload(blocked),400);
    await request(at(blocked)+'/grant',{...payload(blocked),confirmRead:true,scope:'full'},400);
    const grant={...payload(blocked),confirmRead:true};
    const granted:Run=(await request(at(blocked)+'/grant',grant,201)).run;
    expect(granted).toMatchObject({state:'paused',nextTool:null,lease:{generation:3,granted:true,canDispatch:false}});
    await request(at(granted)+'/suggest',payload(granted),409);
    const resumed=await control(granted,'resume');
    expect(resumed).toMatchObject({state:'planned',lease:{generation:4,canDispatch:true},budget:{calls:1}});
    await request(at(resumed)+'/grant',grant,409);
    await request(at(resumed)+'/suggest',{requestId:ticket.suggestionId,revision:1,generation:1},409);
    const newTicket=await next(resumed);
    expect(newTicket.budget.calls).toBe(2);
    expect(newTicket.suggestionId).not.toBe(old.suggestionId);
    await request(at(newTicket)+'/execute',{...old,revision:newTicket.revision,generation:4},409);
    expect((await execute(newTicket)).state).toBe('completed');
  });

  it('旧 T7 与受控 T8 互不可读或派发；跨项目、越界授权、旧请求复用均拒绝且不污染 v10',async()=>{
    const t7=api()+'/agent/runs';
    const plain=(await request(t7,{requestId:randomUUID()},201)).run;
    const oldRequest={requestId:randomUUID(),revision:plain.revision};
    const offered=(await request(t7+'/'+plain.id+'/suggest',oldRequest,201)).run;
    const controlled=await create();
    await request(at(controlled)+'/suggest',{...payload(controlled),requestId:oldRequest.requestId},409);
    expect(await open(controlled)).toEqual(controlled);
    const candidate=await next(controlled);
    await request(t7+'/'+candidate.id,undefined,404);
    await request(t7+'/'+candidate.id+'/suggest',{revision:candidate.revision,requestId:randomUUID()},404);
    await request(t7+'/'+candidate.id+'/execute',{revision:candidate.revision,requestId:randomUUID(),confirm:true,
      tool:candidate.nextTool,suggestionId:candidate.suggestionId},404);
    await request(base()+'/'+plain.id,undefined,404);
    await request(base()+'/'+plain.id+'/pause',{revision:offered.revision,generation:1,requestId:randomUUID()},404);
    const other=(await request('/api/v1/projects',{name:'第二隔离项目'})).id;
    await request(at(candidate,other)+'/execute',exec(candidate),404);
    await request(at(candidate,other)+'/pause',payload(candidate),404);
    for (const body of [{},{confirmRead:'true'},{confirmRead:true,callLimit:9},{confirmRead:true,source:'remote'}]) {
      await request(base(),{...body,requestId:randomUUID()},400);
    }
    await request(at(candidate)+'/execute',{...exec(candidate),confirm:false},400);
    await request(at(candidate)+'/execute',{...exec(candidate),tool:'metric.publish'},400);
    await request(at(candidate)+'/execute',{...exec(candidate),generation:undefined},400);
    const done=(await request(t7+'/'+plain.id+'/execute',{revision:offered.revision,requestId:randomUUID(),confirm:true,
      tool:offered.nextTool,suggestionId:offered.suggestionId},201)).run;
    expect(done.state).toBe('completed');
    expect((await request(t7)).items).toEqual([done]);
    expect((await request(base())).items).toEqual([candidate]);
  });

  it('已撤回且暂停的会话也能终止，终止绝不能再恢复或授予权限',async()=>{
    const paused=await control(await create(),'pause');
    const revoked=await control(paused,'revoke');
    const stopped=await control(revoked,'stop');
    expect(stopped).toMatchObject({state:'stopped',nextTool:null,suggestionId:null,
      lease:{stopped:true,granted:false,canDispatch:false},budget:{calls:0}});
    for (const op of ['grant','pause','resume','suggest','revoke','stop']) {
      await request(at(stopped)+'/'+op,{...payload(stopped),...(op==='grant'?{confirmRead:true}:{})},409);
    }
    expect(await open(stopped)).toEqual(stopped);
  });

  it('暂停不退还已使用的额度，恢复不自动扣费，拒绝后不能靠重新授权重置预算',async()=>{
    const old=await next(await create({callLimit:1}));
    const resumed=await control(await control(old,'pause'),'resume');
    expect(resumed.budget).toMatchObject({calls:1,remainingCalls:0});
    const terminal=await next(resumed);
    expect(terminal).toMatchObject({state:'blocked',lease:{canDispatch:false},budget:{calls:1,remainingCalls:0}});
    expect(terminal.timeline.at(-1)).toMatchObject({reason:'budget',result:null});
    expect(terminal.calls.map(c=>c.attempted)).toEqual([true,false]);
    await request(at(terminal)+'/grant',{...payload(terminal),confirmRead:true},409);
    await request(at(terminal)+'/execute',exec(old),409);
  });

  function barrier() {
    let signal!:()=>void;
    const promise=new Promise<void>(resolve=>{signal=resolve;});
    return {promise,signal};
  }
  it('派发前撤权且再次恢复、另开选步；此前意图即便此刻再次落账也不能扣除新额度',async()=>{
    const old=await create(),first=payload(old);
    const actual=provider.suggest;
    const entered=barrier(),hold=barrier(),entered2=barrier(),hold2=barrier();
    vi.spyOn(provider,'suggest').mockImplementationOnce(async(...args)=>{
      entered.signal();await hold.promise;return actual(...args);
    }).mockImplementationOnce(async(...args)=>{
      entered2.signal();await hold2.promise;return actual(...args);
    });
    const response=call(at(old)+'/suggest',first).then(r=>r);
    await entered.promise;
    const pending=await open(old);
    expect(pending.pending).toEqual(first);
    const revoked=await control(pending,'revoke');
    const resumed=await control(await control(revoked,'grant'),'resume');
    const second=payload(resumed);
    const fresh=call(at(resumed)+'/suggest',second).then(r=>r);
    await entered2.promise;
    hold.signal();
    const stale=await response;
    try {
      expect(stale.statusCode).toBe(409);
      expect(stale.json().data).toBeUndefined();
      expect(stale.body).not.toContain(second.requestId);
      expect((await open(old)).budget.calls).toBe(0);
    } finally {hold2.signal();}
    const result:Run=(await fresh).json().data.run;
    expect(result).toMatchObject({state:'suggested',suggestionId:second.requestId,budget:{calls:1}});
    expect(result.calls.map(c=>c.requestId)).toEqual([second.requestId]);
    await request(at(result)+'/suggest',first,409);
    expect((await execute(result)).state).toBe('completed');
  });

  it('已扣额度但建议迟到，暂停立即作废当前授权，迟到回执不改变状态',async()=>{
    const entered=barrier(),finish=barrier(),actual=provider.suggest;
    vi.spyOn(provider,'suggest').mockImplementationOnce(async(...args)=>{
      const decision=await actual(...args);entered.signal();await finish.promise;return decision;
    });
    const r=await create();
    const response=call(at(r)+'/suggest',payload(r)).then(reply=>reply);
    await entered.promise;
    const paused=await control(await open(r),'pause');
    finish.signal();
    const late=await response;
    expect(late.statusCode).toBe(409);
    expect(late.json().data).toBeUndefined();
    expect(await open(r)).toEqual(paused);
    expect(paused.budget.calls).toBe(1);
    expect(paused.timeline.map(t=>t.kind)).toEqual(['planned','selecting','paused']);
    expect((await next(await control(paused,'resume'))).budget.calls).toBe(2);
  });

  it('选步回执丢失后按原请求恢复；故障点回滚租约、命令、状态和审计',async()=>{
    const r=await create(),original=payload(r);
    rt.db.db.exec("CREATE TEMP TRIGGER delay BEFORE INSERT ON agent_control_steps WHEN NEW.kind='suggested' "+
      "BEGIN SELECT RAISE(ABORT,'synthetic'); END");
    try {await request(at(r)+'/suggest',original,500);} finally {rt.db.db.exec('DROP TRIGGER delay');}
    await close();await start();
    const pending=await open(r);
    expect(pending.pending).toEqual(original);
    const chosen:Run=(await request(at(r)+'/suggest',pending.pending!,200)).run;
    expect(chosen).toMatchObject({state:'suggested',budget:{calls:1},suggestionId:original.requestId});
    const db=rt.db.db,command=payload(chosen);
    db.exec("CREATE TEMP TRIGGER fault BEFORE INSERT ON agent_control_steps WHEN NEW.kind='revoked' "+
      "BEGIN SELECT RAISE(ABORT,'synthetic'); END");
    try {await request(at(r)+'/revoke',command,500);} finally {db.exec('DROP TRIGGER fault');}
    expect(await open(r)).toEqual(chosen);
    const closed:Run=(await request(at(r)+'/revoke',command,201)).run;
    expect(closed.lease.generation).toBe(2);
    expect(db.prepare('SELECT count(*) AS n FROM agent_handoff_leases WHERE run_id=?').get(r.id)).toMatchObject({n:2});
    expect(db.prepare('SELECT count(*) AS n FROM project_events WHERE task_id=?').get(r.id)).toMatchObject({n:4});
    expect(db.prepare("SELECT count(*) AS n FROM audit_events WHERE action LIKE 'agent.control.%'").get()).toMatchObject({n:4});
  });

  it('并发控制同一代仅一次生效，同一执行请求不重复，重复确认后撤回无权越过终态',async()=>{
    const r=await create(),command=payload(r),pause=at(r)+'/pause';
    const pair=await Promise.all([call(pause,command),call(pause,command)]);
    expect(pair.map(t=>t.statusCode).sort()).toEqual([200,201]);
    const paused=await open(r),resume=at(paused)+'/resume';
    const race=await Promise.all([call(resume,payload(paused)),call(resume,payload(paused))]);
    expect(race.map(t=>t.statusCode).sort()).toEqual([201,409]);
    const active=await next(await open(r));
    const confirm=exec(active),url=at(active)+'/execute';
    const calls=await Promise.all([call(url,confirm),call(url,confirm)]);
    expect(calls.map(t=>t.statusCode).sort()).toEqual([200,201]);
    const done=await open(active);
    expect(done.timeline.filter(t=>t.kind==='executed')).toHaveLength(1);
    await request(at(done)+'/revoke',payload(done),409);
  });

  const drafts=(p=project)=>api(p)+'/agent/plan-drafts';
  const draftTicket=(r:{id:string;planHash:string})=>({draftId:r.id,planHash:r.planHash});
  const confirmDraft=(r:{id:string;planHash:string},status=201)=>request(drafts()+'/confirm',
    {...draftTicket(r),confirmRead:true},status);

  it('本地语句：根据真实项目资产生成草案、调整和取消不创建任务；明确授权、重放与审计',async()=>{
    await upload('hosts');
    const table=()=>rt.db.db.prepare('SELECT count(*) AS n FROM agent_control_runs').get()?.n;
    const read=vi.spyOn(tools,'perform');
    const a=(await request(drafts(),{prompt:'帮我理解当前项目中的所有数据表。'})).draft;
    expect(a).toMatchObject({mode:'inventory',source:'local-rules',assetCount:1,metricCount:0,
      steps:[{tool:'project.counts',requiresConfirmation:true}]});
    expect(a.assets).toHaveLength(1);
    const other=(await request('/api/v1/projects',{name:'另一个项目'})).id;
    await request(drafts(other)+'/confirm',{...draftTicket(a),confirmRead:true},404);
    await request(drafts()+'/confirm',{...draftTicket(a),planHash:'a'.repeat(64),confirmRead:true},409);
    await request(drafts()+'/confirm',{...draftTicket(a),confirmRead:false},400);
    await request(drafts()+'/confirm',{...draftTicket(a),confirmRead:true,tools:['metric.publish']},400);
    expect(table()).toBe(0);expect(read).not.toHaveBeenCalled();
    expect(await request(drafts()+'/cancel',draftTicket(a))).toEqual({cancelled:true});
    await confirmDraft(a,404);
    const prompt='请帮我盘点当前项目的数据表！';
    const b=(await request(drafts(),{prompt,callLimit:1})).draft;
    expect(b.planHash).not.toBe(a.planHash);
    const created:Run=(await confirmDraft(b)).run;
    expect((await confirmDraft(b,200)).run).toEqual(created);
    expect(created).toMatchObject({draftScope:b.scopeHash,state:'planned',budget:{calls:0,tokenLimit:0},plan:['project.counts']});
    expect(table()).toBe(1);expect(read).not.toHaveBeenCalled();
    const audit=rt.db.db.prepare("SELECT safe_metadata AS body FROM audit_events WHERE action='agent.control.planned'").get();
    expect(JSON.parse(String(audit?.body))).toMatchObject({draftScope:b.scopeHash});
    expect(JSON.stringify(audit)).not.toContain(prompt);
    const suggested=await next(created);
    expect(read).not.toHaveBeenCalled();
    await request(at(suggested)+'/execute',{...exec(suggested),confirm:false},400);
    expect(read).not.toHaveBeenCalled();
    const done=await execute(suggested);
    expect(done).toMatchObject({state:'completed',budget:{calls:1}});
    expect(done.timeline.at(-1)?.result).toEqual({assetCount:1,metricCount:0});
    await request(drafts()+'/cancel',draftTicket(b),409);
  });

  it('真实三表计数与复算，草案匹配版本和字段，确认后仍逐步确认；不会保存核验或发布',async()=>{
    const {metric,report}=await ready();
    const recorded=business(),verify=vi.spyOn(engine,'verifyProjectMetrics');
    const sentence='检查当前指标结果是否可信？';
    await request(drafts(),{prompt:sentence},400);
    await request(drafts(),{prompt:sentence,metric,callLimit:1},400);
    await request(drafts(),{prompt:sentence,metric:{...metric,definitionHash:'a'.repeat(64)}},409);
    const {draft}=await request(drafts(),{prompt:sentence,metric});
    expect(draft).toMatchObject({metric,mode:'verify',source:'local-rules',assetCount:3,metricCount:1,
      steps:[{tool:'project.counts',dependsOn:[]},{tool:'metric.verify',dependsOn:['project.counts']}],
      input:[{role:'主体',versionId:subjects.version},{role:'合同',versionId:contracts.version},{role:'回款',versionId:receipts.version}]});
    expect(draft.input.every((t:{fields:unknown[]})=>t.fields.length)).toBe(true);
    const {run}=await confirmDraft(draft);
    expect(run).toMatchObject({state:'planned',draftScope:draft.scopeHash,metric,lease:{granted:true,canDispatch:true}});
    expect(verify).not.toHaveBeenCalled();
    const one=await execute(await next(run));
    const two=await next(one);
    expect(verify).not.toHaveBeenCalled();
    await request(at(two)+'/execute',{...exec(two),tool:'project.counts'},409);
    const done=await execute(two);
    expect(done).toMatchObject({state:'completed',budget:{calls:2,tokenLimit:0}});
    expect(done.timeline.at(-1)?.result).toMatchObject({verified:true,fingerprint:report.fingerprint});
    expect(verify).toHaveBeenCalledTimes(1);
    expect(business()).toEqual(recorded);
  });

  it('草案之后的新文件、停用来源和缺失映射不进入执行；已保存的绑定在重启后检查',async()=>{
    const {metric}=await ready();
    const value={prompt:'复核回款指标',metric};
    const {draft}=await request(drafts(),value);
    const run=(await confirmDraft(draft)).run as Run;
    const offered=await next(run);
    await close();await start();
    expect((await open(offered)).draftScope).toBe(draft.scopeHash);
    await confirmDraft(draft,404);
    const notConfirmed=(await request(drafts(),value)).draft;
    const one=await upload('extra','id,label\n001,新资产\n');
    expect(one.id).toBeTruthy();
    await confirmDraft(notConfirmed,409);
    const read=vi.spyOn(tools,'perform');
    const stale=await execute(offered);
    expect(stale).toMatchObject({state:'blocked',timeline:expect.arrayContaining([expect.objectContaining({reason:'stale'})])});
    expect(read).not.toHaveBeenCalled();
    const db=rt.db.db;
    db.prepare(`DELETE FROM field_mappings WHERE asset_version_id=? AND field_id IN
      (SELECT id FROM asset_fields WHERE asset_id=? AND stable_key=?)`).run(receipts.version,receipts.id,'col_amount');
    const blocked=await request(drafts(),value,409);
    expect(blocked.message).toContain('字段不在当前输入版本');
    const plan=(await request(drafts(),{prompt:'盘点项目'})).draft;
    const r=(await confirmDraft(plan)).run as Run;
    db.prepare("UPDATE data_sources SET status='disabled' WHERE project_id=? AND id=?").run(project,subjects.sourceId);
    await request(at(r)+'/suggest',payload(r),409);
    expect((await open(r)).budget.calls).toBe(0);
  });

  it('拒绝写入复合指令、外部动作、未知参数及过期草案，不持久化原始句子',async()=>{
    for(const prompt of ['复核回款指标后发布','删除数据表','盘点项目；执行 SQL','写一条关联查询','打开 http://example.invalid',
      '请把报表发给老师','盘点项目\n并覆盖工作区','a'.repeat(181),'','不盘点项目']) {
      const err=await request(drafts(),{prompt},400);
      if(prompt) expect(JSON.stringify(err)).not.toContain(prompt);
    }
    for(const extra of [{tool:'publish'},{sql:'select 1'},{endpoint:'http://example.invalid'},{sourceId:randomUUID()},{callLimit:9}]) {
      await request(drafts(),{prompt:'盘点项目',...extra},400);
    }
    const {draft}=await request(drafts(),{prompt:'盘点项目'});
    const time=vi.spyOn(Date,'now').mockReturnValue(draft.expiresAt+1);
    try {await confirmDraft(draft,409);}finally{time.mockRestore();}
    expect(rt.db.db.prepare('SELECT count(*) n FROM agent_control_runs').get()?.n).toBe(0);
  });


  const evidence=(r:Run)=>request(at(r)+'/evidence');
  const context=(r:Run)=>request(at(r)+'/signed-context');
  it('签认引用：真实直接依据可打开，跨项目拒绝，重启不移花接木，回执和选步不含释义',async()=>{
    const {metric}=await ready();
    const before=business();
    const {draft}=await request(drafts(),{prompt:'复核回款指标',metric});
    const c=draft.context;
    expect(c).toMatchObject({v:2,projectId:project,totalFields:9,definitionId:metric.definitionId,definitionHash:metric.definitionHash});
    expect(sha(JSON.stringify(c))).toBe(draft.scopeHash);
    expect(c.items).toMatchObject([
      {kind:'field',role:'合同',unit:'元',summary:'测试口径 col_amount（元）'},
      {kind:'field',role:'回款',unit:'元',summary:'测试口径 col_amount（元）'},
      {kind:'relationship',role:'主体 → 合同',id:first},
      {kind:'relationship',role:'合同 → 回款',id:second}
    ]);
    const other=(await request('/api/v1/projects',{name:'隔离的项目'})).id;
    for(const item of c.items) {
      const path='/knowledge/references/'+item.kind+'/'+item.id;
      const ref=await request(api()+path);
      expect(ref.resolved).toMatchObject({state:'current',fingerprint:item.fingerprint,recordedAt:item.at});
      await request(api(other)+path,undefined,404);
    }
    await request(drafts(),{prompt:'复核回款指标',metric,context:c},400);
    await request(drafts()+'/confirm',{...draftTicket(draft),confirmRead:true,items:c.items},400);
    const r:Run=(await confirmDraft(draft)).run;
    await request(at(r,other)+'/signed-context',undefined,404);
    await request(at(r)+'/signed-context?projectId='+other,undefined,400);
    await close();await start();
    expect(await context(r)).toEqual({state:'current',runId:r.id,projectId:project,scopeHash:draft.scopeHash,context:c});
    const suggest=vi.spyOn(provider,'suggest');
    const done=await execute(await next(await execute(await next(r))));
    expect(done.state).toBe('completed');
    expect((await context(done)).context).toEqual(c);
    const command=rt.db.db.prepare('SELECT safe_payload FROM project_events WHERE task_id=?').all(r.id);
    expect(JSON.stringify([command,done,await evidence(done),suggest.mock.calls.map(x=>x[1])]))
      .not.toMatch(/测试口径|合成说明|复核回款指标|合成合同回款率|col_amount|企业 A/);
    expect(business()).toEqual(before);
  });

  it('签认引用：口径冲突、同名同单位重签分别阻断确认、取建议、恢复和已发的执行票据',async()=>{
    const {metric}=await ready();
    const plan=async()=>(await request(drafts(),{prompt:'复算回款率',metric})).draft;
    const old=await plan(),pending=(await confirmDraft(await plan())).run as Run;
    const paused=await control((await confirmDraft(await plan())).run,'pause');
    const offered=await next(await execute(await next((await confirmDraft(await plan())).run)));
    const verify=vi.spyOn(engine,'verifyProjectMetrics');
    await sign(receipts,'col_amount','万元',2,false);
    await confirmDraft(old,409);
    await request(at(pending)+'/suggest',payload(pending),409);
    await request(at(paused)+'/resume',payload(paused),409);
    expect((await context(pending))).toMatchObject({state:'stale',context:null});
    expect((await open(pending)).budget.calls).toBe(0);
    await sign(receipts,'col_amount','元',3,true);
    const updated=await plan();
    expect(updated.context.items[1].id).not.toBe(old.context.items[1].id);
    expect(updated.scopeHash).not.toBe(old.scopeHash);
    await confirmDraft(old,409);
    const blocked=await execute(offered);
    expect(blocked.state).toBe('blocked');
    expect(blocked.timeline.at(-1)?.reason).toBe('stale');
    expect(verify).not.toHaveBeenCalled();
    expect((await context(blocked))).toMatchObject({state:'stale',context:null});
    expect((await context((await confirmDraft(updated)).run)).context).toEqual(updated.context);
  });

  it('签认引用：盘点、非草案、升级前 v1 任务不追认；旧任务仍能只读执行',async()=>{
    const {metric}=await ready();
    const simple=(await request(drafts(),{prompt:'盘点项目'})).draft;
    expect(simple.context).toBeNull();
    for(const r of [(await confirmDraft(simple)).run,await create({metric})]) {
      expect(await context(r)).toMatchObject({state:'unbound',context:null});
    }
    const {draft}=await request(drafts(),{prompt:'复算回款率',metric});
    const db=rt.db.db,events=new TaskEventRepository(db),audit=new AuditRepository(db);
    const projects=new ProjectRepository(db,events,audit);
    const storage=new AssetStorage(path.join(root,'projects'));
    const assets=new AssetService({db,projects,storage,events,audit,repo:new AssetRepository(db)});
    const legacy=createDraftRun({db,events,audit,projects,storage,assets},project,randomUUID(),metric,4,draft.context.inputScope).run;
    expect(await context(legacy)).toMatchObject({state:'unbound',context:null});
    expect((await execute(await next(await execute(await next(legacy))))).state).toBe('completed');
  });

  it('签认引用：非金额输入的新增签认纳入引用，未选取字段的签认不替换它',async()=>{
    const {metric}=await ready();
    const plan=async()=>(await request(drafts(),{prompt:'复算回款率',metric})).draft;
    const before=await plan();
    await sign(contracts,'col_contract_id','编号');
    const after=await plan();
    expect(after.context.items).toHaveLength(5);
    expect(after.context.items[0]).toMatchObject({kind:'field',role:'合同',unit:'编号'});
    await sign(subjects,'col_subject_name','名称');
    expect((await plan()).context).toEqual(after.context);
    await confirmDraft(before,409);
    expect((await context((await confirmDraft(after)).run)).context).toEqual(after.context);
  });
  it('工具回执：真实三表输入版本、权限、不可重复执行、重启和更新后仍查看当时结果',async()=>{
    const {metric}=await ready();
    const {draft}=await request(drafts(),{prompt:'复算回款率',metric});
    const r:Run=(await confirmDraft(draft)).run;
    const first=await execute(await next(r)),ticket=await next(first);
    const body=exec(ticket),done:Run=(await request(at(ticket)+'/execute',body,201)).run;
    const record=await evidence(done);
    expect(record.record.tools).toMatchObject([
      {tool:'project.counts',permission:'project:metadata:read',timeoutMs:3000},
      {tool:'metric.verify',permission:'project:metric:verify',timeoutMs:12000}
    ]);
    expect(record.record.entries).toHaveLength(7);
    expect(record.record.entries[3]).toMatchObject({actor:'local-user',command:'execute',legacy:false,
      proof:{status:'checked',scope:{total:3}}});
    const last=record.record.entries.at(-1);
    expect(last).toMatchObject({actorId:'local-user',outcome:'success',auditId:expect.any(String),proof:{
      status:'checked',scope:{total:3,versions:[
        {assetId:subjects.id,versionId:subjects.version,role:'subjects',version:1},
        {assetId:contracts.id,versionId:contracts.version,role:'contracts',version:1},
        {assetId:receipts.id,versionId:receipts.version,role:'receipts',version:1}
      ]}
    }});
    expect(record.digest).toBe(sha(JSON.stringify(record.record)));
    expect(last.proof.outputHash).toBe(sha(JSON.stringify(last.result)));
    expect(JSON.stringify(record)).not.toMatch(/复算回款率|合成合同回款率|企业 A|\bSELECT\b|col_|"150\.00"|apiKey/i);
    await upload('hosts',fixture('hosts')+'\n',subjects);
    await close();await start();
    expect(await evidence(done)).toEqual(record);
    await request(at(ticket)+'/execute',body,200);
    expect(await evidence(done)).toEqual(record);
    expect(business()).toMatchObject({receipts:0,reviews:0,publications:0});
    await request(at(done)+'/evidence?export=anything',undefined,400);
    const other=(await request('/api/v1/projects',{name:'第二项目'})).id;
    await request(at(done,other)+'/evidence',undefined,404);
  });
  it('旧执行记录保留幂等重放，显示未采集而非回填现在的资产版本',async()=>{
    const offered=await next(await create());
    const args=exec(offered),actual=store.append;
    // Mimic the preview.2 writer only in this synthetic fixture.
    vi.spyOn(store,'append').mockImplementationOnce((d,p,id,cmd,revision,length,next,settle)=>{
      const {proof,...old}=next;
      expect(proof?.v).toBe(1);
      const body={id,revision,generation:args.generation,suggestionId:args.suggestionId,tool:args.tool};
      return actual(d,p,id,{...cmd,hash:sha(JSON.stringify({action:'execute',body}))},revision,length,old,settle);
    });
    const done:Run=(await request(at(offered)+'/execute',args,201)).run;
    await upload('hosts');
    const data=(await evidence(done)).record;
    expect(data.entries.at(-1)).toMatchObject({legacy:true,proof:null,result:{assetCount:0,metricCount:0}});
    expect((await request(at(offered)+'/execute',args,200)).run).toEqual(done);
  });
  it('工具回执：空目录、非草案盘点、撤权、预算阻断不伪造执行证据',async()=>{
    const done=await execute(await next(await create()));
    expect((await evidence(done)).record.entries.at(-1).proof.scope).toEqual({total:0,digest:sha(''),versions:[]});
    const ticket=await next(await create({callLimit:1}));
    const revoked=await control(ticket,'revoke');
    const fresh=await control(await control(revoked,'grant'),'resume');
    const denied=await next(fresh);
    const e=(await evidence(denied)).record;
    expect(e.entries.at(-1)).toMatchObject({command:'suggest',actor:'local-rules',outcome:'denied',reason:'budget',proof:null});
    expect(e.entries.map((x:{generation:number})=>x.generation)).toEqual([1,1,1,2,3,4,4,4]);
    expect(e.entries.every((x:{proof:unknown})=>x.proof===null)).toBe(true);
  });
  it('工具回执：超过截止时间或返回多余字段时，禁止成功回执和未校验结果泄露',async()=>{
    const actual=policy.dispatch;
    const offered=await next(await create());
    let tick=0;
    vi.spyOn(policy,'dispatch').mockImplementationOnce((d,p,r,t)=>actual(d,p,r,t,()=>tick++*3000));
    const timeout=await execute(offered);
    expect(timeout.state).toBe('blocked');
    expect((await evidence(timeout)).record.entries.at(-1)).toMatchObject({outcome:'failure',reason:'unavailable',
      proof:{status:'timeout',scope:null,outputHash:null},result:null});
    vi.spyOn(tools,'perform').mockImplementationOnce(()=>({reason:null,result:{assetCount:0,metricCount:0,secret:'BAD-PRIVATE'}}));
    const invalid=await execute(await next(await create()));
    const receipt=await evidence(invalid);
    expect(receipt.record.entries.at(-1)).toMatchObject({proof:{status:'invalid-output',scope:null},result:null});
    expect(JSON.stringify(receipt)).not.toContain('BAD-PRIVATE');
  });
  it('工具回执：固定版本过期显示阻断；审计不一致或删除证明后不再可导出',async()=>{
    const {draft}=await request(drafts(),{prompt:'盘点项目'});
    const r=await next((await confirmDraft(draft)).run);
    await upload('hosts');
    const stale=await execute(r);
    const entry=(await evidence(stale)).record.entries.at(-1);
    expect(entry).toMatchObject({reason:'stale',proof:{status:'stale',scope:null},result:null});
    const db=rt.db.db;
    db.prepare("UPDATE audit_events SET safe_metadata=json_remove(safe_metadata,'$.proof') WHERE id=?").run(entry.auditId);
    await request(at(stale)+'/evidence',undefined,409);
    db.prepare("UPDATE project_events SET safe_payload=json_remove(safe_payload,'$.proof') WHERE project_id=? AND cursor=?").run(project,entry.cursor);
    await request(at(stale)+'/evidence',undefined,409);
  });
  it('工具回执：盘点头部 12 项，摘要覆盖全部版本；更新范围后历史不漂移',async()=>{
    for(let i=0;i<13;i++) await upload('table'+String.fromCharCode(65+i),'id,kind\n'+i+',example\n');
    const done=await execute(await next(await create()));
    const s=(await evidence(done)).record.entries.at(-1).proof.scope;
    expect(s.total).toBe(13);
    expect(s.versions).toHaveLength(12);
    const list=rt.db.db.prepare('SELECT a.id AS assetId,v.id AS versionId,v.version_number AS version FROM assets a '+
      'JOIN asset_versions v ON v.id=a.active_version_id WHERE a.project_id=? ORDER BY a.id').all(project);
    const all=list.map(v=>({...v,role:'inventory'}));
    expect(s.versions).toEqual(all.slice(0,12));
    expect(s.digest).toBe(sha(all.map(v=>JSON.stringify(v)+'\n').join('')));
  });

  it('暂停后人工更新指标定义：旧版本不得恢复；归档时拒绝控制和执行',async()=>{
    const {metric,save}=await ready();
    const r=await control(await execute(await next(await create({metric}))),'pause');
    await request(api()+'/metrics/definitions',{...save,name:'合成回款率第二版',definitionId:metric.definitionId,
      expectedRevision:1,requestId:randomUUID()},201);
    await request(at(r)+'/resume',payload(r),409);
    expect(await open(r)).toEqual(r);
    const offered=await next(await create());
    const archived=await rt.app.inject({method:'PATCH',url:api()+'/status',payload:{status:'archived',expectedRevision:1}});
    expect(archived.statusCode).toBe(200);
    await request(at(r)+'/revoke',payload(r),409);
    await request(at(offered)+'/execute',exec(offered),409);
    await request(at(offered),undefined,409);
    expect(business()).toMatchObject({receipts:0,reviews:0,publications:0});
  });
});
