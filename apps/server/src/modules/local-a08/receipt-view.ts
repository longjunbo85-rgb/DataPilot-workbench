import type {
  A08Authority,A08Diagnostic,A08Evidence,A08FaultKind,A08Group,A08Metric,A08MetricReceipt,
  A08Mode,A08Next,A08Run,A08Source,A08State,A08Task,A08TaskState
} from '@datapilot/contracts';
import {A08_TEMPLATE,isIsoUtcDateTime} from '@datapilot/contracts';
import {withReadTransaction} from '../../db/transaction.js';
import {AppError} from '../../errors.js';
import {identifier,sha,stale} from '../etl/engine.js';
import type {EtlDeps} from '../etl/service.js';
import type {A08Prepared} from './pipeline.js';

export const metricKinds=['count','amount'] as const;
export const taskType='engineering.a08.metric.v1';
export const threshold=24;
export const codes=['missing-shard','duplicate-dimension','signature-change','same-total-wrong-group'] as const;
export const digest=(v:unknown)=>sha(JSON.stringify(v));
export const isDigest=(v:unknown):v is string=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
export const code=(k:number,m:A08Metric)=>'A08-G0'+k+'-'+m.toUpperCase();
export const bad=():never=>stale('A08 已保存范围或回执不能通过校验，未使用其他项目替代。');
const absent=():never=>{throw new AppError(404,'ROUTE_NOT_FOUND','没有该 A08 合成运行。');};
export type RunRow={id:string;projectId:string;requestId:string;createHash:string;scopeHash:string;mode:A08Mode;
  faultKind:A08FaultKind|null;faultGroup:number|null;revision:number;state:A08State;authority:A08Authority;
  inFlight:string|null;inFlightPid:number|null;createdAt:string;updatedAt:string};
type RawTask={id:string;taskId:string;groupNo:number;metric:A08Metric;status:A08TaskState;
  json:string|null;hash:string|null;reason:string|null;at:string|null;nativeType:string;nativeState:string};
type RawGroup={groupNo:number;status:A08Group['status'];json:string|null;hash:string|null;diag:string|null;reason:string|null};
export const runProjection=`SELECT id,project_id AS projectId,request_id AS requestId,create_hash AS createHash,scope_hash AS scopeHash,
  mode,fault_kind AS faultKind,fault_group AS faultGroup,revision,state,authority,in_flight_id AS inFlight,in_flight_pid AS inFlightPid,
  created_at AS createdAt,updated_at AS updatedAt FROM engineering_a08_runs`;
const projectFor=(d:EtlDeps,p:string)=>{
  const proj=d.projects.findById(identifier(p));
  if(!proj||proj.id!==p||proj.directoryName!=='project-'+p||proj.restoredFromBackupId!==null)return bad();
  return proj;
};
export function scopeRow(d:EtlDeps,id:string):RunRow{
  const row=d.db.prepare(runProjection+' WHERE id=?').get(identifier(id)) as unknown as RunRow|undefined;
  if(!row)return absent();
  projectFor(d,row.projectId);
  const fault=row.faultKind?{kind:row.faultKind,group:row.faultGroup}:null;
  if(![row.createHash,row.scopeHash].every(isDigest)||!Number.isSafeInteger(row.revision)||row.revision<1||row.revision>1000||
    !isIsoUtcDateTime(row.createdAt)||!isIsoUtcDateTime(row.updatedAt)||
    row.scopeHash!==digest([A08_TEMPLATE,row.id,row.projectId,row.requestId,row.mode,fault,row.createHash]))return bad();
  return row;
}
export function assertProjectActive(d:EtlDeps,row:RunRow){
  if(projectFor(d,row.projectId).status!=='active')throw new AppError(409,'PROJECT_ARCHIVED','归档合成项目不可继续开发或核验。');
}
function source(x:A08Source):A08Source{
  if(!x||identifier(x.assetId)!==x.assetId||identifier(x.versionId)!==x.versionId||identifier(x.batchId)!==x.batchId)return bad();
  return x;
}
function decodePrep(row:RawGroup,p:string):A08Prepared|null{
  if(!row.json){if(row.status==='prepared'||row.hash)return bad();return null;}
  if(!row.hash||sha(row.json)!==row.hash)return bad();
  const prep=JSON.parse(row.json) as A08Prepared;
  if(prep.projectId!==p||prep.group!==row.groupNo||!isDigest(prep.fixtureDigest))return bad();
  source(prep.dimension);source(prep.fact);
  if(prep.dimension.versionId===prep.fact.versionId||identifier(prep.query.relationId)!==prep.query.relationId||
    prep.query.leftVersionId!==prep.dimension.versionId||prep.query.rightVersionId!==prep.fact.versionId)return bad();
  return prep;
}
const groupColumns=`SELECT group_no AS groupNo,status,prepared_json AS json,prepared_hash AS hash,diagnostic_json AS diag,
  reason FROM engineering_a08_groups WHERE run_id=?`;
export function prepared(d:EtlDeps,row:RunRow,group:number){
  const found=d.db.prepare(groupColumns+' AND group_no=?').get(row.id,group) as unknown as RawGroup|undefined;
  if(!found||found.status!=='prepared')return bad();
  const prep=decodePrep(found,row.projectId);
  if(!prep)return bad();
  return prep;
}
function groupsOf(d:EtlDeps,row:RunRow):A08Group[]{
  const list=d.db.prepare(groupColumns+' ORDER BY group_no').all(row.id) as unknown as RawGroup[];
  if(list.length!==6)return bad();
  return list.map((g,i)=>{
    if(g.groupNo!==i+1)return bad();
    const x=decodePrep(g,row.projectId),diagnostic=g.diag?JSON.parse(g.diag) as A08Diagnostic:null;
    if(diagnostic&&(diagnostic.group!==g.groupNo||typeof diagnostic.nativeCode!=='string'))return bad();
    return {group:g.groupNo,status:g.status,fixtureDigest:x?.fixtureDigest??null,
      dimension:x?.dimension??null,fact:x?.fact??null,relationshipId:x?.query.relationId??null,
      diagnostic,reason:g.reason};
  });
}
type ReceiptBody=Omit<A08MetricReceipt,'receiptHash'>;
function task(r:RawTask):A08Task{
  const shared={id:r.id,taskId:identifier(r.taskId),group:r.groupNo,metric:r.metric,status:r.status,
    reason:r.reason,finishedAt:r.at};
  if(r.id!==code(r.groupNo,r.metric)||r.nativeType!==taskType||
    r.nativeState!==(r.status==='passed'?'verified':r.status==='failed'?'failed':'draft'))return bad();
  if(r.status==='passed'){
    if(!r.hash||!r.json||sha(r.json)!==r.hash)return bad();
    const body=JSON.parse(r.json) as ReceiptBody;
    if(body.result.id!==r.id||body.result.kind!==r.metric||!isDigest(body.fixtureDigest)||!isDigest(body.scanFingerprint)||
      !isDigest(body.traceDigest)||!isDigest(body.result.fingerprint)||body.result.value!==body.expected.value||
      JSON.stringify(body.result.byCategory)!==JSON.stringify(body.expected.byCategory))return bad();
    return {...shared,receipt:{...body,receiptHash:r.hash}};
  }
  if(r.hash||r.json)return bad();
  return {...shared,receipt:null};
}
function tasksOf(d:EtlDeps,row:RunRow):A08Task[]{
  const list=d.db.prepare(`SELECT m.code AS id,m.task_id AS taskId,m.group_no AS groupNo,m.metric,m.status,m.receipt_json AS json,
    m.receipt_hash AS hash,m.reason,m.finished_at AS at,t.state AS nativeState,t.type AS nativeType
    FROM engineering_a08_tasks m JOIN tasks t ON t.id=m.task_id AND t.project_id=m.project_id
    WHERE m.run_id=? AND m.project_id=? ORDER BY m.group_no,CASE m.metric WHEN 'count' THEN 0 ELSE 1 END`)
    .all(row.id,row.projectId) as unknown as RawTask[];
  if(list.length!==12)return bad();
  return list.map(task);
}
export function nextIn(run:Pick<A08Run,'mode'|'groups'|'tasks'>):A08Next|null{
  const first=run.tasks.find(t=>t.status==='pending');
  if(!first)return null;
  const metrics=(run.tasks.filter(t=>t.group===first.group&&t.status==='pending').map(t=>t.metric));
  const phase=run.groups[first.group-1]?.status;
  if(phase==='failed'||!phase)return bad();
  return {group:first.group,action:phase==='pending'?'prepare':'verify',
    metrics:phase==='pending'||run.mode==='batch'?metrics:metrics.slice(0,1)};
}
export function runView(d:EtlDeps,row:RunRow):A08Run{
  const groups=groupsOf(d,row),tasks=tasksOf(d,row);
  const {id,projectId,requestId,mode,state,authority,revision,scopeHash,createdAt,updatedAt}=row;
  const fault=row.faultKind?{kind:row.faultKind,group:row.faultGroup!}:null;
  const passed=tasks.filter(t=>t.status==='passed').length,failed=tasks.filter(t=>t.status==='failed').length;
  const pending=tasks.length-passed-failed;
  if((state==='completed'||state==='completed-with-issues')!==!pending||
    state==='completed'&&failed||state==='completed-with-issues'&&!failed||
    groups.some(g=>g.status==='failed'&&tasks.some(t=>t.group===g.group&&t.status==='pending')))return bad();
  return {version:1,template:A08_TEMPLATE,id,projectId,requestId,mode,fault,state,authority,revision,synthetic:true,
    scopeHash,createdAt,updatedAt,groups,tasks,next:nextIn({mode,groups,tasks}),
    interrupted:row.inFlight!==null,passed,failed,pending,scans:new Set(tasks.flatMap(t=>t.receipt?[t.receipt.scanId]:[])).size};
}
export function getRun(d:EtlDeps,id:string){
  return withReadTransaction(d.db,()=>runView(d,scopeRow(d,id)));
}
export function listRuns(d:EtlDeps,p:string|undefined){
  if(p!==undefined)identifier(p);
  return withReadTransaction(d.db,()=>{
    const found=d.db.prepare('SELECT id FROM engineering_a08_runs WHERE (? IS NULL OR project_id=?) ORDER BY updated_at DESC,id LIMIT ?')
      .all(p??null,p??null,threshold+1);
    return {items:found.slice(0,threshold).map(r=>runView(d,scopeRow(d,identifier(r.id)))),
      limited:found.length>threshold,synthetic:true as const};
  });
}
export function evidence(d:EtlDeps,id:string):A08Evidence{
  return withReadTransaction(d.db,()=>{
    const run=runView(d,scopeRow(d,id));
    const commands=d.db.prepare(`SELECT revision,command,request_id AS requestId,at,event_cursor AS eventCursor,audit_id AS auditId,status
      FROM engineering_a08_commands WHERE run_id=? AND status<>'reserved' ORDER BY revision,at`).all(run.id);
    const count=run.tasks.filter(t=>t.metric==='count'&&t.receipt).reduce((n,t)=>n+Number(t.receipt!.result.value),0);
    const money=run.tasks.filter(t=>t.metric==='amount'&&t.receipt).reduce((n,t)=>n+BigInt(t.receipt!.result.value),0n);
    const independentPass=run.state==='completed'&&run.passed===12&&count===6000&&money===300321000n;
    if(run.state==='completed'&&!independentPass)return bad();
    return {format:'datapilot.a08-evidence.v1',run,totals:{expectedRows:6000,expectedAmountFen:'300321000',passedRows:count,
      passedAmountFen:String(money),independentPass},requests:commands as unknown as A08Evidence['requests'],readOnly:true};
  });
}
