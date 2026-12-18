import {randomUUID} from 'node:crypto';
import type {A08Metric,A08WorkflowAction,A08WorkflowMutation,A08WorkflowNext} from '@datapilot/contracts';
import {LOCAL_ACTOR_ID,LOCAL_WORKSPACE_ID} from '../../constants.js';
import {withReadTransaction,withTransaction} from '../../db/transaction.js';
import {AppError} from '../../errors.js';
import {identifier,invalid,object} from '../etl/engine.js';
import type {EtlDeps} from '../etl/service.js';
import type {ProjectService} from '../projects/service.js';
import {checkLinks,graphRequestHash} from './workflow-graph.js';
import {sealNativeA08Receipts} from './native-receipts.js';
import {A08_FIXTURE_SHA,A08PipelineError,inspectGroupDependencies,prepareGroup,verifyGuardedGroup} from './pipeline.js';
import {bad,code,digest,isDigest} from './receipt-view.js';
import {
  WORKFLOW_STORE_LIMITS,appendWorkflowEvent,claimWorkflow,findWorkflowRequest,insertWorkflow,
  listStoredWorkflows,loadStoredWorkflow,workflowClaimAlive,workflowSelection,type WorkflowClaim,type WorkflowScope
} from './workflow-store.js';
import {
  latest,previewRebind,projectWorkflow,workflowEvidence,workflowTaskType,
  type CurrentState,type InitialMetric,type SealedPrepared,type StoredWorkflow
} from './workflow-state.js';

const stamp=()=>new Date().toISOString();
const clash=(message:string):never=>{throw new AppError(409,'REVISION_CONFLICT',message);};
const held=()=>clash('有一项准备或核验尚未结算。通过当前状态确认，不开启第二次，也不在扫描中途撤销。');
const deny=(message:string):never=>{throw new AppError(409,'CONFLICT',message);};
const selector=(raw:unknown):number=>{
  if(typeof raw!=='number'||!Number.isSafeInteger(raw)||raw<1||raw>6)invalid('组号应为 1 至 6。');
  return raw;
};
function wantedGroups(raw:unknown){
  if(!Array.isArray(raw)||!raw.length||raw.length>6)invalid('请选择一个或多个固定组。');
  const group=raw.map(selector).sort((a,b)=>a-b);
  if(new Set(group).size!==group.length)invalid('同一组不能重复。');
  return group;
}
function checkSelected(stored:StoredWorkflow,wanted:number[]){
  if(wanted.some(g=>!stored.scope.selection.some(s=>s.group===g)))invalid('只允许操作该工作流范围中的组。');
}
function grantable(d:EtlDeps,s:WorkflowScope){
  const p=d.projects.findById(s.projectId);
  if(!p||p.id!==s.projectId||p.restoredFromBackupId!==null)return bad();
  if(p.status!=='active')throw new AppError(409,'PROJECT_ARCHIVED','归档合成项目仅能查看已有证据。');
}
function cursor(d:EtlDeps,s:WorkflowScope,cmd:Input,kind:string,node:string|null,group:number|null,extra:Record<string,unknown>){
  const type='engineering.a08.workflow.'+kind;
  const safe={workflowId:s.id,scopeHash:s.scopeHash,requestId:cmd.requestId,revision:cmd.expectedRevision+1,node,group,...extra};
  const e=d.events.append({projectId:s.projectId,taskId:null,type,safePayload:safe});
  const a=d.audit.append({projectId:s.projectId,actorId:LOCAL_ACTOR_ID,subject:'a08-workflow:'+s.id,action:type,
    outcome:['prepare-failed','verify-failed','phase-blocked','interrupted'].includes(kind)?'failure':'success',safeMetadata:safe});
  return {eventCursor:e.cursor,auditId:a.id};
}
type Input={requestId:string;requestHash:string;expectedRevision:number};
function record(d:EtlDeps,s:WorkflowScope,cmd:Input,kind:string,body:Record<string,unknown>,
    opts:{node?:string;group?:number;claim?:'settle'|'recover';safe?:Record<string,unknown>}={}){
  const {node=null,group=null,claim,safe={}}=opts;
  return appendWorkflowEvent(d,s.id,{...cmd,kind,node,group,payload:body,claim,
    ...cursor(d,s,cmd,kind,node,group,safe)});
}
function addTasks(d:EtlDeps,s:WorkflowScope,group:number,attempt:number,kinds:A08Metric[]):InitialMetric[]{
  const out=kinds.map(kind=>({kind,taskId:randomUUID()})),at=stamp();
  const task=d.db.prepare("INSERT INTO tasks(id,project_id,type,state,idempotency_key,created_at,updated_at) VALUES(?,?,?,'draft',?,?,?)");
  out.forEach(m=>task.run(m.taskId,s.projectId,workflowTaskType,
    'engineering-a08-workflow:'+s.id+':'+code(group,m.kind)+':'+attempt,at,at));
  return out;
}
function settleMetric(d:EtlDeps,s:WorkflowScope,taskId:string,state:'verified'|'failed',group:number,kind:A08Metric,more:Record<string,unknown>={}){
  if(d.db.prepare("UPDATE tasks SET state=?,expected_version=expected_version+1,updated_at=? WHERE id=? AND project_id=? AND type=? AND state='draft'")
      .run(state,stamp(),taskId,s.projectId,workflowTaskType).changes!==1)return bad();
  d.events.append({projectId:s.projectId,taskId,type:'engineering.a08.workflow.metric.'+state,
    safePayload:{workflowId:s.id,group,metric:kind,code:code(group,kind),...more}});
}
const snapshot=(d:EtlDeps,s:StoredWorkflow)=>projectWorkflow(d,s);
function read(d:EtlDeps,id:string,projectId?:string){
  const stored=loadStoredWorkflow(d,id,projectId);
  return {stored,current:snapshot(d,stored)};
}
const result=(d:EtlDeps,id:string,replayed=false):A08WorkflowMutation=>({workflow:read(d,id).current.workflow,replayed});
function replay(d:EtlDeps,cmd:Input,id?:string):A08WorkflowMutation|null {
  const seen=findWorkflowRequest(d,cmd.requestId);
  if(!seen)return null;
  if(seen.requestHash!==cmd.requestHash||id!==undefined&&seen.workflowId!==id)
    throw new AppError(409,'IDEMPOTENCY_KEY_REUSED','该请求编号已绑定另一项本地工作流操作。');
  if(seen.type==='claim')return held();
  return result(d,seen.workflowId,true);
}
export function createFixedWorkflow(d:EtlDeps,projects:ProjectService,fixtureHash:string,raw:unknown,linked=false){
  const v=object(raw,['requestId','mode','selection','confirm',...(linked?['links']:[])]);
  if(v.confirm!==true)invalid('需明确确认新建独立合成工作流，不读取已有业务项目。');
  if(v.mode!=='batch'&&v.mode!=='individual')invalid('请选择批量或逐指标。');
  if(fixtureHash!==A08_FIXTURE_SHA)return deny('没有通过校验的固定 A08 合成清单。');
  const mode=v.mode,selection=workflowSelection(v.selection),requestId=identifier(v.requestId);
  const graph=linked?checkLinks(selection,v.links):undefined;
  const requestHash=graph?graphRequestHash(requestId,mode,selection,fixtureHash,graph):digest(['a08.fixed-workflow.create',requestId,mode,selection,fixtureHash]);
  const cmd={requestId,requestHash,expectedRevision:0};
  return withTransaction(d.db,()=>{
    const old=replay(d,cmd);if(old)return old;
    const id=randomUUID(),created=projects.create({name:(graph?'A08 连线工作流 · ':'A08 固定工作流 · ')+id.slice(0,8),
      description:'本地固定合成工作流，不读取已有业务项目、不使用外部服务、不自动重跑。',
      idempotencyKey:'engineering-a08-workflow:'+id,workspaceId:LOCAL_WORKSPACE_ID,actorId:LOCAL_ACTOR_ID});
    if(created.replayed||created.project.restoredFromBackupId!==null)return bad();
    const scope=insertWorkflow(d,{id,projectId:created.project.id,mode,selection,fixtureHash,requestId,requestHash,createdAt:stamp()});
    const groups=selection.map(s=>({group:s.group,tasks:addTasks(d,scope,s.group,1,s.metrics)}));
    if(graph)record(d,scope,cmd,'linked',{groups,graph},{node:'scope',safe:{selection,mode,graph,synthetic:true}});
    else record(d,scope,cmd,'created',{groups},{node:'scope',safe:{selection,mode,synthetic:true}});
    return result(d,id);
  });
}

function command(id:string,action:A08WorkflowAction,raw:unknown){
  const extras=action==='approve'||action==='advance'?['checkpoint']:action==='rebind'?['groups','token']:[];
  const v=object(raw,['requestId','expectedRevision','confirm',...extras]);
  const rev=v.expectedRevision;
  if(v.confirm!==true||typeof rev!=='number'||!Number.isSafeInteger(rev)||rev<1||rev>WORKFLOW_STORE_LIMITS.events)
    invalid('需明确确认此操作并使用该工作流的最新修订号。');
  const groups=action==='rebind'?wantedGroups(v.groups):[];
  const token=v.token??null,checkpoint=v.checkpoint??null;
  if(action==='rebind'&&!isDigest(token)||(action==='approve'||action==='advance'&&'checkpoint' in v)&&!isDigest(checkpoint))
    invalid('需要本次预览或人工核对节点对应的完整确认指纹。');
  const requestId=identifier(v.requestId);
  return {requestId,expectedRevision:rev,requestHash:digest([id,action,requestId,rev,groups,token,checkpoint]),
    groups,token,checkpoint};
}
const atGroup=(current:CurrentState,k:number)=>current.groups.find(g=>g.group===k)??bad();
function requireManifest(scope:WorkflowScope,fixtureHash:string){
  if(scope.fixtureHash!==A08_FIXTURE_SHA||fixtureHash!==scope.fixtureHash)
    deny('当前合成清单与固定范围不同。不换样例、不自动补数据。');
}
function doRecover(d:EtlDeps,stored:StoredWorkflow,current:CurrentState,cmd:Input){
  const ticket=stored.claim;
  if(!ticket)return deny('没有需核对的中断预约；无需恢复。');
  if(workflowClaimAlive(ticket))return held();
  if(stored.revision>WORKFLOW_STORE_LIMITS.events-2)return deny('回执容量不足，不能替换历史或确认无效恢复。');
  const scope=stored.scope,a=latest(atGroup(current,ticket.group));
  if((ticket.action==='prepare')!==!a.prepared)return bad();
  const reason=ticket.action==='prepare'?
    '旧进程在导入准备时中断。可能留有合成暂存，不为该组补签或重复导入；其余组可继续。':
    '旧进程在核验时中断，未产生有效回执。需继续并重新确认此组后才可再核验。';
  if(ticket.action==='prepare')for(const m of a.metrics.filter(m=>m.status==='pending'))
    settleMetric(d,scope,m.taskId,'failed',ticket.group,m.kind,{interrupted:true});
  record(d,scope,ticket,'interrupted',{attempt:a.number,reason},{node:ticket.action,group:ticket.group,claim:'recover'});
  record(d,scope,{...cmd,expectedRevision:stored.revision+1},'recovered',{interruptedRequestId:ticket.requestId},
    {node:'manual-recovery',group:ticket.group,safe:{nextRequiresContinue:true}});
  return result(d,scope.id);
}
type Ticket={claim:WorkflowClaim;scope:WorkflowScope;step:A08WorkflowNext;attempt:number;pin:SealedPrepared|null;fingerprint:string|null};
function transition(d:EtlDeps,id:string,action:A08WorkflowAction,cmd:ReturnType<typeof command>,fixture:string):A08WorkflowMutation|Ticket{
  const old=replay(d,cmd,id);if(old)return old;
  const {stored,current}=read(d,id),scope=stored.scope,w=current.workflow;
  if(w.revision!==cmd.expectedRevision)return clash('工作流或确认范围已变，请刷新后按最新修订号操作。');
  grantable(d,scope);
  if(action==='recover')return doRecover(d,stored,current,cmd);
  if(stored.claim)return held();
  if(action==='authorize'){
    if(w.authority!=='revoked')return deny('此固定范围已有明确授权。');
    requireManifest(scope,fixture);
    record(d,scope,cmd,'authorized',{scopeHash:scope.scopeHash},{node:'manual-authorization'});
  }else{
    if(w.authority!=='granted')return deny('当前没有固定范围的执行许可。请本人重新确认授权。');
    if(action==='revoke'){
      record(d,scope,cmd,'revoked',{scopeHash:scope.scopeHash},{node:'manual-authorization'});
    }else if(action==='pause'){
      if(w.state!=='ready'||current.paused)return deny('没有可暂停的待处理节点。');
      record(d,scope,cmd,'paused',{}, {node:'manual-control'});
    }else if(action==='continue'){
      if(!current.paused)return deny('只有已经暂停或明确核对中断的工作流可继续。');
      requireManifest(scope,fixture);
      record(d,scope,cmd,'continued',{}, {node:'manual-control'});
    }else{
      if(current.paused)return deny('工作流已暂停；先明确继续，不会自动执行。');
      requireManifest(scope,fixture);
      if(action==='rebind'){
        checkSelected(stored,cmd.groups);
        const p=previewRebind(stored,current,cmd.groups);
        if(!p.token||cmd.token!==p.token)return clash('所选依赖已变化、不允许同源重绑或预览已陈旧；请重新预览。不覆盖旧回执。');
        const groups=p.groups.map(s=>{
          const g=atGroup(current,s.group),a=latest(g),o=current.observations.get(s.group)??bad();
          if(!o.candidate||!s.candidateFingerprint||!s.priorFingerprint)return bad();
          const fresh=inspectGroupDependencies(d,scope.projectId,o.candidate,{expectedFingerprint:s.candidateFingerprint});
          if(fresh.state!=='current'||fresh.fingerprint!==s.candidateFingerprint)return clash('实际依赖已变化，请重新预览。');
          for(const m of a.metrics.filter(m=>m.status==='pending'))
            settleMetric(d,scope,m.taskId,'failed',s.group,m.kind,{superseded:true});
          return {group:s.group,priorFingerprint:s.priorFingerprint,fingerprint:s.candidateFingerprint,
            prepared:o.candidate,tasks:addTasks(d,scope,s.group,a.number+1,g.metrics)};
        });
        record(d,scope,cmd,'rebound',{groups},{node:'manual-rebind',safe:{groups:cmd.groups}});
      }else{
        const step=w.next;
        if(!step)return deny('没有可推进的节点。未改变其他组或旧回执。');
        const a=latest(atGroup(current,step.group));
        if(action==='approve'){
          if(step.action!=='approve'||cmd.checkpoint!==step.checkpoint)return clash('人工确认节点或依赖已变化。请核对此组来源再确认。');
          record(d,scope,cmd,'approved',{attempt:a.number,checkpoint:step.checkpoint},{node:'manual-review',group:step.group});
        }else{
          if(action!=='advance'||step.action==='approve')return deny('该组需要本人检查并单独确认，不能直接执行。');
          if(step.checkpoint!==cmd.checkpoint)return clash('当前组或上游状态已变。请更新依赖后确认实际要执行的节点。');
          if(stored.revision>WORKFLOW_STORE_LIMITS.events-2)return deny('回执已接近上限；留出中断核对记录，不再预约执行。');
          return {claim:claimWorkflow(d,id,{...cmd,action:step.action,group:step.group}),
            scope,step,attempt:a.number,pin:a.prepared,fingerprint:a.fingerprint};
        }
      }
    }
  }
  return result(d,id);
}
function safeFailure(e:unknown,phase:'prepare'|'verify'){
  if(e instanceof A08PipelineError&&e.message&&e.message.length<=512)return e.message;
  return phase==='prepare'?'本组导入准备未通过。未认定部分来源，也不会自动重复导入。':
    '本组核验未通过或回执无法完整落定。没有认定成功，其他组可继续。';
}
type Execution={prepared:SealedPrepared}|{receipts:ReturnType<typeof sealNativeA08Receipts>}|{failure:string};
function execute(d:EtlDeps,root:string,t:Ticket):Execution {
  const phase=t.claim.action;
  try{
    if(phase==='prepare'){
      const prep=prepareGroup(d,t.scope.projectId,{group:t.step.group,fault:null},root);
      if(prep.fault!==null||prep.group!==t.step.group||prep.projectId!==t.scope.projectId||
        prep.fixtureDigest!==t.scope.fixtureHash)return bad();
      return {prepared:prep as SealedPrepared};
    }
    if(!t.pin||!t.fingerprint)return bad();
    const checked=verifyGuardedGroup(d,t.scope.projectId,t.pin,t.step.metrics,t.fingerprint);
    return {receipts:sealNativeA08Receipts({action:'verify',group:t.step.group,metrics:t.step.metrics},t.pin,checked,t.claim.requestId)};
  }catch(e){return {failure:safeFailure(e,phase)};}
}
function finish(d:EtlDeps,t:Ticket,out:Execution){
  const {claim,scope,step}=t,group=step.group;
  const {stored,current}=read(d,scope.id);
  if(stored.claim?.requestId!==claim.requestId||stored.claim.pid!==process.pid||
    stored.revision!==claim.expectedRevision||current.workflow.authority!=='granted'||current.paused)return bad();
  const a=latest(atGroup(current,group));
  if(a.number!==t.attempt||a.fingerprint!==t.fingerprint)return bad();
  const opts={claim:'settle' as const,node:claim.action,group};
  const heldByGate=!!atGroup(current,group).heldBy?.length;
  if(claim.action==='prepare'&&heldByGate)out={failure:'上游在准备期间失效。本次未采纳，不会自动重复准备。'};
  if(claim.action==='verify'&&(heldByGate||current.observations.get(group)?.state!=='current')){
    record(d,scope,claim,'phase-blocked',{attempt:a.number,reason:'依赖在结算前已变化。没有采纳本次结果或替换旧证据。'},opts);
    return result(d,scope.id);
  }
  try{
    const observed=out;
    if(!('failure' in observed))return withTransaction(d.db,()=>{
      if('prepared' in observed){
        if(claim.action!=='prepare'||a.prepared)return bad();
        const dep=inspectGroupDependencies(d,scope.projectId,observed.prepared);
        if(dep.state!=='current'||!dep.fingerprint)return deny('准备后没有精确签认来源，不能产生就绪或成功。');
        record(d,scope,claim,'prepared',{attempt:a.number,prepared:observed.prepared,fingerprint:dep.fingerprint},opts);
      }else{
        if(claim.action!=='verify'||!a.prepared||!a.approved||observed.receipts.length!==step.metrics.length)return bad();
        observed.receipts.forEach(({metric,receipt,hash},i)=>{
          const m=a.metrics.find(x=>x.kind===metric&&x.status==='pending');
          if(!m||metric!==step.metrics[i])return bad();
          settleMetric(d,scope,m.taskId,'verified',group,metric,{receiptHash:hash,scanId:receipt.scanId});
        });
        const receipts=observed.receipts.map(({metric,receipt})=>({kind:metric,receipt}));
        record(d,scope,claim,'verified',{attempt:a.number,receipts},{...opts,safe:{metrics:step.metrics,
          receiptHashes:receipts.map(m=>m.receipt.receiptHash)}});
      }
      return result(d,scope.id);
    });
  }catch(e){out={failure:safeFailure(e,claim.action)};}
  if(!('failure' in out))return bad();
  const candidates=claim.action==='prepare'?a.metrics:a.metrics.filter(m=>step.metrics.includes(m.kind));
  if(candidates.some(m=>m.status!=='pending'))return bad();
  candidates.forEach(m=>settleMetric(d,scope,m.taskId,'failed',group,m.kind));
  record(d,scope,claim,claim.action==='prepare'?'prepare-failed':'verify-failed',
    {attempt:a.number,metrics:step.metrics,reason:out.failure},opts);
  return result(d,scope.id);
}
export const needsFixture=(action:A08WorkflowAction)=>!['pause','revoke','recover'].includes(action);
export function changeFixedWorkflow(d:EtlDeps,fixtureRoot:string,fixtureHash:string,id:string,action:A08WorkflowAction,raw:unknown){
  const who=identifier(id),p=command(who,action,raw);
  const work=withTransaction(d.db,()=>transition(d,who,action,p,fixtureHash));
  if('workflow' in work)return work;
  const out=execute(d,fixtureRoot,work);
  return withTransaction(d.db,()=>finish(d,work,out));
}
export function getFixedWorkflow(d:EtlDeps,id:string){
  return withReadTransaction(d.db,()=>read(d,id).current.workflow);
}
export function listFixedWorkflows(d:EtlDeps,projectId?:string){
  return withReadTransaction(d.db,()=>{
    const found=listStoredWorkflows(d,projectId);
    return {items:found.items.map(s=>read(d,s.id,s.projectId).current.workflow),limited:found.limited,synthetic:true as const};
  });
}
export function getFixedWorkflowEvidence(d:EtlDeps,id:string){
  return withReadTransaction(d.db,()=>{const {stored,current}=read(d,id);return workflowEvidence(stored,current);});
}
export function getRebindPreview(d:EtlDeps,id:string,raw:unknown){
  if(typeof raw!=='string'||!/^([1-6])(,[1-6]){0,5}$/.test(raw))invalid('仅可预览以逗号分隔的固定组号。');
  const wanted=wantedGroups(raw.split(',').map(Number));
  return withReadTransaction(d.db,()=>{
    const {stored,current}=read(d,id);
    checkSelected(stored,wanted);
    return previewRebind(stored,current,wanted);
  });
}
