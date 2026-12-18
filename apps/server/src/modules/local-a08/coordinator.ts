import {randomUUID} from 'node:crypto';
import {
  A08_TEMPLATE,type A08Authority,type A08Diagnostic,type A08Fault,type A08Mode,
  type A08Mutation,type A08Next,type A08State
} from '@datapilot/contracts';
import {LOCAL_ACTOR_ID,LOCAL_WORKSPACE_ID} from '../../constants.js';
import {withTransaction} from '../../db/transaction.js';
import {AppError} from '../../errors.js';
import {identifier,invalid,object,sha} from '../etl/engine.js';
import type {EtlDeps} from '../etl/service.js';
import type {ProjectService} from '../projects/service.js';
import {A08PipelineError,prepareGroup,verifyGroup,type A08Fault as PipelineFault,type A08GroupVerification,type A08Prepared} from './pipeline.js';
import {assertProjectActive,bad,code,codes,digest,metricKinds,nextIn,prepared,runView,scopeRow,taskType,type RunRow} from './receipt-view.js';

import {sealNativeA08Receipts} from './native-receipts.js';

export type Action='advance'|'cancel'|'resume'|'revoke';
type Command=Action|'create';
type Cmd={id:string;hash:string;before:number;revision:number;command:Command;at:string};
type Ticket={row:RunRow;step:A08Next;cmd:Cmd};
type Fault={diagnostic:A08Diagnostic;reason:string};
const map:Record<A08Fault['kind'],PipelineFault>={
  'missing-shard':'missing-part','duplicate-dimension':'duplicate-dim','signature-change':'unit-drift','same-total-wrong-group':'wrong-group'
};
const stamp=()=>new Date().toISOString();
const conflict=(message:string):never=>{throw new AppError(409,'REVISION_CONFLICT',message);};
const asMode=(x:unknown):A08Mode=>x==='batch'||x==='individual'?x:invalid('请选择批量或逐指标模式。');
function groupNo(x:unknown):number{
  if(typeof x!=='number'||!Number.isSafeInteger(x)||x<1||x>6)invalid('请选择固定的第 1 至 6 组。');
  return x;
}
function faultOf(raw:unknown):A08Fault|null{
  if(raw===undefined)return null;
  const v=object(raw,['kind','group']),kind=codes.find(k=>k===v.kind),group=groupNo(v.group);
  if(!kind||kind==='missing-shard'&&group!==6)invalid('请选择支持的合成负例；缺片仅适用于第 6 组。');
  return {kind,group};
}
function result(d:EtlDeps,id:string,replayed=false):A08Mutation{
  return {run:runView(d,scopeRow(d,id)),replayed};
}
function event(d:EtlDeps,row:RunRow,command:Command,cmd:Cmd,more:Record<string,unknown>,outcome:'success'|'failure'='success'){
  const action='engineering.a08.'+command;
  const safe={runId:row.id,scopeHash:row.scopeHash,requestId:cmd.id,revision:cmd.revision,...more};
  const known=d.events.append({projectId:row.projectId,taskId:null,type:action,safePayload:safe});
  const audit=d.audit.append({projectId:row.projectId,actorId:LOCAL_ACTOR_ID,subject:'a08:'+row.id,action,outcome,safeMetadata:safe});
  return {cursor:known.cursor,id:audit.id};
}
function logDone(d:EtlDeps,row:RunRow,cmd:Cmd,more:Record<string,unknown>,status:'completed'|'interrupted'='completed',
  reserved=false,outcome:'success'|'failure'='success'){
  const settled=event(d,row,cmd.command,cmd,more,outcome);
  if(reserved){
    if(d.db.prepare(`UPDATE engineering_a08_commands SET status=?,event_cursor=?,audit_id=?
      WHERE run_id=? AND request_id=? AND status='reserved'`).run(status,settled.cursor,settled.id,row.id,cmd.id).changes!==1)return bad();
  }else{
    d.db.prepare(`INSERT INTO engineering_a08_commands(request_id,run_id,request_hash,command,expected_revision,revision,status,at,event_cursor,audit_id)
      VALUES(?,?,?,?,?,?,?,?,?,?)`).run(cmd.id,row.id,cmd.hash,cmd.command,cmd.before,cmd.revision,status,cmd.at,settled.cursor,settled.id);
  }
}
function old(d:EtlDeps,id:string,hash:string,runId?:string):A08Mutation|null{
  const row=d.db.prepare('SELECT request_hash AS hash,run_id AS runId,status FROM engineering_a08_commands WHERE request_id=?').get(id);
  if(!row)return null;
  if(row.hash!==hash||runId!==undefined&&row.runId!==runId)
    throw new AppError(409,'IDEMPOTENCY_KEY_REUSED','同一请求编号不能用于另一项 A08 操作。');
  if(row.status==='reserved')return conflict('原操作未落定；读取运行状态，不自动继续。');
  return result(d,identifier(row.runId),true);
}
const createKey=(id:string,mode:A08Mode,f:A08Fault|null,fixture:string)=>digest([A08_TEMPLATE,id,mode,f,fixture]);
export function createRun(d:EtlDeps,projects:ProjectService,manifest:string,raw:unknown):A08Mutation{
  const v=object(raw,['confirm','mode','fault','requestId']);
  if(v.confirm!==true)invalid('需明确确认后新建独立合成项目，不使用任何已有项目。');
  const id=identifier(v.requestId),mode=asMode(v.mode),fault=faultOf(v.fault),hash=createKey(id,mode,fault,manifest);
  return withTransaction(d.db,()=>{
    const prior=old(d,id,hash);
    if(prior)return prior;
    const at=stamp(),runId=randomUUID(),label=mode==='batch'?'批量':'逐指标';
    const created=projects.create({name:'A08 合成工程 · '+label+' · '+runId.slice(0,8),
      description:'固定 A08 合成验收。此项目专用于学校示例，不引用既有业务库。',
      idempotencyKey:'engineering-a08:'+runId,workspaceId:LOCAL_WORKSPACE_ID,actorId:LOCAL_ACTOR_ID});
    if(created.replayed||created.project.restoredFromBackupId!==null)return bad();
    const p=created.project.id,scope=digest([A08_TEMPLATE,runId,p,id,mode,fault,hash]);
    d.db.prepare(`INSERT INTO engineering_a08_runs(id,project_id,request_id,create_hash,scope_hash,mode,fault_kind,fault_group,
       revision,state,authority,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,1,'active','granted',?,?)`)
      .run(runId,p,id,hash,scope,mode,fault?.kind??null,fault?.group??null,at,at);
    const group=d.db.prepare("INSERT INTO engineering_a08_groups(run_id,group_no,status) VALUES(?,?,'pending')");
    const task=d.db.prepare("INSERT INTO tasks(id,project_id,type,state,idempotency_key,created_at,updated_at) VALUES(?,?,?,'draft',?,?,?)");
    const item=d.db.prepare("INSERT INTO engineering_a08_tasks(run_id,project_id,group_no,metric,task_id,code,status) VALUES(?,?,?,?,?,?,'pending')");
    for(let k=1;k<=6;k++){
      group.run(runId,k);
      for(const m of metricKinds){
        const uuid=randomUUID(),label=code(k,m);
        task.run(uuid,p,taskType,'engineering-a08:'+runId+':'+label,at,at);
        item.run(runId,p,k,m,uuid,label);
      }
    }
    const row=scopeRow(d,runId);
    logDone(d,row,{id,hash,before:0,revision:1,command:'create',at},{mode,fault,synthetic:true});
    return result(d,runId);
  });
}
function request(raw:unknown,id:string,action:Action){
  const b=object(raw,action==='resume'?['requestId','expectedRevision','confirm']:['requestId','expectedRevision']);
  const rev=b.expectedRevision;
  if(typeof rev!=='number'||!Number.isSafeInteger(rev)||rev<1||rev>=1000||b.confirm!==undefined&&b.confirm!==true)
    invalid('请传入本运行的最新修订号。');
  const req=identifier(b.requestId),confirm=b.confirm===true;
  return {req,rev,confirm,hash:digest([id,action,rev,req,confirm])};
}
function expected(row:RunRow,manifest:string){
  const fault=row.faultKind?{kind:row.faultKind,group:row.faultGroup!}:null;
  if(row.createHash!==createKey(row.requestId,row.mode,fault,manifest))return conflict('合成清单与开始时不同，不继续此运行。');
}
function updateRun(d:EtlDeps,row:RunRow,revision:number,state:A08State,authority:A08Authority,at:string){
  if(d.db.prepare(`UPDATE engineering_a08_runs SET revision=?,state=?,authority=?,in_flight_id=NULL,in_flight_pid=NULL,updated_at=?
    WHERE id=? AND revision=?`).run(revision,state,authority,at,row.id,row.revision).changes!==1)return bad();
}
function fail(d:EtlDeps,row:RunRow,step:A08Next,out:Fault,at:string) {
  if(d.db.prepare(`UPDATE engineering_a08_groups SET status='failed',diagnostic_json=?,reason=?
    WHERE run_id=? AND group_no=? AND status<>'failed'`).run(JSON.stringify(out.diagnostic),out.reason,row.id,step.group).changes!==1)return bad();
  const tasks=d.db.prepare("SELECT task_id AS taskId FROM engineering_a08_tasks WHERE run_id=? AND group_no=? AND status='pending'")
    .all(row.id,step.group);
  for(const t of tasks){
    const taskId=identifier(t.taskId);
    if(d.db.prepare("UPDATE tasks SET state='failed',expected_version=expected_version+1,updated_at=? WHERE id=? AND project_id=? AND type=? AND state='draft'")
      .run(at,taskId,row.projectId,taskType).changes!==1)return bad();
    if(d.db.prepare("UPDATE engineering_a08_tasks SET status='failed',reason=?,finished_at=? WHERE run_id=? AND task_id=? AND status='pending'")
      .run(out.reason,at,row.id,taskId).changes!==1)return bad();
    d.events.append({projectId:row.projectId,taskId,type:'engineering.a08.metric.failed',
      safePayload:{runId:row.id,group:step.group,check:out.diagnostic.nativeCheck,nativeCode:out.diagnostic.nativeCode}});
  }
}
function accept(d:EtlDeps,row:RunRow,step:A08Next,pin:A08Prepared,checked:A08GroupVerification,at:string,scanId:string){
  for(const {metric,label,json,hash} of sealNativeA08Receipts(step,pin,checked,scanId)){
    const native=d.db.prepare(`SELECT task_id AS id FROM engineering_a08_tasks WHERE run_id=? AND project_id=?
      AND group_no=? AND metric=? AND status='pending'`).get(row.id,row.projectId,step.group,metric);
    if(!native)return bad();
    const taskId=identifier(native.id);
    if(d.db.prepare("UPDATE tasks SET state='verified',expected_version=expected_version+1,updated_at=? WHERE id=? AND project_id=? AND type=? AND state='draft'")
      .run(at,taskId,row.projectId,taskType).changes!==1)return bad();
    if(d.db.prepare(`UPDATE engineering_a08_tasks SET status='passed',receipt_json=?,receipt_hash=?,finished_at=?
      WHERE run_id=? AND task_id=? AND status='pending'`).run(json,hash,at,row.id,taskId).changes!==1)return bad();
    d.events.append({projectId:row.projectId,taskId,type:'engineering.a08.metric.verified',
      safePayload:{runId:row.id,group:step.group,metric,code:label,scanId,receiptHash:hash}});
  }
}
function settleState(d:EtlDeps,row:RunRow):A08State{
  const tally=d.db.prepare(`SELECT sum(status='pending') AS pending,sum(status='failed') AS failed
    FROM engineering_a08_tasks WHERE run_id=?`).get(row.id);
  return Number(tally?.pending)>0?'active':Number(tally?.failed)>0?'completed-with-issues':'completed';
}
function safeError(e:unknown,row:RunRow,step:A08Next):Fault{
  if(e instanceof A08PipelineError)return {reason:e.message,diagnostic:e.diagnostic};
  return {reason:'本组合成输入或核验不可用。未认定成功，可以继续其余组。',
    diagnostic:{group:step.group,fault:row.faultGroup===step.group?row.faultKind:null,
      stage:step.action==='prepare'?'ingest':'verification',nativeCheck:'a08.coordinator.safe-stop',
      nativeCode:e instanceof AppError?e.code:'INTERNAL'}};
}
function running(pid:number|null){
  if(pid===null)return false;
  try{process.kill(pid,0);return true;}
  catch(e){return (e as NodeJS.ErrnoException).code!=='ESRCH';}
}
function recover(d:EtlDeps,row:RunRow,confirm:boolean){
  if(!row.inFlight)return row;
  if(!confirm||running(row.inFlightPid))return conflict('已有一步尚在运行或未落定。仅可在旧进程已退出后明确确认恢复。');
  const next=nextIn(runView(d,row));if(!next)return bad();
  const cmd=d.db.prepare(`SELECT request_id AS id,request_hash AS hash,expected_revision AS before,revision,
    command,at FROM engineering_a08_commands WHERE run_id=? AND request_id=? AND status='reserved'`)
    .get(row.id,row.inFlight) as unknown as Cmd|undefined;
  if(!cmd||cmd.command!=='advance'||cmd.before!==row.revision||cmd.revision!==row.revision+1)return bad();
  if(next.action==='prepare')fail(d,row,next,{reason:'旧进程在建立合成组时中断，未认证局部输入；其余组可继续。',
    diagnostic:{group:next.group,fault:null,stage:'ingest',nativeCheck:'a08.interrupted.prepare',nativeCode:'INTERRUPTED'}},stamp());
  const state=settleState(d,row);
  logDone(d,row,cmd,{group:next.group,phase:next.action,recovery:'interrupted'},'interrupted',true,'failure');
  updateRun(d,row,cmd.revision,state,'granted',stamp());
  return scopeRow(d,row.id);
}

export function changeRun(d:EtlDeps,fixtureRoot:string,manifest:string,id:string,action:Action,raw:unknown):A08Mutation{
  const parsed=request(raw,identifier(id),action);
  const work=withTransaction(d.db,():A08Mutation|Ticket=>{
    const replay=old(d,parsed.req,parsed.hash,id);if(replay)return replay;
    let row=scopeRow(d,id);
    assertProjectActive(d,row);
    if(row.revision!==parsed.rev)return conflict('运行已变更，请刷新后按新修订号操作。');
    const recovering=Boolean(row.inFlight)&&action==='resume';
    if(row.inFlight){
      if(!recovering)return conflict('尚有一步未落定，没有启动第二步。');
      row=recover(d,row,parsed.confirm);
    }
    const at=stamp(),revision=row.revision+1,cmd={command:action,id:parsed.req,before:parsed.rev,revision,hash:parsed.hash,at};
    if(revision>1000)return conflict('控制记录到达上限，没有覆盖旧回执。');
    if(action==='advance'){
      expected(row,manifest);
      if(row.state!=='active'||row.authority!=='granted')return conflict('运行已取消、撤权或完成，不能继续推进。');
      const step=nextIn(runView(d,row));if(!step)return bad();
      d.db.prepare(`INSERT INTO engineering_a08_commands(request_id,run_id,request_hash,command,expected_revision,revision,status,at)
        VALUES(?,?,?,?,?,?,'reserved',?)`).run(cmd.id,id,cmd.hash,cmd.command,cmd.before,cmd.revision,cmd.at);
      if(d.db.prepare('UPDATE engineering_a08_runs SET in_flight_id=?,in_flight_pid=? WHERE id=? AND revision=? AND in_flight_id IS NULL')
        .run(cmd.id,process.pid,id,row.revision).changes!==1)return bad();
      return {row,step,cmd};
    }
    if(!recovering&&(row.state==='completed'||row.state==='completed-with-issues'))return conflict('此运行已完成，只能查阅，不新增任务。');
    let state:A08State;
    let authority=row.authority;
    if(action==='cancel'){
      if(row.state!=='active')return conflict('只有正在推进的运行可以取消。');
      state='cancelled';
    }else if(action==='revoke'){
      if(row.authority!=='granted')return conflict('该运行的许可已经撤回。');
      state='cancelled';authority='revoked';
    }else{
      if(!recovering&&row.state!=='cancelled')return conflict('只有取消的运行需要手动恢复。');
      if(row.authority==='revoked'&&!parsed.confirm)return conflict('执行许可已撤回，须重新明确确认。');
      expected(row,manifest);
      authority='granted';state=recovering?settleState(d,row):'active';
    }
    logDone(d,row,cmd,{state,authority,recovered:recovering});
    updateRun(d,row,revision,state,authority,at);
    return result(d,id);
  });
  if('run' in work)return work;
  const {row,step,cmd}=work;
  let prep:A08Prepared|undefined,verification:A08GroupVerification|undefined,fault:Fault|undefined;
  try{
    const injected=row.faultGroup===step.group&&row.faultKind?map[row.faultKind]:null;
    if(step.action==='prepare'){
      prep=prepareGroup(d,row.projectId,{group:step.group,fault:injected},fixtureRoot);
      if(prep.fixtureDigest!==manifest||prep.group!==step.group||prep.projectId!==row.projectId)return bad();
    }else{
      prep=prepared(d,row,step.group);
      if(prep.fixtureDigest!==manifest||prep.fault!==injected)return bad();
      verification=verifyGroup(d,row.projectId,prep,step.metrics);
    }
  }catch(e){fault=safeError(e,row,step);}
  return withTransaction(d.db,()=>{
    const current=scopeRow(d,id);
    if(current.revision!==row.revision||current.inFlight!==cmd.id||current.inFlightPid!==process.pid)return bad();
    const at=stamp();
    if(!fault)try{
      // Batch verification may emit two separately identified receipts. If
      // sealing the second fails, roll back the first and its event too.
      withTransaction(d.db,()=>{
        if(step.action==='prepare'&&prep){
          const json=JSON.stringify(prep);
          if(d.db.prepare("UPDATE engineering_a08_groups SET status='prepared',prepared_json=?,prepared_hash=? WHERE run_id=? AND group_no=? AND status='pending'")
            .run(json,sha(json),id,step.group).changes!==1)return bad();
        }else if(prep&&verification)accept(d,row,step,prep,verification,at,cmd.id);
        else return bad();
      });
    }catch(e){fault=safeError(e,row,step);}
    if(fault)fail(d,row,step,fault,at);
    const state=settleState(d,row);
    logDone(d,row,cmd,{group:step.group,phase:step.action,state,metrics:step.metrics,
      ...(fault?{nativeCode:fault.diagnostic.nativeCode,check:fault.diagnostic.nativeCheck}:{})},'completed',true,fault?'failure':'success');
    updateRun(d,row,cmd.revision,state,'granted',at);
    return result(d,id);
  });
}
