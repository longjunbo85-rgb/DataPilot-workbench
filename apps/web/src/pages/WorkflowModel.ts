import { useEffect, useRef, useState } from 'react';
import { apiGet, apiPost, toApiClientError } from '../lib/api';
import type { Definition, Entry as AgentEntry, Listing } from './ProjectAgentModel';

export const sequence=['project.counts','metric.verify','reference.summary'] as const;
export type Tool=typeof sequence[number];
export const titles:Record<Tool,string>={
  'project.counts':'项目盘点','metric.verify':'指标复算','reference.summary':'独立汇总'
};
export type Gate={
  tool:Tool;allowed:boolean;source:'local'|'synthetic'|'unknown';state:'fresh'|'stale'|'unknown';
  reason:null|'unknown'|'stale'|'synthetic'|'cpu'|'memory'|'disk'|'rss';
  sampledAt:number|null;ttlMs:number;parallelism:number|null;freeMemoryMiB:number|null;
  freeDiskMiB:number|null;rssMiB:number|null;
};
type Threshold={minParallelism:number;minFreeMemoryMiB:number;minFreeDiskMiB:number;maxRssMiB:number};
export type Gates={
  template:'metric-check-v1';mode:'local-read-only';maxConcurrent:1;tools:Tool[];gates:Gate[];
  limits:Record<Tool,Threshold>;
  capabilities:{id:string;name:string;state:'local-read-only'|'authorization-required';tools:Tool[]}[];
};
export type Pin={definitionId:string;revision:number;definitionHash:string};
export type Workflow={
  id:string;projectId:string;template:'metric-check-v1';metric:Pin;planHash:string;createdAt:string;
  nodes:{tool:Tool;dependsOn:Tool[]}[];
};
export type Summary={
  subjectCount:number;contractCount:number;contractAmount:string;receiptCount:number;receiptAmount:string;
  nullRateSubjects:number;ratePct:string|null;from:string;asOf:string;fingerprint:string;snapshotOnly:true;
};
export type Event={
  revision:number;requestId:string;cursor:number;at:string;kind:'expanded'|'executed'|'waiting'|'blocked'|'stopped';
  tool:Tool|null;reason:null|'resource'|'stale'|'unavailable'|'mismatch'|'teaching-only'|'bad-input';
  result:AgentEntry['result']|Summary;gate:Gate|null;receiptHash:string;dependencyHash:string|null;
};
export type WorkflowRun={
  id:string;projectId:string;workflow:Workflow;revision:number;createdAt:string;updatedAt:string;
  state:'ready'|'waiting'|'blocked'|'completed'|'stopped';nextTool:Tool|null;timeline:Event[];
};

export const gateReasons={
  unknown:'读数不完整',stale:'采样已过期',synthetic:'合成测试不可派发',cpu:'并行容量不足',
  memory:'可用内存不足',disk:'可用磁盘不足',rss:'服务占用内存超限'
};
export function gateReason(g:Gate|undefined,now:number) {
  if(!g || g.source==='unknown' || g.state==='unknown' || g.sampledAt===null) return gateReasons.unknown;
  if(g.source==='synthetic') return gateReasons.synthetic;
  const age=now-g.sampledAt;
  if(g.source!=='local' || g.state!=='fresh' || !Number.isFinite(age) ||
    age<0 || !(g.ttlMs>0 && age<Math.min(15000,g.ttlMs))) return gateReasons.stale;
  if(g.reason || !g.allowed) return gateReasons[g.reason??'unknown']??gateReasons.unknown;
  return null;
}
export function gateFor(gates:Gates|undefined,tool:Tool) {
  if(!gates || gates.mode!=='local-read-only' || gates.template!=='metric-check-v1' || gates.maxConcurrent!==1 ||
      !gates.tools.includes(tool)) return;
  const matches=gates.gates.filter(g=>g.tool===tool);
  return matches.length===1?matches[0]:undefined;
}

const pin=(d:Definition):Pin=>({definitionId:d.id,revision:d.revision,definitionHash:d.definitionHash});
const samePin=(a:Pin,b:Pin)=>a.definitionId===b.definitionId && a.revision===b.revision && a.definitionHash===b.definitionHash;
export function validFlow(w:Workflow,p:string) {
  return w.projectId===p && !!w.id && w.template==='metric-check-v1' && !!w.planHash &&
    !!w.metric?.definitionId && w.nodes.length===3 && w.nodes.every((n,i)=>n.tool===sequence[i] &&
      n.dependsOn.length===(i===0?0:1) && (!i || n.dependsOn[0]===sequence[i-1]));
}
export const available=(r:WorkflowRun)=>r.state==='ready'||r.state==='waiting';
export function verifiedRun(r:WorkflowRun,p:string,w?:Workflow,prev?:WorkflowRun) {
  if(!r.id || r.projectId!==p || !validFlow(r.workflow,p) ||
      (w && (w.id!==r.workflow.id || w.planHash!==r.workflow.planHash)) ||
      (prev && (r.id!==prev.id || r.revision<prev.revision)) ||
      r.timeline.length!==r.revision || r.timeline[0]?.kind!=='expanded') throw Error('工作流版本不匹配。');
  let done=0;
  let dependency:string|null=null;
  for (const [i,event] of r.timeline.entries()) {
    if(event.revision!==i+1 || !event.receiptHash ||
      (prev?.timeline[i] && prev.timeline[i]?.receiptHash!==event.receiptHash) ||
      (i && event.kind!=='stopped' && (event.tool!==sequence[done] || event.dependencyHash!==dependency))) {
      throw Error('前置回执不一致。');
    }
    if(event.kind==='executed') {
      if(!event.result || !event.gate?.allowed || event.gate.source!=='local' || event.gate.tool!==event.tool ||
        (event.tool==='reference.summary' && (!('snapshotOnly' in event.result) || !event.result.snapshotOnly))) {
        throw Error('回执来源异常。');
      }
      done++;dependency=event.receiptHash;
    }
  }
  if((available(r)?sequence[done]:null)!==r.nextTool ||
     (r.state==='completed')!==(done===sequence.length)) throw Error('运行进度不一致。');
  return r;
}

type Action=
  | {kind:'create';definition:Definition;requestId:string}
  | {kind:'expand';workflow:Workflow;requestId:string}
  | {kind:'execute'|'stop';run:WorkflowRun;requestId:string};

export type Mode='draft'|'saved'|'runs';
export function useWorkflow(projectId:string) {
  const base='/projects/'+encodeURIComponent(projectId)+'/workflows';
  const [mode,setMode]=useState<Mode>('draft');
  const [flow,setFlow]=useState<Workflow|null>(null);
  const [run,setRun]=useState<WorkflowRun|null>(null);
  const [token,setToken]=useState(0);
  const [message,setMessage]=useState('');
  const [warning,setWarning]=useState('');
  const [pending,setPending]=useState<Action|null>(null);
  const [busy,setBusy]=useState(false);
  const active=useRef<AbortController|null>(null);
  useEffect(()=>()=>active.current?.abort(),[]);
  const flowPath=(id:string)=>base+'/'+encodeURIComponent(id);
  const runPath=(id:string)=>base+'/runs/'+encodeURIComponent(id);
  function begin() {
    active.current?.abort();active.current=new AbortController();
    setBusy(true);setMessage('');setWarning('');
    return active.current.signal;
  }
  function show(w:Workflow,r?:WorkflowRun) {
    setFlow(w);setRun(r??null);setMode(r?'runs':'saved');setPending(null);setToken(x=>x+1);
  }
  function change(m:Mode) {
    if(busy || pending) return;
    setMode(m);setFlow(null);setRun(null);setMessage('');setWarning('');
    setToken(x=>x+1);
  }
  async function readRun(id:string,signal:AbortSignal,before?:WorkflowRun) {
    const {data}=await apiGet<{run:WorkflowRun}>(runPath(id),{signal});
    if(id!==data.run.id) throw Error('任务不符。');
    return verifiedRun(data.run,projectId,before?.workflow,before);
  }
  async function select(id:string) {
    if(!id) {change(mode);return;}
    const signal=begin();
    setRun(null);setFlow(null);
    try {
      if(mode==='runs') {
        const value=await readRun(id,signal);
        if(!signal.aborted) show(value.workflow,value);
      } else {
        const {data:{workflow}}=await apiGet<{workflow:Workflow}>(flowPath(id),{signal});
        if(workflow.id!==id || !validFlow(workflow,projectId)) throw Error('工作流不符。');
        if(!signal.aborted) show(workflow);
      }
    } catch {
      if(!signal.aborted) setWarning('无法核对记录与项目、版本或前置回执，请刷新后重试。');
    } finally { if(!signal.aborted) setBusy(false); }
  }
  // A missing response is never a reason to silently send another command.
  // Query the original project + intent. When a repeat is explicitly requested
  // the same request ID binds it to the original operation, including expansion.
  async function lookup(action:Action,signal:AbortSignal) {
    if(action.kind==='create') {
      const list=await apiGet<Listing<Workflow>>(base+'?offset=0',{signal});
      const item=list.data.items.find(x=>validFlow(x,projectId) && samePin(x.metric,pin(action.definition)));
      if(item && !signal.aborted) show(item);
      return !!item;
    }
    if(action.kind==='expand') {
      const list=await apiGet<Listing<WorkflowRun>>(base+'/runs?offset=0',{signal});
      const item=list.data.items.find(x=>x.timeline[0]?.requestId===action.requestId && x.workflow.id===action.workflow.id);
      if(item) {
        verifiedRun(item,projectId,action.workflow);
        if(!signal.aborted) show(item.workflow,item);
      }
      return !!item;
    }
    const current=await readRun(action.run.id,signal,action.run);
    if(current.revision===action.run.revision) return false;
    if(!signal.aborted) show(current.workflow,current);
    return true;
  }
  async function post(action:Action,signal:AbortSignal) {
    const {requestId}=action;
    if(action.kind==='create') {
      const metric=pin(action.definition);
      const {data}=await apiPost<{workflow:Workflow;replayed:boolean}>(base,{requestId,template:'metric-check-v1',metric},{signal});
      if(!validFlow(data.workflow,projectId) || !samePin(data.workflow.metric,metric)) throw Error('返回的版本不符。');
      if(!signal.aborted) {
        show(data.workflow);
        setMessage(data.replayed?'已找到同一份流程，未重复保存。':'已保存流程，尚未开始运行。');
      }
      return;
    }
    const expand=action.kind==='expand';
    const old=expand?undefined:action.run;
    const w=expand?action.workflow:action.run.workflow;
    const path=expand?flowPath(w.id)+'/expand':runPath(action.run.id)+'/'+action.kind;
    const body=expand?{requestId,planHash:w.planHash,confirmRead:true}:
      action.kind==='stop'?{requestId,revision:action.run.revision}:
        {requestId,revision:action.run.revision,tool:action.run.nextTool,confirm:true};
    const {data}=await apiPost<{run:WorkflowRun;replayed:boolean}>(path,body,{signal,timeoutMs:30000});
    if(signal.aborted) return;
    let next=verifiedRun(data.run,projectId,w,old);
    if(data.replayed) next=await readRun(next.id,signal,next);
    if(!signal.aborted) {
      show(w,next);
      if(expand) setMessage('已展开为独立运行，尚未执行节点。');
    }
  }
  async function submit(action:Action,recheck=false) {
    if(busy) return;
    const signal=begin();
    try {
      if(recheck) {
        const found=await lookup(action,signal);
        if(!signal.aborted) {
          if(found) setMessage('已取回服务端记录，没有重复派发。');
          else setWarning('暂未查到该回执。可再次查询，或用原请求标识重试。');
        }
        return;
      }
      await post(action,signal);
    } catch(error) {
      if(signal.aborted) return;
      const e=toApiClientError(error);
      if(recheck) {setWarning('回执仍未确认，请检查本地服务后重新查询。');return;}
      const uncertain=e.retryable || !e.httpStatus || e.code==='INVALID_RESPONSE';
      if(uncertain || action.kind==='execute' || action.kind==='stop') {
        try {
          if(await lookup(action,signal)) {
            if(!signal.aborted) setMessage('已重新读取服务端进度，没有重复派发。');
            return;
          }
        } catch { if(signal.aborted) return; }
      }
      if(signal.aborted) return;
      if(uncertain) {
        setPending(action);
        setWarning('回执未确认。请先查回执，勿另建任务。');
      } else {
        setPending(null);
        setWarning(e.httpStatus===409?'流程、指标版本或执行状态已变化，请刷新后重新选择。':e.message);
      }
    } finally {
      if(!signal.aborted) setBusy(false);
    }
  }
  function create(definition:Definition) {
    if(definition.projectId===projectId && !pending) void submit({kind:'create',definition,requestId:crypto.randomUUID()});
  }
  function expand(consent:boolean) {
    if(flow && !pending && consent && validFlow(flow,projectId)) void submit({kind:'expand',workflow:flow,requestId:crypto.randomUUID()});
  }
  function stop() {
    if(run && !pending && available(run)) void submit({kind:'stop',run,requestId:crypto.randomUUID()});
  }
  function execute(gates:Gates|undefined,retry=false) {
    const target=retry && pending?.kind==='execute'?pending.run:run;
    if(!target?.nextTool || !available(target) || gateReason(gateFor(gates,target.nextTool),Date.now())!==null) {
      setWarning('当前资源采样不可用于执行，请重新采样。');return;
    }
    if(retry && pending?.kind==='execute') void submit(pending);
    else if(!pending) void submit({kind:'execute',run:target,requestId:crypto.randomUUID()});
  }
  return {base,mode,flow,run,busy,token,message,warning,pending,select,change,create,expand,stop,execute,
    lookup:()=>pending && void submit(pending,true),
    retry:(gates:Gates|undefined)=>pending && (pending.kind==='execute'?execute(gates,true):void submit(pending))};
}
