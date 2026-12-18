import { randomUUID } from 'node:crypto';
import { withReadTransaction, withTransaction } from '../../db/transaction.js';
import { AppError } from '../../errors.js';
import { createBudget, suggest, type Decision } from '../agent-provider/index.js';
import { identifier, invalid, object, requireProject } from '../etl/engine.js';
import { conflict, inventoryVersion, inconsistent, intent, latest, parsePin, perform, planFor, positive, toolName,
  type AgentDeps, type Reason, type Tool } from './model.js';
import { append, insertPlan, list, prior, view, type Run } from './store.js';

export function readRuns(d:AgentDeps,p:string,query:unknown) {
  return withReadTransaction(d.db,()=>list(d,p,query));
}
export function readRun(d:AgentDeps,p:string,id:string) {
  return withReadTransaction(d.db,()=>{
    requireProject(d,p);
    return {run:view(d,p,id)};
  });
}

export function createRun(d:AgentDeps,p:string,body:unknown) {
  const b=object(body,['requestId','metric','callLimit','countsVersion']);
  const metric=parsePin(b.metric);
  const callLimit=b.callLimit===undefined?2:positive(b.callLimit,2);
  const countsVersion=inventoryVersion(b.countsVersion);
  const command=intent('create',b.requestId,{metric,callLimit,...(countsVersion===2?{countsVersion}:{})});
  return withTransaction(d.db,()=>{
    const old=prior(d,p,command);
    if (old) return {run:old,replayed:true};
    const expected=metric?latest(d,p,metric).expectedFingerprint:null;
    const id=randomUUID();
    insertPlan(d,p,id,command,metric,expected,callLimit,countsVersion);
    createBudget(d.db,{projectId:p,runId:id,callLimit,tokenLimit:0});
    const run=append(d,p,id,command,0,planFor(metric).length,
      {kind:'planned',step:0,tool:null,reason:null,result:null});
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
  const b=object(body,['requestId','revision']);
  const revision=positive(b.revision);
  const command=intent('suggest',b.requestId,{id:identifier(id),revision});
  const requestId=command.requestId;
  const started=withTransaction(d.db,()=>{
    const old=prior(d,p,command);
    if (old) return {run:old,replayed:true};
    const run=view(d,p,id);
    if (run.revision!==revision || run.state!=='planned') conflict();
    const step=currentStep(run);
    const queued=append(d,p,id,command,run.revision,run.plan.length,
      {kind:'selecting',...step,reason:null,result:null});
    return {run:queued,replayed:false};
  });
  if (started.run.pending?.requestId!==requestId) return started;
  const {tool}=currentStep(started.run);
  let answer:Decision;
  try {
    answer=await suggest(d.db,{projectId:p,runId:id,requestId,allowedTools:[tool],summary:context(started.run)});
  } catch {
    // Never report a success or replay a new dispatch on an uncertain outcome.
    throw new AppError(503,'CONFLICT','尚未取得选步回执，请刷新并使用原请求恢复',{retryable:true});
  }
  return withTransaction(d.db,()=>{
    requireProject(d,p);
    const run=view(d,p,id);
    if (run.pending?.requestId!==requestId) return {run,replayed:true}; // settled or stopped in flight
    if (run.pending.revision!==revision || run.nextTool!==tool) conflict();
    if (answer?.ok===false && answer.reason==='pending') return {run,replayed:true};
    const reason=decisionFailure(run,requestId,tool,answer);
    const updated=append(d,p,id,command,run.revision,run.plan.length,
      {...currentStep(run),kind:reason?'blocked':'suggested',reason,result:null},true);
    return {run:updated,replayed:started.replayed};
  });
}

export function executeStep(d:AgentDeps,p:string,id:string,body:unknown) {
  const b=object(body,['requestId','revision','suggestionId','tool','confirm']);
  if (b.confirm!==true) invalid('执行前须单独确认这一步只读操作');
  const revision=positive(b.revision),suggestionId=identifier(b.suggestionId),tool=toolName(b.tool);
  const command=intent('execute',b.requestId,{id:identifier(id),revision,suggestionId,tool});
  return withTransaction(d.db,()=>{
    const old=prior(d,p,command);
    if (old) return {run:old,replayed:true};
    const run=view(d,p,id);
    if (run.revision!==revision || run.state!=='suggested' || run.suggestionId!==suggestionId ||
        run.nextTool!==tool || !ledgerAllows(run,suggestionId,tool)) conflict();
    const step=currentStep(run);
    let outcome:ReturnType<typeof perform>;
    try {
      // Never dispatch by string lookup, never evaluate model text.
      outcome=perform(d,p,step.tool,run.metric,undefined,undefined,run.countsVersion);
    } catch (e) {
      const stale=e instanceof AppError && (e.statusCode===404 || e.statusCode===409 || e.statusCode===422);
      outcome={reason:stale?'stale':'unavailable',result:null};
    }
    const updated=append(d,p,id,command,run.revision,run.plan.length,
      {...step,kind:outcome.reason?'blocked':'executed',...outcome});
    return {run:updated,replayed:false};
  });
}

export function stopRun(d:AgentDeps,p:string,id:string,body:unknown) {
  const b=object(body,['requestId','revision']);
  const revision=positive(b.revision);
  const command=intent('stop',b.requestId,{id:identifier(id),revision});
  return withTransaction(d.db,()=>{
    const old=prior(d,p,command);
    if (old) return {run:old,replayed:true};
    const run=view(d,p,id);
    if (run.revision!==revision || !run.nextTool) conflict();
    const updated=append(d,p,id,command,run.revision,run.plan.length,
      {...currentStep(run),kind:'stopped',reason:null,result:null});
    return {run:updated,replayed:false};
  });
}
