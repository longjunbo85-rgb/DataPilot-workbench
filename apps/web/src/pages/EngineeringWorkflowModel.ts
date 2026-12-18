
import {useEffect,useRef,useState} from 'react';
import {useNavigate} from 'react-router-dom';
import {apiGet,apiPost,toApiClientError} from '../lib/api';
import {useWorkspace} from '../context/workspace';
import {inspectA08Links,type A08Link,A08_WORKFLOW_TEMPLATE,type A08Metric,type A08Mode,type A08WorkflowSelection,
  type A08Workflow as Awf,type A08WorkflowList as AwfList,type A08WorkflowAction as AwfCommand,
  type A08WorkflowCreate as CreateBody,type A08WorkflowCommand as CommandBody,
  type A08RebindPreview as AwfPreview,type A08WorkflowMutation} from '@datapilot/contracts';
import {a08Groups,a08Uuid} from './A08Model';

export const awfPath='/engineering/a08/workflow';
export const awfRoot='/engineering/a08/workflows';
export const awfState={
  'waiting-authorization':'待授权',ready:'待推进',paused:'已暂停',completed:'已完成',
  'completed-with-issues':'有未通过项',interrupted:'需核对中断',
} as const;
export const awfGroupState={'not-prepared':'待准备',current:'依赖有效',stale:'结果需重跑',blocked:'依赖阻断'} as const;
export const awfCommands=['authorize','advance','approve','pause','continue','revoke','recover','rebind'] as const;
export type {
  A08Workflow as Awf,A08WorkflowAction as AwfCommand,A08WorkflowGroup as AwfGroup,
  A08WorkflowList as AwfList,A08WorkflowMetric as AwfMetric,A08WorkflowNext as AwfNext,
  A08WorkflowSelection as AwfSelectionBatch,A08RebindPreview as AwfPreview,
} from '@datapilot/contracts';
export type AwfSelection=A08WorkflowSelection[number];
type Intent={command:'create';body:CreateBody&{links?:A08Link[]}}|{command:AwfCommand;workflowId:string;body:CommandBody};
export const sha=(v:unknown):v is string=>typeof v==='string'&&/^[0-9a-f]{64}$/.test(v);
const key=(workflowId:string|null)=>'datapilot.a08.workflow.v1.pending.'+(workflowId??'new');
export const awfHref=(id:string)=>awfPath+'?run='+encodeURIComponent(id);
const metric=(m:unknown):m is A08Metric=>m==='count'||m==='amount';
const group=(g:unknown):g is number=>typeof g==='number'&&a08Groups.some(n=>n===g);
const mode=(v:unknown):v is A08Mode=>v==='batch'||v==='individual';
const likeSet=(a:number[],b:number[])=>a.length===b.length&&a.every(x=>b.includes(x));
const likeMetrics=(a:A08Metric[],b:A08Metric[])=>a.length===b.length&&a.every(m=>b.includes(m));
const validOrder=(value:unknown):value is AwfSelection[]=>Array.isArray(value)&&value.length>0&&value.length<=6&&
  value.every(x=>x&&group(x.group)&&Array.isArray(x.metrics)&&x.metrics.length>=1&&x.metrics.length<=2&&x.metrics.every(metric)&&
    x.metrics.length===new Set(x.metrics).size)&&new Set(value.map(x=>x.group)).size===value.length;
const likeSelection=(a:AwfSelection[],b:AwfSelection[])=>a.length===b.length&&a.every(x=>b.some(y=>x.group===y.group&&likeMetrics(x.metrics,y.metrics)));
export const awfCount=(selection:AwfSelection[])=>selection.reduce((n,g)=>n+g.metrics.length,0);
function load(workflowId:string|null):Intent|null {
  try {
    const v=JSON.parse(localStorage.getItem(key(workflowId))??'null') as Intent|null;
    if(!v || !v.body || v.body.confirm!==true || !a08Uuid(v.body.requestId)) return null;
    if(v.command==='create') return !workflowId&&validOrder(v.body.selection)&&mode(v.body.mode)&&
      (!('links' in v.body)||!!inspectA08Links(v.body.selection.map(s=>s.group),v.body.links).graph)?v:null;
    if(!awfCommands.includes(v.command)||v.workflowId!==workflowId||!Number.isSafeInteger(v.body.expectedRevision)||v.body.expectedRevision<1) return null;
    if(v.command==='approve'&&!sha(v.body.checkpoint))return null;
    if(v.command==='rebind'&&(!sha(v.body.token)||!Array.isArray(v.body.groups)||!v.body.groups.length||!v.body.groups.every(group)))return null;
    return v;
  } catch {return null;}
}
function store(workflowId:string|null,v:Intent|null) {
  try {if(v)localStorage.setItem(key(workflowId),JSON.stringify(v));else localStorage.removeItem(key(workflowId));}
  catch { /* durable backend remains usable without DOM storage */ }
}
export function verified(raw:Awf|{workflow:Awf},id?:string) {
  const w=raw && 'workflow' in raw?raw.workflow:raw;
  const fail=()=>{throw Error('工作流与固定模板或已存范围不一致，未显示替代结果。');};
  if(!w||!a08Uuid(w.id)||!a08Uuid(w.projectId)||(id&&w.id!==id)||!w.synthetic||w.version!==1||w.template!==A08_WORKFLOW_TEMPLATE||!a08Uuid(w.requestId)||!sha(w.scopeHash)||!sha(w.headHash)||!mode(w.mode)||
      !Object.hasOwn(awfState,w.state)||!Number.isSafeInteger(w.revision)||w.revision<1||
      !validOrder(w.selection)||!Array.isArray(w.groups)||!w.groups.every(g=>group(g.group)&&
      Object.hasOwn(awfGroupState,g.state)&&Array.isArray(g.attempts)&&Array.isArray(g.metrics)&&g.metrics.every(metric))||
      !likeSet(w.groups.map(g=>g.group),w.selection.map(g=>g.group))||
      w.groups.some(g=>!likeMetrics(g.metrics,w.selection.find(s=>s.group===g.group)!.metrics)))fail();
  if(w.next&&(!['prepare','approve','verify'].includes(w.next.action)||!w.selection.some(g=>g.group===w.next!.group&&
    w.next!.metrics.every(m=>g.metrics.includes(m)))||(w.next.action==='approve'&&!sha(w.next.checkpoint))))fail();
  if(w.graph){
    const checked=inspectA08Links(w.selection.map(s=>s.group),w.graph.links);
    if(!checked.graph||JSON.stringify(checked.graph)!==JSON.stringify(w.graph)||w.next&&!sha(w.next.checkpoint)||
      w.groups.some(g=>g.heldBy?.some(n=>!w.graph!.links.some(e=>e.from===n&&e.to===g.group))))fail();
  }
  return w;
}
function created(w:Awf,intent:Extract<Intent,{command:'create'}>) {
  return w.mode===intent.body.mode&&likeSelection(w.selection,intent.body.selection)&&
    w.requestId===intent.body.requestId&&JSON.stringify(w.graph?.links)===JSON.stringify(intent.body.links);
}
export function verifiedPreview(p:AwfPreview,w:Awf,groups:number[]) {
  if(!p||p.workflowId!==w.id||p.revision!==w.revision||!Array.isArray(p.groups)||
    !likeSet(p.groups.map(g=>g.group),groups)||p.groups.some(g=>(g.priorFingerprint!==null&&!sha(g.priorFingerprint))||
      (g.candidateFingerprint!==null&&!sha(g.candidateFingerprint)))||(p.token!==null&&!sha(p.token)))
    throw Error('预检范围已变化，请读取最新状态并重新核对。');
  return p;
}

export function useEngineeringWorkflow(id:string|null) {
  const {refreshProjects}=useWorkspace();
  const navigate=useNavigate();
  const [workflow,show]=useState<Awf|null>(null);
  const [pending,setPending]=useState<Intent|null>(()=>load(id));
  const [busy,setBusy]=useState('');
  const [notice,setNotice]=useState('');
  const [warning,setWarning]=useState('');
  const [reading,setReading]=useState(!!id);
  const [readError,setReadError]=useState('');
  const [epoch,setEpoch]=useState(0);
  const job=useRef<AbortController|null>(null);
  useEffect(()=>()=>{job.current?.abort();job.current=null;},[]);
  function remember(v:Intent|null) {setPending(v);store(id,v);}
  useEffect(()=>{
    if(!id)return;
    const ctrl=new AbortController();
    setReading(true);setReadError('');
    void apiGet<Awf|{workflow:Awf}>(awfRoot+'/'+encodeURIComponent(id),{signal:ctrl.signal})
      .then(({data})=>{
        const latest=verified(data,id);
        if(!ctrl.signal.aborted)show(prev=>!prev||prev.revision<=latest.revision?latest:prev);
      }).catch(error=>{if(!ctrl.signal.aborted)setReadError(toApiClientError(error).message);})
      .finally(()=>{if(!ctrl.signal.aborted)setReading(false);});
    return()=>ctrl.abort();
  },[id,epoch]);

  function accept(w:Awf,intent:Intent) {
    remember(null);setReadError('');
    if(intent.command==='create'){refreshProjects();navigate(awfHref(w.id));}
    else show(w);
  }
  async function find(a:Intent,signal:AbortSignal) {
    if(a.command==='create') {
      const {data}=await apiGet<AwfList>(awfRoot,{signal});
      const hit=data.items.find(x=>x.requestId===a.body.requestId);
      if(!hit)return false;
      const w=verified(hit);
      if(!created(w,a))throw Error('已存范围与预期范围不一致。');
      if(!signal.aborted)accept(w,a);
      return true;
    }
    const {data}=await apiGet<Awf|{workflow:Awf}>(awfRoot+'/'+encodeURIComponent(a.workflowId),{signal});
    const w=verified(data,a.workflowId);
    if(signal.aborted)return true;
    show(w);setReadError('');
    if(w.revision>a.body.expectedRevision || a.command==='advance'&&w.state==='interrupted'){
      remember(null);
      setNotice(w.state==='interrupted'?'已有一步未落定；只显示持久状态，不重发该命令。':
        '已读到更新的保存状态。没有重发命令，请按最新范围继续。');
      return true;
    }
    return false;
  }
  async function transact(a:Intent,signal:AbortSignal) {
    remember(a);
    const path=a.command==='create'?awfRoot+(a.body.links?'/linked':''):awfRoot+'/'+encodeURIComponent(a.workflowId)+'/'+a.command;
    try{
      const {data}=await apiPost<A08WorkflowMutation>(path,a.body,{signal,timeoutMs:45000});
      if(signal.aborted)return;
      const w=verified(data.workflow,a.command==='create'?undefined:a.workflowId);
      if(a.command==='create'?!created(w,a):w.revision<=a.body.expectedRevision) throw Error('返回内容未能核对原请求。');
      accept(w,a);
      if(data.replayed&&a.command!=='create')setNotice('已取回同一请求的记录，没有再次执行。');
      else if(a.command==='rebind')setNotice('已为勾选组建立新的尝试；旧结果保留。仍要人工确认后才会复算。');
    } catch(error) {
      if(signal.aborted)return;
      const e=toApiClientError(error);
      const unknown=e.retryable||!e.httpStatus||e.code==='INVALID_RESPONSE';
      if(unknown||e.httpStatus===409) {
        try{if(await find(a,signal))return;}catch{/* keep exact intent until a read can confirm */}
      }
      if(signal.aborted)return;
      if(unknown)setWarning('还没核对到原请求。请先读取，或使用同一请求编号取回，不要另发一次。');
      else {remember(null);setWarning(e.message);setEpoch(n=>n+1);}
    }
  }
  function perform(label:string,fn:(signal:AbortSignal)=>Promise<void>) {
    if(job.current)return;
    const c=new AbortController();job.current=c;setBusy(label);setWarning('');setNotice('');
    void fn(c.signal).catch(error=>{if(!c.signal.aborted)setWarning(toApiClientError(error).message);})
      .finally(()=>{if(job.current===c){job.current=null;setBusy('');}});
  }
  function create(selected:AwfSelection[],kind:A08Mode,links?:A08Link[]) {
    if(!id&&!pending&&validOrder(selected)&&mode(kind))perform('create',signal=>transact({command:'create',
      body:{selection:selected,mode:kind,confirm:true,requestId:crypto.randomUUID(),...(links?{links}:{})}},signal));
  }
  function change(command:AwfCommand,opt?:Pick<CommandBody,'checkpoint'|'groups'|'token'>) {
    if(!workflow||pending||reading||readError)return;
    if(command==='approve' && (!sha(opt?.checkpoint)||workflow.next?.checkpoint!==opt.checkpoint))return;
    if(command==='rebind' && (!opt?.groups?.length||!sha(opt.token)))return;
    perform(command,signal=>transact({command,workflowId:workflow.id,body:{
      ...opt,...(command==='advance'&&workflow.graph&&workflow.next?.checkpoint?{checkpoint:workflow.next.checkpoint}:{}),
      requestId:crypto.randomUUID(),expectedRevision:workflow.revision,confirm:true,
    }},signal));
  }
  return {workflow,pending,busy,notice,warning,reading,readError,create,change,
    refresh:()=>setEpoch(n=>n+1),
    recover:()=>pending&&perform('read',async signal=>{
      if(!await find(pending,signal)&&!signal.aborted)setWarning('未找到新的保存点；可以再读或用同一请求编号取回。');
    }),
    replay:()=>pending&&perform('retry',signal=>transact(pending,signal))};
}
