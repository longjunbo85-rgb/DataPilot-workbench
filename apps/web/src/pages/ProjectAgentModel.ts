import type { ProjectCountsV2 } from '@datapilot/contracts';
import { useEffect, useRef, useState } from 'react';
import { apiGet, apiPost, toApiClientError } from '../lib/api';

import { allowed, validSession, type Change, type Control, type Lease } from './ControlLease';

type Tool='project.counts'|'metric.verify';
type Metric={definitionId:string;revision:number;definitionHash:string};
type Counts={assetCount:number;metricCount:number;countsVersion?:never}|ProjectCountsV2;
type Verification={
  status:'matched'|'mismatch'|'teaching-only'|'blocked';verified:boolean;
  subjectCount:number;differenceCount:number;issueCount:number;missingSignatures:number;fingerprint:string;
};
export type Entry={
  revision:number;at:string;generation?:number;kind:Change|'planned'|'selecting'|'suggested'|'executed'|'blocked'|'stopped';
  tool:Tool|null;step:number;reason:null|'budget'|'provider'|'invalid-tool'|'stale'|'unavailable'|'mismatch'|'teaching-only'|'bad-input';
  result:Counts|Verification|null;
};
export type Run={
  id:string;projectId:string;revision:number;lease?:Lease;state:'paused'|'planned'|'selecting'|'suggested'|'completed'|'blocked'|'stopped';
  provider:'local';draftScope?:string|null;plan:Tool[];metric:Metric|null;nextTool:Tool|null;suggestionId:string|null;
  createdAt:string;updatedAt:string;pending:{revision:number;requestId:string;generation?:number}|null;
  budget:{callLimit:number;calls:number;remainingCalls:number;tokenLimit:number;spentTokens:number;reservedTokens:number;remainingTokens:number};
  timeline:Entry[];
};
export type Definition={
  id:string;projectId:string;revision:number;name:string;definitionHash:string;
  query:{mode:'contract-grain'|'detail-join';from:string;asOf:string};
};
export type Listing<T>={items:T[];nextOffset:number|null};
export type DraftTicket={id:string;planHash:string;scopeHash:string;metric:Metric|null;callLimit:number};
type Command={kind:'plan'|'suggest'|'execute'|Control;before?:Run;draft?:DraftTicket;body:{requestId:string;countsVersion?:2;revision?:number;generation?:number;confirmRead?:true;metric?:Metric;callLimit?:number;tool?:Tool;suggestionId?:string;confirm?:true}};

export const canStop=(r:Run)=>['planned','selecting','suggested','paused'].includes(r.state);

export function checked(r:Run,projectId:string,controlled:boolean,previous?:Run) {
  const plan=r.metric?['project.counts','metric.verify']:['project.counts'];
  const done=r.timeline.filter(e=>e.kind==='executed');
  const budget=r.budget;
  if (!validSession(r,controlled) || r.projectId!==projectId || !r.id || r.provider!=='local' ||
      (previous && (r.id!==previous.id || r.revision<previous.revision ||
        r.metric?.definitionHash!==previous.metric?.definitionHash || r.draftScope!==previous.draftScope)) ||
      plan.length!==r.plan.length || r.plan.some((t,i)=>plan[i]!==t) ||
      !Number.isSafeInteger(budget.callLimit) || budget.callLimit<1 || budget.callLimit>(controlled?8:2) || budget.remainingCalls!==budget.callLimit-budget.calls ||
      done.some((e,i)=>e.tool!==plan[i]) ||
      (r.state==='suggested' && (!r.suggestionId || !r.nextTool || r.nextTool!==plan[done.length])) ||
      (r.state==='selecting' && !r.pending)) {
    throw Error('任务或建议与当前项目、版本不符，已暂停操作。');
  }
  return r;
}

// A command is always tied to the run and version the user saw. A lost reply
// triggers a read, never a fresh execution. A manual retry uses the original ID.
export function useAgentRun(projectId:string,controlled:boolean) {
  const base='/projects/'+encodeURIComponent(projectId)+'/agent/'+(controlled?'control-runs':'runs');
  const [run,setRun]=useState<Run|null>(null);
  const [waiting,setWaiting]=useState<Command['kind']|'read'|null>(null);
  const [message,setMessage]=useState('');
  const [replay,setReplay]=useState<Command|null>(null);
  const [historyKey,setHistoryKey]=useState(0);
  const active=useRef<AbortController|null>(null);
  useEffect(()=>()=>active.current?.abort(),[]);
  function start(kind:NonNullable<typeof waiting>) {
    active.current?.abort();
    active.current=new AbortController();
    setWaiting(kind);setReplay(null);setMessage('');
    return active.current.signal;
  }
  function apply(r:Run) {
    setRun(r);setHistoryKey(x=>x+1);
  }
  async function read(id:string,signal:AbortSignal,previous?:Run) {
    const result=await apiGet<{run:Run}>(base+'/'+encodeURIComponent(id),{signal});
    if(result.data.run.id!==id) throw Error('任务编号不符。');
    return checked(result.data.run,projectId,controlled,previous);
  }
  async function select(id:string) {
    if(!id) {
      active.current?.abort();
      setRun(null);setWaiting(null);setReplay(null);setMessage('');
      return;
    }
    const signal=start('read');
    setRun(null);
    try {
      const value=await read(id,signal);
      if(!signal.aborted) apply(value);
    } catch {
      if(!signal.aborted) setMessage('未能取得任务状态，请重新选择记录。');
    } finally {
      if(!signal.aborted) setWaiting(null);
    }
  }
  async function submit(command:Command) {
    const {kind,before,body}=command;
    const interrupt=kind==='pause' || kind==='revoke' || kind==='stop';
    if(waiting && !(interrupt && waiting==='suggest')) return;
    if(before && controlled && (!before.lease || !validSession(before,true) ||
      (kind==='suggest' || kind==='execute' ? !before.lease.canDispatch :
        kind==='plan' || !allowed(before.lease,before.state,kind)))) return;
    if(before && controlled) body.generation=before.lease!.generation;
    const signal=start(kind);
    const uri=command.draft?'/projects/'+encodeURIComponent(projectId)+'/agent/plan-drafts/confirm':before?base+'/'+encodeURIComponent(before.id)+'/'+kind:base;
    try {
      // The suggestion may have already entered the selecting state server-side.
      if(interrupt && before && waiting==='suggest') {
        const actual=await read(before.id,signal,before);
        if(signal.aborted) return;
        if(!canStop(actual) || before.lease?.generation!==actual.lease?.generation) {
          apply(actual);setMessage('控制权已变化，请核对当前状态。');return;
        }
        body.revision=actual.revision;
      }
      const payload=command.draft?{draftId:command.draft.id,planHash:command.draft.planHash,confirmRead:true}:body;
      const {data}=await apiPost<{run:Run;replayed:boolean}>(uri,payload,{signal,timeoutMs:15000});
      if(signal.aborted) return;
      const value=checked(data.run,projectId,controlled,before);
      if(!before && value.metric?.definitionHash!==(command.draft?.metric??body.metric)?.definitionHash) throw Error('指标版本不符。');
      if(command.draft && (value.draftScope!==command.draft.scopeHash || value.budget.callLimit!==command.draft.callLimit)) {
        throw Error('草案的核对范围不符。');
      }
      if(data.replayed) {
        const actual=await read(value.id,signal,value);
        if(!signal.aborted) apply(actual);
      } else apply(value);
    } catch(error) {
      if(signal.aborted) return;
      const e=toApiClientError(error);
      if(before) {
        try {
          const actual=await read(before.id,signal,before);
          if(signal.aborted) return;
          apply(actual);
          if(actual.revision>before.revision) {
            setMessage('已从服务重新取得任务进度，请以时间线为准。');
            return;
          }
        } catch {
          if(signal.aborted) return;
          setRun(null);
        }
      }
      if(e.retryable || e.code==='NETWORK_ERROR' || e.code==='INVALID_RESPONSE') {
        setMessage('未收到确定结果。可重试原请求，或从任务记录重新读取。');
        setReplay(command);
      } else {
        setMessage(e.httpStatus===409?'版本已变化或操作不再适用，请刷新任务或更换指标。':
          '本次操作未确认，请刷新任务并检查项目与指标状态。');
      }
    } finally {
      if(!signal.aborted) setWaiting(null);
    }
  }
  function create(definition:Definition|undefined,callLimit:number,consent:boolean) {
    if(controlled && !consent) return;
    if(definition && definition.projectId!==projectId) return;
    const metric=definition?{definitionId:definition.id,revision:definition.revision,definitionHash:definition.definitionHash}:undefined;
    void submit({kind:'plan',body:{requestId:crypto.randomUUID(),metric,callLimit,countsVersion:2,confirmRead:controlled?true:undefined}});
  }
  function confirmDraft(draft:DraftTicket) {
    if(!controlled || run) return;
    void submit({kind:'plan',draft,body:{requestId:draft.id,confirmRead:true}});
  }
  function suggest() {
    if(!run || (run.state!=='planned' && run.state!=='selecting')) return;
    const body=run.state==='selecting'?run.pending:{requestId:crypto.randomUUID(),revision:run.revision};
    if(body) void submit({kind:'suggest',before:run,body:{requestId:body.requestId,revision:body.revision}});
  }
  function execute() {
    if(!run || run.state!=='suggested' || !run.suggestionId || !run.nextTool) return;
    void submit({kind:'execute',before:run,body:{requestId:crypto.randomUUID(),revision:run.revision,
      tool:run.nextTool,suggestionId:run.suggestionId,confirm:true}});
  }
  function stop() {
    if(run && canStop(run)) void submit({kind:'stop',before:run,body:{requestId:crypto.randomUUID(),revision:run.revision}});
  }
  function control(kind:Control,consent=false) {
    if(!controlled || !run?.lease || !allowed(run.lease,run.state,kind) || (kind==='grant' && !consent)) return;
    void submit({kind,before:run,body:{requestId:crypto.randomUUID(),revision:run.revision,
      generation:run.lease.generation,confirmRead:kind==='grant'?true:undefined}});
  }
  return {run,controlled,base,select,waiting,historyKey,create,confirmDraft,suggest,execute,stop,control,message,retry:replay?()=>void submit(replay):null};
}
