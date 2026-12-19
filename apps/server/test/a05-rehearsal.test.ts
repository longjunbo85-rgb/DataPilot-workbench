import { randomUUID } from 'node:crypto';
import { describe,it,expect } from 'vitest';
import type { A05Action,A05Impact,A05View } from '@datapilot/contracts';
import { createTestRuntime,type TestRuntime } from './helpers.js';
import { parsePayment,allowed,protocol } from '../src/modules/a05-rehearsal/calculation.js';

function pins(s:A05View){
  const a=s.current;
  return {runId:a?.runId??null,revision:a?.head.revision??0,generation:a?.head.generation??0,head:a?.head.hash??null};
}
function action(s:A05View,op:A05Action,extra:object={}){
  return {...pins(s),action:op,requestId:randomUUID(),confirm:true,...extra};
}
async function project(rt:TestRuntime){
  const r=await rt.app.inject({method:'POST',url:'/api/v1/projects',headers:{'idempotency-key':randomUUID()},
    payload:{name:'隔离占位 '+randomUUID(),templateId:'blank'}});
  expect(r.statusCode,r.body).toBe(201);
  return '/api/v1/projects/'+r.json().data.id+'/agent/a05-rehearsal';
}
function client(rt:TestRuntime,base:string){
  const post=async<T=A05View>(payload:object,status=201,path='',headers:Record<string,string>={})=>{
    const response=await rt.app.inject({method:'POST',url:base+path,headers,payload});
    expect(response.statusCode,response.body.slice(0,240)).toBe(status);
    expect(response.body).not.toContain('隔离占位');
    return response.json().data as T;
  };
  const get=async(path='',status=200)=>{
    const r=await rt.app.inject({method:'GET',url:base+path});
    expect(r.statusCode,r.body.slice(0,280)).toBe(status);
    expect(r.headers['cache-control']).toBe('no-store');
    return r.json().data as A05View;
  };
  const step=(s:A05View,op:A05Action,extra?:object)=>post(action(s,op,extra));
  const init=async(callLimit=2)=>step(await get(),'start',{callLimit});
  const review=async()=>step(await init(),'draft');
  return {get,post,step,init,review};
}

describe('A05 固定三表离线运行',()=>{
  it('低额度：第二次选步被拦，禁止越权补发；新运行与历史分离',async()=>{
    const rt=await createTestRuntime();
    try{
      const c=client(rt,await project(rt)),a=await c.init(1);
      expect(a.current).toMatchObject({used:1,head:{phase:'inventory'},calls:[{tool:'project.counts'}]});
      const b=await c.step(a,'draft');
      expect(b.current).toMatchObject({used:1,head:{phase:'budget',mode:null},calls:[
        {state:'succeeded'},{state:'blocked',reason:'budget',tool:null}]});
      await c.post(action(b,'verify'),409);
      const x=await c.init(2);
      expect(x.current!.runId).not.toBe(b.current!.runId);
      expect((await c.get('?runId='+b.current!.runId)).current).toEqual(b.current);
      expect(x).toMatchObject({realCalls:0,provider:'local',spentTokens:0,published:false,externalWrite:false});
    }finally{await rt.close();}
  });

  it('真执行错例、人工影响确认、服务重启、逐合同双路对照，旧版本回执仍可回看',async()=>{
    let rt=await createTestRuntime({}, {cleanup:false});
    try{
      const path=await project(rt);
      let c=client(rt,path);
      const d=await c.review(),trial=await c.step(d,'verify'),old=trial.current!.head.result!;
      expect(old).toMatchObject({passed:false,june:{differenceCount:3,rows:[
        {subjectId:'A',contractCount:3,contractAmount:'250.00',receiptAmount:'50.00',ratePct:'20.00'},
        {subjectId:'B',ratePct:null}]}});
      await c.post(action(trial,'verify'),409);
      const paused=await c.step(trial,'pause');
      const sql='  '+allowed['contract-grain'].toUpperCase()+'  ';
      const plan=await c.post<A05Impact>({...pins(paused),sql},200,'/impact');
      expect(plan.reused).toBe(old.inventory);
      expect(await c.get()).toEqual(paused);
      await c.post(action(paused,'edit',{sql,impactSha256:'1'.repeat(64)}),409);
      const edited=await c.step(paused,'edit',{sql,impactSha256:plan.impactSha256});
      expect(edited.current!.head).toMatchObject({phase:'paused',planVersion:2,result:null});
      await c.post(action(edited,'verify'),409);
      const dataRoot=rt.dataRoot;
      await rt.close();rt=await createTestRuntime({}, {dataRoot});
      c=client(rt,path);
      expect(await c.get()).toEqual(edited);
      const resumed=await c.step(edited,'resume');
      expect(resumed.current!.head.result).toBeNull();
      await c.post(action(d,'verify'),409);
      const final=await c.step(resumed,'verify');
      const claim=final.current!;
      expect(claim.history[2]?.result).toEqual(old);
      expect(claim.used).toBe(2);expect(claim.calls).toEqual(d.current!.calls);
      expect(new Set(claim.history.map(i=>i.inventory))).toEqual(new Set([old.inventory]));
      expect(claim.head.phase).toBe('matched');
      const result=claim.head.result!;
      for(const [m,paid,rate,n] of [[result.june,'50.00','33.33',2],[result.july,'60.00','40.00',3]] as const){
        expect(m.differences).toEqual([]);
        expect(m.rows).toEqual(m.reference);
        expect(m.rows).toEqual([
          {subjectId:'A',contractCount:2,contractAmount:'150.00',receiptAmount:paid,receiptCount:n,ratePct:rate},
          {subjectId:'B',contractCount:1,contractAmount:'0.00',receiptAmount:'0.00',receiptCount:0,ratePct:null}
        ]);
      }
      expect(result.sqlSha256).not.toBe(old.sqlSha256);
      await c.post(action(final,'verify'),409);
      expect((await c.get()).current).toEqual(claim);
      for(const t of ['assets','asset_versions','permission_grants','agent_control_runs','local_agent_runs']){
        expect(rt.db.db.prepare('SELECT count(*) AS n FROM '+t).get()?.n).toBe(0);
      }
    }finally{await rt.close();}
  });
  it('跨项目、伪确认、任意工具、模型、明细、跨站命令和过期代次全部拒绝',async()=>{
    const rt=await createTestRuntime();
    try{
      const c=client(rt,await project(rt)),other=client(rt,await project(rt));
      const a=await c.review(),cmd=action(a,'verify');
      for(const extra of [{tool:'publish'},{url:'x'},{model:'x'},{sql:'bad'},{confirm:1},{callLimit:1},{secret:'x'}]){
        await c.post({...cmd,...extra},400);
      }
      await c.post(cmd,403,'',{'sec-fetch-site':'same-site'});
      await c.post(cmd,403,'',{'sec-fetch-site':'cross-site'});
      await c.post({...cmd,action:'publish'},400);
      await c.post({...cmd,generation:0},409);
      await other.post(cmd,409);await other.get('?runId='+a.current!.runId,404);
      expect((await other.get()).current).toBeNull();expect(await c.get()).toEqual(a);
      const stop=await c.step(a,'revoke');
      expect(stop.current!.head.phase).toBe('revoked');
      for(const op of ['verify','resume','pause','draft'] as const)await c.post(action(stop,op),409);
      await c.post(cmd,409);
      const grant=await c.step(stop,'grant');expect(grant.current!.head.phase).toBe('paused');
      await c.post(action(grant,'verify'),409);
      const resumed=await c.step(grant,'resume');await c.post(cmd,409);
      const cancelled=await c.step(resumed,'cancel');
      await c.post(action(cancelled,'resume'),409);
      expect(cancelled.current!.head.phase).toBe('cancelled');
    }finally{await rt.close();}
  });
  it('并发重复只提交一次，命令键不许换动作，选步与审核写入失败全部回滚',async()=>{
    const rt=await createTestRuntime();
    try{
      const c=client(rt,await project(rt));
      const inject=()=>rt.db.db.exec("CREATE TEMP TRIGGER fail_A05 BEFORE INSERT ON audit_events WHEN NEW.action LIKE 'agent.a05.%' BEGIN SELECT RAISE(ABORT,'injected'); END;");
      const resume=()=>rt.db.db.exec('DROP TRIGGER fail_A05');
      const start=action(await c.get(),'start',{callLimit:2});
      inject();await c.post(start,500);resume();
      expect((await c.get()).current).toBeNull();
      expect(rt.db.db.prepare('SELECT count(*) AS n FROM agent_provider_calls').get()?.n).toBe(0);
      const run=await c.post(start);
      expect((await c.post(start,200)).current).toEqual(run.current);
      const d=await c.step(run,'draft'),v=action(d,'verify');
      inject();await c.post(v,500);resume();
      expect(await c.get()).toEqual(d);
      const [a,b]=await Promise.all([c.post(v),c.post(v,200)]);
      expect(a.current).toEqual(b.current);expect(b.replayed).toBe(true);
      expect(a.current!.history.filter(i=>i.result)).toHaveLength(1);
      await c.post({...v,action:'cancel'},409);
      const paused=await c.step(a,'pause');
      expect((await c.post(v,200)).current).toEqual(paused.current);
    }finally{await rt.close();}
  });

  it('遗漏回执不重试，摘要漂移拒绝，保护旧核对',async()=>{
    const rt=await createTestRuntime();
    try{
      const c=client(rt,await project(rt)),run=await c.review();
      rt.db.db.prepare("UPDATE project_events SET safe_payload=json_set(safe_payload,'$.mode','contract-grain') WHERE task_id=? AND type=?")
        .run(run.current!.runId,protocol);
      await c.get('',409);await c.post(action(run,'verify'),409);
      expect(rt.db.db.prepare('SELECT count(*) AS n FROM agent_provider_calls').get()?.n).toBe(2);
    }finally{await rt.close();}
  });

  it('会话进行时不能覆盖；内容未变、未预览、错误 SQL 都不能存成新版本',async()=>{
    const rt=await createTestRuntime();
    try{
      const c=client(rt,await project(rt)),d=await c.review();
      await c.post(action(d,'start',{callLimit:2}),409);
      const a=await c.step(d,'pause');
      for(const sql of [allowed['detail-join'],'SELECT * FROM customers',allowed['contract-grain']+';']){
        await c.post({...pins(a),sql},400,'/impact');
      }
      await c.post(action(a,'edit',{sql:allowed['contract-grain']}),409);
      expect(await c.get()).toEqual(a);
      expect(JSON.stringify(rt.db.db.prepare('SELECT safe_payload FROM project_events WHERE type=?').all(protocol))).not.toContain('SELECT');
    }finally{await rt.close();}
  });
  it.each(['',';',allowed['contract-grain']+' -- hidden',allowed['contract-grain']+' UNION ALL SELECT 1',
    'SELECT * FROM input','DROP TABLE receipts',allowed['contract-grain'].replace('contract_id','bad_id'),
    'x'.repeat(513),'\0',null,{},[]])('受限计划拒绝 %#',s=>{expect(()=>parsePayment(s)).toThrow();});
});
