import {
  isIsoUtcDateTime,type A08Metric,type A08Mode
} from '@datapilot/contracts';
import {AppError} from '../../errors.js';
import {identifier,invalid,object,sha,stale} from '../etl/engine.js';
import type {EtlDeps} from '../etl/service.js';

type Deps=Pick<EtlDeps,'db'|'projects'>;
type Payload=Record<string,unknown>;
export const WORKFLOW_TEMPLATE_ID='datapilot.engineering-a08.fixed-workflow.v1' as const;
export const WORKFLOW_STORE_LIMITS={events:256,eventBytes:128*1024,historyBytes:4*1024*1024,list:24} as const;
export type WorkflowSelection=Array<{group:number;metrics:A08Metric[]}>;
export type WorkflowScope={
  id:string;projectId:string;template:typeof WORKFLOW_TEMPLATE_ID;mode:A08Mode;selection:WorkflowSelection;
  fixtureHash:string;requestId:string;requestHash:string;createdAt:string;scopeHash:string;
};
export type WorkflowEvent<E extends Payload=Payload>={
  workflowId:string;projectId:string;revision:number;requestId:string;requestHash:string;kind:string;node:string|null;group:number|null;
  payload:E;previousHash:string;eventHash:string;eventCursor:number;auditId:string;at:string;
};
export type WorkflowClaim={
  workflowId:string;projectId:string;requestId:string;requestHash:string;expectedRevision:number;action:'prepare'|'verify';
  group:number;pid:number;at:string;
};
export type StoredWorkflow<E extends Payload=Payload>={
  scope:WorkflowScope;revision:number;headHash:string;events:WorkflowEvent<E>[];claim:WorkflowClaim|null;
};
type RawScope=Omit<WorkflowScope,'selection'>&{selection:string};
type RawEvent=Omit<WorkflowEvent,'payload'>&{payload:string;payloadHash:string};
type Draft<E extends Payload=Payload>={
  expectedRevision:number;requestId:string;requestHash:string;kind:string;node?:string|null;group?:number|null;
  payload:E;eventCursor:number;auditId:string;at?:string;claim?:'settle'|'recover';
};
const scopes=`SELECT id,project_id AS projectId,template,mode,selection_json AS selection,fixture_hash AS fixtureHash,
  scope_hash AS scopeHash,create_request_id AS requestId,create_request_hash AS requestHash,created_at AS createdAt
  FROM engineering_a08_workflows`;
const events=`SELECT workflow_id AS workflowId,project_id AS projectId,revision,request_id AS requestId,
  request_hash AS requestHash,kind,node,group_no AS [group],payload_json AS payload,payload_hash AS payloadHash,
  previous_hash AS previousHash,event_hash AS eventHash,event_cursor AS eventCursor,audit_id AS auditId,recorded_at AS at
  FROM engineering_a08_workflow_events`;
const claims=`SELECT workflow_id AS workflowId,project_id AS projectId,request_id AS requestId,request_hash AS requestHash,
  expected_revision AS expectedRevision,action,group_no AS [group],pid,recorded_at AS at FROM engineering_a08_workflow_claims`;
const hash=(v:unknown):v is string=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const digest=(v:unknown)=>sha(JSON.stringify(v));
const positive=(v:unknown):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=1;
const isGroup=(g:unknown):g is number=>positive(g)&&g<=6;
const kindName=(k:unknown):k is string=>typeof k==='string'&&/^[a-z][a-z0-9.-]{0,47}$/.test(k);
const missing=():never=>{throw new AppError(404,'ROUTE_NOT_FOUND','当前项目中没有该固定合成工作流。');};
const invalidProof=():never=>stale('此合成工作流的来源、修订或回执指纹无法核对。');
const optimistic=():never=>{throw new AppError(409,'REVISION_CONFLICT','工作流已变更，取回最新修订后再操作。');};
const oneRequest=():never=>{throw new AppError(409,'IDEMPOTENCY_KEY_REUSED','这个请求编号已用于另一项工作流操作。');};
const writeGuard=(d:Deps)=>{
  if(!d.db.isTransaction)throw Error('A08 workflow persistence requires a caller-owned write transaction');
};
function project(d:Deps,p:string,writable=false) {
  const read=d.projects.findById(identifier(p));
  if(!read||read.id!==p||read.directoryName!=='project-'+p||read.restoredFromBackupId!==null)return missing();
  if(writable&&read.status!=='active')throw new AppError(409,'PROJECT_ARCHIVED','归档合成项目仅可查阅回执。');
  return read;
}

export function workflowSelection(raw:unknown):WorkflowSelection{
  if(!Array.isArray(raw)||raw.length<1||raw.length>6)invalid('请选择 1 至 6 组合成指标。');
  const selected=raw.map(x=>{
    const v=object(x,['group','metrics']);
    if(!isGroup(v.group)||!Array.isArray(v.metrics)||v.metrics.length<1||v.metrics.length>2||
      new Set(v.metrics).size!==v.metrics.length||v.metrics.some(m=>m!=='count'&&m!=='amount'))invalid('组号、指标种类或重复选择无效。');
    return {group:v.group,metrics:(['count','amount'] as const).filter(m=>(v.metrics as unknown[]).includes(m))};
  }).sort((a,b)=>a.group-b.group);
  if(new Set(selected.map(x=>x.group)).size!==selected.length)invalid('同一组不能重复。请一次勾选该组所需指标。');
  return selected;
}
function scopeDigest(s:Omit<WorkflowScope,'scopeHash'>){
  return digest([s.template,s.id,s.projectId,s.mode,s.selection,s.fixtureHash,s.requestId,s.requestHash,s.createdAt]);
}
function eventDigest(r:Omit<RawEvent,'eventHash'|'payload'>){
  return digest([r.workflowId,r.projectId,r.revision,r.requestId,r.requestHash,r.kind,r.node,r.group,
    r.payloadHash,r.previousHash,r.eventCursor,r.auditId,r.at]);
}
function verifiedScope(d:Deps,r:RawScope):WorkflowScope{
  try{
    const {selection:body,...meta}=r,selection=workflowSelection(JSON.parse(body)),record={...meta,selection};
    if(JSON.stringify(selection)!==body||r.template!==WORKFLOW_TEMPLATE_ID||!hash(r.fixtureHash)||!hash(r.scopeHash)||
      !hash(r.requestHash)||!isIsoUtcDateTime(r.createdAt)||(r.mode!=='batch'&&r.mode!=='individual')||
      identifier(r.id)!==r.id||identifier(r.requestId)!==r.requestId||scopeDigest(record)!==r.scopeHash)return invalidProof();
    project(d,r.projectId);
    return record;
  }catch{return invalidProof();}
}
export function getWorkflowScope(d:Deps,id:string,p?:string):WorkflowScope{
  const x=d.db.prepare(scopes+' WHERE id=? AND (? IS NULL OR project_id=?)')
    .get(identifier(id),p!==undefined?identifier(p):null,p??null) as unknown as RawScope|undefined;
  return x?verifiedScope(d,x):missing();
}
export function listStoredWorkflows(d:Deps,p?:string){
  if(p!==undefined)identifier(p);
  const n=WORKFLOW_STORE_LIMITS.list;
  const rows=d.db.prepare(scopes+' WHERE (? IS NULL OR project_id=?) ORDER BY created_at DESC,id LIMIT ?')
    .all(p??null,p??null,n+1) as unknown as RawScope[];
  return {items:rows.slice(0,n).map(x=>verifiedScope(d,x)),limited:rows.length>n};
}

function payload(raw:unknown){
  if(!raw||typeof raw!=='object'||Array.isArray(raw))return invalidProof();
  return raw as Payload;
}
function foldEvent<E extends Payload>(scope:WorkflowScope,previousHash:string,i:number,r:RawEvent):WorkflowEvent<E>{
  const {payload:body,payloadHash,eventHash,...fields}=r;
  if(r.workflowId!==scope.id||r.projectId!==scope.projectId||r.revision!==i+1||r.previousHash!==previousHash||
    !hash(r.requestHash)||!hash(payloadHash)||!hash(eventHash)||!positive(r.eventCursor)||!isIsoUtcDateTime(r.at)||
    !kindName(r.kind)||r.node!==null&&!kindName(r.node)||
    r.group!==null&&!scope.selection.some(g=>g.group===r.group)||
    identifier(r.requestId)!==r.requestId||identifier(r.auditId)!==r.auditId||Buffer.byteLength(body)>WORKFLOW_STORE_LIMITS.eventBytes||
    sha(body)!==payloadHash||eventDigest({...fields,payloadHash})!==eventHash||
    i===0&&(r.requestId!==scope.requestId||r.requestHash!==scope.requestHash))return invalidProof();
  return {...fields,eventHash,payload:payload(JSON.parse(body)) as E};
}
function readClaim(d:Deps,s:WorkflowScope,rev:number){
  const c=d.db.prepare(claims+' WHERE workflow_id=? AND project_id=?').get(s.id,s.projectId) as unknown as WorkflowClaim|undefined;
  if(!c)return null;
  if(c.expectedRevision!==rev||!positive(c.pid)||!hash(c.requestHash)||!isIsoUtcDateTime(c.at)||identifier(c.requestId)!==c.requestId||
    (c.action!=='prepare'&&c.action!=='verify')||!s.selection.some(g=>g.group===c.group))return invalidProof();
  return c;
}
/** Pure read; caller chooses a consistent read transaction when combining views. */
export function loadStoredWorkflow<E extends Payload=Payload>(d:Deps,id:string,p?:string):StoredWorkflow<E>{
  const scope=getWorkflowScope(d,id,p),rows=d.db.prepare(events+' WHERE workflow_id=? AND project_id=? ORDER BY revision LIMIT ?')
    .all(scope.id,scope.projectId,WORKFLOW_STORE_LIMITS.events+1) as unknown as RawEvent[];
  if(rows.length>WORKFLOW_STORE_LIMITS.events||!rows.length&&!d.db.isTransaction)return invalidProof();
  let previous=scope.scopeHash,bytes=0;
  const out=rows.map((r,i)=>{
    bytes+=Buffer.byteLength(r.payload);
    if(bytes>WORKFLOW_STORE_LIMITS.historyBytes)return invalidProof();
    const j=foldEvent<E>(scope,previous,i,r);
    previous=j.eventHash;
    return j;
  });
  return {scope,revision:out.length,events:out,headHash:previous,claim:readClaim(d,scope,out.length)};
}
export function findWorkflowRequest(d:Deps,requestId:string){
  const id=identifier(requestId);
  const r=d.db.prepare("SELECT workflow_id AS workflowId,project_id AS projectId,request_hash AS requestHash,revision FROM engineering_a08_workflow_events WHERE request_id=?").get(id);
  if(r)return {type:'event' as const,workflowId:identifier(r.workflowId),projectId:identifier(r.projectId),
    requestHash:String(r.requestHash),revision:Number(r.revision)};
  const c=d.db.prepare("SELECT workflow_id AS workflowId,project_id AS projectId,request_hash AS requestHash,expected_revision AS revision FROM engineering_a08_workflow_claims WHERE request_id=?").get(id);
  return c?{type:'claim' as const,workflowId:identifier(c.workflowId),projectId:identifier(c.projectId),
    requestHash:String(c.requestHash),revision:Number(c.revision)}:null;
}
export function insertWorkflow(d:Deps,raw:Omit<WorkflowScope,'template'|'scopeHash'>):WorkflowScope{
  writeGuard(d);
  const id=identifier(raw.id),p=identifier(raw.projectId),requestId=identifier(raw.requestId),selection=workflowSelection(raw.selection);
  project(d,p,true);
  if(raw.mode!=='batch'&&raw.mode!=='individual'||!hash(raw.fixtureHash)||!hash(raw.requestHash)||
    !isIsoUtcDateTime(raw.createdAt))invalid('固定模板模式或指纹无效。');
  if(findWorkflowRequest(d,requestId))return oneRequest();
  if(d.db.prepare(`SELECT 1 FROM engineering_a08_runs WHERE project_id=?
    UNION ALL SELECT 1 FROM engineering_a08_workflows WHERE project_id=?
    UNION ALL SELECT 1 FROM assets WHERE project_id=?
    UNION ALL SELECT 1 FROM tasks WHERE project_id=? LIMIT 1`).get(p,p,p,p))
    return stale('固定工作流只能绑定新建独立合成项目，不接管已有批次、资产或任务。');
  const scope={template:WORKFLOW_TEMPLATE_ID,id,projectId:p,mode:raw.mode,selection,fixtureHash:raw.fixtureHash,
    requestId,requestHash:raw.requestHash,createdAt:raw.createdAt};
  const scopeHash=scopeDigest(scope);
  d.db.prepare(`INSERT INTO engineering_a08_workflows(id,project_id,template,mode,selection_json,fixture_hash,scope_hash,
    create_request_id,create_request_hash,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)`)
    .run(id,p,scope.template,scope.mode,JSON.stringify(selection),scope.fixtureHash,scopeHash,requestId,scope.requestHash,scope.createdAt);
  return {...scope,scopeHash};
}
function checkCommand(v:{requestId:string;requestHash:string;expectedRevision:number},loaded:StoredWorkflow){
  identifier(v.requestId);
  if(!hash(v.requestHash)||typeof v.expectedRevision!=='number'||!Number.isSafeInteger(v.expectedRevision)||v.expectedRevision<0)
    invalid('请求指纹或修订无效。');
  if(loaded.revision!==v.expectedRevision)return optimistic();
  if(loaded.revision>=WORKFLOW_STORE_LIMITS.events)throw new AppError(422,'VALIDATION_FAILED','固定工作流回执已达 256 条，未删除旧记录。');
}
export function claimWorkflow(d:Deps,id:string,input:Pick<WorkflowClaim,'requestId'|'requestHash'|'expectedRevision'|'action'|'group'>):WorkflowClaim{
  writeGuard(d);
  const loaded=loadStoredWorkflow(d,id),{scope,revision}=loaded;
  project(d,scope.projectId,true);
  checkCommand(input,loaded);
  if(loaded.claim)stale('前一步仍有持久预约，不能并发执行。');
  if(!revision||!scope.selection.some(g=>g.group===input.group)||(input.action!=='prepare'&&input.action!=='verify'))
    invalid('只能为已选组预约固定的准备或核验。');
  if(findWorkflowRequest(d,input.requestId))return oneRequest();
  const r={workflowId:id,projectId:scope.projectId,...input,pid:process.pid,at:new Date().toISOString()};
  d.db.prepare(`INSERT INTO engineering_a08_workflow_claims(workflow_id,project_id,request_id,request_hash,expected_revision,action,group_no,pid,recorded_at)
    VALUES(?,?,?,?,?,?,?,?,?)`).run(id,r.projectId,r.requestId,r.requestHash,r.expectedRevision,r.action,r.group,r.pid,r.at);
  return r;
}
export function workflowClaimAlive(claim:WorkflowClaim) {
  if(claim.pid===process.pid)return true;
  try{process.kill(claim.pid,0);return true;}
  catch(e){return (e as NodeJS.ErrnoException).code!=='ESRCH';}
}
/** Atomically seals a terminal record and, if applicable, releases its one reservation.
 * The caller appends the associated scoped project event/audit in the same transaction. */
export function appendWorkflowEvent<E extends Payload>(d:Deps,id:string,input:Draft<E>):WorkflowEvent<E>{
  writeGuard(d);
  const loaded=loadStoredWorkflow(d,id),{scope,revision,claim,headHash}=loaded;
  project(d,scope.projectId,true);
  checkCommand(input,loaded);
  const {kind,node=null,group=null}=input,at=input.at??new Date().toISOString();
  if(!kindName(kind)||node!==null&&!kindName(node)||group!==null&&!scope.selection.some(g=>g.group===group)||
    !positive(input.eventCursor)||!isIsoUtcDateTime(at))invalid('工作流节点或回执元数据无效。');
  identifier(input.auditId);
  if(claim){
    if((input.claim!=='settle'&&input.claim!=='recover')||input.requestId!==claim.requestId||
      input.requestHash!==claim.requestHash||group!==claim.group||
      (input.claim==='settle'?claim.pid!==process.pid:workflowClaimAlive(claim)))
      return stale('有一项准备或核验预约未落定；不能替换请求或清理仍在运行的步骤。');
  }else if(input.claim||findWorkflowRequest(d,input.requestId))return oneRequest();
  if(!revision&&(input.requestId!==scope.requestId||input.requestHash!==scope.requestHash))return invalidProof();
  const body=JSON.stringify(payload(input.payload)),bytes=Buffer.byteLength(body);
  const occupied=Number(d.db.prepare(`SELECT coalesce(sum(length(CAST(payload_json AS BLOB))),0) AS bytes
    FROM engineering_a08_workflow_events WHERE workflow_id=?`).get(id)?.bytes);
  if(bytes>WORKFLOW_STORE_LIMITS.eventBytes||bytes+occupied>WORKFLOW_STORE_LIMITS.historyBytes)
    throw new AppError(422,'VALIDATION_FAILED','工作流回执超过本地容量：未覆盖历史或释放尚未落定的预约。');
  const {requestId,requestHash,eventCursor,auditId}=input,previousHash=headHash;
  const fields={workflowId:id,projectId:scope.projectId,revision:revision+1,requestId,requestHash,
    kind,node,group,previousHash,eventCursor,auditId,at};
  const payloadHash=sha(body),eventHash=eventDigest({...fields,payloadHash});
  d.db.prepare(`INSERT INTO engineering_a08_workflow_events(workflow_id,project_id,revision,request_id,request_hash,kind,node,group_no,
    payload_json,payload_hash,previous_hash,event_hash,event_cursor,audit_id,recorded_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(id,scope.projectId,fields.revision,requestId,requestHash,kind,node,group,body,payloadHash,previousHash,eventHash,eventCursor,auditId,at);
  if(claim&&d.db.prepare('DELETE FROM engineering_a08_workflow_claims WHERE workflow_id=? AND request_id=?').run(id,requestId).changes!==1)
    return invalidProof();
  return {...fields,eventHash,payload:payload(JSON.parse(body)) as E};
}
