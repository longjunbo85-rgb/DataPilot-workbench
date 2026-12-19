import {randomUUID} from 'node:crypto';
import {mkdtempSync} from 'node:fs';
import path from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {withTransaction} from '../src/db/transaction.js';
import {AuditRepository} from '../src/modules/audit/repository.js';
import {sha} from '../src/modules/etl/engine.js';
import {
  appendWorkflowEvent,claimWorkflow,findWorkflowRequest,insertWorkflow,listStoredWorkflows,loadStoredWorkflow,
  workflowClaimAlive,workflowSelection
} from '../src/modules/local-a08/workflow-store.js';
import {ProjectRepository} from '../src/modules/projects/repository.js';
import {TaskEventRepository} from '../src/modules/tasks/events.js';
import {repoRoot} from '../src/paths.js';
import {createTestRuntime,type TestRuntime} from './helpers.js';

describe('0.9.5 A08 fixed workflow persisted scope and evidence chain',()=>{
  let rt:TestRuntime,root:string;
  beforeEach(async()=>{
    root=mkdtempSync(path.join(repoRoot,'evidence','codex','checks','workflow-a08-store-'));
    rt=await createTestRuntime({}, {dataRoot:root,cleanup:false});
  });
  afterEach(async()=>{if(rt)await rt.close();});
  async function project(name='工作流隔离合成'){
    const r=await rt.app.inject({url:'/api/v1/projects',method:'POST',payload:{name},headers:{'idempotency-key':randomUUID()}});
    expect(r.statusCode,r.body).toBe(201);
    return String(r.json().data.id);
  }
  function deps(){
    const db=rt.db.db,audit=new AuditRepository(db),events=new TaskEventRepository(db),projects=new ProjectRepository(db,events,audit);
    return {db,audit,events,projects};
  }
  function log(d:ReturnType<typeof deps>,p:string){
    return {eventCursor:d.events.append({projectId:p,type:'engineering.a08.workflow.test',taskId:null}).cursor,
      auditId:d.audit.append({actorId:'local-user',projectId:p,subject:'isolated-a08-test',action:'workflow.test',outcome:'success'}).id};
  }
  function setup(p:string){
    const d=deps(),requestId=randomUUID(),requestHash=sha(requestId),id=randomUUID();
    const w=withTransaction(d.db,()=>{
      const row=insertWorkflow(d,{id,projectId:p,mode:'batch',selection:[{group:4,metrics:['amount']},{group:1,metrics:['amount','count']}],
        fixtureHash:sha('合成清单'),requestId,requestHash,createdAt:new Date().toISOString()});
      appendWorkflowEvent(d,id,{expectedRevision:0,requestId,requestHash,kind:'create',payload:{synthetic:true},...log(d,p)});
      return row;
    });
    return w;
  }

  it('验收范围锁定、他项目无引用、重启保留可追加链，早期请求可精确找回',async()=>{
    const p=await project(),other=await project('另一份隔离合成'),s=setup(p),d=deps();
    expect(s.selection).toEqual([{group:1,metrics:['count','amount']},{group:4,metrics:['amount']}]);
    expect(findWorkflowRequest(d,s.requestId)).toMatchObject({workflowId:s.id,projectId:p,revision:1,type:'event'});
    expect(listStoredWorkflows(d,other)).toEqual({items:[],limited:false});
    expect(()=>loadStoredWorkflow(d,s.id,other)).toThrow(/没有/);
    const r=randomUUID();
    const event=withTransaction(d.db,()=>appendWorkflowEvent(d,s.id,{expectedRevision:1,requestId:r,requestHash:sha(r),
      kind:'review',node:'manual-review',group:4,payload:{reason:'实际人工备注',evidenceIds:[randomUUID(),randomUUID()]},...log(d,p)}));
    const before=loadStoredWorkflow(d,s.id,p);
    expect(before).toMatchObject({headHash:event.eventHash,revision:2,claim:null,events:[{previousHash:s.scopeHash},event]});
    expect(()=>rt.db.db.prepare('UPDATE engineering_a08_workflow_events SET payload_json=? WHERE workflow_id=?')
      .run('{}',s.id)).toThrow(/immutable/);
    expect(()=>rt.db.db.prepare('UPDATE engineering_a08_workflows SET mode=? WHERE id=?')
      .run('individual',s.id)).toThrow(/immutable/);
    expect(()=>withTransaction(d.db,()=>appendWorkflowEvent(d,s.id,{expectedRevision:1,requestId:randomUUID(),
      requestHash:sha('stale-expected'),kind:'review',payload:{},...log(d,p)}))).toThrow(/修订/);
    await rt.close();rt=await createTestRuntime({}, {dataRoot:root,cleanup:false});
    const fresh=deps();
    expect(loadStoredWorkflow(fresh,s.id,p)).toEqual(before);
    expect(findWorkflowRequest(fresh,r)).toEqual({type:'event',workflowId:s.id,projectId:p,requestHash:sha(r),revision:2});
    expect(fresh.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('预约维持一个精确版本；不能从其他项目/同源伪请求落定，也不会半清理',async()=>{
    const p=await project(),other=await project('跨项目证据测试'),s=setup(p),d=deps();
    const requestId=randomUUID(),requestHash=sha(requestId),expectedRevision=1,group=1;
    const claim=withTransaction(d.db,()=>claimWorkflow(d,s.id,{requestId,requestHash,expectedRevision,group,action:'verify'}));
    expect(workflowClaimAlive(claim)).toBe(true);
    expect(findWorkflowRequest(d,requestId)).toMatchObject({workflowId:s.id,type:'claim',requestHash});
    expect(loadStoredWorkflow(d,s.id)).toMatchObject({revision:1,claim});
    const wrong=()=>{ const id=randomUUID();return withTransaction(d.db,()=>appendWorkflowEvent(d,s.id,{
      requestId:id,requestHash:sha(id),expectedRevision,kind:'pause',payload:{},...log(d,p)})); };
    expect(wrong).toThrow(/预约/);
    const finalize=(cur:string,mode:'settle'|'recover',selectedGroup:number)=>withTransaction(d.db,()=>appendWorkflowEvent(d,s.id,{
      requestId,requestHash,expectedRevision,kind:'verified',claim:mode,node:'verify',group:selectedGroup,payload:{attempt:1},...log(d,cur)}));
    expect(()=>finalize(p,'recover',1)).toThrow(/预约/);
    expect(()=>finalize(p,'settle',4)).toThrow(/预约/);
    expect(()=>finalize(other,'settle',1)).toThrow();
    expect(()=>d.db.prepare('DELETE FROM engineering_a08_workflow_claims WHERE workflow_id=?').run(s.id)).toThrow(/exact terminal/);
    expect(loadStoredWorkflow(d,s.id)).toMatchObject({revision:1,claim});
    const done=finalize(p,'settle',1);
    expect(loadStoredWorkflow(d,s.id)).toMatchObject({revision:2,headHash:done.eventHash,claim:null});
    expect(findWorkflowRequest(d,requestId)).toMatchObject({type:'event',revision:2});
    expect(()=>finalize(p,'settle',1)).toThrow(/修订/);
    expect(d.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('原生旧 A08 项目不能绑成新工作流，非法选择和过大正文不写入',async()=>{
    expect(()=>workflowSelection([{group:1,metrics:['count']},{group:1,metrics:['amount']}])).toThrow();
    expect(()=>workflowSelection([{group:7,metrics:['count']}])).toThrow();
    expect(()=>workflowSelection([{group:1,metrics:['count','ratio']}])).toThrow();
    const p=await project(),s=setup(p),d=deps();
    const r=randomUUID();
    const counts=()=>['project_events','audit_events','engineering_a08_workflow_events'].map(t=>d.db.prepare('SELECT count(*) AS n FROM '+t+' WHERE project_id=?').get(p)!.n);
    const before=counts();
    expect(()=>withTransaction(d.db,()=>appendWorkflowEvent(d,s.id,{expectedRevision:1,requestId:r,requestHash:sha(r),
      kind:'review',payload:{reason:'太'.repeat(64*1024)},...log(d,p)}))).toThrow(/容量/);
    expect(counts()).toEqual(before);
    expect(loadStoredWorkflow(d,s.id).revision).toBe(1);
    const outer=await rt.app.inject({url:'/api/v1/engineering/a08/runs',method:'POST',payload:{mode:'batch',confirm:true,requestId:randomUUID()}});
    expect(outer.statusCode,outer.body).toBe(201);
    const old=outer.json().data.run;
    expect(()=>setup(String(old.projectId))).toThrow(/新建独立合成/);
    expect(listStoredWorkflows(d,String(old.projectId)).items).toEqual([]);
  });
});
