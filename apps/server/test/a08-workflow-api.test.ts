import {createHash,randomUUID} from 'node:crypto';
import {mkdtempSync} from 'node:fs';
import path from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import type {A08Workflow,A08WorkflowEvidence,A08WorkflowAction,A08RebindPreview} from '@datapilot/contracts';
import {repoRoot} from '../src/paths.js';
import {createTestRuntime,type TestRuntime} from './helpers.js';

const url='/api/v1/engineering/a08/workflows';
const hash=(s:Buffer|string)=>createHash('sha256').update(s).digest('hex');
const ctl=(w:A08Workflow,more:object={})=>({requestId:randomUUID(),expectedRevision:w.revision,confirm:true,...more});
const current=(w:A08Workflow,n:number)=>w.groups.find(g=>g.group===n)!.attempts.at(-1)!;
describe('0.9.5 preview fixed A08 workflow end to end',()=>{
  let root:string,rt:TestRuntime;
  beforeEach(async()=>{
    root=mkdtempSync(path.join(repoRoot,'evidence','codex','checks','a08-workflow-api-'));
    rt=await createTestRuntime({}, {dataRoot:root,cleanup:false});
  });
  afterEach(async()=>{if(rt)await rt.close();});
  async function req(where:string,body?:object,status=200){
    const r=await rt.app.inject({url:where,method:body?'POST':'GET',payload:body,headers:{'idempotency-key':randomUUID()}});
    expect(r.statusCode,where+' '+r.body.slice(0,430)).toBe(status);
    return status<300?r.json().data:r.json().error;
  }
  const get=(w:A08Workflow):Promise<A08Workflow>=>req(url+'/'+w.id);
  const call=(w:A08Workflow,a:A08WorkflowAction,b:object=ctl(w),s=200)=>req(url+'/'+w.id+'/'+a,b,s);
  const change=async(w:A08Workflow,a:A08WorkflowAction,b:object={}):Promise<A08Workflow>=>(await call(w,a,ctl(w,b))).workflow;
  const selected=[1,2,3,4,5,6].map(group=>({group,metrics:['count','amount']}));
  async function make(selection=selected,mode='batch'):Promise<A08Workflow>{
    return (await req(url,{confirm:true,mode,selection,requestId:randomUUID()},201)).workflow;
  }
  const approve=(w:A08Workflow)=>change(w,'approve',{checkpoint:w.next?.checkpoint});
  const advance=(w:A08Workflow)=>change(w,'advance');
  async function round(w:A08Workflow){
    for(let i=0;w.next&&i<30;i++)w=w.next.action==='approve'?await approve(w):await advance(w);
    return w;
  }
  async function restart(){
    await rt.close();
    rt=await createTestRuntime({}, {dataRoot:root,cleanup:false});
  }
  async function sign(w:A08Workflow,k:number,unit:string){
    const basis=current(w,k).prepared!.fact,p='/api/v1/projects/'+w.projectId;
    const id={assetId:basis.assetId,assetVersionId:basis.versionId,fieldKey:'col_amount'};
    const old=(await req(p+'/knowledge')).items.find((it:{assetId:string;fieldKey:string})=>it.assetId===id.assetId&&it.fieldKey===id.fieldKey);
    const next=await req(p+'/knowledge/candidates',{...id,expectedRevision:old.revision,
      definition:'合成单位口径 '+unit+' · r'+(old.revision+1),unit,sourceRef:'本地固定方案复签验证'},201);
    await req(p+'/knowledge/decisions',{...id,expectedRevision:old.revision+1,candidateId:next.candidates.at(-1).id,reason:'实际人工重签合成来源'},201);
  }
  const proof=(w:A08Workflow):Promise<A08WorkflowEvidence>=>req(url+'/'+w.id+'/evidence');
  const preview=(w:A08Workflow,groups:string):Promise<A08RebindPreview>=>req(url+'/'+w.id+'/rebind-preview?groups='+groups);
  const claimCount=(w:A08Workflow)=>rt.db.db.prepare('SELECT count(*) AS n FROM engineering_a08_workflow_claims WHERE workflow_id=?').get(w.id)?.n;

  it('requires authorization and fresh approval; pause/revoke/restart do not duplicate; selection is exact',async()=>{
    const body={confirm:true,mode:'individual',selection:[{group:6,metrics:['amount']},{group:1,metrics:['count']}],requestId:randomUUID()};
    let w:A08Workflow=(await req(url,body,201)).workflow;
    expect(w).toMatchObject({revision:1,state:'waiting-authorization',pending:2,next:null,scans:0,selection:[body.selection[1],body.selection[0]]});
    expect((await req(url,{...body,selection:[...body.selection].reverse()})).replayed).toBe(true);
    await req(url,{...body,mode:'batch'},409);
    await req(url,{...body,requestId:randomUUID(),projectId:w.projectId},400);
    await call(w,'advance',ctl(w),409);
    expect(rt.db.db.prepare('SELECT count(*) AS n FROM assets WHERE project_id=?').get(w.projectId)?.n).toBe(0);
    w=await advance(await change(w,'authorize'));
    const first=w.next!.checkpoint;
    await call(w,'advance',ctl(w),409);
    w=await change(w,'pause');
    await restart();
    expect(await get(w)).toEqual(w);
    await call(w,'advance',ctl(w),409);
    w=await change(w,'continue');
    await call(w,'approve',ctl(w,{checkpoint:first}),409);
    w=await advance(await approve(w));
    const prior=current(w,1);
    expect(w).toMatchObject({passed:1,scans:1,next:{group:6,action:'prepare'}});
    w=await change(w,'revoke');
    await restart();
    expect((await get(w)).authority).toBe('revoked');
    await call(w,'advance',ctl(w),409);
    w=await advance(await change(w,'authorize'));
    w=await approve(w);
    const wanted=ctl(w);
    const done=await call(w,'advance',wanted);
    await restart();
    expect((await call(w,'advance',wanted))).toEqual({...done,replayed:true});
    expect((await call(w,'advance',ctl(w),409)).code).toBe('REVISION_CONFLICT');
    w=done.workflow;
    expect(w).toMatchObject({state:'completed',passed:2,scans:2,pending:0,failed:0,next:null});
    expect(current(w,1)).toEqual(prior);
    expect(w.groups.map(g=>g.group)).toEqual([1,6]);
    expect(current(w,6).prepared?.fact.parts?.map(p=>p.rows)).toEqual([500,500]);
    expect((await proof(w)).totals).toMatchObject({independentPass:true,currentCount:1000,currentAmountFen:'50056000'});
    expect((await req('/api/v1/engineering/a08/runs?projectId='+w.projectId)).items).toEqual([]);
    const download=await rt.app.inject({url:url+'/'+w.id+'/evidence/download'});
    expect(download.statusCode).toBe(200);
    expect(download.headers['x-content-sha256']).toBe(hash(download.rawPayload));
  },25000);

  it('pins old receipts, blocks unit drift, binds real new native signatures and reruns only the chosen stale group',async()=>{
    let w=await round(await change(await make(),'authorize'));
    expect(w).toMatchObject({state:'completed',passed:12,scans:6});
    const before=w.groups.map(g=>current(w,g.group));
    await sign(w,4,'万元');
    w=await get(w);
    expect(w).toMatchObject({state:'completed-with-issues',passed:10,stale:1,scans:6});
    expect(w.groups[3]?.state).toBe('blocked');
    expect(await preview(w,'4')).toMatchObject({token:null,groups:[{group:4,state:'blocked',candidateFingerprint:null}]});
    expect((await proof(w)).totals.independentPass).toBe(false);
    await sign(w,4,'元');
    const seen=await preview(w,'4');
    expect(seen.groups[0]?.state).toBe('stale');expect(seen.token).toMatch(/^[0-9a-f]{64}$/);
    expect((await preview(w,'4,5')).token).toBeNull();
    await sign(w,4,'元');
    await call(w,'rebind',ctl(w,{groups:[4],token:seen.token}),409);
    const now=await preview(w,'4');
    w=await change(w,'rebind',{groups:[4],token:now.token});
    expect(w).toMatchObject({passed:10,scans:6,next:{group:4,action:'approve'}});
    await call(w,'advance',ctl(w),409);
    await restart();
    w=await round(await get(w));
    expect(w).toMatchObject({state:'completed',passed:12,scans:7,stale:0});
    for(let k=1;k<=6;k++){
      expect(w.groups[k-1]!.attempts[0]).toEqual(before[k-1]);
      if(k!==4)expect(w.groups[k-1]!.attempts).toHaveLength(1);
    }
    const v=current(w,4),old=before[3]!;
    expect(v.number).toBe(2);
    expect(v.prepared?.fact.versionId).toBe(old.prepared?.fact.versionId);
    expect(v.prepared?.query.amount.revision).toBeGreaterThan(old.prepared!.query.amount.revision);
    expect(v.metrics.map(m=>m.taskId).filter(id=>old.metrics.some(m=>m.taskId===id))).toEqual([]);
    expect(v.metrics[1]?.receipt?.result.value).toBe('50054000');
    expect((await proof(w)).totals).toMatchObject({independentPass:true,currentCount:6000,currentAmountFen:'300321000'});
  },30000);

  it('a two-receipt commit failure cannot leave one passed task or successful event anywhere',async()=>{
    let w=await approve(await advance(await change(await make(selected.slice(0,2)),'authorize')));
    rt.db.db.exec("CREATE TEMP TRIGGER a08w_half BEFORE UPDATE ON main.tasks WHEN NEW.state='verified' "+
      "AND NEW.type='engineering.a08.workflow.metric.v1' AND NEW.idempotency_key LIKE '%G01-AMOUNT:1' "+
      "BEGIN SELECT RAISE(ABORT,'synthetic second task seal refusal'); END;");
    try{w=await advance(w);}finally{rt.db.db.exec('DROP TRIGGER temp.a08w_half');}
    expect(w).toMatchObject({state:'ready',passed:0,failed:2,scans:0,next:{group:2,action:'prepare'}});
    expect(claimCount(w)).toBe(0);
    expect(current(w,1).metrics.every(m=>m.status==='failed'&&!m.receipt)).toBe(true);
    expect(rt.db.db.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND type='engineering.a08.workflow.metric.verified'")
      .get(w.projectId)?.n).toBe(0);
    expect(await round(w)).toMatchObject({state:'completed-with-issues',passed:2,failed:2,scans:1});
  });

  it('dead local reservation is reconciled instead of silently rerunning; failed preparation is contained',async()=>{
    let w=await change(await make(selected.slice(0,2)),'authorize');
    const reqId=randomUUID(),requestHash=hash(JSON.stringify([w.id,'advance',reqId,w.revision,[],null,null]));
    // Fault fixture on a new synthetic test database only: an orphaned,
    // valid persisted reservation whose process cannot still be alive.
    expect(()=>process.kill(2147483646,0)).toThrow();
    rt.db.db.prepare("INSERT INTO engineering_a08_workflow_claims(workflow_id,project_id,request_id,request_hash,expected_revision,action,group_no,pid,recorded_at) VALUES(?,?,?,?,?,'prepare',1,2147483646,?)")
      .run(w.id,w.projectId,reqId,requestHash,w.revision,new Date().toISOString());
    await restart();
    w=await get(w);
    expect(w).toMatchObject({state:'interrupted',passed:0,next:null});
    const replay=ctl(w,{requestId:reqId});
    await call(w,'advance',replay,409);
    await call(w,'revoke',ctl(w),409);
    w=await change(w,'recover');
    expect(w).toMatchObject({state:'paused',passed:0,failed:2,scans:0,next:null});
    expect(claimCount(w)).toBe(0);
    expect((await call(w,'advance',replay)).replayed).toBe(true);
    expect(rt.db.db.prepare('SELECT count(*) AS n FROM assets WHERE project_id=?').get(w.projectId)?.n).toBe(0);
    expect((await proof(w)).timeline.slice(-2).map(e=>e.kind)).toEqual(['interrupted','recovered']);
    expect(await round(await change(w,'continue'))).toMatchObject({state:'completed-with-issues',passed:2,failed:2,scans:1});
  });

  const diamond=[{from:4,to:2},{from:4,to:3},{from:3,to:1},{from:2,to:1}];
  const graphBody=(links=diamond,selection=selected.slice(0,4))=>({requestId:randomUUID(),confirm:true,mode:'batch',selection,links});
  const graphCreate=async(body=graphBody()):Promise<A08Workflow>=>(await req(url+'/linked',body,201)).workflow;
  const move=async(w:A08Workflow):Promise<A08Workflow>=>change(w,w.next!.action==='approve'?'approve':'advance',{checkpoint:w.next!.checkpoint});
  const executeGroup=async(w:A08Workflow,g:number)=>{
    for(const action of ['prepare','approve','verify']){
      expect(w.next).toMatchObject({group:g,action});w=await move(w);
    }
    return w;
  };
  it('linked: validates scope, exact request, forbidden fields, cycles and old fixed-template isolation before any write',async()=>{
    const counts=()=>['projects','tasks','engineering_a08_workflows','engineering_a08_workflow_events','assets']
      .map(t=>rt.db.db.prepare('SELECT count(*) AS n FROM '+t).get()!.n);
    const empty=counts();
    const input=graphBody();
    for(const links of [[],null,[{from:1,to:1}],[...diamond,diamond[0]],[{from:1,to:6}],[{from:'4',to:2}],
      [{from:2,to:3,command:'external'}],[...diamond,{from:1,to:4}],Array(16).fill({from:4,to:1})])
      await req(url+'/linked',{...input,links},400);
    await req(url+'/linked',{...input,projectId:randomUUID()},400);
    await req(url,input,400);
    expect(counts()).toEqual(empty);
    const w=await graphCreate(input);
    expect(w.graph).toMatchObject({policy:'a08-prerequisites-v1',layers:[[4],[2,3],[1]],order:[4,2,3,1]});
    expect(w.next).toBeNull();expect(w.authority).toBe('revoked');
    const before=counts();
    expect((await req(url+'/linked',{...input,links:[...diamond].reverse()})).workflow).toEqual(w);
    await req(url+'/linked',{...input,links:[diamond[0]]},409);
    await req(url,{mode:input.mode,requestId:input.requestId,selection:input.selection,confirm:true},409);
    await call(w,'authorize',ctl(w,{links:[diamond[0]]}),400);
    expect(()=>rt.db.db.prepare("UPDATE engineering_a08_workflow_events SET payload_json='{}' WHERE workflow_id=?").run(w.id)).toThrow('immutable');
    expect(counts()).toEqual(before);
    const plain=await make(selected.slice(0,2));
    expect(plain.graph).toBeUndefined();
    expect((await proof(plain)).format).toBe('datapilot.a08-fixed-workflow.evidence.v1');
    expect((await change(plain,'authorize')).next?.group).toBe(1);
    expect((await req(url+'?projectId='+plain.projectId)).items).toEqual([await get(plain)]);
  });

  it('linked: diamond releases both gates, retains restart, replay and exact scanned receipts, collapses only at all parents',async()=>{
    let w=await change(await graphCreate(),'authorize');
    await call(w,'advance',ctl(w),409);
    await call(w,'advance',ctl(w,{checkpoint:'f'.repeat(64)}),409);
    expect(claimCount(w)).toBe(0);
    w=await executeGroup(w,4);
    expect(w.groups.map(g=>g.heldBy??[])).toEqual([[2,3],[],[],[]]);
    w=await change(w,'pause');
    const paused=await proof(w);
    await restart();expect(await proof(w)).toEqual(paused);
    w=await change(w,'revoke');
    await call(w,'advance',ctl(w,{checkpoint:'a'.repeat(64)}),409);
    w=await executeGroup(await change(w,'authorize'),2);
    expect(w.groups[0]?.heldBy).toEqual([3]);
    w=await executeGroup(w,3);
    w=await move(await move(w));
    const cmd=ctl(w,{checkpoint:w.next!.checkpoint});
    const done=(await call(w,'advance',cmd)).workflow;
    expect((await call(w,'advance',cmd)).workflow).toEqual(done);
    expect(done).toMatchObject({state:'completed',scans:4,passed:8,pending:0});
    const saved=await proof(done);
    expect(saved.format).toBe('datapilot.a08-linked-workflow.evidence.v1');
    expect(saved.totals).toMatchObject({currentCount:4000,currentAmountFen:'200210000',independentPass:true});
    expect(saved.timeline.filter(e=>e.kind==='verified').map(e=>e.group)).toEqual([4,2,3,1]);
    expect(saved.timeline[0]?.kind).toBe('linked');
    expect(saved.workflow.scopeHash).toBe(paused.workflow.scopeHash);
  });

  it('linked: failed G02 cannot release the join or steal G03; no downstream preparation, task receipt or automatic retry',async()=>{
    let w=await executeGroup(await change(await graphCreate(),'authorize'),4);
    w=await move(await move(w));
    rt.db.db.exec("CREATE TEMP TRIGGER fail_g2 BEFORE UPDATE ON main.tasks WHEN NEW.state='verified' AND NEW.idempotency_key LIKE '%G02-AMOUNT:1' BEGIN SELECT RAISE(ABORT,'synthetic refusal'); END;");
    try{w=await move(w);}finally{rt.db.db.exec('DROP TRIGGER temp.fail_g2');}
    expect(w).toMatchObject({state:'ready',next:{group:3},passed:2,failed:2});
    w=await executeGroup(w,3);
    expect(w).toMatchObject({state:'completed-with-issues',next:null,passed:4,failed:2,pending:2});
    expect(w.groups[0]?.heldBy).toEqual([2]);
    expect(current(w,1).prepared).toBeNull();
    expect((await proof(w)).totals.independentPass).toBe(false);
    await call(w,'advance',ctl(w),409);
    await restart();expect(await get(w)).toEqual(w);
  });

  it('linked: coarse drift cannot redirect stale advance; transitive hold excludes sealed receipts and releases only after repair',async()=>{
    let w=await executeGroup(await change(await graphCreate(),'authorize'),4);
    w=await executeGroup(w,2);
    const frozen2=current(w,2);
    // Binding changes do not increment workflow revision. An old step token may never switch groups.
    const g3Command=ctl(w,{checkpoint:w.next!.checkpoint});
    await sign(w,4,'万元');
    await call(w,'advance',g3Command,409);
    w=await get(w);
    expect(w.state).toBe('completed-with-issues');
    expect(w.groups[1]?.heldBy).toEqual([4]);
    expect(w.groups[0]?.heldBy).toEqual([2,3]);
    expect((await proof(w)).totals.currentCount).toBe(0);
    await sign(w,4,'元');
    const token=(await preview(w,'4')).token;
    w=await change(w,'rebind',{groups:[4],token});
    w=await move(await move(w));
    expect(current(w,2)).toEqual(frozen2);
    expect(w.scans).toBe(3);
    w=await executeGroup(await executeGroup(w,3),1);
    await sign(w,2,'万元');
    w=await get(w);
    expect(w.groups[0]?.heldBy).toEqual([2]);
    expect(w.passed).toBe(4);
    expect((await proof(w)).totals).toMatchObject({currentCount:2000,currentAmountFen:'100107000',independentPass:false});
    await sign(w,2,'元');
    w=await change(w,'rebind',{groups:[2],token:(await preview(w,'2')).token});
    w=await move(await move(w));
    expect(w).toMatchObject({state:'completed',passed:8,scans:6});
    expect(current(w,1).number).toBe(1);
  });
  it('linked: pending confirmation cannot cross a rebound gate; unrelated branches continue but need their own checkpoint',async()=>{
    let w=await change(await graphCreate(graphBody([{from:1,to:2},{from:1,to:3},{from:2,to:4}])),'authorize');
    w=await executeGroup(w,1);
    w=await move(await move(w));
    const stale=ctl(w,{checkpoint:w.next!.checkpoint});
    await sign(w,2,'元');
    await call(w,'advance',stale,409);
    expect((await get(w)).next).toMatchObject({group:3,action:'prepare'});
    expect(current(await get(w),3).prepared).toBeNull();
    w=await change(w,'rebind',{groups:[2],token:(await preview(w,'2')).token});
    w=await move(w);
    expect(w.next?.action).toBe('verify');
    await sign(w,1,'元');
    w=await change(w,'rebind',{groups:[1],token:(await preview(w,'1')).token});
    w=await move(await move(w));
    expect(w.next).toMatchObject({group:2,action:'approve'});
    expect(current(w,2).approved).toBe(false);
  });
});
