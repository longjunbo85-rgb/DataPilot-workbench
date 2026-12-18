import type {
  A08Metric,A08MetricReceipt,A08RebindPreview,A08Workflow,A08WorkflowAttempt,
  A08WorkflowEvidence,A08WorkflowGroup,A08WorkflowMetric,A08WorkflowNext,PairSource
} from '@datapilot/contracts';
import {affectedBy,evaluateGates,graphFrom} from './workflow-graph.js';
import {identifier,sha} from '../etl/engine.js';
import type {EtlDeps} from '../etl/service.js';
import {goldenA08Metric} from './native-receipts.js';
import {inspectGroupDependencies,type A08Prepared} from './pipeline.js';
import {bad,code,digest,isDigest} from './receipt-view.js';
import {type loadStoredWorkflow} from './workflow-store.js';

export const workflowTaskType='engineering.a08.workflow.metric.v1';
export type StoredWorkflow=ReturnType<typeof loadStoredWorkflow>;
export type InitialMetric={kind:A08Metric;taskId:string};
export type InitialGroup={group:number;tasks:InitialMetric[]};
export type SealedPrepared=A08Prepared&{fault:null};
type Attempt=Omit<A08WorkflowAttempt,'prepared'>&{prepared:SealedPrepared|null};
type LiveGroup=Omit<A08WorkflowGroup,'attempts'>&{attempts:Attempt[]};
type Observation={state:A08WorkflowGroup['state'];reason:string|null;candidate:SealedPrepared|null;candidateFingerprint:string|null};
export type CurrentState={workflow:A08Workflow;groups:LiveGroup[];observations:Map<number,Observation>;paused:boolean};

export const latest=(group:LiveGroup)=>group.attempts.at(-1)??bad();
const unfinished=(attempt:Attempt)=>attempt.metrics.filter(m=>m.status==='pending');
function exactPrepared(data:unknown,group:number,stored:StoredWorkflow):SealedPrepared {
  const p=data as A08Prepared;
  if(!p||p.projectId!==stored.scope.projectId||p.group!==group||p.fault!==null||
    p.fixtureDigest!==stored.scope.fixtureHash||p.dimension?.versionId!==p.query?.leftVersionId||
    p.fact?.versionId!==p.query?.rightVersionId||p.dimension.assetId===p.fact.assetId)return bad();
  identifier(p.query.relationId);identifier(p.dimension.assetId);identifier(p.fact.assetId);
  identifier(p.dimension.versionId);identifier(p.fact.versionId);
  return p as SealedPrepared;
}
function attempt(n:number,selection:A08Metric[],tasks:unknown,ids:Set<string>):Attempt {
  if(!Array.isArray(tasks)||tasks.length!==selection.length)return bad();
  const metrics=tasks.map((t:InitialMetric,i):A08WorkflowMetric=>{
    if(t?.kind!==selection[i]||ids.has(identifier(t.taskId)))return bad();
    ids.add(t.taskId);
    return {...t,status:'pending',receipt:null,reason:null};
  });
  return {number:n,prepared:null,fingerprint:null,approved:false,metrics};
}
function requireFingerprint(raw:unknown){
  if(!isDigest(raw))return bad();
  return raw;
}
const compare= (a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b);
function validateReceipt(raw:unknown,group:number,metric:A08Metric,prepared:SealedPrepared,requestId:string){
  const r=raw as A08MetricReceipt;
  if(!r?.result||!r.native||!r.trace)return bad();
  const {receiptHash,...body}=r,g=goldenA08Metric(group,metric);
  const pins=r.native.versionPins as {left?:PairSource;right?:PairSource}|null;
  if(!isDigest(receiptHash)||sha(JSON.stringify(body))!==receiptHash||
    r.algorithm!=='sqlite-and-ledger-and-fixture-oracle'||r.scanId!==requestId||
    r.result.id!==code(group,metric)||r.result.kind!==metric||r.result.unit!==(metric==='count'?'行':'分')||
    !compare(r.expected,g)||r.result.value!==g.value||!compare(r.result.byCategory,g.byCategory)||
    r.fixtureDigest!==prepared.fixtureDigest||pins?.left?.versionId!==prepared.dimension.versionId||
    pins?.right?.versionId!==prepared.fact.versionId||r.trace.matchedPositions!==1004)return bad();
  return r;
}
function groupOf(groups:LiveGroup[],n:unknown){return groups.find(g=>g.group===n)??bad();}
const failure=(m:A08WorkflowMetric,why:string)=>{
  if(m.status!=='pending')return bad();
  m.status='failed';m.reason=why;
};
function reason(raw:unknown){
  if(typeof raw!=='string'||!raw||raw.length>512)return bad();
  return raw;
}
function chosen(raw:unknown,a:Attempt){
  if(!Array.isArray(raw)||!raw.length||new Set(raw).size!==raw.length)return bad();
  return raw.map(kind=>a.metrics.find(m=>m.kind===kind&&m.status==='pending')??bad());
}
function checkpoint(stored:StoredWorkflow,g:LiveGroup,a:Attempt,head=stored.headHash){
  return digest([stored.scope.scopeHash,head,g.group,a.number,a.fingerprint,a.metrics.map(m=>m.taskId)]);
}
function reduceStored(d:EtlDeps,stored:StoredWorkflow){
  const graph=graphFrom(stored);
  const ids=new Set<string>(),groups:LiveGroup[]=stored.scope.selection.map(s=>({...s,state:'not-prepared',reason:null,attempts:[]}));
  let granted=false,paused=false;
  for(const event of stored.events){
    const p=event.payload;
    switch(event.kind){
      case 'linked':
      case 'created':{
        if(event.revision!==1||!Array.isArray(p.groups)||p.groups.length!==groups.length)return bad();
        groups.forEach((g,i)=>{
          const obj=p.groups as InitialGroup[];
          if(obj[i]?.group!==g.group)return bad();
          g.attempts.push(attempt(1,g.metrics,obj[i].tasks,ids));
        });
        break;
      }
      case 'authorized':
        if(granted)return bad();
        granted=true;paused=false;break;
      case 'paused':
        if(!granted||paused)return bad();
        paused=true;break;
      case 'continued':
        if(!granted||!paused)return bad();
        paused=false;break;
      case 'revoked':
        if(!granted)return bad();
        granted=false;paused=false;
        for(const g of groups){const a=latest(g);if(unfinished(a).length)a.approved=false;}
        break;
      case 'prepared': {
        const g=groupOf(groups,event.group),a=latest(g);
        if(!granted||paused||a.number!==p.attempt||a.approved||a.prepared||unfinished(a).length!==a.metrics.length)return bad();
        a.prepared=exactPrepared(p.prepared,g.group,stored);
        a.fingerprint=requireFingerprint(p.fingerprint);
        break;
      }
      case 'rebound':{
        if(!granted||paused||!Array.isArray(p.groups)||!p.groups.length||
          new Set(p.groups.map(x=>x.group)).size!==p.groups.length)return bad();
        if(graph){
          const affected=affectedBy(graph,p.groups.map(x=>x.group));
          for(const g of groups)if(affected.has(g.group)&&unfinished(latest(g)).length)latest(g).approved=false;
        }
        for(const entry of p.groups){
          const g=groupOf(groups,entry.group),a=latest(g),prior=entry.priorFingerprint;
          const fingerprint=requireFingerprint(entry.fingerprint);
          if(!a.prepared||prior!==a.fingerprint||prior===fingerprint)return bad();
          unfinished(a).forEach(m=>failure(m,'旧尝试未执行，依赖变更后已退役。'));
          const next=attempt(a.number+1,g.metrics,entry.tasks,ids);
          next.prepared=exactPrepared(entry.prepared,g.group,stored);
          if(!compare([a.prepared.dimension,a.prepared.fact],[next.prepared.dimension,next.prepared.fact]))return bad();
          next.fingerprint=fingerprint;
          g.attempts.push(next);
        }
        break;
      }
      case 'approved':{
        const g=groupOf(groups,event.group),a=latest(g);
        if(!granted||paused||a.number!==p.attempt||!a.prepared||a.approved||!unfinished(a).length||
          p.checkpoint!==checkpoint(stored,g,a,event.previousHash))return bad();
        a.approved=true;
        break;
      }
      case 'verified':{
        const g=groupOf(groups,event.group),a=latest(g);
        if(!granted||paused||a.number!==p.attempt||!a.prepared||!a.approved||!Array.isArray(p.receipts))return bad();
        const metrics=chosen(p.receipts.map(x=>x.kind),a);
        if(stored.scope.mode==='individual'&&metrics.length!==1)return bad();
        metrics.forEach((m,i)=>{
          m.receipt=validateReceipt((p.receipts as {receipt:unknown}[])[i]?.receipt,g.group,m.kind,a.prepared!,event.requestId);
          m.status='passed';
        });
        break;
      }
      case 'prepare-failed':
      case 'verify-failed':
      case 'phase-blocked':
      case 'interrupted':{
        const g=groupOf(groups,event.group),a=latest(g);
        if(!granted||paused||a.number!==p.attempt||!unfinished(a).length)return bad();
        const why=reason(p.reason);
        if(event.kind==='interrupted'){
          if(!a.prepared)unfinished(a).forEach(m=>failure(m,why));
          else a.approved=false;
          paused=true;
        }else if(event.kind==='prepare-failed'){
          if(a.prepared)return bad();
          unfinished(a).forEach(m=>failure(m,why));
        }else if(event.kind==='verify-failed'){
          if(!a.prepared||!a.approved)return bad();
          chosen(p.metrics,a).forEach(m=>failure(m,why));
        }else{
          if(!a.prepared||!a.approved)return bad();
          a.approved=false;
        }
        break;
      }
      case 'recovered':{
        if(!granted||!paused)return bad();
        break;
      }
      default:return bad();
    }
  }
  const native=d.db.prepare("SELECT id,state FROM tasks WHERE project_id=? AND type=?").all(stored.scope.projectId,workflowTaskType);
  if(native.length!==ids.size)return bad();
  const byId=new Map(native.map(r=>[r.id,r.state]));
  for(const g of groups)for(const a of g.attempts)for(const m of a.metrics){
    if(byId.get(m.taskId)!==(m.status==='passed'?'verified':m.status==='failed'?'failed':'draft'))return bad();
  }
  return {granted,paused,groups,graph};
}

function observe(d:EtlDeps,p:string,g:LiveGroup):Observation {
  const a=latest(g);
  if(!a.prepared)return a.metrics.every(m=>m.status==='failed')?
    {state:'blocked',reason:a.metrics[0]!.reason,candidate:null,candidateFingerprint:null}:
    {state:'not-prepared',reason:null,candidate:null,candidateFingerprint:null};
  const out=inspectGroupDependencies(d,p,a.prepared,{expectedFingerprint:a.fingerprint!});
  const state=out.state==='reconfirm'?'stale':out.state;
  const candidate=out.proposed?.fault===null?out.proposed as SealedPrepared:null;
  return {state,reason:out.reason,candidate,candidateFingerprint:state==='stale'&&candidate?out.fingerprint:null};
}
function nextReady(stored:StoredWorkflow,groups:LiveGroup[],order?:number[]):A08WorkflowNext|null {
  for(const g of order?order.map(k=>groupOf(groups,k)):groups){
    if(g.heldBy?.length)continue;
    const a=latest(g),metrics=unfinished(a).map(m=>m.kind);
    if(!metrics.length||g.state==='stale'||g.state==='blocked')continue;
    const token=order?checkpoint(stored,g,a):null;
    if(!a.prepared)return {action:'prepare',group:g.group,metrics,checkpoint:token};
    if(!a.approved)return {action:'approve',group:g.group,metrics,checkpoint:checkpoint(stored,g,a)};
    return {action:'verify',group:g.group,metrics:stored.scope.mode==='batch'?metrics:metrics.slice(0,1),checkpoint:token};
  }
  return null;
}
export function projectWorkflow(d:EtlDeps,stored:StoredWorkflow):CurrentState {
  const {scope:sc}=stored;
  const {granted,paused,groups,graph}=reduceStored(d,stored),observations=new Map<number,Observation>();
  let passed=0,failed=0,pending=0,stale=0;
  for(const g of groups){
    const o=observe(d,sc.projectId,g),a=latest(g);
    observations.set(g.group,o);
    g.state=o.state;g.reason=o.reason;
    if(o.state==='stale'||o.state==='blocked'&&a.prepared)stale++;
    pending+=unfinished(a).length;
    failed+=a.metrics.filter(m=>m.status==='failed').length;
  }
  if(graph)evaluateGates(graph,groups);
  for(const g of groups)if(g.state==='current'&&!g.heldBy?.length)passed+=latest(g).metrics.filter(m=>m.status==='passed').length;
  const next=nextReady(stored,groups,graph?.order),state=stored.claim?'interrupted':!granted?'waiting-authorization':paused?'paused':
    next?'ready':stale||failed||pending?'completed-with-issues':'completed';
  const scans=new Set(groups.flatMap(g=>g.attempts.flatMap(a=>a.metrics.flatMap(m=>m.receipt?[m.receipt.scanId]:[])))).size;
  const workflow:A08Workflow={
    version:1,id:sc.id,requestId:sc.requestId,projectId:sc.projectId,template:sc.template,mode:sc.mode,
    selection:sc.selection,scopeHash:sc.scopeHash,headHash:stored.headHash??bad(),synthetic:true,
    state,authority:granted?'granted':'revoked',revision:stored.revision,next:state==='ready'?next:null,
    ...(graph?{graph}:{}),groups,passed,failed,pending,stale,scans,createdAt:sc.createdAt,updatedAt:stored.events.at(-1)?.at??bad()
  };
  return {workflow,groups,observations,paused};
}

export function previewRebind(stored:StoredWorkflow,current:CurrentState,wanted:number[]):A08RebindPreview{
  const groups=wanted.map(group=>{
    const a=latest(groupOf(current.groups,group)),o=current.observations.get(group)??bad();
    return {group,state:o.state,reason:o.reason,priorFingerprint:a.fingerprint,candidateFingerprint:o.candidateFingerprint};
  });
  const allowed=groups.length>0&&groups.every(g=>g.state==='stale'&&g.candidateFingerprint&&g.priorFingerprint!==g.candidateFingerprint);
  return {workflowId:stored.scope.id,revision:stored.revision,groups,token:allowed?
    digest([stored.scope.scopeHash,stored.headHash,stored.revision,groups]):null};
}

export function workflowEvidence(stored:StoredWorkflow,{workflow}:CurrentState):A08WorkflowEvidence {
  const chosen=stored.scope.selection;
  const expectedCount=chosen.filter(g=>g.metrics.includes('count')).length*1000;
  const expectedAmount=chosen.filter(g=>g.metrics.includes('amount')).reduce((sum,g)=>sum+50_050_000+1000*g.group,0);
  let currentCount=0,currentAmount=0n;
  for(const g of workflow.groups)if(g.state==='current'&&!g.heldBy?.length)for(const m of g.attempts.at(-1)?.metrics??[]){
    if(!m.receipt)continue;
    if(m.kind==='count')currentCount+=Number(m.receipt.result.value);else currentAmount+=BigInt(m.receipt.result.value);
  }
  const independentPass=workflow.state==='completed'&&workflow.passed===chosen.reduce((n,g)=>n+g.metrics.length,0)&&
    currentCount===expectedCount&&currentAmount===BigInt(expectedAmount);
  if(workflow.state==='completed'&&!independentPass)return bad();
  return {format:workflow.graph?'datapilot.a08-linked-workflow.evidence.v1':'datapilot.a08-fixed-workflow.evidence.v1',readOnly:true,workflow,
    totals:{expectedCount,expectedAmountFen:String(expectedAmount),currentCount,currentAmountFen:String(currentAmount),independentPass},
    timeline:stored.events.map(e=>({revision:e.revision,kind:e.kind,node:e.node,group:e.group,requestId:e.requestId,
      previousHash:e.previousHash,eventHash:e.eventHash,eventCursor:e.eventCursor,auditId:e.auditId,at:e.at}))};
}
