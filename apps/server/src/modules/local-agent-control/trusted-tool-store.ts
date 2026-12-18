import {createHash} from 'node:crypto';
import {isIsoUtcDateTime,type ProjectImpactTarget,type TrustedToolBlock,type TrustedToolCommand,
  type TrustedToolPlan,type TrustedToolResult,type TrustedToolRun,type TrustedToolState} from '@datapilot/contracts';
import {LOCAL_ACTOR_ID} from '../../constants.js';
import {AppError} from '../../errors.js';
import {identifier,object,stale} from '../etl/engine.js';
import type {EtlDeps} from '../etl/service.js';
import {validateTrustedTarget} from './trusted-tool-adapters.js';

export const TRUSTED_TASK_TYPE='agent.trusted.tools.v2';
export const TRUSTED_POLICY=2 as const;
export const REVISIONS=64, ACTIVE_PLANS=16, MAX_RUNS=256;
export const planLifetimeMs=30*60*1000, nonceLifetimeMs=5*60*1000;
const taskStates:Record<TrustedToolState,string>={planned:'draft',authorized:'queued',confirmation:'approval',
  completed:'verified',blocked:'blocked',paused:'paused',revoked:'paused',stopped:'cancelled'};
const stateAfter:Record<Exclude<TrustedToolCommand,'execute'>,TrustedToolState>={
  grant:'authorized',prepare:'confirmation',pause:'paused',resume:'planned',revoke:'revoked',stop:'stopped'
};
const accepted:Record<TrustedToolCommand,readonly TrustedToolState[]>={
  grant:['planned','revoked'],prepare:['authorized'],execute:['confirmation'],
  pause:['authorized','confirmation'],resume:['paused'],revoke:['authorized','confirmation','paused'],
  stop:['planned','authorized','confirmation','paused','revoked']
};
const epochChanges=new Set<TrustedToolCommand>(['pause','resume','revoke','stop']);
const blockReasons:Record<TrustedToolBlock,string>={
  budget:'本计划未授权任何本地工具调用，预算不足。没有新增指标回执。',
  stale:'冻结引用、字段签认或源版本已变化，未新增指标回执。请核对后另建计划。',
  unavailable:'当前来源、核验额度或执行条件不满足，未新增指标回执。',
  reconcile:'无法可靠核对本次工具结果，已停止后续执行。请刷新检查原请求和回执，不要以新请求盲目重试。'
};
const conflict=(why='计划版本、授权或单次确认不一致，请刷新。'):never=>{
  throw new AppError(409,'CONFLICT',why);
};
export const reconcile=()=>new AppError(503,'CONFLICT',blockReasons.reconcile);
function inconsistent():never {
  throw new AppError(503,'CONFLICT','受控计划或原操作记录不一致，已停止所有动作，请核对后再继续。');
}
const missing=():never=>{throw new AppError(404,'ROUTE_NOT_FOUND','本项目没有此 v2 受控工具计划。');};
export const sha=(body:unknown)=>createHash('sha256').update(JSON.stringify(body)).digest('hex');
export const planDigest=(p:string,id:string,x:TrustedToolPlan)=>sha([TRUSTED_POLICY,p,id,x]);
const hex=/^[a-f0-9]{64}$/;
export const isHash=(v:unknown):v is string=>typeof v==='string'&&hex.test(v);
const date=(t:unknown):t is string=>typeof t==='string'&&isIsoUtcDateTime(t);
const equal=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b);
export type Action='create'|TrustedToolCommand;
export type Command={action:Action;requestId:string;requestHash:string};
export type Transition={state:TrustedToolState;generation:number;calls:0|1;nonce:string|null;nonceExpiresAt:string|null;
  result:TrustedToolResult|null;block:TrustedToolBlock|null};
type StoredPlan={planJson:string;planHash:string;tool:string;privateKey:string;limit:number;policy:number;
  revision:number;taskState:string;createdAt:string;updatedAt:string;projectStatus:'active'|'archived'};
type StepRow={revision:number;generation:number;requestId:string;requestHash:string;action:Action;state:TrustedToolState;
  calls:number;nonce:string|null;nonceExpiresAt:string|null;encoded:string|null;outcomeHash:string|null;block:TrustedToolBlock|null;
  at:string;auditAction:string;eventType:string;eventAt:string;subject:string;actor:string;
  outcome:string;auditMetadata:string;eventPayload:string};
type StoredRun={run:TrustedToolRun;privateKey:string;current:StepRow;projectStatus:StoredPlan['projectStatus']};

export function checkProject(d:EtlDeps,p:string,active=false) {
  const project=d.projects.findById(identifier(p));
  if(!project)throw new AppError(404,'PROJECT_NOT_FOUND','项目不存在。');
  if(project.id!==p||project.directoryName!=='project-'+p)inconsistent();
  if(active&&project.status!=='active')throw new AppError(409,'PROJECT_ARCHIVED','项目已归档，不执行受控工具。');
  return project;
}
export function nextFor(state:TrustedToolState,act:TrustedToolCommand,generation:number){
  if(!accepted[act]?.includes(state))conflict('操作不适用于当前授权阶段，请刷新。');
  return {state:act==='execute'?null:stateAfter[act],generation:generation+(epochChanges.has(act)?1:0)};
}
function decodedPlan(p:string,id:string,r:StoredPlan) {
  const raw=JSON.parse(r.planJson),x=object(raw,['toolPolicy','target','scopeHash','operationId','callLimit','createdAt','expiresAt']);
  if(r.policy!==TRUSTED_POLICY||x.toolPolicy!==TRUSTED_POLICY||x.callLimit!==r.limit||
    (x.callLimit!==0&&x.callLimit!==1)||!isHash(x.scopeHash)||!date(x.createdAt)||!date(x.expiresAt)||
    +new Date(x.expiresAt)-+new Date(x.createdAt)!==planLifetimeMs||x.createdAt!==r.createdAt)inconsistent();
  const operationId=identifier(x.operationId),key=identifier(r.privateKey);
  if(operationId===key||operationId===id||id===key)inconsistent();
  const target=validateTrustedTarget(x.target);
  const plan:TrustedToolPlan={toolPolicy:TRUSTED_POLICY,target,scopeHash:x.scopeHash,operationId,
    callLimit:x.callLimit,createdAt:x.createdAt,expiresAt:x.expiresAt};
  if(target.tool!==r.tool||planDigest(p,id,plan)!==r.planHash||!equal(raw,plan))inconsistent();
  return plan;
}
export function checkedOutcome(plan:TrustedToolPlan,raw:unknown):TrustedToolResult {
  const x=object(raw,['kind','fingerprint','summary','reference','createdReceipt']);
  const name=plan.target.tool;
  if(!isHash(x.fingerprint)||typeof x.summary!=='string'||!x.summary.trim()||x.summary.length>300||/[\p{Cc}\p{Cf}]/u.test(x.summary)||
    Buffer.from(x.summary).toString('utf8')!==x.summary)inconsistent();
  const reference:ProjectImpactTarget|null=x.reference===null?null:
    (validateTrustedTarget({tool:'evidence.read',target:x.reference}) as Extract<TrustedToolPlan['target'],{tool:'evidence.read'}>).target;
  if(name==='evidence.read'||name==='impact.read'){
    const expected=name==='evidence.read'?'evidence':'impact';
    const expectedRef='target'in plan.target?plan.target.target??null:null;
    if(x.kind!==expected||!equal(reference,expectedRef)||x.createdReceipt!==undefined)inconsistent();
    return {kind:expected,fingerprint:x.fingerprint,summary:x.summary,reference};
  }
  if(x.kind!=='verification'||!reference||reference.origin!=='receipt'||!('definition'in plan.target)||
    reference.kind!==plan.target.definition.kind||reference.definitionId!==plan.target.definition.definitionId||
    reference.fingerprint!==x.fingerprint||
    typeof x.createdReceipt!=='boolean')inconsistent();
  return {kind:'verification',fingerprint:x.fingerprint,summary:x.summary,reference,createdReceipt:x.createdReceipt};
}

/** Validate the audit/event cross-links and entire bounded transition history
 * instead of trusting a mutable task state or a token from an earlier epoch. */
function checkedTrail(id:string,hash:string,plan:TrustedToolPlan,rows:StepRow[]) {
  let before:StepRow|undefined;
  let latest:TrustedToolResult|null=null;
  for(const r of rows){
    if(!date(r.at)||r.at<plan.createdAt||(before&&r.at<before.at)||!isHash(r.requestHash))inconsistent();
    identifier(r.requestId);
    const action='agent.trusted.v2.'+r.action;
    if(r.subject!=='trusted-tool:'+id||r.actor!==LOCAL_ACTOR_ID||r.auditAction!==action||r.eventType!==action||r.eventAt!==r.at||
      (r.block!==null&&(!Object.hasOwn(blockReasons,r.block)||r.outcome!==(r.block==='reconcile'?'failure':'denied')))||
      r.block===null&&r.outcome!=='success')inconsistent();
    const meta=safeMetadata(id,r,hash,plan.target.tool,r.outcomeHash);
    for(const bytes of [r.auditMetadata,r.eventPayload])if(!equal(JSON.parse(bytes),meta))inconsistent();
    if(!before){
      if(r.revision!==1||r.generation!==1||r.action!=='create'||r.state!=='planned')inconsistent();
    }else{
      const act=r.action;
      if(act==='create'||r.revision!==before.revision+1||!accepted[act]?.includes(before.state)||
        r.generation!==before.generation+(epochChanges.has(act)?1:0))inconsistent();
      if(act==='execute'){
        if(!before.nonce||!before.nonceExpiresAt||r.at>=before.nonceExpiresAt||r.at>=plan.expiresAt||
          (r.state!=='completed'&&r.state!=='blocked'))inconsistent();
      }else if(r.state!==stateAfter[act])inconsistent();
    }
    if(r.state==='confirmation'){
      if(!isHash(r.nonce)||!date(r.nonceExpiresAt)||r.nonceExpiresAt<=r.at||r.nonceExpiresAt>plan.expiresAt||
        +new Date(r.nonceExpiresAt)-+new Date(r.at)>nonceLifetimeMs)inconsistent();
    }else if(r.nonce!==null||r.nonceExpiresAt!==null)inconsistent();
    if((r.block!==null)!==(r.state==='blocked')||r.calls<0||r.calls>plan.callLimit||
      (r.state!=='completed'&&r.state!=='blocked'&&r.calls!==0))inconsistent();
    if(r.state==='completed'){
      if(!r.encoded||r.calls!==1)inconsistent();
      const result=JSON.parse(r.encoded);
      latest=checkedOutcome(plan,result);
      if(!equal(latest,result)||sha(latest)!==r.outcomeHash)inconsistent();
    }else if(r.encoded!==null||r.outcomeHash!==null)inconsistent();
    before=r;
  }
  if(!before)inconsistent();
  return {last:before,result:latest};
}
function safeMetadata(id:string,r:{revision:number;generation:number;state:TrustedToolState;requestId:string;block:TrustedToolBlock|null},
    planHash:string,tool:string,outcomeHash:string|null){
  return {protocol:TRUSTED_POLICY,runId:id,revision:r.revision,generation:r.generation,state:r.state,requestId:r.requestId,
    planHash,tool,outcomeHash,block:r.block};
}
export function readStored(d:EtlDeps,p:string,id:string,reveal=true):StoredRun {
  if(!d.db.isTransaction)throw Error('Trusted tool view requires caller read snapshot');
  const row=d.db.prepare("SELECT r.plan_json AS planJson,r.plan_hash AS planHash,r.tool,r.private_key AS privateKey,"+
    "r.call_limit AS 'limit',r.policy_version AS policy,t.expected_version AS revision,t.state AS taskState,"+
    "t.created_at AS createdAt,t.updated_at AS updatedAt,p.status AS projectStatus FROM trusted_tool_runs r "+
    "JOIN tasks t ON t.project_id=r.project_id AND t.id=r.run_id "+
    "JOIN projects p ON p.id=r.project_id WHERE r.project_id=? AND r.run_id=? AND t.type=?")
    .get(p,identifier(id),TRUSTED_TASK_TYPE) as unknown as StoredPlan|undefined;
  if(!row)return missing();
  try{
    const plan=decodedPlan(p,id,row);
    const steps=d.db.prepare("SELECT s.revision,s.generation,s.request_id AS requestId,s.request_hash AS requestHash,"+
      "s.action,s.state,s.calls,s.nonce,s.nonce_expires AS nonceExpiresAt,s.outcome_json AS encoded,s.outcome_hash AS outcomeHash,"+
      "s.block,s.occurred_at AS at,a.action AS auditAction,a.subject,a.actor_id AS actor,a.outcome,a.safe_metadata AS auditMetadata,"+
      "e.type AS eventType,e.occurred_at AS eventAt,e.safe_payload AS eventPayload "+
      "FROM trusted_tool_steps s JOIN audit_events a ON a.project_id=s.project_id AND a.id=s.audit_id "+
      "JOIN project_events e ON e.project_id=s.project_id AND e.task_id=s.run_id AND e.cursor=s.event_cursor "+
      "WHERE s.project_id=? AND s.run_id=? ORDER BY s.revision LIMIT ?")
      .all(p,id,REVISIONS+1) as unknown as StepRow[];
    const {last,result}=checkedTrail(id,row.planHash,plan,steps);
    if(steps.length>REVISIONS||steps.length!==row.revision||taskStates[last.state]!==row.taskState||
      last.at!==row.updatedAt||!date(row.updatedAt))inconsistent();
    const nonce=reveal&&row.projectStatus==='active'&&last.state==='confirmation'&&last.nonceExpiresAt&&
      Date.now()<Date.parse(last.nonceExpiresAt)?last.nonce:null;
    const run:TrustedToolRun={id,projectId:p,protocol:TRUSTED_POLICY,revision:last.revision,generation:last.generation,state:last.state,
      plan,planHash:row.planHash,nonce,nonceExpiresAt:reveal?last.nonceExpiresAt:null,calls:last.calls as 0|1,result,
      reason:last.block?blockReasons[last.block]:null,block:last.block,createdAt:row.createdAt,updatedAt:row.updatedAt};
    return {run,current:last,privateKey:row.privateKey,projectStatus:row.projectStatus};
  }catch(e){
    if(e instanceof AppError&&e.statusCode===503)throw e;
    return inconsistent();
  }
}
export function prior(d:EtlDeps,p:string,intent:Command):(StoredRun&{originalGeneration:number;originalRevision:number})|null {
  const exact=d.db.prepare("SELECT run_id AS id,action,request_hash AS hash,generation,revision FROM trusted_tool_steps WHERE project_id=? AND request_id=?")
    .get(p,intent.requestId);
  if(!exact){
    // Protocols cannot share a permit or a prior request as proof.
    if(d.db.prepare("SELECT 1 FROM local_agent_commands WHERE project_id=? AND request_id=? "+
      "UNION ALL SELECT 1 FROM agent_control_commands WHERE project_id=? AND request_id=? "+
      "UNION ALL SELECT 1 FROM agent_provider_calls WHERE project_id=? AND request_id=? LIMIT 1")
      .get(p,intent.requestId,p,intent.requestId,p,intent.requestId))
      conflict('请求标识已用于旧版协议，请重新选择明确的 v2 操作。');
    return null;
  }
  if(exact.hash!==intent.requestHash||exact.action!==intent.action)
    return conflict('相同请求标识不能更换计划、动作、版本或确认码。');
  return {...readStored(d,p,identifier(exact.id)),originalGeneration:Number(exact.generation),originalRevision:Number(exact.revision)};
}

export function savePlan(d:EtlDeps,p:string,id:string,intent:Command,x:TrustedToolPlan,privateKey:string){
  if(!d.db.isTransaction||intent.action!=='create')inconsistent();
  // Bounded local read: no append or task creation until current scope and quota agree.
  const active=Number(d.db.prepare("SELECT count(*) n FROM trusted_tool_runs r JOIN tasks t ON t.id=r.run_id AND t.project_id=r.project_id "+
    "WHERE r.project_id=? AND t.state NOT IN ('verified','blocked','cancelled') AND json_extract(r.plan_json,'$.expiresAt')>?")
    .get(p,x.createdAt)?.n??0);
  const all=Number(d.db.prepare("SELECT count(*) n FROM trusted_tool_runs WHERE project_id=?").get(p)?.n??0);
  if(active>=ACTIVE_PLANS||all>=MAX_RUNS)conflict('本项目已达 v2 受控计划容量。请停止等待中的计划或另建独立项目。');
  const hash=planDigest(p,id,x);
  d.db.prepare("INSERT INTO tasks (id,project_id,type,state,idempotency_key,created_at,updated_at) VALUES(?,?,?,'draft',?,?,?)")
    .run(id,p,TRUSTED_TASK_TYPE,'agent-trusted-v2:'+intent.requestId,x.createdAt,x.createdAt);
  d.db.prepare("INSERT INTO trusted_tool_runs(project_id,run_id,policy_version,private_key,tool,call_limit,plan_hash,plan_json) "+
    "VALUES(?,?,?,?,?,?,?,?)").run(p,id,TRUSTED_POLICY,privateKey,x.target.tool,x.callLimit,hash,JSON.stringify(x));
  return hash;
}
export function appendStep(d:EtlDeps,p:string,id:string,intent:Command,plan:TrustedToolPlan,planHash:string,revision:number,next:Transition){
  if(!d.db.isTransaction||revision<0||revision>=REVISIONS||
    (revision>=REVISIONS-1&&intentionNonterminal(intent.action)))conflict('会话控制次数达到上限。请停止本计划后另建。');
  const result=next.result?checkedOutcome(plan,next.result):null;
  const outcomeHash=result?sha(result):null;
  const meta=safeMetadata(id,{revision:revision+1,generation:next.generation,state:next.state,requestId:intent.requestId,
    block:next.block},planHash,plan.target.tool,outcomeHash);
  const action='agent.trusted.v2.'+intent.action;
  const event=d.events.append({projectId:p,taskId:id,type:action,safePayload:meta});
  const audit=d.audit.append({projectId:p,actorId:LOCAL_ACTOR_ID,subject:'trusted-tool:'+id,action,
    outcome:next.block?next.block==='reconcile'?'failure':'denied':'success',safeMetadata:meta});
  if(intent.action==='execute'&&event.occurredAt>=plan.expiresAt)
    stale('计划在提交前已过期。未新增回执。');
  d.db.prepare("INSERT INTO trusted_tool_steps(project_id,run_id,revision,generation,request_id,request_hash,action,state,calls,"+
    "nonce,nonce_expires,outcome_json,outcome_hash,block,occurred_at,audit_id,event_cursor) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .run(p,id,revision+1,next.generation,intent.requestId,intent.requestHash,intent.action,next.state,next.calls,
      next.nonce,next.nonceExpiresAt,result?JSON.stringify(result):null,outcomeHash,next.block,event.occurredAt,audit.id,event.cursor);
  const changed=d.db.prepare("UPDATE tasks SET state=?,expected_version=expected_version+1,updated_at=? "+
    "WHERE project_id=? AND id=? AND type=? AND expected_version=?").run(taskStates[next.state],event.occurredAt,p,id,TRUSTED_TASK_TYPE,revision);
  if(changed.changes!==1)conflict();
  return readStored(d,p,id).run;
}
function intentionNonterminal(action:Action){return action!=='stop'&&action!=='execute';}
