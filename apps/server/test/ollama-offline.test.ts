import { randomUUID } from 'node:crypto';
import { createServer, type RequestListener, type Server } from 'node:http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestRuntime } from './helpers.js';
import { createBudget, getBudget, listProviderCalls, ollamaTestProvider, suggest,
  type ProviderInput } from '../src/modules/agent-provider/index.js';
import { openProbeLedger } from '../src/modules/agent-provider/offline-probe.js';

const model='example-test:1';
const reply={model,done:true,done_reason:'stop',message:{role:'assistant',content:'{"tool":"metric.verify"}'},
  created_at:'2026-01-02T03:04:05.000Z',prompt_eval_count:10,prompt_eval_cached_count:4,
  eval_count:3,total_duration:10200,prompt_eval_duration:900};
let ledger:ReturnType<typeof openProbeLedger>;
let sockets:Server[];
let requests:number;
beforeEach(()=>{ledger=openProbeLedger();sockets=[];requests=0;});
afterEach(async()=>{
  ledger.db.close();
  for (const s of sockets) if(s.listening) {
    s.closeAllConnections();
    await new Promise<void>(resolve=>s.close(()=>resolve()));
  }
});
async function fixture(handler:RequestListener) {
  const server=createServer((req,res)=>{
    requests++;
    req.on('error',()=>res.destroy());
    res.on('error',()=>res.destroy());
    handler(req,res);
  });
  sockets.push(server);
  await new Promise<void>((resolve,reject)=>{
    server.once('error',reject);
    server.listen(0,'127.0.0.1',resolve);
  });
  return server;
}
const provider=(s:Server,timeoutMs=2000)=>ollamaTestProvider(s,{enabled:true,model,timeoutMs});
const fresh=(tokenLimit=1120,callLimit=2):ProviderInput=>{
  const runId=randomUUID(),projectId=ledger.projectId;
  createBudget(ledger.db,{projectId,runId,tokenLimit,callLimit});
  return {projectId,runId,requestId:randomUUID(),allowedTools:['metric.verify'],
    summary:{assetCount:3,metricCount:1,completedSteps:1}};
};
const calls=(q:ProviderInput)=>listProviderCalls(ledger.db,q.projectId,q.runId);
const next=(q:ProviderInput)=>({...q,requestId:randomUUID()});
const ok=async(body:unknown=reply)=>fixture((req,res)=>{
  req.resume();res.writeHead(200,{'content-type':'application/json; charset=utf-8'});
  res.end(typeof body==='string'?body:JSON.stringify(body));
});

describe('0.9.2 · Ollama /api/chat 仅在临时回环替身上验收',()=>{
  it('默认本地规则；显式开启只允许活动的本进程服务，不识别网址、密钥或云标签',async()=>{
    const s=await ok();
    expect(await suggest(ledger.db,fresh())).toMatchObject({evidence:'local',provider:'local',chargedTokens:0});
    for(const extra of [{enabled:false},{port:11434},{url:'http://example.invalid'},{key:'not-a-key'},
      {model:'remote:cloud'},{model:'../file'},{model:'abc:1:2'},{timeoutMs:0},{timeoutMs:10001}]) {
      expect(()=>ollamaTestProvider(s,{enabled:true,model,...extra} as Parameters<typeof ollamaTestProvider>[1])).toThrow();
    }
    expect(()=>provider(createServer())).toThrow();
    const bridge=provider(s);
    await new Promise<void>(resolve=>s.close(()=>resolve()));
    expect(await suggest(ledger.db,fresh(),bridge)).toMatchObject({reason:'transport',tool:null,chargedTokens:1120});
    expect(requests).toBe(0);
  });

  it('实发原生 JSON Schema、精确本步白名单和三个数字；不发送身份、原始指令或凭据',async()=>{
    const q=fresh();
    let body='',method='',url='',credentials=false,host='';
    const s=await fixture((req,res)=>{
      method=req.method!;url=req.url!;host=req.headers.host!;
      credentials=!!(req.headers.authorization || req.headers.cookie);
      req.setEncoding('utf8');
      req.on('data',c=>{body+=c;});
      req.on('end',()=>res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(reply)));
    });
    for(const bad of [{...q,question:'禁止转发'},{...q,summary:{...q.summary,raw:'禁止转发'}},
      {...q,allowedTools:['metric.publish']},{...q,summary:{...q.summary,assetCount:-1}}]) {
      await expect(suggest(ledger.db,bad as ProviderInput,provider(s))).rejects.toMatchObject({statusCode:400});
    }
    expect(requests).toBe(0);
    const first=await suggest(ledger.db,q,provider(s));
    expect(first).toMatchObject({provider:'ollama',evidence:'simulated',ok:true,tool:'metric.verify',
      reason:null,chargedTokens:13,reportedTokens:13,reservedTokens:1120,accounting:'measured',
      budget:{calls:1,spentTokens:13,reservedTokens:0,remainingTokens:1107}});
    expect(method).toBe('POST');expect(url).toBe('/api/chat');expect(host).toMatch(/^127\.0\.0\.1:\d+$/);
    expect(credentials).toBe(false);
    const data=JSON.parse(body);
    expect(data).toEqual({model,stream:false,think:false,options:{temperature:0,num_predict:96},
      format:{type:'object',additionalProperties:false,required:['tool'],properties:{tool:{type:'string',enum:q.allowedTools}}},
      messages:[{role:'system',content:expect.stringContaining('"metric.verify"')},
        {role:'user',content:JSON.stringify({allowedTools:q.allowedTools,summary:q.summary})}]});
    for(const value of [q.projectId,q.runId,q.requestId,'禁止转发','Authorization','api_key','tool_calls']) {
      expect(body).not.toContain(value);
    }
    expect(await suggest(ledger.db,q,provider(s))).toMatchObject({ok:true,replayed:true,chargedTokens:13});
    expect(await suggest(ledger.db,next(q),provider(s))).toMatchObject({reason:'budget',attempted:false});
    expect(requests).toBe(1);
    expect(calls(q).map(c=>c.state)).toEqual(['succeeded','blocked']);
  });

  it('预留在请求前提交，同一 ID 并发重放不重复派发；更换模型拒绝复用',async()=>{
    let done!:()=>void,sent!:()=>void;
    const received=new Promise<void>(resolve=>{sent=resolve;});
    const s=await fixture((req,res)=>{
      req.resume();
      done=()=>res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(reply));
      sent();
    });
    const q=fresh();
    const pending=suggest(ledger.db,q,provider(s));
    await received;
    expect(getBudget(ledger.db,q.projectId,q.runId)).toMatchObject({calls:1,reservedTokens:1120,remainingTokens:0});
    expect(await suggest(ledger.db,q,provider(s))).toMatchObject({reason:'pending',replayed:true});
    await expect(suggest(ledger.db,q,ollamaTestProvider(s,{enabled:true,model:'alt'}))).rejects.toMatchObject({statusCode:409});
    done();
    expect(await pending).toMatchObject({ok:true,replayed:false});
    expect(requests).toBe(1);
  });

  it('非法建议、额外参数、重复键、非结束态、错误模型及截断文本一律拒绝',async()=>{
    const text=(content:string)=>({...reply,message:{role:'assistant',content}});
    for (const [bad,reason] of [
      [text('{"tool":"project.counts"}'),'illegal-tool'],
      [text('{"tool":"metric.publish"}'),'illegal-tool'],
      [text('{"tool":"metric.verify","args":"不许持久化"}'),'invalid-response'],
      [text('{"tool":"metric.verify","tool":"metric.verify"}'),'invalid-response'],
      [text('{"tool":"metric.verify"'),'invalid-response'],
      [{...reply,message:{...reply.message,tool_calls:[]}},'invalid-response'],
      [{...reply,model:'another'},'invalid-response'],
      [{...reply,done:false},'invalid-response'],
      [{...reply,done_reason:'length'},'invalid-response'],
      [JSON.stringify(reply).replace('"done":true','"done":false,"done":true'),'invalid-response'],
      [{...reply,eval_count:undefined},'usage'],
      [{...reply,eval_count:null},'usage']
    ] as const) {
      const q=fresh();
      expect(await suggest(ledger.db,q,provider(await ok(bad)))).toMatchObject({ok:false,reason,
        tool:null,chargedTokens:1120,reportedTokens:null,accounting:'conservative'});
      expect(JSON.stringify(calls(q))).not.toContain('不许持久化');
    }
  });

  it('超额锁定；预算不足、预取消不发 HTTP；失败后本地规则只能单独选择',async()=>{
    const q=fresh(5000,4);
    const p=provider(await ok({...reply,prompt_eval_count:1200}));
    expect(await suggest(ledger.db,q,p)).toMatchObject({ok:false,reason:'overrun',budget:{locked:true,spentTokens:1203}});
    expect(await suggest(ledger.db,next(q),p)).toMatchObject({reason:'locked',attempted:false});
    expect(await suggest(ledger.db,fresh(1119),p)).toMatchObject({reason:'budget',attempted:false});
    expect(await suggest(ledger.db,fresh(),p,AbortSignal.abort())).toMatchObject({reason:'aborted',attempted:false});
    expect(requests).toBe(1);
    expect(calls(q).every(c=>c.evidence==='simulated')).toBe(true);
    expect(await suggest(ledger.db,fresh(0))).toMatchObject({ok:true,provider:'local',evidence:'local',chargedTokens:0});
    expect(requests).toBe(1);
  });

  it('回环重定向不跟随，不重试；拒绝超长分块、无效编码、服务端错误和中断',async()=>{
    const target=await ok();
    const addr=target.address();
    if(!addr || typeof addr==='string') throw Error('missing test address');
    const redirect='http://127.0.0.1:'+addr.port+'/api/chat';
    const examples:[RequestListener,string][]=[
      [(_,res)=>res.writeHead(307,{location:redirect}).end(),'http'],
      [(_,res)=>res.writeHead(500).end('不许持久化'),'http'],
      [(_,res)=>res.writeHead(200,{'content-type':'text/plain'}).end(JSON.stringify(reply)),'invalid-response'],
      [(_,res)=>{res.writeHead(200,{'content-type':'application/json'});res.write(' '.repeat(8193));res.end(JSON.stringify(reply));},'invalid-response'],
      [(_,res)=>res.writeHead(200,{'content-type':'application/json'}).end(Buffer.from([255,255])),'invalid-response'],
      [(_,res)=>res.destroy(),'transport']
    ];
    for(const [handler,reason] of examples) {
      const q=fresh();
      const bridge=provider(await fixture(handler));
      expect(await suggest(ledger.db,q,bridge)).toMatchObject({ok:false,tool:null,reason,chargedTokens:1120});
      expect(await suggest(ledger.db,q,bridge)).toMatchObject({replayed:true,reason});
      expect(JSON.stringify(calls(q))).not.toContain('不许持久化');
    }
    expect(requests).toBe(examples.length);
  });

  it('半包超时或中途取消会关闭连接，未核实用量不归零，三次失败停止新调用',async()=>{
    const q=fresh(5000,5);
    let close!:()=>void;
    const closed=new Promise<void>(resolve=>{close=resolve;});
    const p=provider(await fixture((req,res)=>{
      req.resume();res.writeHead(200,{'content-type':'application/json'});
      res.write('{"model":"');
      res.on('close',close);
    }),250);
    expect(await suggest(ledger.db,q,p)).toMatchObject({reason:'timeout',chargedTokens:1120});
    await closed;
    const controller=new AbortController();
    const transport=provider(await fixture((req)=>{req.resume();controller.abort();}));
    expect(await suggest(ledger.db,next(q),transport,controller.signal)).toMatchObject({reason:'aborted',chargedTokens:1120});
    expect(await suggest(ledger.db,next(q),p)).toMatchObject({reason:'timeout',chargedTokens:1120});
    expect(await suggest(ledger.db,next(q),p)).toMatchObject({reason:'locked',attempted:false,budget:{spentTokens:3360}});
    expect(requests).toBe(3);
  });

  it('真实 API 入口只接受固定演练选项；模拟与规则分账，不创建工作区任务或执行授权',async()=>{
    const rt=await createTestRuntime();
    try {
      const create=await rt.app.inject({method:'POST',url:'/api/v1/projects',headers:{'idempotency-key':randomUUID()},
        payload:{name:'不可发送的项目名'}});
      expect(create.statusCode).toBe(201);
      const id=create.json().data.id as string;
      const entry='/api/v1/projects/'+id+'/agent/';
      const probe=entry+'offline-probe';
      const body={mode:'ollama',confirmSimulation:true};
      const post=(payload:object,url=probe)=>rt.app.inject({method:'POST',url,payload});
      for(const invalid of [{},{mode:'ollama'},{...body,confirmSimulation:'true'},{...body,mode:'remote'},
        {...body,url:'http://example.invalid'},{...body,model:'other'},{...body,apiKey:'not-a-credential'},
        {...body,allowedTools:['metric.verify']},{...body,summary:{assetCount:33}}]) {
        expect((await post(invalid)).statusCode).toBe(400);
      }
      expect((await post(body,probe+'?mode=local')).statusCode).toBe(400);
      expect((await post(body,probe.replace(id,randomUUID()))).statusCode).toBe(404);
      expect((await post({requestId:randomUUID(),provider:'ollama'},entry+'runs')).statusCode).toBe(400);
      expect((await post({requestId:randomUUID(),confirmRead:true,provider:'ollama'},entry+'control-runs')).statusCode).toBe(400);
      const response=await post(body);
      expect(response.statusCode).toBe(200);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.body).not.toContain(id);
      expect(response.body).not.toContain('不可发送的项目名');
      expect(response.json().data).toMatchObject({liveModel:false,synthetic:true,executedTools:0,checks:[
        {scenario:'suggestion',passed:true,evidence:'simulated',httpRequests:1,chargedTokens:17},
        {scenario:'illegal-tool',passed:true,reason:'illegal-tool',httpRequests:1,chargedTokens:1120},
        {scenario:'timeout',passed:true,reason:'timeout',httpRequests:1,chargedTokens:1120},
        {scenario:'budget',passed:true,reason:'budget',httpRequests:0,chargedTokens:0}
      ]});
      expect((await post({...body,mode:'local'})).json().data.checks).toEqual([
        expect.objectContaining({scenario:'local',passed:true,evidence:'local',httpRequests:0,chargedTokens:0})]);
      const db=rt.db.db;
      for(const table of ['tasks','agent_provider_calls','agent_provider_budgets','agent_control_commands',
        'agent_handoff_leases','metric_local_publications']) {
        expect(db.prepare('SELECT count(*) n FROM '+table).get()?.n).toBe(0);
      }
      expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(23);
    } finally { await rt.close(); }
  });
});
