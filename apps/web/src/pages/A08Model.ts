
import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { A08_TEMPLATE, type A08Run, type A08RunList } from '@datapilot/contracts';
export type { A08RunList } from '@datapilot/contracts';
import { useWorkspace } from '../context/workspace';
import { apiGet, apiPost, toApiClientError } from '../lib/api';

export const a08Root='/engineering/a08/runs';
export const a08Groups=[1,2,3,4,5,6] as const;
export const a08Modes={batch:'批量核验',individual:'逐指标核验'} as const;
export const a08Faults={
  'missing-shard':{name:'缺失分片',description:'指定组缺少事实分片，不得按剩余行数验收。'},
  'duplicate-dimension':{name:'重复维键',description:'指定组遇到非唯一维键，不得让 JOIN 放大。'},
  'signature-change':{name:'签认变化',description:'指定组的已签口径发生变化，旧输入不得继续使用。'},
  'same-total-wrong-group':{name:'总额相同、分类错误',description:'总数和总额不变也不能通过，必须核对每一类。'},
} as const;
export const a08States={active:'待推进',cancelled:'已停止',completed:'验收通过','completed-with-issues':'有未通过项'} as const;
export type A08Mode=keyof typeof a08Modes;
export type A08FaultKind=keyof typeof a08Faults;
export type A08GroupNumber=typeof a08Groups[number];
export type A08Fault={kind:A08FaultKind;group:A08GroupNumber};
type MoveKind='advance'|'cancel'|'resume'|'revoke';
type Stage={op:'create';requestId:string;mode:A08Mode;fault?:A08Fault} |
  {op:MoveKind;requestId:string;runId:string;expectedRevision:number;confirm?:true};
const scope=(projectId:string|null,runId:string|null)=>'datapilot.a08.pending:'+(projectId??'workspace')+':'+(runId??'new');
const object=(v:unknown):v is Record<string,unknown>=>!!v && typeof v==='object' && !Array.isArray(v);
export const a08Uuid=(v:unknown):v is string=>typeof v==='string' && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(v);
export const a08GroupCode=(n:number)=>'G'+String(n).padStart(2,'0');
export const a08Path=(projectId:string|null,runId?:string)=>projectId?'/projects/'+encodeURIComponent(projectId)+'/training?view=a08'+(runId?'&run='+encodeURIComponent(runId):''):'/engineering/a08';

function safelyRead(key:string,runId:string|null):Stage|null {
  try {
    const a:unknown=JSON.parse(localStorage.getItem(key)??'null');
    if(!object(a) || !a08Uuid(a.requestId)) return null;
    if(a.op==='create' && !runId && (a.mode==='batch' || a.mode==='individual')) {
      if(a.fault!==undefined && (!object(a.fault) || typeof a.fault.kind!=='string' ||
        !Object.hasOwn(a08Faults,a.fault.kind) || !a08Groups.includes(a.fault.group as A08GroupNumber))) return null;
      return a as Stage;
    }
    if((a.op==='advance'||a.op==='cancel'||a.op==='resume'||a.op==='revoke') && runId &&
      a.runId===runId && Number.isSafeInteger(a.expectedRevision) && Number(a.expectedRevision)>=0 &&
      (a.confirm===undefined || a.op==='resume' && a.confirm===true)) return a as Stage;
  } catch { /* 存储禁用或格式过期时只能重新读取运行。 */ }
  return null;
}
function persist(key:string,a:Stage|null) {
  try { if(a) localStorage.setItem(key,JSON.stringify(a)); else localStorage.removeItem(key); } catch { /* no local dependency */ }
}
function matchesCreate(run:A08Run,a:Extract<Stage,{op:'create'}>) {
  return run.requestId===a.requestId && run.mode===a.mode && (!run.fault&&!a.fault ||
    run.fault?.kind===a.fault?.kind && run.fault?.group===a.fault?.group);
}
function verify(run:A08Run,projectId?:string,runId?:string) {
  const invalid=()=>{throw Error('运行记录与当前合成案例不一致，未展示结果。');};
  if(!run || !a08Uuid(run.id) || !a08Uuid(run.projectId) || !a08Uuid(run.requestId) ||
      run.synthetic!==true || run.version!==1 || run.template!==A08_TEMPLATE || !/^[a-f0-9]{64}$/.test(run.scopeHash) || (projectId && run.projectId!==projectId) || (runId && run.id!==runId) ||
      !Object.hasOwn(a08Modes,run.mode) || !Object.hasOwn(a08States,run.state) ||
      !Number.isSafeInteger(run.revision) || run.revision<0 || !Array.isArray(run.groups) ||
      !Array.isArray(run.tasks) || run.tasks.length!==12 || run.groups.length!==6 ||
      !a08Groups.every(n=>run.groups.some(g=>g.group===n) && ['count','amount'].every(m=>run.tasks.some(t=>
        t.group===n && t.metric===m && t.id==='A08-'+a08GroupCode(n)+'-'+m.toUpperCase() && a08Uuid(t.taskId) &&
        (t.status==='passed'?!!t.receipt && t.receipt.result.id===t.id && t.receipt.result.kind===m &&
          /^[a-f0-9]{64}$/.test(t.receipt.receiptHash):!t.receipt && (t.status==='pending'||t.status==='failed'))))) ||
      run.passed!==run.tasks.filter(t=>t.status==='passed').length || run.failed!==run.tasks.filter(t=>t.status==='failed').length ||
      run.pending!==12-run.passed-run.failed || (run.authority!=='granted' && run.authority!=='revoked') ||
      (run.fault && (!Object.hasOwn(a08Faults,run.fault.kind) || !a08Groups.includes(run.fault.group as A08GroupNumber)))) invalid();
  return run;
}

export function useA08(projectId:string|null,runId:string|null) {
  const { refreshProjects }=useWorkspace();
  const navigate=useNavigate();
  const key=scope(projectId,runId);
  const [run,setRun]=useState<A08Run|null>(null);
  const [read,setRead]=useState(0);
  const [reading,setReading]=useState(!!runId);
  const [busy,setBusy]=useState<'write'|'series'|'read'|null>(null);
  const [queued,setQueued]=useState(false);
  const [notice,setNotice]=useState('');
  const [readError,setReadError]=useState('');
  const [pending,setPending]=useState<Stage|null>(()=>safelyRead(key,runId));
  const operation=useRef<AbortController|null>(null);
  const onStop=useRef<'cancel'|'revoke'|null>(null);
  useEffect(()=>()=>{operation.current?.abort();operation.current=null;},[]);
  useEffect(()=>{
    if(!runId) return;
    const controller=new AbortController();
    setReading(true);setReadError('');
    void apiGet<A08Run>(a08Root+'/'+encodeURIComponent(runId),{signal:controller.signal}).then(({data})=>{
      const latest=verify(data,projectId??undefined,runId);
      if(!controller.signal.aborted) setRun(before=>!before || latest.revision>=before.revision?latest:before);
    }).catch(e=>{
      if(!controller.signal.aborted) setReadError(toApiClientError(e).message);
    }).finally(()=>{if(!controller.signal.aborted) setReading(false);});
    return ()=>controller.abort();
  },[projectId,runId,read]);
  function remember(a:Stage|null) {setPending(a);persist(key,a);}
  function accept(s:A08Run,a:Stage) {
    remember(null);
    if(a.op==='create') {
      refreshProjects();
      navigate(a08Path(s.projectId,s.id));
    } else setRun(s);
  }
  async function find(a:Stage,signal:AbortSignal) {
    if(a.op==='create') {
      const list=(await apiGet<A08RunList>(a08Root,{signal})).data;
      const candidate=list.items.find(x=>x.requestId===a.requestId);
      if(!candidate) return false;
      const hit=verify((await apiGet<A08Run>(a08Root+'/'+encodeURIComponent(candidate.id),{signal})).data,candidate.projectId,candidate.id);
      if(!matchesCreate(hit,a)) throw Error('创建回执与本次请求不一致。');
      if(!signal.aborted) accept(hit,a);
      return true;
    }
    const latest=verify((await apiGet<A08Run>(a08Root+'/'+encodeURIComponent(a.runId),{signal})).data,projectId??undefined,a.runId);
    if(!signal.aborted) setRun(latest);
    if(latest.revision<=a.expectedRevision) {
      if(a.op==='advance' && latest.interrupted && !signal.aborted) {
        remember(null);
        setNotice('上一步尚未落定。不会重发；旧进程退出后，可明确确认恢复。');
        return true;
      }
      return false;
    }
    if(!signal.aborted) {
      remember(null);
      setNotice('已读取服务端较新的保存点。未重发上次请求，请按当前记录继续。');
    }
    return true;
  }
  async function apply(a:Stage,signal:AbortSignal) {
    remember(a);
    try {
      const url=a.op==='create'?a08Root:a08Root+'/'+encodeURIComponent(a.runId)+'/'+a.op;
      const payload=a.op==='create'?{mode:a.mode,fault:a.fault,confirm:true,requestId:a.requestId}:
        {expectedRevision:a.expectedRevision,requestId:a.requestId,confirm:a.confirm};
      const {data}=await apiPost<{run:A08Run;replayed:boolean}>(url,payload,{signal,timeoutMs:45000});
      if(signal.aborted) return null;
      const latest=verify(data.run,a.op==='create'?undefined:projectId??undefined,a.op==='create'?undefined:a.runId);
      if(a.op==='create'?(!matchesCreate(latest,a) || latest.projectId===projectId):latest.revision<=a.expectedRevision) {
        throw Error('无法核定本次保存点。');
      }
      accept(latest,a);
      if(data.replayed && a.op!=='create') setNotice('已取回原请求记录，未重复执行。');
      return latest;
    } catch(error) {
      if(signal.aborted) return null;
      const e=toApiClientError(error);
      const uncertain=e.retryable || !e.httpStatus || e.code==='INVALID_RESPONSE';
      if(uncertain || e.httpStatus===409) {
        try { if(await find(a,signal)) return null; } catch { /* 仍未能核对，只允许读或原请求。 */ }
      }
      if(!signal.aborted) {
        if(uncertain) setNotice('未核对到这次保存。先检查服务端记录；不要新开同一步。');
        else {remember(null);setNotice(e.message);}
      }
      return null;
    }
  }
  function start(kind:'write'|'series'|'read', fn:(signal:AbortSignal)=>Promise<void>) {
    if(operation.current) return;
    const c=new AbortController();operation.current=c;
    setNotice('');setBusy(kind);
    void fn(c.signal).catch(error=>{
      if(!c.signal.aborted) setNotice(toApiClientError(error).message);
    }).finally(()=>{
      if(operation.current===c) {
        operation.current=null;onStop.current=null;setQueued(false);setBusy(null);
      }
    });
  }
  const request=(s:A08Run,op:MoveKind,confirm?:true):Stage=>({op,requestId:crypto.randomUUID(),runId:s.id,expectedRevision:s.revision,confirm});
  function create(mode:A08Mode,fault?:A08Fault) {
    if(!pending && !runId) start('write',async signal=>{await apply({op:'create',requestId:crypto.randomUUID(),mode,fault},signal);});
  }
  function move(op:MoveKind,confirm?:true) {
    if(!run || pending || reading) return;
    start('write',async signal=>{await apply(request(run,op,confirm),signal);});
  }
  function series() {
    if(!run || pending || reading || run.state!=='active') return;
    start('series',async signal=>{
      let live:A08Run|null=run;
      // Bounded fixed case, not a background scheduler. Each boundary is durable.
      for(let i=0;i<24 && live?.state==='active' && live.next && !signal.aborted;i++) {
        if(onStop.current) {await apply(request(live,onStop.current),signal);return;}
        live=await apply(request(live,'advance'),signal);
      }
      if(onStop.current && live?.state==='active' && !signal.aborted) await apply(request(live,onStop.current),signal);
      else if(live?.state==='active' && !!live.next && !signal.aborted) setNotice('连续核验已到步数上限，未自动提交下一步。');
    });
  }
  function stop(op:'cancel'|'revoke') {
    if(busy==='series') {onStop.current=op;setQueued(true);return;}
    move(op);
  }
  return {run,reading,readError,notice,pending,busy,queued,create,move,series,stop,
    refresh:()=>setRead(n=>n+1),
    resolve:()=>pending && start('read',async signal=>{
      if(!await find(pending,signal) && !signal.aborted) setNotice('还没有新的保存点。可稍后复查，或明确使用同一请求编号。');
    }),
    replay:()=>pending && start('write',async signal=>{await apply(pending,signal);}),
  };
}
