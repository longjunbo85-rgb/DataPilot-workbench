import { withReadTransaction, withTransaction } from '../../db/transaction.js';
import { AppError } from '../../errors.js';
import { identifier, invalid, object, requireProject, stale } from '../etl/engine.js';
import { latest, positive, type AgentDeps } from '../local-agent/model.js';
import { describeWorkflowGate, inspectLocalGate, usableGate, workflowTemplate,
  workflowTool, type Gate } from '../local-workflow-gate/index.js';
import { changed, corrupt, dispatch, graph, intent, metricPin, type Outcome } from './model.js';
import { expandPlan, insert, list, loadRun, prior, settle, stop, workflow } from './store.js';

function read<T>(d:AgentDeps,p:string,fn:()=>T) {
  return withReadTransaction(d.db,()=>{requireProject(d,p);return fn();});
}
export function readGate(d:AgentDeps,p:string) {
  return read(d,p,()=>describeWorkflowGate(d.db));
}
export function readList(d:AgentDeps,p:string,q:unknown,runs:boolean) {
  return read(d,p,()=>list(d,p,q,runs));
}
export function readWorkflow(d:AgentDeps,p:string,id:string) {
  return read(d,p,()=>({workflow:workflow(d,p,id)}));
}
export function readRun(d:AgentDeps,p:string,id:string) {
  return read(d,p,()=>({run:loadRun(d,p,id).run}));
}
export function saveWorkflow(d:AgentDeps,p:string,body:unknown) {
  const b=object(body,['requestId','template','metric','nodes']);
  const {template}=workflowTemplate(b.template);
  const metric=metricPin(b.metric),nodes=graph(b.nodes);
  const c=intent(b.requestId,'save',{template,metric,nodes});
  return withTransaction(d.db,()=>{
    requireProject(d,p);
    const old=prior(d,p,c);
    if (old) return {workflow:workflow(d,p,old.workflowId),replayed:true};
    const def=latest(d,p,metric);
    return {workflow:insert(d,p,c,metric,def.expectedFingerprint,nodes),replayed:false};
  });
}
export function expand(d:AgentDeps,p:string,id:string,body:unknown) {
  const b=object(body,['requestId','planHash','confirmRead']);
  if (b.confirmRead!==true || typeof b.planHash!=='string' || !/^[a-f0-9]{64}$/.test(b.planHash)) {
    invalid('请确认本次运行的工作流版本及只读范围');
  }
  const c=intent(b.requestId,'expand',{workflowId:identifier(id),planHash:b.planHash});
  return withTransaction(d.db,()=>{
    requireProject(d,p);
    const old=prior(d,p,c);
    if (old) {
      if (!old.runId) corrupt();
      return {run:loadRun(d,p,old.runId).run,replayed:true};
    }
    const w=workflow(d,p,id);
    if (w.planHash!==b.planHash) stale('工作流指纹不匹配，请重新选择');
    latest(d,p,w.metric);
    return {run:expandPlan(d,w,c),replayed:false};
  });
}

/** A single synchronous command, never an autonomous queue. Acquiring the
 * write lock before checking revision prevents concurrent duplicate dispatch.
 * Receipts are the only writes; no workflow may call agents or publish data. */
export function advance(d:AgentDeps,p:string,id:string,action:'execute'|'stop',body:unknown) {
  if (action!=='execute' && action!=='stop') invalid('不支持此工作流动作');
  const b=object(body,action==='stop'?['requestId','revision']:['requestId','revision','confirm','tool']);
  if (action==='execute' && b.confirm!==true) invalid('请单独确认当前只读节点');
  const revision=positive(b.revision,65),tool=action==='execute'?workflowTool(b.tool):null;
  const c=intent(b.requestId,action,{runId:identifier(id),revision,tool});
  return withTransaction(d.db,()=>{
    requireProject(d,p);
    const old=prior(d,p,c);
    if (old) return {run:loadRun(d,p,id).run,replayed:true};
    const {run,basis,dependencyHash}=loadRun(d,p,id);
    if (!run.nextTool || run.revision!==revision) changed();
    if (action==='stop') return {run:stop(d,run,c),replayed:false};
    if (!tool || tool!==run.nextTool) changed();
    if (revision>=64) stale('此运行已达手动尝试上限，请停止并重新展开');
    const sampled=inspectLocalGate(tool,d.db);
    if (!usableGate(sampled,tool,d.db)) {
      // A discarded permit must not look like a successful resource check.
      const gate:Gate=sampled.allowed?{...sampled,allowed:false,state:'stale',reason:'stale'}:sampled;
      const outcome:Outcome={reason:'resource',result:null,basis:null};
      return {run:settle(d,run,c,gate,dependencyHash,outcome),replayed:false};
    }
    let outcome:Outcome;
    try {
      outcome=dispatch(d,p,run.workflow,tool,basis);
    } catch (error) {
      const changedInput=error instanceof AppError && [400,404,409,422].includes(error.statusCode);
      outcome={reason:changedInput?'stale':'unavailable',result:null,basis:null};
    }
    return {run:settle(d,run,c,sampled,dependencyHash,outcome),replayed:false};
  });
}
