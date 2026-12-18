import { randomUUID } from 'node:crypto';
import { withReadTransaction, withTransaction } from '../../db/transaction.js';
import { AppError } from '../../errors.js';
import { createBudget, suggest, type Decision } from '../agent-provider/index.js';
import { identifier, invalid, object, requireProject, sha } from '../etl/engine.js';
import { conflict, inventoryVersion, inconsistent, latest, parsePin, planFor, positive, toolName,
  type AgentDeps, type MetricPin, type Reason, type Tool } from '../local-agent/model.js';
import { assertDraftBasis, draftBasis } from './draft-scope.js';
import { dispatch } from './tool-policy.js';
import { assertDispatch, changeLease, ensureLease } from '../agent-handoff/index.js';
import { append, insertPlan, list, prior, view, type Command, type Control, type Kind, type Run } from './store.js';

function intent(action:Command['action'],id:unknown,body:object):Command {
  return {action,requestId:identifier(id),hash:sha(JSON.stringify({action,body}))};
}
function pins(body:Record<string,unknown>) {
  return {generation:positive(body.generation,256),revision:positive(body.revision,256)};
}
function replay(run:Run,generation:number) {
  // A replay can acknowledge a command of this epoch, never regrant or carry
  // an old authorization through pause, revocation, grant or resume.
  if (run.lease.generation!==generation) conflict();
  return {run,replayed:true};
}

export function readRuns(d:AgentDeps,p:string,query:unknown) {
  return withReadTransaction(d.db,()=>list(d,p,query));
}
export function readRun(d:AgentDeps,p:string,id:string) {
  return withReadTransaction(d.db,()=>{
    requireProject(d,p);
    return {run:view(d,p,id)};
  });
}

// Reload on demand, not for every entry in the task list. Never synthesize a
// new citation for old authorizations or serve today's data under an old hash.
export function readSignedContext(d:AgentDeps,p:string,id:string) {
  return withReadTransaction(d.db,()=>{
    requireProject(d,p);
    const run=view(d,p,id);
    const head={projectId:p,runId:id,scopeHash:run.draftScope};
    if(!run.metric || !run.draftScope) return {...head,state:'unbound' as const,context:null};
    try {
      const fresh=draftBasis(d,p,run.metric,run.countsVersion);
      if(fresh.context && fresh.scopeHash===run.draftScope) return {...head,state:'current' as const,context:fresh.context};
      if(fresh.context?.inputScope===run.draftScope) return {...head,state:'unbound' as const,context:null};
    } catch(e) {
      if(!(e instanceof AppError) || ![400,404,409,422].includes(e.statusCode)) throw e;
    }
    return {...head,state:'stale' as const,context:null};
  });
}

export function createRun(d:AgentDeps,p:string,body:unknown) {
  const b=object(body,['requestId','metric','callLimit','countsVersion','confirmRead']);
  if (b.confirmRead!==true) invalid('请明确授权本次计划在当前项目只读核对');
  const metric=parsePin(b.metric);
  const callLimit=b.callLimit===undefined?4:positive(b.callLimit,8);
  return persistRun(d,p,identifier(b.requestId),metric,callLimit,undefined,inventoryVersion(b.countsVersion));
}

export function createDraftRun(d:AgentDeps,p:string,id:string,metric:MetricPin|null,callLimit:number,draftScope:string,countsVersion:1|2=1) {
  return persistRun(d,p,id,metric,callLimit,draftScope,countsVersion);
}

function persistRun(d:AgentDeps,p:string,requestId:string,metric:MetricPin|null,callLimit:number,draftScope?:string,countsVersion:1|2=1) {
  const command=intent('create',requestId,{metric,callLimit,...(draftScope?{draftScope}:{}),...(countsVersion===2?{countsVersion}:{})});
  return withTransaction(d.db,()=>{
    const old=prior(d,p,command);
    if (old) return replay(old,1);
    if(draftScope) assertDraftBasis(d,p,metric,draftScope,countsVersion);
    const expected=metric?latest(d,p,metric).expectedFingerprint:null;
    const id=randomUUID();
    insertPlan(d,p,id,command,metric,expected,callLimit,draftScope,countsVersion);
    createBudget(d.db,{projectId:p,runId:id,callLimit,tokenLimit:0});
    const {generation}=ensureLease(d.db,p,id);
    const run=append(d,p,id,command,0,planFor(metric).length,
      {generation,kind:'planned',step:0,tool:null,reason:null,result:null,draftScope});
    return {run,replayed:false};
  });
}

function currentStep(run:Run) {
  const step=run.timeline.filter(e=>e.kind==='executed').length+1;
  if (!run.nextTool || run.nextTool!==run.plan[step-1]) conflict();
  return {step,tool:run.nextTool};
}
function context(run:Run) {
  const previous=run.timeline.find(e=>e.kind==='executed' && e.tool==='project.counts')?.result;
  if (!previous) return {assetCount:0,metricCount:0,completedSteps:0};
  if (!('assetCount' in previous)) inconsistent();
  return {assetCount:previous.assetCount,metricCount:previous.metricCount,completedSteps:1};
}

function ledgerAllows(run:Run,id:string,tool:Tool) {
  return run.calls.some(call=>call.requestId===id && call.attempted && call.state==='succeeded' &&
    call.evidence==='local' && call.provider==='local' && call.tool===tool && call.chargedTokens===0);
}
function decisionFailure(run:Run,id:string,tool:Tool,answer:Decision):Reason|null {
  if (!answer || answer.requestId!==id || answer.runId!==run.id || answer.provider!=='local' ||
      answer.evidence!=='local') return 'invalid-tool';
  if (!answer.ok) {
    if (answer.reason==='budget') return 'budget';
    return answer.reason==='illegal-tool'?'invalid-tool':'provider';
  }
  return answer.tool===tool && ledgerAllows(run,id,tool)?null:'invalid-tool';
}

/** The selector receives only the next allowed enum and previous aggregate counts.
 * An immutable selecting event commits BEFORE dispatch. A lost response can be
 * recovered using exactly that request ID; no SQLite transaction spans await. */
export async function suggestNext(d:AgentDeps,p:string,id:string,body:unknown) {
  const b=object(body,['requestId','revision','generation']);
  const {revision,generation}=pins(b);
  const command=intent('suggest',b.requestId,{id:identifier(id),revision,generation});
  const requestId=command.requestId;
  const started=withTransaction(d.db,()=>{
    const old=prior(d,p,command);
    if (old) {
      if (old.pending?.requestId===requestId) assertDispatch(d.db,p,id,generation,old.revision);
      return replay(old,generation);
    }
    const run=view(d,p,id);
    if (run.revision!==revision || run.state!=='planned') conflict();
    if(run.draftScope) assertDraftBasis(d,p,run.metric,run.draftScope,run.countsVersion);
    assertDispatch(d.db,p,id,generation,revision);
    const step=currentStep(run);
    const queued=append(d,p,id,command,run.revision,run.plan.length,
      {generation,kind:'selecting',...step,reason:null,result:null});
    return {run:queued,replayed:false};
  });
  if (started.run.pending?.requestId!==requestId) return started;
  const {tool}=currentStep(started.run);
  let answer:Decision;
  try {
    answer=await suggest(d.db,{projectId:p,runId:id,requestId,allowedTools:[tool],summary:context(started.run)});
  } catch {
    // A control action may have closed the epoch before the selector obtained
    // the write lock. A stale intent was never authorized to spend allowance.
    const current=readRun(d,p,id).run;
    if (current.pending?.requestId!==requestId) return replay(current,generation);
    // Never report a success or replay a new dispatch on an uncertain outcome.
    throw new AppError(503,'CONFLICT','尚未取得选步回执，请刷新并使用原请求恢复',{retryable:true});
  }
  return withTransaction(d.db,()=>{
    requireProject(d,p);
    const run=view(d,p,id);
    if (run.pending?.requestId!==requestId) return replay(run,generation); // never disclose a newer ticket
    if (run.pending.revision!==revision || run.pending.generation!==generation || run.nextTool!==tool) conflict();
    assertDispatch(d.db,p,id,generation,run.revision);
    if (answer?.ok===false && answer.reason==='pending') return {run,replayed:true};
    const reason=decisionFailure(run,requestId,tool,answer);
    const updated=append(d,p,id,command,run.revision,run.plan.length,
      {generation,...currentStep(run),kind:reason?'blocked':'suggested',reason,result:null},true);
    return {run:updated,replayed:started.replayed};
  });
}

export function executeStep(d:AgentDeps,p:string,id:string,body:unknown) {
  const b=object(body,['requestId','revision','generation','suggestionId','tool','confirm']);
  if (b.confirm!==true) invalid('执行前须单独确认这一步只读操作');
  const {revision,generation}=pins(b),suggestionId=identifier(b.suggestionId),tool=toolName(b.tool);
  const args={id:identifier(id),revision,generation,suggestionId,tool};
  const command=intent('execute',b.requestId,{...args,proofVersion:1});
  return withTransaction(d.db,()=>{
    const old=prior(d,p,command,intent('execute',b.requestId,args).hash);
    if (old) return replay(old,generation);
    const run=view(d,p,id);
    const ticket=run.timeline.at(-1);
    if (!ticket || ticket.kind!=='suggested' || ticket.generation!==generation || ticket.revision!==revision ||
        ticket.tool!==tool || ticket.requestId!==suggestionId) conflict();
    if (run.revision!==revision || run.state!=='suggested' || run.suggestionId!==suggestionId ||
        run.nextTool!==tool || !ledgerAllows(run,suggestionId,tool)) conflict();
    assertDispatch(d.db,p,id,ticket.generation,ticket.revision);
    const step=currentStep(run);
    const outcome=dispatch(d,p,run,step.tool);
    // Match the same persisted ticket and lease at the receipt barrier.
    assertDispatch(d.db,p,id,ticket.generation,ticket.revision);
    const updated=append(d,p,id,command,run.revision,run.plan.length,
      {generation,...step,kind:outcome.reason?'blocked':'executed',...outcome});
    return {run:updated,replayed:false};
  });
}

const kinds:Record<Control,Kind>={pause:'paused',resume:'resumed',revoke:'revoked',grant:'granted',stop:'stopped'};

/** Control does not call the selector or perform either read. Resuming always
 * returns to a fresh planned step. A stopped run never acquires a new lease. */
export function control(d:AgentDeps,p:string,id:string,action:Control,body:unknown) {
  if (!Object.hasOwn(kinds,action)) invalid('未知控制动作');
  const b=object(body,['requestId','revision','generation',...(action==='grant'?['confirmRead']:[])]);
  if (action==='grant' && b.confirmRead!==true) invalid('重新授权前须明确确认只读范围');
  const {generation,revision}=pins(b);
  const command=intent(action,b.requestId,{id:identifier(id),revision,generation});
  return withTransaction(d.db,()=>{
    const old=prior(d,p,command);
    if (old) return replay(old,generation+1);
    const run=view(d,p,id);
    if (run.revision!==revision || run.lease.generation!==generation ||
        (!run.nextTool && run.state!=='paused')) conflict();
    const step=run.timeline.filter(e=>e.kind==='executed').length+1;
    const tool=run.plan[step-1];
    if (!tool) inconsistent();
    // Do not resume a superseded metric definition. No source is scanned by a
    // control operation; a fresh verification checks the full pin at execution.
    if (action==='resume' && run.metric) latest(d,p,run.metric);
    if (action==='resume' && run.draftScope) assertDraftBasis(d,p,run.metric,run.draftScope,run.countsVersion);
    const changed=changeLease(d.db,p,id,{requestId:command.requestId,action,revision,generation});
    if (changed.replayed || changed.lease.generation!==generation+1) inconsistent();
    const updated=append(d,p,id,command,revision,run.plan.length,
      {generation:changed.lease.generation,kind:kinds[action],step,tool,reason:null,result:null});
    return {run:updated,replayed:false};
  });
}
