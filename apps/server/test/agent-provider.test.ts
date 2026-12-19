import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { repoRoot } from '../src/paths.js';
import { withTransaction } from '../src/db/transaction.js';
import {
  createBudget, getBudget, listProviderCalls, reconcileExpiredReservations, simulatedProvider, suggest,
  SIMULATED_LIMITS, type ProviderInput, type SimulationRequest, type SimulationTransport
} from '../src/modules/agent-provider/index.js';
import { normalized, reserve } from '../src/modules/agent-provider/budget.js';
import { createTestRuntime, type TestRuntime } from './helpers.js';

const maximum=SIMULATED_LIMITS.reservation;
let rt:TestRuntime, db:DatabaseSync, projectId:string, other:string;
const usage={prompt_tokens:9,completion_tokens:8,total_tokens:17};
const valid=(tool='project.counts', bill:unknown=usage)=>({
  status:200,
  body:{model:'mock-model',object:'chat.completion',choices:[{
    index:0,finish_reason:'stop',message:{role:'assistant',content:JSON.stringify({tool})}
  }],usage:bill}
});
const stub=(transport:SimulationTransport,timeoutMs=1000)=>simulatedProvider({
  kind:'openai-compatible',model:'mock-model',transport,timeoutMs
});
function data(tokenLimit:number=maximum,callLimit=3):ProviderInput {
  const runId=randomUUID();
  createBudget(db,{projectId,runId,tokenLimit,callLimit});
  return {projectId,runId,requestId:randomUUID(),allowedTools:['project.counts'],
    summary:{assetCount:3,metricCount:1,completedSteps:0}};
}
const next=(input:ProviderInput)=>({...input,requestId:randomUUID()});
const calls=(i:ProviderInput)=>listProviderCalls(db,i.projectId,i.runId);
const budget=(i:ProviderInput)=>getBudget(db,i.projectId,i.runId);
beforeAll(async()=>{
  const root=mkdtempSync(path.join(repoRoot,'evidence','codex','checks','agent-provider-fixture-'));
  rt=await createTestRuntime({},{dataRoot:root,cleanup:false});
  db=rt.db.db;
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='agent_provider_budgets'").get()) {
    db.exec(readFileSync(path.join(repoRoot,'apps/server/src/modules/agent-provider/schema.sql'),'utf8'));
  }
  async function project(name:string) {
    const res=await rt.app.inject({method:'POST',url:'/api/v1/projects',headers:{'idempotency-key':randomUUID()},payload:{name}});
    expect(res.statusCode,res.body).toBe(201);
    return res.json().data.id as string;
  }
  projectId=await project('A05 合成三表'); other=await project('项目隔离');
});
afterAll(async()=>{if(rt) await rt.close();});

describe('T7 本地规则与模拟传输 · 从不接入真实模型',()=>{
  it('默认只建议白名单第一个工具，零真实 Token；一次调用后受限，重放不再占用',async()=>{
    const i=data(0,1);
    const decision=await suggest(db,i);
    expect(decision).toMatchObject({ok:true,tool:'project.counts',provider:'local',evidence:'local',
      chargedTokens:0,reservedTokens:0,replayed:false,budget:{spentTokens:0,calls:1,remainingCalls:0}});
    expect(await suggest(db,i)).toMatchObject({...decision,replayed:true});
    expect(await suggest(db,next(i))).toMatchObject({ok:false,reason:'budget',attempted:false,tool:null});
    expect(calls(i).map(c=>c.state)).toEqual(['succeeded','blocked']);
    await expect(suggest(db,{...i,allowedTools:['metric.verify']})).rejects.toMatchObject({statusCode:409});
    expect(budget(i)).toMatchObject({calls:1,remainingTokens:0});
  });

  it('项目隔离、预算建账随上层事务回滚，拒绝覆盖原额度或从未提交事务启动调度',async()=>{
    const runId=randomUUID();
    const spec={projectId,runId,tokenLimit:5,callLimit:1};
    expect(()=>withTransaction(db,()=>{createBudget(db,spec);throw Error('rollback');})).toThrow('rollback');
    expect(()=>getBudget(db,projectId,runId)).toThrow();
    withTransaction(db,()=>createBudget(db,spec));
    expect(createBudget(db,spec)).toMatchObject(spec);
    expect(()=>createBudget(db,{...spec,tokenLimit:100})).toThrow();
    for (const v of [-1,1.1,1000001,'123',null]) {
      expect(()=>createBudget(db,{...spec,tokenLimit:v as number})).toThrow();
    }
    expect(()=>getBudget(db,other,runId)).toThrow();
    const i=data();
    await expect(suggest(db,{...i,projectId:other})).rejects.toMatchObject({statusCode:404});
    const pending=withTransaction(db,()=>suggest(db,i));
    await expect(pending).rejects.toMatchObject({statusCode:409});
    expect(calls(i)).toEqual([]);
  });

  it('A05 预留 1120，第一次模拟用量 17，第二次余量不够，拦截前后传输调用仍恰好 1 次',async()=>{
    const i=data();
    const sent:SimulationRequest[]=[];
    const provider=stub(async request=>{sent.push(request);return valid();});
    const first=await suggest(db,i,provider);
    expect(first).toMatchObject({ok:true,provider:'openai-compatible',evidence:'simulated',
      reservedTokens:1120,chargedTokens:17,accounting:'measured',
      budget:{spentTokens:17,remainingTokens:1103,calls:1,reservedTokens:0}});
    const request=sent[0]!;
    expect(request).toMatchObject({model:'mock-model',stream:false,temperature:0,max_tokens:96});
    expect(JSON.parse(request.messages[1].content)).toEqual({allowedTools:i.allowedTools,summary:i.summary});
    for (const value of [projectId,i.runId,i.requestId,'A05 合成三表']) expect(JSON.stringify(request)).not.toContain(value);
    const second=next(i);
    expect(await suggest(db,second,provider)).toMatchObject({ok:false,reason:'budget',attempted:false,chargedTokens:0});
    expect(await suggest(db,second,provider)).toMatchObject({replayed:true,reason:'budget'});
    expect(sent).toHaveLength(1);
    expect(budget(i).calls).toBe(1);
    const denied=data(1119,2);
    expect((await suggest(db,denied,provider)).reason).toBe('budget');
    expect(sent).toHaveLength(1);
    expect(budget(denied)).toMatchObject({calls:0,spentTokens:0});
  });

  it('跨数据库连接可见调用前预留；并发同请求返回 pending，另一请求超限，不双扣',async()=>{
    const i=data();
    let done!:(reply:ReturnType<typeof valid>)=>void;
    let transports=0;
    const otherConnection=new DatabaseSync(rt.ctx.paths.databaseFile);
    const provider=stub(async()=>{
      transports++;
      expect(getBudget(otherConnection,projectId,i.runId)).toMatchObject({reservedTokens:maximum,calls:1,remainingTokens:0});
      return new Promise<ReturnType<typeof valid>>(resolve=>{done=resolve;});
    });
    try {
      const first=suggest(db,i,provider);
      expect(await suggest(otherConnection,i,provider)).toMatchObject({replayed:true,reason:'pending',ok:false});
      expect((await suggest(otherConnection,next(i),provider)).reason).toBe('budget');
      done(valid());
      expect((await first).tool).toBe('project.counts');
      expect(await suggest(otherConnection,i,provider)).toMatchObject({replayed:true,ok:true,chargedTokens:17});
      expect(transports).toBe(1);
      expect(budget(i)).toMatchObject({spentTokens:17,reservedTokens:0,calls:1});
    } finally {otherConnection.close();}
  });

  it('DeepSeek 模拟适配只发送有限统计；拒绝任意字段、真实明细与白名单外工具',async()=>{
    const i=data();i.allowedTools=['metric.verify'];
    const transport=vi.fn(async(request:SimulationRequest)=>{
      expect(request.thinking).toEqual({type:'disabled'});
      return valid('metric.verify',{...usage,prompt_cache_hit_tokens:4,prompt_cache_miss_tokens:5});
    });
    const provider=simulatedProvider({kind:'deepseek',model:'mock-model',transport});
    for(const extra of [{summary:{...i.summary,rows:[1]}},{summary:{...i.summary,assetCount:'3'}},
      {allowedTools:['metric.publish']},{allowedTools:[]},{allowedTools:['project.counts','project.counts']},
      {question:'禁止传输自由文本'},{model:'external'}]) {
      await expect(suggest(db,{...i,...extra} as ProviderInput,provider)).rejects.toMatchObject({statusCode:400});
    }
    expect(transport).not.toHaveBeenCalled();
    expect(await suggest(db,i,provider)).toMatchObject({ok:true,tool:'metric.verify',provider:'deepseek',
      evidence:'simulated',chargedTokens:17});
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('畸形、额外选项、伪参数及非允许动作一律不执行，不持久化原始输出',async()=>{
    const sample=valid().body.choices[0]!;
    const choice=(content:string)=>({...sample,message:{role:'assistant',content}});
    const malformed=[
      {...sample,index:1},{...sample,finish_reason:'length'},
      {...sample,message:{...sample.message,role:'user'}},
      {...sample,message:{...sample.message,tool_calls:[{name:'any'}]}},
      {...sample,message:{...sample.message,refusal:'blocked'}},
      choice('not JSON'),choice('{"tool":"project.counts","tool":"metric.verify"}'),
      choice('{"tool":"project.counts","args":{"secret":"不应保存"}}')
    ];
    for(const choices of [[],[sample,sample],...malformed.map(x=>[x])]) {
      const i=data();
      const call=await suggest(db,i,stub(async()=>({status:200,body:{choices,usage}})));
      expect(call).toMatchObject({ok:false,tool:null,reason:'invalid-response',chargedTokens:maximum});
      expect(JSON.stringify(calls(i))).not.toContain('不应保存');
    }
    for (const tool of ['metric.verify','metric.publish','delete']) {
      const i=data();
      expect(await suggest(db,i,stub(async()=>valid(tool)))).toMatchObject({
        ok:false,tool:null,reason:'illegal-tool',chargedTokens:maximum
      });
    }
  });

  it('缺失、含糊或超额用量均拒绝选步：先保留最坏占用，超额记账锁定不再派发',async()=>{
    for (const bill of [null,{}, {...usage,total_tokens:16},{...usage,total_tokens:'17'},
      {...usage,prompt_tokens:-1},{...usage,prompt_cache_miss_tokens:10}]) {
      const i=data();
      expect(await suggest(db,i,stub(async()=>valid('project.counts',bill)))).toMatchObject({
        ok:false,tool:null,reason:'usage',accounting:'conservative',chargedTokens:maximum
      });
    }
    const i=data(10000,10);
    const transport=vi.fn(async()=>valid('project.counts',{prompt_tokens:1100,completion_tokens:90,total_tokens:1190}));
    const provider=stub(transport);
    expect(await suggest(db,i,provider)).toMatchObject({ok:false,reason:'overrun',tool:null,reportedTokens:1190,
      chargedTokens:1190,budget:{spentTokens:1190,locked:true}});
    expect((await suggest(db,next(i),provider)).reason).toBe('locked');
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('模拟超时、失败、HTTP 错误不重试，最多三次失败；迟到回复不能改写账本',async()=>{
    const i=data(10000,10);
    let late!:(value:ReturnType<typeof valid>)=>void;
    let stopped=false;
    const pending=vi.fn(async(_req:SimulationRequest,signal:AbortSignal)=>{
      signal.addEventListener('abort',()=>{stopped=true;});
      return new Promise<ReturnType<typeof valid>>(resolve=>{late=resolve;});
    });
    const slow=stub(pending,60);
    expect(await suggest(db,i,slow)).toMatchObject({ok:false,reason:'timeout',tool:null,chargedTokens:maximum});
    expect(stopped).toBe(true);
    late(valid());
    expect(await suggest(db,i,slow)).toMatchObject({reason:'timeout',replayed:true});
    expect(pending).toHaveBeenCalledTimes(1);
    const failed=vi.fn(async()=>{throw Error('此异常内容不能进入日志');});
    expect((await suggest(db,next(i),stub(failed))).reason).toBe('transport');
    const http=vi.fn(async()=>({status:429,body:{error:'不可回显'}}));
    expect((await suggest(db,next(i),stub(http))).reason).toBe('http');
    expect((await suggest(db,next(i),stub(http))).reason).toBe('locked');
    expect(failed).toHaveBeenCalledTimes(1);
    expect(http).toHaveBeenCalledTimes(1);
    expect(budget(i)).toMatchObject({spentTokens:maximum*3,locked:true,calls:3,failures:3});
    expect(JSON.stringify(calls(i))).not.toMatch(/异常内容|不可回显/);
  });

  it('派发前取消不占用；派发中取消按最坏用量记账',async()=>{
    const i=data();
    const transport=vi.fn(async()=>new Promise<ReturnType<typeof valid>>(()=>{}));
    const provider=stub(transport);
    expect(await suggest(db,i,provider,AbortSignal.abort())).toMatchObject({
      reason:'aborted',attempted:false,budget:{calls:0,spentTokens:0}
    });
    const controller=new AbortController();
    const run=suggest(db,next(i),provider,controller.signal);
    controller.abort();
    expect(await run).toMatchObject({reason:'aborted',attempted:true,chargedTokens:maximum,tool:null});
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('模拟预留后进程中断：重启前后不重发，过期待对账占用只结转一次',async()=>{
    const i=data();
    const send=vi.fn(async()=>valid());
    const provider=stub(send);
    const old=new DatabaseSync(rt.ctx.paths.databaseFile);
    const gate=reserve(old,normalized(i),provider,false);
    old.close();
    if (!('deadline' in gate)) throw Error('未预留');
    expect(budget(i)).toMatchObject({calls:1,reservedTokens:maximum,spentTokens:0});
    const clock=vi.spyOn(Date,'now').mockReturnValue(gate.deadline+1);
    try {
      expect(await suggest(db,i,provider)).toMatchObject({replayed:true,reason:'interrupted',
        chargedTokens:maximum,budget:{calls:1,spentTokens:maximum,reservedTokens:0}});
      expect(reconcileExpiredReservations(db,projectId,i.runId)).toBe(0);
      expect(send).not.toHaveBeenCalled();
    } finally {clock.mockRestore();}
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });
});
