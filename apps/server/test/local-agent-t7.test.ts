import type { Run } from '../src/modules/local-agent/store.js';
import * as provider from '../src/modules/agent-provider/index.js';
import * as engine from '../src/modules/metrics/bindings.js';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { repoRoot } from '../src/paths.js';
import { createTestRuntime, type TestRuntime } from './helpers.js';

type Asset={id:string;version:string;sourceId:string};
const fixture=(name:string)=>readFileSync(path.join(repoRoot,'fixtures','synthetic','a03-workbench',name+'.csv'),'utf8');

describe('T7 持久本地计划 · 双重选步门禁与幂等恢复',()=>{
  let rt:TestRuntime,root:string,project:string;
  let subjects:Asset,contracts:Asset,receipts:Asset;
  let first:string,second:string;
  const api=(p=project)=>'/api/v1/projects/'+p;
  const query=()=>({relationshipIds:[first,second],from:'2026-01-01',asOf:'2026-06-30',
    contractAmount:'col_amount',contractDate:'col_start_day',receiptId:'col_receipt_id',
    receiptAmount:'col_amount',receiptDate:'col_paid_day',status:'all-effective',mode:'contract-grain'});
  function call(url:string,body?:object) {
    return rt.app.inject({method:body===undefined?'GET':'POST',url,payload:body,headers:{'idempotency-key':randomUUID()}});
  }
  async function request(url:string,body?:object,code?:number) {
    const response=await call(url,body);
    const message=url+' '+response.body.slice(0,400);
    if (code) expect(response.statusCode,message).toBe(code);
    else expect(response.statusCode,message).toBeLessThan(300);
    if (url.includes('/agent/runs') && response.statusCode<300) expect(response.headers['cache-control']).toBe('no-store');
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
  async function start() {
    rt=await createTestRuntime({},{dataRoot:root,cleanup:false});
    expect(rt.app.hasRoute({method:'POST',url:'/api/v1/projects/:projectId/agent/runs'})).toBe(true);
    expect(rt.db.db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' "+
      "AND name IN ('agent_provider_budgets','local_agent_runs','local_agent_commands','local_agent_steps')").get())
      .toMatchObject({n:4});
  }
  async function close() {await rt.close();}
  const base=(p=project)=>api(p)+'/agent/runs';
  const at=(r:Run,p=project)=>base(p)+'/'+r.id;
  const payload=(r:Run)=>({requestId:randomUUID(),revision:r.revision});
  const exec=(r:Run)=>({...payload(r),tool:r.nextTool,suggestionId:r.suggestionId,confirm:true});
  const open=async(r:Run):Promise<Run>=>(await request(at(r))).run;
  const next=async(r:Run):Promise<Run>=>(await request(at(r)+'/suggest',payload(r),201)).run;
  const execute=async(r:Run):Promise<Run>=>(await request(at(r)+'/execute',exec(r),201)).run;
  const create=async(extra:object={}):Promise<Run>=>(await request(base(),{requestId:randomUUID(),...extra},201)).run;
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
    root=mkdtempSync(path.join(repoRoot,'evidence','codex','checks','local-agent-t7-fixture-'));
    await start();
    project=(await request('/api/v1/projects',{name:'独立只读项目'})).id;
  });
  afterEach(async()=>{vi.restoreAllMocks();if (rt) await close();});

  it('A05 固定两步真实复算；无明细、SQL、名称和业务写入，重启后已确认步骤不再执行',async()=>{
    const {metric,report}=await ready();
    const stats=business();
    const spy=vi.spyOn(provider,'suggest');
    const compute=vi.spyOn(engine,'verifyProjectMetrics');
    const createBody={requestId:randomUUID(),metric};
    const planned:Run=(await request(base(),createBody,201)).run;
    expect(planned).toMatchObject({state:'planned',revision:1,plan:['project.counts','metric.verify'],calls:[],metric,
      budget:{calls:0,spentTokens:0,reservedTokens:0,remainingCalls:2}});
    expect((await request(base(),createBody,200)).run).toEqual(planned);
    expect(spy).toHaveBeenCalledTimes(0);
    const step1=await next(planned);
    expect(step1).toMatchObject({state:'suggested',revision:3,nextTool:'project.counts',budget:{calls:1}});
    expect(step1.timeline.every(t=>t.result===null)).toBe(true);
    const counts=exec(step1);
    const middle:Run=(await request(at(step1)+'/execute',counts,201)).run;
    expect(middle).toMatchObject({state:'planned',revision:4,nextTool:'metric.verify',suggestionId:null});
    expect(middle.timeline.at(-1)!.result).toEqual({assetCount:3,metricCount:1});
    expect(compute).not.toHaveBeenCalled();
    await close();await start();
    expect((await request(at(middle)+'/execute',counts,200))).toMatchObject({replayed:true,run:middle});
    const step2=await next(middle);
    expect(spy.mock.calls.map(c=>c[1])).toEqual([
      {projectId:project,runId:planned.id,requestId:step1.suggestionId,allowedTools:['project.counts'],
        summary:{assetCount:0,metricCount:0,completedSteps:0}},
      {projectId:project,runId:planned.id,requestId:step2.suggestionId,allowedTools:['metric.verify'],
        summary:{assetCount:3,metricCount:1,completedSteps:1}}
    ]);
    expect(compute).not.toHaveBeenCalled();
    const runBody=exec(step2);
    const done:Run=(await request(at(step2)+'/execute',runBody,201)).run;
    expect(done).toMatchObject({state:'completed',revision:7,nextTool:null,suggestionId:null,
      budget:{calls:2,remainingCalls:0,spentTokens:0,tokenLimit:0}});
    expect(done.timeline.map(t=>t.kind)).toEqual(['planned','selecting','suggested','executed','selecting','suggested','executed']);
    expect(done.timeline.at(-1)!.result).toEqual({status:'matched',verified:true,subjectCount:3,differenceCount:0,issueCount:0,
      missingSignatures:7,fingerprint:report.fingerprint});
    expect(compute).toHaveBeenCalledTimes(1);
    await close();await start();
    expect((await request(at(done)+'/execute',runBody,200)).run).toEqual(done);
    expect(await open(done)).toEqual(done);
    await request(at(step2)+'/execute',exec(step2),409);
    expect(compute).toHaveBeenCalledTimes(1);
    const list=await request(base());
    expect(list).toEqual({items:[done],nextOffset:null});
    expect(business()).toEqual(stats);
    const db=rt.db.db;
    const audit=db.prepare("SELECT safe_metadata FROM audit_events WHERE action LIKE 'agent.local.%'").all();
    const events=db.prepare('SELECT cursor,safe_payload FROM project_events WHERE task_id=? ORDER BY cursor').all(done.id);
    expect(audit).toHaveLength(7);expect(events.map(e=>e.cursor)).toEqual(done.timeline.map(t=>t.cursor));
    const agentData=JSON.stringify({list,audit:audit.map(a=>JSON.parse(String(a.safe_metadata))),
      events:events.map(e=>JSON.parse(String(e.safe_payload)))});
    expect(agentData).not.toMatch(/"C001"|"P001"|合成合同回款率|企业 A|\bSELECT\b|col_|"150\.00"|"33\.33"|独立只读项目|query|apiKey/i);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('1 次预算允许第一次建议；第二次拒绝且不能派发，重放不新增预算、事件或业务副作用',async()=>{
    const {metric}=await ready();
    const run=await execute(await next(await create({metric,callLimit:1})));
    const again=payload(run);
    const result:Run=(await request(at(run)+'/suggest',again,201)).run;
    expect(result).toMatchObject({state:'blocked',nextTool:null,budget:{calls:1,remainingCalls:0,spentTokens:0}});
    expect(result.timeline.at(-1)).toMatchObject({reason:'budget',result:null,step:2});
    expect(result.calls.map(c=>[c.state,c.attempted])).toEqual([['succeeded',true],['blocked',false]]);
    await request(at(result)+'/execute',{...exec(result),tool:'metric.verify',suggestionId:again.requestId},409);
    expect((await request(at(run)+'/suggest',again,200)).run).toEqual(result);
    expect(business()).toMatchObject({receipts:0,reviews:0,publications:0});
  });

  it('拒绝越权工具、伪造建议、跨项目、无确认、附带模型参数、过期请求和同标识换意图',async()=>{
    const other=(await request('/api/v1/projects',{name:'另一个项目'})).id;
    const requestId=randomUUID();
    const run:Run=(await request(base(),{requestId},201)).run;
    await request(base(),{requestId,callLimit:1},409);
    for (const extra of [{callLimit:3},{tokenLimit:9},{provider:'mock'},{sql:'SELECT 1'},{plan:['publish']}]) {
      await request(base(),{requestId:randomUUID(),...extra},400);
    }
    await request(at(run,other),undefined,404);
    await request(at(run,other)+'/suggest',payload(run),404);
    await request(at(run)+'/suggest',{...payload(run),tool:'project.counts'},400);
    await request(at(run)+'/execute',{...exec(run),suggestionId:randomUUID()},409);
    const nextRun=await next(run);
    for (const extra of [{tool:'metric.publish'},{confirm:false},{confirm:'true'},{args:{}},{key:'secret'}]) {
      await request(at(run)+'/execute',{...exec(nextRun),...extra},400);
    }
    await request(at(run)+'/execute',{...exec(nextRun),tool:'metric.verify'},409);
    await request(at(run)+'/execute',{...exec(nextRun),suggestionId:randomUUID()},409);
    await request(at(run)+'/execute',{...exec(nextRun),requestId},409);
    await request(at(run,other)+'/execute',exec(nextRun),404);
    expect(await open(run)).toEqual(nextRun);
    const terminal=await execute(nextRun);
    expect(terminal.state).toBe('completed');
    expect(terminal.timeline.at(-1)?.result).toEqual({assetCount:0,metricCount:0});
  });

  it('同标识并发只提交一次；不同标识争用同版本建议与执行只有一次生效',async()=>{
    for (const same of [true,false]) {
      const planned=await create();
      const a=payload(planned),b=same?a:payload(planned);
      const expected=same?[200,201]:[201,409];
      const results=await Promise.all([call(at(planned)+'/suggest',a),call(at(planned)+'/suggest',b)]);
      expect(results.map(r=>r.statusCode).sort()).toEqual(expected);
      const run=await open(planned);
      expect(run.calls).toHaveLength(1);
      const x=exec(run),y=same?x:exec(run);
      const commits=await Promise.all([call(at(run)+'/execute',x),call(at(run)+'/execute',y)]);
      expect(commits.map(r=>r.statusCode).sort()).toEqual(expected);
      const done=await open(run);
      expect(done.state).toBe('completed');
      expect(done.timeline.filter(e=>e.kind==='executed')).toHaveLength(1);
    }
  });

  it('归档后读取、创建、选步、执行全拒绝；重新启用后保留原回执并可停止',async()=>{
    const planned=await create(), chosen=await next(await create());
    async function set(status:string,expectedRevision:number) {
      const response=await rt.app.inject({method:'PATCH',url:api()+'/status',payload:{status,expectedRevision}});
      expect(response.statusCode,response.body.slice(0,120)).toBe(200);
    }
    await set('archived',1);
    await request(at(planned),undefined,409);
    await request(base(),{requestId:randomUUID()},409);
    await request(at(planned)+'/suggest',payload(planned),409);
    await request(at(chosen)+'/execute',exec(chosen),409);
    await set('active',2);
    expect(await open(planned)).toEqual(planned);
    expect(await open(chosen)).toEqual(chosen);
    const stop=payload(chosen);
    const result=(await request(at(chosen)+'/stop',stop,201)).run;
    expect(result).toMatchObject({state:'stopped',nextTool:null,suggestionId:null});
    expect((await request(at(chosen)+'/stop',stop,200)).run).toEqual(result);
    await request(at(chosen)+'/execute',exec(chosen),409);
  });

  it('旧指标定义与变更后的口径均阻断，绝不沿用历史快照',async()=>{
    const {metric,save}=await ready();
    const other=(await request('/api/v1/projects',{name:'第二项目'})).id;
    await request(base(other),{requestId:randomUUID(),metric},404);
    const run=await next(await execute(await next(await create({metric}))));
    const updated=await request(api()+'/metrics/definitions',{...save,name:'新版指标',definitionId:metric.definitionId,
      expectedRevision:1,requestId:randomUUID()});
    await request(base(),{requestId:randomUUID(),metric},409);
    const denied=await execute(run);
    expect(denied.state).toBe('blocked');
    expect(denied.timeline.at(-1)).toMatchObject({reason:'stale',result:null});
    const metric2={...metric,revision:2,definitionHash:updated.definition.definitionHash};
    const fresh=await next(await execute(await next(await create({metric:metric2}))));
    await sign(contracts,'col_amount','万元',2,false);
    const stale=await execute(fresh);
    expect(stale.state).toBe('blocked');
    expect(stale.timeline.at(-1)).toMatchObject({reason:'stale',result:null});
    expect(business()).toMatchObject({receipts:0,reviews:0,publications:0});
  });

  it('故意错 JOIN 返回独立差异数量并阻断，不带任何主体行、数值或查询文本',async()=>{
    const {metric}=await ready('detail-join');
    const result=await execute(await next(await execute(await next(await create({metric})))));
    expect(result.state).toBe('blocked');
    expect(result.timeline.at(-1)).toMatchObject({reason:'mismatch',result:{verified:false,differenceCount:3,subjectCount:3}});
    expect(JSON.stringify(result)).not.toMatch(/"C001"|"P001"|"250\.00"|"33\.33"|\bSELECT\b|col_|subjectId/i);
    expect(business()).toMatchObject({receipts:0,reviews:0,publications:0});
  });

  it('建议落账后故障：重启使用同一请求恢复，无二次派发；执行回执故障原子回滚',async()=>{
    const r=await create(), original=payload(r);
    const db=rt.db.db;
    db.exec("CREATE TEMP TRIGGER fault BEFORE INSERT ON local_agent_steps WHEN NEW.kind='suggested' "+
      "BEGIN SELECT RAISE(ABORT,'synthetic'); END");
    try {await request(at(r)+'/suggest',original,500);} finally {db.exec('DROP TRIGGER fault');}
    await close();await start();
    const pending=await open(r);
    expect(pending).toMatchObject({state:'selecting',pending:original,budget:{calls:1}});
    await request(at(r)+'/suggest',payload(pending),409);
    const nextRun:Run=(await request(at(r)+'/suggest',pending.pending!,200)).run;
    expect(nextRun).toMatchObject({state:'suggested',suggestionId:original.requestId,budget:{calls:1}});
    expect(nextRun.calls).toHaveLength(1);
    const confirmation=exec(nextRun);
    rt.db.db.exec("CREATE TEMP TRIGGER fault BEFORE INSERT ON local_agent_steps WHEN NEW.kind='executed' "+
      "BEGIN SELECT RAISE(ABORT,'synthetic'); END");
    try {await request(at(r)+'/execute',confirmation,500);} finally {rt.db.db.exec('DROP TRIGGER fault');}
    expect(await open(r)).toEqual(nextRun);
    const done:Run=(await request(at(r)+'/execute',confirmation,201)).run;
    expect(done.timeline).toHaveLength(4);
    expect(rt.db.db.prepare('SELECT count(*) AS n FROM project_events WHERE task_id=?').get(r.id)).toMatchObject({n:4});
    expect(rt.db.db.prepare("SELECT count(*) AS n FROM audit_events WHERE action LIKE 'agent.local.%'").get()).toMatchObject({n:4});
    expect(rt.db.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('即便选步器返回一个存在但本步未获授权的工具名，执行层仍阻断',async()=>{
    const actual=provider.suggest;
    vi.spyOn(provider,'suggest').mockImplementationOnce(async(...args)=>{
      const decision=await actual(...args);
      return decision.ok?{...decision,tool:'metric.verify'}:decision;
    });
    const result=await next(await create());
    expect(result.state).toBe('blocked');
    expect(result.timeline.at(-1)).toMatchObject({reason:'invalid-tool',result:null});
    expect(result.timeline.some(t=>t.kind==='executed')).toBe(false);
  });

  it('选步未返回时停止，迟到建议不可激活已停止计划',async()=>{
    let release!:()=>void, entered!:()=>void;
    const waited=new Promise<void>(resolve=>{release=resolve;});
    const ready=new Promise<void>(resolve=>{entered=resolve;});
    const actual=provider.suggest;
    vi.spyOn(provider,'suggest').mockImplementationOnce(async(...args)=>{
      const decision=await actual(...args);
      entered();await waited;return decision;
    });
    const r=await create();
    const future=call(at(r)+'/suggest',payload(r)).then(response=>response);
    await ready;
    try {
      const p=await open(r);
      expect(p.state).toBe('selecting');
      await request(at(r)+'/stop',payload(p),201);
    } finally {release();}
    expect((await future).json().data.run.state).toBe('stopped');
    const closed=await open(r);
    expect(closed.suggestionId).toBeNull();
    expect(closed.timeline.map(t=>t.kind)).toEqual(['planned','selecting','stopped']);
  });
});
