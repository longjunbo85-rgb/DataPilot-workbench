import { randomUUID,createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach,beforeEach,describe,expect,it } from 'vitest';
import { repoRoot } from '../src/paths.js';
import { createTestRuntime,type TestRuntime } from './helpers.js';

const q=await import(pathToFileURL(path.join(repoRoot,'scripts','check-trusted-assistant-isolated.mjs')).href);
const projects='/api/v1/projects';
const digest=(s:string)=>createHash('sha256').update(s).digest('hex');

describe('preview.11 可信问答与 v2 控制集成：可查、可确认、绝不借旧权限',()=>{
  let rt:TestRuntime,root:string;
  beforeEach(async()=>{
    root=mkdtempSync(path.join(repoRoot,'evidence','codex','checks','trusted-assistant-stage11-'));
    rt=await createTestRuntime({}, {dataRoot:root,cleanup:false});
  });
  afterEach(async()=>{if(rt)await rt.close();});
  function packet(url:string,payload?:object,headers:Record<string,string>={}) {
    return rt.app.inject({url,method:payload===undefined?'GET':'POST',payload,headers:{'idempotency-key':randomUUID(),
      ...(Buffer.isBuffer(payload)?{'content-type':url.startsWith(projects+'/restores')?'application/zip':'application/octet-stream'}:{}),
      ...headers}});
  }
  async function api(url:string,payload?:object,status?:number) {
    const r=await packet(url,payload);
    if(status!==undefined)expect(r.statusCode,url+' '+r.body.slice(0,510)).toBe(status);
    else expect(r.statusCode,url+' '+r.body.slice(0,510)).toBeLessThan(300);
    return r.statusCode<400?r.json().data:r.json().error;
  }
  async function refused(url:string,payload?:object,allowed=[400,403,404,409,422],headers:Record<string,string>={}) {
    const r=await packet(url,payload,headers);
    expect(allowed,url+' '+r.body.slice(0,320)).toContain(r.statusCode);
    expect(r.body).not.toContain('P001');
    return r.json().error;
  }
  async function reopen() {
    await rt.close();rt=await createTestRuntime({}, {dataRoot:root,cleanup:false});
  }
  const seed=()=>q.seedTrustedAssistant(api,repoRoot);
  function count(t:string,p:string) {
    return Number(rt.db.db.prepare('SELECT count(*) AS n FROM '+t+' WHERE project_id=?').get(p)?.n);
  }
  function business(p:string) {
    return ['trusted_metric_repair_receipts','group_metric_receipts','pair_metric_receipts','pair_ratio_receipts',
      'metric_registry_receipts','metric_local_publications','assets','asset_versions','agent_provider_calls']
      .map(t=>count(t,p));
  }
  const changes=()=>rt.db.db.prepare('SELECT total_changes() AS n').get()?.n;
  const edit=async(s:any,run:any,command:string,options={})=>q.updateTool(api,s,run,command,options);

  it('没有已确认差异凭据时不照抄问句金额；真实原回执只作为原结果，普通试算和查证不写库',async()=>{
    const s=await seed(),start=changes();
    const missing=await api(s.qa,{entry:'explain',question:'我算到 999.99 元，为什么金额不同？',subjectId:'001'},200);
    expect(missing).toMatchObject({state:'missing',usedForExecution:false,models:false,coordinates:[]});
    expect(missing.statements.every((x:{values:unknown[]})=>x.values.length===0)).toBe(true);
    expect(missing.statements.some((x:{kind:string;text:string})=>x.kind==='missing'&&x.text.includes('当前没有足够证据'))).toBe(true);
    expect(JSON.stringify(missing)).not.toContain('999.99');
    const exact=await api(s.qa,{entry:'explain',target:s.target,subjectId:'001',question:q.expectedQuestion},200);
    expect(exact.state).toBe('historical');
    const facts=exact.statements.filter((x:{kind:string})=>x.kind==='fact').flatMap((x:{values:unknown[]})=>x.values);
    expect(facts).toContainEqual(expect.objectContaining({value:'150.00',unit:'元'}));
    expect(facts).not.toContainEqual(expect.objectContaining({value:'250.00'}));
    expect((await api(s.qa+'/repairs')).items).toEqual([]);
    const old=await api(s.met+'repair/verify',s.repair,200);
    expect(old.evidence).toBeUndefined();
    expect((await api(s.qa+'/repairs')).items).toEqual([]);
    expect(changes()).toBe(start);
  });

  it('显式留档后，001 的 250−100=150 可从问答逐字段回到实际前后报告、签认关系与原 C001/C002 行',async()=>{
    const s=await seed(),saved=await q.captureTrustedRepair(api,s), before=business(s.p), writes=changes();
    const verified=await q.verifyTrustedRepairAnswer(api,s,saved);
    expect(verified.data.statements.some((x:{kind:string})=>x.kind==='fact')).toBe(true);
    const row=rt.db.db.prepare('SELECT body_json,body_bytes,body_sha256 FROM trusted_metric_repair_receipts WHERE project_id=? AND id=?')
      .get(s.p,saved.repair.id)!;
    expect(digest(String(row.body_json))).toBe(row.body_sha256);
    expect(row.body_sha256).toBe(saved.repair.sha256);
    expect(Buffer.byteLength(String(row.body_json))).toBe(row.body_bytes);
    const body=JSON.parse(String(row.body_json));
    expect(body.subjects.find((x:{subjectId:string})=>x.subjectId==='001').before.contractAmount).toBe('250.00');
    expect(body.subjects.find((x:{subjectId:string})=>x.subjectId==='001').after.contractAmount).toBe('150.00');
    for(const ref of saved.detail.relationships){
      const resolved=await api(s.knowledge+'project-search/reference',{reference:ref},200);
      expect(resolved.item.ref).toEqual(ref);
    }
    const definition=await api(s.qa,{entry:'definition',target:{kind:'triple',origin:'definition',definitionId:s.triple.id,
      definitionHash:s.triple.definitionHash,revision:s.triple.revision}},200);
    expect(definition.usedForExecution).toBe(false);
    expect(definition.statements.some((x:{kind:string})=>x.kind==='fact')).toBe(true);
    const difference=await api(s.qa,{entry:'difference',repair:saved.repair,subjectId:'001'},200);
    expect(difference.statements.flatMap((x:{values:unknown[]})=>x.values)).toContainEqual(expect.objectContaining({value:'100.00',unit:'元'}));
    const impact=await api(s.qa,{entry:'impact',impact:{kind:'field',assetId:s.c.assetId,versionId:s.c.versionId,fieldKey:'col_amount'}},200);
    expect(impact.usedForExecution).toBe(false);
    expect(impact.statements.some((x:{references:{type:string}[]})=>x.references.some(r=>r.type==='impact'))).toBe(true);
    expect(impact.coordinates).toEqual([]);
    expect(business(s.p)).toEqual(before);
    expect(changes()).toBe(writes);
    await reopen();
    expect((await api(saved.url)).subjects).toEqual(saved.detail.subjects);
    expect((await q.verifyTrustedRepairAnswer(api,s,saved)).data.state).toBe('historical');
    expect(business(s.p)).toEqual(before);
  });

  it('拒绝跨项目、假指纹和不属于原回执的坐标，不把签认更新后的旧差异解释成当前结果',async()=>{
    const s=await seed(),rec=await q.captureTrustedRepair(api,s);
    const p=await api(projects,{name:'其他合成项目'},201),foreign=projects+'/'+p.id+'/knowledge/trusted-qa';
    const bad={...rec.repair,sha256:'a'.repeat(64)};
    await refused(s.qa+'/repairs/'+bad.id+'?sha256='+bad.sha256,undefined,[404,409]);
    await refused(foreign+'/repairs/'+rec.repair.id+'?sha256='+rec.repair.sha256,undefined,[404,409]);
    const own=rec.x.contracts[0].coordinate;
    await refused(s.qa+'/repair-rows',{repair:rec.repair,selection:[{...own,row:999999}]});
    await refused(s.qa+'/repair-rows',{repair:rec.repair,selection:[own,own]});
    await refused(s.qa+'/repair-rows',{repair:rec.repair,selection:[own],subjectId:'002'});
    await refused(foreign+'/repair-rows',{repair:rec.repair,selection:[own]});
    await refused(s.qa,{entry:'explain',repair:rec.repair,subjectId:'001',execute:true});
    await refused(s.qa,{entry:'explain',repair:rec.repair,subjectId:'001'},[403],{'sec-fetch-site':'cross-site'});
    await refused(foreign,{entry:'explain',repair:rec.repair,subjectId:'001',question:q.expectedQuestion},[404]);
    const unresolved=await api(foreign,{entry:'explain',subjectId:'001',question:q.expectedQuestion});
    expect(unresolved.state).toBe('missing');
    expect(unresolved.statements.flatMap((x:{values:unknown[]})=>x.values)).toEqual([]);
    const before=business(s.p);
    await s.change();
    const historical=await q.verifyTrustedRepairAnswer(api,s,rec);
    expect(historical.data.state).toBe('historical');
    expect(historical.data.usedForExecution).toBe(false);
    await api(s.met+'repair/verify',{...s.repair,recordEvidence:true},409);
    expect(business(s.p)).toEqual(before);
  });

  it('v2 计划、授权、单次确认相互独立；错误项目、定义指纹、旧修订与异计划确认码均拒绝',async()=>{
    const s=await seed(),foreign=projects+'/'+(await api(projects,{name:'独立合成目标'},201)).id+'/agent/trusted-tool-runs';
    const pair=q.metricTarget('metric.pair.verify','pair',s.pair);
    const baseline=business(s.p);
    await refused(foreign,{requestId:randomUUID(),target:pair,callLimit:1});
    await refused(s.tools,{requestId:randomUUID(),target:{...pair,definition:{...pair.definition,definitionHash:'a'.repeat(64)}},callLimit:1});
    await refused(s.tools,{requestId:randomUUID(),target:{tool:'metric.verify',definition:pair.definition},callLimit:1});
    await refused(s.tools,{requestId:randomUUID(),target:pair,callLimit:2});
    const a=await q.createTrustedTool(api,s,pair);
    await refused(s.tools+'/'+a.id+'/prepare',q.commandBody(a));
    await refused(s.tools+'/'+a.id+'/execute',q.commandBody(a,{confirm:true,nonce:'0'.repeat(64)}));
    await refused(s.tools+'/'+a.id+'/grant',q.commandBody(a,{confirm:false}));
    await refused(s.tools+'/'+a.id+'/grant',q.commandBody(a,{confirm:true,planHash:'0'.repeat(64)}));
    const grant=q.commandBody(a,{confirm:true});
    const authorized=(await api(s.tools+'/'+a.id+'/grant',grant,201)).run;
    expect((await api(s.tools+'/'+a.id+'/grant',grant,200)).replayed).toBe(true);
    await refused(s.tools+'/'+a.id+'/prepare',q.commandBody(a));
    const ready=await edit(s,authorized,'prepare'),other=await q.prepareTrustedTool(api,s,pair);
    await refused(foreign+'/'+a.id,undefined,[404]);
    await refused(foreign+'/'+a.id+'/execute',q.commandBody(ready,{confirm:true,nonce:ready.nonce}),[404]);
    await refused(s.tools+'/'+a.id+'/execute',q.commandBody(ready,{confirm:true,nonce:other.nonce}));
    await refused(s.tools+'/'+a.id+'/execute',q.commandBody(ready,{confirm:false,nonce:ready.nonce}));
    await refused(s.tools+'/'+a.id+'/execute',q.commandBody(ready,{confirm:true,nonce:ready.nonce,
      tool:'metric.group.verify'}));
    expect((await api(s.tools+'/'+a.id)).run.state).toBe('confirmation');
    expect(business(s.p)).toEqual(baseline);
  });

  it('手动授权单表、双表各只增加一张原生回执；读工具不产生业务回执，同请求在失联/重启后取回同一引用',async()=>{
    const s=await seed(),g=await q.freshGroupForTrusted(api,s);
    const before=business(s.p);
    const gOut=await q.launchTrustedTool(api,s,q.metricTarget('metric.group.verify','group',g));
    const pOut=await q.launchTrustedTool(api,s,q.metricTarget('metric.pair.verify','pair',s.pair));
    expect(gOut.result.result).toMatchObject({kind:'verification',createdReceipt:true,reference:{kind:'group',origin:'receipt',definitionId:g.id}});
    expect(pOut.result.result).toMatchObject({kind:'verification',createdReceipt:true,reference:{kind:'pair',origin:'receipt',definitionId:s.pair.id}});
    const raw=(await api(s.met+'pair-definitions/'+s.pair.id+'/receipts/'+pOut.result.result.reference.receiptId)).receipt;
    expect(raw.report.rows.find((x:{key:string})=>x.key==='001').sumYuan).toBe('150.00');
    expect(raw.report.fingerprint).toBe(pOut.result.result.reference.fingerprint);
    expect(business(s.p).map((x,i)=>x-before[i]!)).toEqual([0,1,1,0,0,0,0,0,0]);
    const after=business(s.p);
    for(const tool of ['evidence.read','impact.read']){
      const x=await q.launchTrustedTool(api,s,{tool,target:pOut.result.result.reference});
      expect(x.result.result.reference.receiptId).toBe(raw.summary.id);
      expect(x.result.result.summary).not.toMatch(/C001|P001|SELECT/);
    }
    expect(business(s.p)).toEqual(after);
    await reopen();
    for(const x of [gOut,pOut]){
      const opening=(await api(s.tools+'/'+x.result.id)).run;
      expect(opening).toEqual(x.result);
      const repeated=await api(x.path,x.request,200);
      expect(repeated.replayed).toBe(true);
      expect(repeated.run.result).toEqual(x.result.result);
      await refused(x.path,{...x.request,requestId:randomUUID()});
    }
    expect(business(s.p)).toEqual(after);
  });

  it('预算耗尽、暂停、恢复、撤销及重签使确认码无效，不能产生旧范围回执或新支付',async()=>{
    const s=await seed(),proof=q.metricTarget('metric.pair.verify','pair',s.pair), before=business(s.p);
    const zero=await q.prepareTrustedTool(api,s,proof,0);
    const denied=await edit(s,zero,'execute',{confirm:true,nonce:zero.nonce});
    expect(denied).toMatchObject({state:'blocked',block:'budget',calls:0,result:null});
    await refused(s.tools+'/'+denied.id+'/grant',q.commandBody(denied,{confirm:true}));
    const first=await q.prepareTrustedTool(api,s,proof);
    const prev=q.commandBody(first,{confirm:true,nonce:first.nonce});
    const paused=await edit(s,first,'pause');
    expect(paused).toMatchObject({state:'paused',nonce:null,calls:0});
    expect(paused.generation).toBeGreaterThan(first.generation);
    await refused(s.tools+'/'+first.id+'/execute',prev);
    const restored=await edit(s,paused,'resume');
    expect(restored).toMatchObject({state:'planned',nonce:null,calls:0});
    await refused(s.tools+'/'+restored.id+'/prepare',q.commandBody(restored));
    const allowed=await edit(s,restored,'grant',{confirm:true});
    const second=await edit(s,allowed,'prepare');
    expect(second.nonce).not.toBe(first.nonce);
    const revoked=await edit(s,second,'revoke');
    expect(revoked).toMatchObject({state:'revoked',nonce:null,calls:0});
    await refused(s.tools+'/'+second.id+'/execute',q.commandBody(second,{confirm:true,nonce:second.nonce}));
    const stale=await q.prepareTrustedTool(api,s,proof);
    await s.change();
    const blocked=await edit(s,stale,'execute',{confirm:true,nonce:stale.nonce});
    expect(blocked).toMatchObject({state:'blocked',block:'stale',result:null,nonce:null});
    expect(business(s.p)).toEqual(before);
    expect((await api(s.tools+'/'+second.id)).run.state).toBe('revoked');
  });

  it('派发的业务回执和工具结算在同一持久事务；故障不留半回执，原请求可核对且重放不重复',async()=>{
    const s=await seed(),proof=q.metricTarget('metric.pair.verify','pair',s.pair), before=business(s.p);
    const prepared=await q.prepareTrustedTool(api,s,proof);
    const path=s.tools+'/'+prepared.id+'/execute',body=q.commandBody(prepared,{confirm:true,nonce:prepared.nonce});
    rt.db.db.exec("CREATE TEMP TRIGGER trusted_fail_finish BEFORE INSERT ON main.trusted_tool_steps "+
      "WHEN NEW.action='execute' BEGIN SELECT RAISE(ABORT,'isolated finish failure'); END;");
    try{
      const failure=await packet(path,body);
      expect(failure.statusCode).toBeGreaterThanOrEqual(400);
      expect(business(s.p)).toEqual(before);
      expect((await api(s.tools+'/'+prepared.id)).run).toEqual(prepared);
    }finally{rt.db.db.exec('DROP TRIGGER temp.trusted_fail_finish');}
    await reopen();
    const retried=await api(path,body,201);
    expect(retried.run.state).toBe('completed');
    expect((await api(path,body,200)).run.result).toEqual(retried.run.result);
    expect(business(s.p).map((n,i)=>n-before[i]!)).toEqual([0,0,1,0,0,0,0,0,0]);

    const separate=await q.prepareTrustedTool(api,s,proof);
    const counters=business(s.p);
    const next=s.tools+'/'+separate.id+'/execute',commit=q.commandBody(separate,{confirm:true,nonce:separate.nonce});
    rt.db.db.exec("CREATE TEMP TRIGGER trusted_fail_native BEFORE INSERT ON main.pair_metric_receipts BEGIN SELECT RAISE(ABORT,'isolated native failure'); END;");
    try {
      const rejected=await api(next,commit,201);
      expect(rejected.run).toMatchObject({state:'blocked',block:'reconcile',result:null,nonce:null});
      expect(business(s.p)).toEqual(counters);
    }finally{rt.db.db.exec('DROP TRIGGER temp.trusted_fail_native');}
    const still=await api(next,commit,200);
    expect(still.run.block).toBe('reconcile');
    await refused(next,{...commit,requestId:randomUUID()});
    expect(business(s.p)).toEqual(counters);
  });

  it('传统 v1 工具范围不扩大，v2 的任务、权限和新工具回执不会被恢复成活动任务',async()=>{
    const s=await seed();
    const v1=(await api(s.legacy,{requestId:randomUUID(),confirmRead:true,callLimit:1},201)).run;
    expect(v1.plan).toEqual(['project.counts']);
    await refused(s.tools+'/'+v1.id,undefined,[404]);
    const next=(await api(s.legacy+'/'+v1.id+'/suggest',
      {requestId:randomUUID(),generation:v1.lease.generation,revision:v1.revision},201)).run;
    expect(next.nextTool).toBe('project.counts');
    const oldRequest={requestId:randomUUID(),generation:next.lease.generation,revision:next.revision,suggestionId:next.suggestionId,confirm:true};
    await refused(s.legacy+'/'+v1.id+'/execute',{...oldRequest,tool:'metric.pair.verify'});
    const native=(await api(s.legacy+'/'+v1.id+'/execute',{...oldRequest,tool:'project.counts'},201)).run;
    expect(native.plan).toEqual(['project.counts']);
    expect(native.state).toBe('completed');
    const v2=await q.launchTrustedTool(api,s,q.metricTarget('metric.pair.verify','pair',s.pair));
    await refused(s.legacy+'/'+v2.result.id,undefined,[404]);
    const b=await api(s.project+'/backups',{},201);
    const zip=(await packet(s.project+'/backups/'+b.id+'/download')).rawPayload;
    const copy=await api(projects+'/restores',zip,201);
    const root=projects+'/'+copy.project.id;
    expect(count('trusted_tool_runs',copy.project.id)).toBe(0);
    expect(count('trusted_tool_steps',copy.project.id)).toBe(0);
    expect(count('agent_control_runs',copy.project.id)).toBe(0);
    expect(count('permission_grants',copy.project.id)).toBe(0);
    const migrated=(await api(root+'/backup-metric-artifacts')).items.find((x:{kind:string})=>x.kind==='pair');
    expect(migrated.receipts.some((r:{id:string})=>r.id===v2.result.result.reference.receiptId)).toBe(true);
    expect((await api(root+'/metrics/pair-definitions')).items).toEqual([]);
    await refused(root+'/agent/trusted-tool-runs/'+v2.result.id,undefined,[404]);
  });
});
