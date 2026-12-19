import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDatabase } from '../src/db/connection.js';
import { loadMigrations } from '../src/db/migrate.js';
import { buildApp } from '../src/app.js';
import { repoRoot } from '../src/paths.js';
import { TaskEventRepository } from '../src/modules/tasks/events.js';
import * as provider from '../src/modules/agent-provider/index.js';
import { createTestRuntime, type TestRuntime } from './helpers.js';

describe('T11 兼容性 · 共享请求隔离与最近事件',()=>{
  let project:string,rt:TestRuntime,root:string;
  const api=(p=project)=>'/api/v1/projects/'+p;
  const ordinary=(p=project)=>api(p)+'/agent/runs';
  const controlled=(p=project)=>api(p)+'/agent/control-runs';
  function call(url:string,body?:object) {
    return rt.app.inject({url,method:body===undefined?'GET':'POST',payload:body,headers:{'idempotency-key':randomUUID()}});
  }
  async function request(url:string,body?:object,status=body?201:200) {
    const response=await call(url,body);
    expect(response.statusCode,url+' '+response.body.slice(0,200)).toBe(status);
    return response.json().data;
  }
  const plain=async(requestId=randomUUID(),p=project)=>(await request(ordinary(p),{requestId})).run;
  const control=async(requestId=randomUUID(),p=project)=>(await request(controlled(p),{requestId,confirmRead:true})).run;
  beforeEach(async()=>{
    root=mkdtempSync(path.join(repoRoot,'evidence','codex','checks','t11-compat-fixture-'));
    rt=await createTestRuntime({},{dataRoot:root,cleanup:false});
    project=(await request('/api/v1/projects',{name:'隔离验证项目'})).id;
  });
  afterEach(async()=>{vi.restoreAllMocks();if(rt) await rt.close();});

  const writes=()=>Number(rt.db.db.prepare('SELECT total_changes() AS n').get()?.n);
  const isolate=async(requestId:string)=>{
    const runId=randomUUID();
    provider.createBudget(rt.db.db,{projectId:project,runId,callLimit:1,tokenLimit:0});
    return provider.suggest(rt.db.db,{projectId:project,runId,requestId,allowedTools:['project.counts'],
      summary:{assetCount:0,metricCount:0}});
  };
  it('T8 创建、已选步、撤回与独立选步账本的键都不能进入 T7；拒绝时零写入，后续可正常执行',async()=>{
    const key=randomUUID(),requestId=randomUUID(),revoke=randomUUID(),providerKey=randomUUID();
    const a=await control(key),b=await plain();
    const route=controlled()+'/'+a.id,url=ordinary()+'/'+b.id;
    const picked=(await request(route+'/suggest',{requestId,revision:1,generation:1})).run;
    await request(route+'/revoke',{requestId:revoke,revision:picked.revision,generation:1});
    await isolate(providerKey);
    const choose=vi.spyOn(provider,'suggest'),before=writes();
    for (const id of [key,requestId,revoke,providerKey]) {
      await request(url+'/suggest',{requestId:id,revision:1},409);
      await request(ordinary(),{requestId:id},409);
      await request(url+'/stop',{requestId:id,revision:1},409);
    }
    expect(writes()).toBe(before);
    expect(choose).not.toHaveBeenCalled();
    expect((await request(url)).run).toEqual(b);
    const good={requestId:randomUUID(),revision:1};
    const ok=(await request(url+'/suggest',good)).run;
    expect(ok).toMatchObject({state:'suggested',budget:{calls:1},revision:3});
    expect((await request(url+'/suggest',good,200)).run).toEqual(ok);
    const exec={requestId:randomUUID(),revision:3,tool:ok.nextTool,suggestionId:ok.suggestionId,confirm:true};
    const mark=writes();
    await request(url+'/execute',{...exec,requestId:key},409);
    expect(writes()).toBe(mark);
    expect((await request(url+'/execute',exec)).run.state).toBe('completed');
    expect(choose).toHaveBeenCalledTimes(1);
  });

  it('T8 选步已提交意图、尚未记账时抢用 UUID 仍拒绝；反向冲突同样不写',async()=>{
    const a=await control(),b=await plain(),requestId=randomUUID();
    const route=controlled()+'/'+a.id,url=ordinary()+'/'+b.id;
    let notify!:()=>void,release!:()=>void;
    const entered=new Promise<void>(resolve=>{notify=resolve;});
    const blocked=new Promise<void>(resolve=>{release=resolve;});
    const actual=provider.suggest;
    const choose=vi.spyOn(provider,'suggest').mockImplementationOnce(async(...args)=>{
      notify();await blocked;return actual(...args);
    });
    const response=call(route+'/suggest',{requestId,revision:1,generation:1}).then(r=>r);
    await entered;
    try {
      expect(rt.db.db.prepare('SELECT count(*) AS n FROM agent_provider_calls').get()).toMatchObject({n:0});
      const before=writes();
      await request(url+'/suggest',{requestId,revision:1},409);
      expect(writes()).toBe(before);
      expect((await request(url)).run).toEqual(b);
      expect(choose).toHaveBeenCalledTimes(1);
    } finally {release();}
    expect((await response).statusCode).toBe(201);
    const c=await control(),reverse=randomUUID();
    await request(url+'/suggest',{requestId:reverse,revision:1});
    const before=writes();
    await request(controlled()+'/'+c.id+'/suggest',{requestId:reverse,revision:1,generation:1},409);
    expect(writes()).toBe(before);
  });

  it('修复前遗留的 selecting 冲突不会再次派发，停止仍可用；已有真实回执重启可继续',async()=>{
    const b=await plain(),url=ordinary()+'/'+b.id,requestId=randomUUID();
    const choose=vi.spyOn(provider,'suggest').mockRejectedValueOnce(new Error('synthetic interruption'));
    await request(url+'/suggest',{requestId,revision:1},503);
    await isolate(requestId);
    const before=writes(),calls=choose.mock.calls.length;
    await request(url+'/suggest',{requestId,revision:1},409);
    expect(writes()).toBe(before);
    expect(choose.mock.calls).toHaveLength(calls);
    expect((await request(url+'/stop',{requestId:randomUUID(),revision:2})).run.state).toBe('stopped');
    const good=await plain(),issue=ordinary()+'/'+good.id+'/suggest',cmd={requestId:randomUUID(),revision:1};
    const actual=(await request(issue,cmd)).run;
    await rt.close();
    rt=await createTestRuntime({},{dataRoot:root,cleanup:false});
    expect((await request(issue,cmd,200)).run).toEqual(actual);
    expect(actual.calls).toHaveLength(1);
  });

  it('相同 UUID 可在不同项目或独立实训使用，不共享返回值、额度或任务状态',async()=>{
    const other=(await request('/api/v1/projects',{name:'另一个项目'})).id;
    const a=await control(),b=await plain(randomUUID(),other),requestId=randomUUID();
    await request(controlled()+'/'+a.id+'/suggest',{requestId,revision:1,generation:1});
    const next=(await request(ordinary(other)+'/'+b.id+'/suggest',{requestId,revision:1})).run;
    expect(next).toMatchObject({id:b.id,projectId:other,state:'suggested',budget:{calls:1}});
    const lesson=(await request(api()+'/training/a03')).lesson;
    const open=await request(api()+'/training/a03/sessions',{requestId,lessonHash:lesson.lessonHash});
    expect(open.session).toMatchObject({requestId,projectId:project,state:'active',attemptCount:0});
    expect(rt.db.db.prepare('SELECT count(*) AS n FROM agent_provider_calls WHERE request_id=?').get(requestId))
      .toMatchObject({n:2});
  });

  it('v10 无受控会话表时，普通只读入口仍可使用且能识别自己的重放',async()=>{
    const db=openDatabase(path.join(root,'compat-v10.sqlite'));
    try {
      for(const m of loadMigrations(rt.ctx.paths.migrationsDir).slice(0,10)) db.db.exec(m.sql);
      db.db.exec('PRAGMA user_version=10');
      const app=await buildApp({...rt.ctx,db},{serveWeb:false});
      try {
        await app.ready();
        const project=await app.inject({method:'POST',url:'/api/v1/projects',headers:{'idempotency-key':randomUUID()},
          payload:{name:'独立 v10'}});
        expect(project.statusCode).toBe(201);
        const url=ordinary(project.json().data.id),payload={requestId:randomUUID()};
        const first=await app.inject({method:'POST',url,payload});
        expect(first.statusCode).toBe(201);
        expect((await app.inject({method:'POST',url,payload})).statusCode).toBe(200);
        const next=await app.inject({method:'POST',url:url+'/'+first.json().data.run.id+'/suggest',
          payload:{requestId:randomUUID(),revision:1}});
        expect(next.json().data.run.state).toBe('suggested');
      } finally {await app.close();}
    } finally {db.close();}
  });

  it('最近事件只取末尾 12 条且升序，旧流跨 500 分页、并发新事件和 after 游标语义保持',async()=>{
    const other=(await request('/api/v1/projects',{name:'另一个事件流'})).id;
    const events=new TaskEventRepository(rt.db.db),url=api()+'/events',recent=url+'/recent';
    const add=()=>events.append({projectId:project,taskId:null,type:'synthetic.event'});
    rt.db.db.exec('BEGIN IMMEDIATE');
    try {for (let i=0;i<625;i++) add();rt.db.db.exec('COMMIT');}
    catch (e) {rt.db.db.exec('ROLLBACK');throw e;}
    const before=writes();
    const response=await call(recent);
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    const {data,meta}=response.json();
    const cursors=(page:{items:{cursor:number}[]})=>page.items.map(item=>item.cursor);
    expect(meta.page).toEqual({limit:12,returned:12,hasMore:false});
    expect(data.nextCursor).toBeNull();
    expect(cursors(data)).toEqual(Array.from({length:12},(_,i)=>615+i));
    expect(cursors(await request(recent+'?limit=1'))).toEqual([626]);
    expect(cursors(await request(recent+'?limit=500'))).toEqual(Array.from({length:500},(_,i)=>127+i));
    const first=await request(url+'?limit=12');
    expect(cursors(first)).toEqual(Array.from({length:12},(_,i)=>i+1));
    expect(first.nextCursor).toBe(12);
    const middle=await request(url+'?after=12&limit=500');
    expect(middle.nextCursor).toBe(512);
    const last=await request(url+'?after=512&limit=500');
    expect(last.nextCursor).toBeNull();
    expect([...cursors(first),...cursors(middle),...cursors(last)]).toEqual(Array.from({length:626},(_,i)=>i+1));
    expect(cursors(await request(api(other)+'/events/recent'))).toEqual([1]);
    expect(writes()).toBe(before);
    add();
    expect(cursors(await request(url+'?after=626'))).toEqual([627]);
    expect(cursors(await request(recent+'?limit=2'))).toEqual([626,627]);
    expect(cursors(await request(url+'?after=627'))).toEqual([]);
    const plan=rt.db.db.prepare('EXPLAIN QUERY PLAN SELECT project_id,cursor,task_id,type,occurred_at,safe_payload '+
      'FROM project_events WHERE project_id=? ORDER BY cursor DESC LIMIT ?').all(project,12);
    expect(JSON.stringify(plan)).toContain('SEARCH project_events USING INDEX');
    expect(JSON.stringify(plan)).not.toContain('TEMP B-TREE');
  });

  it('尾页不接受 after、重复/越界参数或未知项目；不改变原接口错误条件',async()=>{
    const url=api()+'/events';
    for (const q of ['after=1','after=0','limit=0','limit=501','limit=2.5','limit=x','limit=3&limit=4','extra=true']) {
      await request(url+'/recent?'+q,undefined,400);
    }
    await request(api(randomUUID())+'/events/recent',undefined,404);
    await request(url+'?recent=true',undefined,400);
    await request(url+'?after=-1',undefined,400);
    expect((await request(url+'/recent?limit=12')).items).toHaveLength(1);
  });
});
