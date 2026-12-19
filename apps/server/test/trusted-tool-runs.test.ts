import {randomUUID} from 'node:crypto';
import {mkdtempSync} from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import type {TrustedToolCommand,TrustedToolMutation,TrustedToolRun,TrustedToolTarget} from '@datapilot/contracts';
import {repoRoot} from '../src/paths.js';
import {createTestRuntime,type TestRuntime} from './helpers.js';

const scenarios=await import(pathToFileURL(path.join(repoRoot,'scripts','check-project-wiki-isolated.mjs')).href);
const root='/api/v1/projects',id=()=>randomUUID(),hash='f'.repeat(64);

describe('preview.11 新协议：单个确切工具、独立权限、单次确认和原请求回放',()=>{
  let rt:TestRuntime;
  beforeEach(async()=>{
    const data=mkdtempSync(path.join(repoRoot,'evidence','codex','checks','trusted-tool-v2-'));
    rt=await createTestRuntime({}, {dataRoot:data,cleanup:false});
  });
  afterEach(async()=>{vi.useRealTimers();if(rt)await rt.close();});
  const send=(url:string,payload?:object,headers:Record<string,string>={})=>rt.app.inject({url,
    method:payload===undefined?'GET':'POST',payload,headers:{'idempotency-key':id(),
      ...(Buffer.isBuffer(payload)?{'content-type':'application/octet-stream'}:{}),...headers}});
  async function api(url:string,payload?:object,code?:number,headers:Record<string,string>={}){
    const r=await send(url,payload,headers);
    if(code!==undefined)expect(r.statusCode,url+' '+r.body.slice(0,700)).toBe(code);
    else expect(r.statusCode,url+' '+r.body.slice(0,700)).toBeLessThan(300);
    return r.statusCode>=400?r.json().error:r.json().data;
  }
  const seed=()=>scenarios.seedWiki(api,repoRoot);
  const base=(project:string)=>project+'/agent/trusted-tool-runs';
  const plan=async(project:string,target:TrustedToolTarget,callLimit:0|1=1,requestId=id()):Promise<TrustedToolRun>=>
    (await api(base(project),{target,callLimit,requestId},201)).run;
  const read=async(project:string,r:TrustedToolRun):Promise<TrustedToolRun>=>
    (await api(base(project)+'/'+r.id,undefined,200)).run;
  const exact=(r:TrustedToolRun,more:object={})=>({expectedRev:r.revision,planHash:r.planHash,requestId:id(),...more});
  const control=(project:string,r:TrustedToolRun,act:TrustedToolCommand,body:object=exact(r),status=201):Promise<TrustedToolMutation>=>
    api(base(project)+'/'+r.id+'/'+act,body,status);
  const more=async(project:string,r:TrustedToolRun,act:TrustedToolCommand,extra:object={})=>
    (await control(project,r,act,exact(r,extra))).run;
  async function pending(project:string,r:TrustedToolRun) {
    return more(project,await more(project,r,'grant',{confirm:true}),'prepare');
  }
  const execute=(r:TrustedToolRun)=>exact(r,{confirm:true,nonce:r.nonce});
  const n=(term:string,p:string)=>Number(rt.db.db.prepare('SELECT count(*) AS n FROM '+term+' WHERE project_id=?').get(p)!.n);
  const receipts=(p:string)=>['group_metric_receipts','pair_metric_receipts','pair_ratio_receipts','metric_registry_receipts','metric_local_publications']
    .map(table=>n(table,p));
  async function reopen() {
    const dataRoot=rt.dataRoot;await rt.close();rt=await createTestRuntime({}, {dataRoot,cleanup:false});
  }

  it('读原凭据不产生任何业务回执或模型用量，原请求与重启恢复一致',async()=>{
    const s=await seed(),at=base(s.project),before=receipts(s.p);
    const target:TrustedToolTarget={tool:'evidence.read',target:s.target};
    const request={requestId:id(),target,callLimit:1};
    const first=await api(at,request,201),recurring=await api(at,request,200);
    expect(first.replayed).toBe(false);
    expect(recurring).toEqual({run:first.run,replayed:true});
    expect(first.run).toMatchObject({state:'planned',protocol:2,revision:1,calls:0,nonce:null,result:null});
    await control(s.project,first.run,'execute',exact(first.run,{confirm:true,nonce:hash}),409);
    await control(s.project,first.run,'grant',exact(first.run,{confirm:false}),400);
    const p=await pending(s.project,first.run);
    expect(p.state).toBe('confirmation');
    expect(p.nonce).toMatch(/^[a-f0-9]{64}$/);
    expect(p.nonceExpiresAt).toBeTruthy();
    expect((await api(at)).items[0].nonce).toBeNull();
    expect((await send(at+'/'+p.id)).headers['cache-control']).toBe('no-store');
    expect(await read(s.project,p)).toEqual(p);
    expect(receipts(s.p)).toEqual(before);
    const b=execute(p),done=await control(s.project,p,'execute',b);
    expect(done.run).toMatchObject({state:'completed',calls:1,nonce:null,block:null,
      result:{kind:'evidence',reference:s.target,fingerprint:s.target.fingerprint}});
    expect(done.run.result?.createdReceipt).toBeUndefined();
    expect(receipts(s.p)).toEqual(before);
    const log=rt.db.db.prepare("SELECT safe_payload FROM project_events WHERE project_id=? AND type LIKE 'agent.trusted.v2.%'").all(s.p);
    expect(JSON.stringify(log)).not.toContain(p.nonce);
    expect(JSON.stringify(done.run)).not.toContain(p.nonce);
    expect(n('agent_provider_budgets',s.p)).toBe(0);
    expect(n('agent_provider_calls',s.p)).toBe(0);
    await control(s.project,p,'execute',{...b,requestId:id()},409);
    await reopen();
    expect(await control(s.project,p,'execute',b,200)).toEqual({run:done.run,replayed:true});
    expect(receipts(s.p)).toEqual(before);
  });

  it('授权→确认严格隔离，暂停/撤销/恢复切换世代；跨计划确认和交叉项目无权执行',async()=>{
    const s=await seed(),target:TrustedToolTarget={tool:'metric.ratio.verify',definition:s.metric},before=receipts(s.p);
    const first=await plan(s.project,target),b1=exact(first,{confirm:true});
    const granted=(await control(s.project,first,'grant',b1)).run;
    await control(s.project,granted,'execute',exact(granted,{confirm:true,nonce:hash}),409);
    const prepareOld=exact(granted),t=(await control(s.project,granted,'prepare',prepareOld)).run,b2=execute(t);
    const parallel=await pending(s.project,await plan(s.project,target));
    await control(s.project,parallel,'execute',exact(parallel,{confirm:true,nonce:t.nonce}),409);
    const foreign=root+'/'+(await api(root,{name:'隔离合成受控计划'},201)).id;
    await api(base(foreign)+'/'+t.id,undefined,404);
    await api(base(foreign)+'/'+t.id+'/execute',b2,404);
    await api(base(foreign),{target,callLimit:1,requestId:id()},404);
    await api(base(s.project)+'/'+t.id+'/execute',b2,403,{'sec-fetch-site':'cross-site'});
    const paused=await more(s.project,t,'pause');
    expect(paused).toMatchObject({state:'paused',generation:t.generation+1,nonce:null});
    await control(s.project,t,'execute',b2,409);
    const revoked=await more(s.project,paused,'revoke');
    expect(revoked).toMatchObject({state:'revoked',generation:paused.generation+1,nonce:null});
    await control(s.project,first,'grant',b1,409);
    expect(receipts(s.p)).toEqual(before);
    await control(s.project,revoked,'prepare',exact(revoked),409);
    const newTicket=await pending(s.project,revoked);
    expect(newTicket.nonce).not.toBe(t.nonce);
    const oldReply=await api(base(s.project)+'/'+t.id+'/prepare',prepareOld,409);
    expect(JSON.stringify(oldReply)).not.toContain(newTicket.nonce);
    expect((await api(base(s.project)+'/'+t.id+'/grant',b1,409)).code).toBe('CONFLICT');
    const exec=execute(newTicket),completed=await control(s.project,newTicket,'execute',exec);
    expect(completed.run.result).toMatchObject({kind:'verification',createdReceipt:true,fingerprint:s.trial.fingerprint,
      reference:{kind:'ratio',origin:'receipt',definitionId:s.definition.id}});
    expect(receipts(s.p)).toEqual(before.map((v,i)=>i===2?v+1:v));
    expect(await control(s.project,newTicket,'execute',exec,200)).toEqual({run:completed.run,replayed:true});
    const ref=completed.run.result?.reference;
    if(ref?.origin!=='receipt')throw Error('Expected the exact native receipt');
    const stored=await api(s.archive+'/'+s.definition.id+'/receipts/'+ref.receiptId,undefined,200);
    expect(stored.receipt.report).toEqual(s.trial);
    const other=await more(s.project,parallel,'pause');
    const resumed=await more(s.project,other,'resume');
    expect(resumed).toMatchObject({state:'planned',generation:other.generation+1,nonce:null});
    await control(s.project,resumed,'prepare',exact(resumed),409);
    const stopped=await more(s.project,resumed,'stop');
    expect(stopped.state).toBe('stopped');
    await control(s.project,stopped,'grant',exact(stopped,{confirm:true}),409);
  });

  it('零额度、旧协议、虚构目标及过期确认都不会调用工具；实际用量只记一次',async()=>{
    const s=await seed(),target:TrustedToolTarget={tool:'metric.ratio.verify',definition:s.metric};
    const before=receipts(s.p);
    const oldId=id(),legacy=(await api(s.project+'/agent/control-runs',{requestId:oldId,confirmRead:true},201)).run;
    await api(base(s.project),{requestId:oldId,target,callLimit:1},409);
    await api(base(s.project)+'/'+legacy.id,undefined,404);
    const r=await plan(s.project,target,0),p=await pending(s.project,r);
    await api(s.project+'/agent/control-runs/'+r.id,undefined,404);
    await api(''+base(s.project),{requestId:id(),target:{tool:'metric.verify',definition:s.metric},callLimit:1},400);
    await api(base(s.project),{requestId:id(),target:{tool:'evidence.read',target:{kind:'ratio',origin:'trial',query:s.trial.query,fingerprint:hash}},callLimit:1},400);
    await api(base(s.project),{requestId:id(),target:{...target,sql:'SELECT 1'},callLimit:1},400);
    await api(base(s.project),{requestId:id(),target,callLimit:2},400);
    const drained=await control(s.project,p,'execute',execute(p));
    expect(drained.run).toMatchObject({state:'blocked',block:'budget',calls:0,result:null});
    const expired=await pending(s.project,await plan(s.project,target));
    const stale=execute(expired);
    vi.useFakeTimers({toFake:['Date']});
    vi.setSystemTime(new Date(Date.parse(expired.nonceExpiresAt!)+1));
    await control(s.project,expired,'execute',stale,409);
    expect((await read(s.project,expired)).nonce).toBeNull();
    vi.useRealTimers();
    expect(receipts(s.p)).toEqual(before);
  });

  it('签认漂移后只保存阻断原因，旧业务回执原字节不变且不能以第二请求补发',async()=>{
    const s=await seed(),target:TrustedToolTarget={tool:'metric.ratio.verify',definition:s.metric},before=receipts(s.p);
    const p=await pending(s.project,await plan(s.project,target));
    const body=execute(p);
    await s.reSign();
    const changed=await control(s.project,p,'execute',body);
    expect(changed.run).toMatchObject({state:'blocked',block:'stale',calls:1,result:null});
    expect(receipts(s.p)).toEqual(before);
    expect((await api(s.archive+'/'+s.definition.id+'/receipts/'+s.target.receiptId,undefined,200)).receipt.report).toEqual(s.trial);
    await control(s.project,p,'execute',{...body,requestId:id()},409);
    expect(await control(s.project,p,'execute',body,200)).toEqual({run:changed.run,replayed:true});
    await api(base(s.project),{requestId:id(),target,callLimit:1},409);
    const gate=rt.db.db.prepare('SELECT count(*) AS n FROM trusted_tool_steps WHERE project_id=? AND action=?').get(s.p,'execute');
    expect(gate!.n).toBe(1);
  });

  it('单表已有一次不可变回执时不重复写；双表主从收到相同确切回执引用，不混用工具',async()=>{
    const s=await seed(),before=receipts(s.p);
    const group:TrustedToolTarget={tool:'metric.group.verify',definition:{kind:'group',definitionId:s.group.id,
      definitionHash:s.group.definitionHash,revision:2}};
    const pair:TrustedToolTarget={tool:'metric.pair.verify',definition:{kind:'pair',definitionId:s.pair.id,
      definitionHash:s.pair.definitionHash,revision:null}};
    const g=await pending(s.project,await plan(s.project,group)),p=await pending(s.project,await plan(s.project,pair));
    const single=await control(s.project,g,'execute',execute(g)),dual=await control(s.project,p,'execute',execute(p));
    expect(single.run.result).toMatchObject({kind:'verification',createdReceipt:false,
      reference:{kind:'group',origin:'receipt',definitionId:s.group.id}});
    expect(dual.run.result).toMatchObject({kind:'verification',createdReceipt:true,
      reference:{kind:'pair',origin:'receipt',definitionId:s.pair.id}});
    expect(receipts(s.p)).toEqual(before.map((v,i)=>i===1?v+1:v));
  });
});
