import { randomUUID } from 'node:crypto';
import { LOCAL_ACTOR_ID } from '../../constants.js';
import { AppError } from '../../errors.js';
import { identifier, invalid, object, requireProject, sha, stale } from '../etl/engine.js';
import type { EtlDeps } from '../etl/service.js';
import type { Publication } from '../etl/publish.js';
import { type Computation, type PairPlan } from './plan.js';

const taskType='etl.signed-pair.v1';
const taskSelect='SELECT t.id,t.state,t.created_at AS createdAt,t.updated_at AS updatedAt,'+
  'e.plan_json AS json,e.plan_hash AS planHash,e.input_asset_id AS anchor,'+
  'j.relationship_id AS rel,j.left_asset_id AS la,j.left_version_id AS lv,'+
  'j.right_asset_id AS ra,j.right_version_id AS rv FROM tasks t '+
  'JOIN etl_execution_plans e ON e.task_id=t.id AND e.project_id=t.project_id '+
  'JOIN etl_join_inputs j ON j.task_id=t.id AND j.project_id=t.project_id '+
  'WHERE t.project_id=? AND t.type=? ';
interface PlanRow {
  id:string;state:string;createdAt:string;updatedAt:string;json:string;planHash:string;
  anchor:string;rel:string;la:string;lv:string;ra:string;rv:string;
}
function inconsistent():never { stale('双表任务、执行回执或输入绑定不完整，请复核'); }
function decode(p:string,row:PlanRow) {
  if (sha(row.json)!==row.planHash) inconsistent();
  const plan=JSON.parse(row.json) as PairPlan;
  if (plan.engine!=='signed-pair-v1' || plan.projectId!==p || plan.source.projectId!==p ||
      plan.spec.query.relationshipId!==row.rel || row.anchor!==row.la ||
      plan.source.left.assetId!==row.la || plan.source.left.versionId!==row.lv ||
      plan.source.right.assetId!==row.ra || plan.source.right.versionId!==row.rv) inconsistent();
  return {id:row.id,state:row.state,createdAt:row.createdAt,updatedAt:row.updatedAt,planHash:row.planHash,plan};
}
export function task(d:EtlDeps,p:string,id:string) {
  requireProject(d,p);
  const row=d.db.prepare(taskSelect+'AND t.id=?').get(p,taskType,identifier(id)) as unknown as PlanRow|undefined;
  if (!row) throw new AppError(404,'VALIDATION_FAILED','当前项目没有该双表加工任务');
  return decode(p,row);
}
type Saved=ReturnType<typeof task>;
export function show(t:Saved) {
  const {anchors,...plan}=t.plan;
  return {...t,plan:{...plan,fieldPins:{left:anchors.left.inputs,right:anchors.right.inputs}}};
}

export function log(d:EtlDeps,p:string,id:string,type:string,metadata:Record<string,unknown>) {
  d.events.append({projectId:p,taskId:id,type,safePayload:metadata});
  d.audit.append({projectId:p,actorId:LOCAL_ACTOR_ID,subject:'task:'+id,action:type,
    outcome:type==='etl.join.failed'?'failure':'success',safeMetadata:metadata});
}

export function save(d:EtlDeps,p:string,c:Computation) {
  const key='join-etl:'+c.planHash;
  const existing=d.db.prepare('SELECT id FROM tasks WHERE project_id=? AND idempotency_key=?').get(p,key);
  if (existing) {
    const old=task(d,p,String(existing.id));
    if (old.planHash!==c.planHash) inconsistent();
    return old;
  }
  const id=randomUUID(), now=new Date().toISOString();
  const {left,right}=c.plan.source;
  d.db.prepare('INSERT INTO tasks(id,project_id,type,idempotency_key,created_at,updated_at) VALUES(?,?,?,?,?,?)')
    .run(id,p,taskType,key,now,now);
  d.db.prepare('INSERT INTO etl_execution_plans(task_id,project_id,input_asset_id,input_version_id,plan_json,plan_hash) '+
    'VALUES(?,?,?,?,?,?)').run(id,p,left.assetId,left.versionId,JSON.stringify(c.plan),c.planHash);
  d.db.prepare('INSERT INTO etl_join_inputs(project_id,task_id,relationship_id,left_asset_id,left_version_id,'+
    'right_asset_id,right_version_id) VALUES(?,?,?,?,?,?,?)')
    .run(p,id,c.plan.spec.query.relationshipId,left.assetId,left.versionId,right.assetId,right.versionId);
  log(d,p,id,'etl.join.saved',{relationshipId:c.plan.spec.query.relationshipId,planHash:c.planHash});
  return task(d,p,id);
}

function offset(query:unknown) {
  const {offset:n='0'}=object(query,['offset']);
  if (typeof n!=='string' || !/^\d{1,8}$/.test(n)) invalid('分页偏移量无效');
  return Number(n);
}
export function list(d:EtlDeps,p:string,query:unknown) {
  requireProject(d,p);
  const start=offset(query);
  const rows=d.db.prepare(taskSelect+'ORDER BY t.updated_at DESC,t.id LIMIT 51 OFFSET ?')
    .all(p,taskType,start) as unknown as PlanRow[];
  return {items:rows.slice(0,50).map(row=>{
    const {plan,...meta}=decode(p,row);
    return {...meta,name:plan.spec.name,layer:plan.spec.layer,relationshipId:row.rel,
      inputVersionIds:[row.lv,row.rv],outputRows:plan.outputRows};
  }),nextOffset:rows.length>50?start+50:null};
}

export interface Attempt {
  projectId:string;taskId:string;id:string;requestId:string;tokenHash:string;startedAt:string;
  acceptedImpact:boolean;
}
export function record(d:EtlDeps,a:Attempt,inputRows:number|null,c:Computation|null,error:string|null) {
  const now=new Date().toISOString();
  d.db.prepare('INSERT INTO etl_attempts(id,project_id,task_id,request_id,token_hash,status,started_at,finished_at,'+
    'input_rows,output_rows,result_hash,error_message) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(a.id,a.projectId,a.taskId,a.requestId,a.tokenHash,c?'succeeded':'failed',a.startedAt,now,
      inputRows,c?.output.outputRows??null,c?.output.resultHash??null,error);
  d.db.prepare('UPDATE tasks SET state=?,updated_at=?,expected_version=expected_version+1 WHERE id=? AND project_id=?')
    .run(c?'published':'failed',now,a.taskId,a.projectId);
}
export function publish(d:EtlDeps,a:Attempt,c:Computation,pub:Publication) {
  const {left,right}=c.plan.source;
  // The existing publication adapter atomically creates a NEW CSV-backed asset.
  // Both actual sources are pinned separately and represented as a pair below.
  const b=pub.publish(c.plan.anchors.left,c.output,a.id);
  if (b.assetId===left.assetId || b.assetId===right.assetId ||
      b.versionId===left.versionId || b.versionId===right.versionId) inconsistent();
  record(d,a,c.output.inputRows,c,null);
  d.db.prepare('INSERT INTO etl_artifacts(id,project_id,task_id,attempt_id,asset_id,version_id,asset_name,'+
    'content_hash,schema_hash) VALUES(?,?,?,?,?,?,?,?,?)')
    .run(b.id,a.projectId,a.taskId,a.id,b.assetId,b.versionId,b.assetName,b.contentHash,b.schemaHash);
  d.db.prepare('INSERT INTO etl_join_runs(project_id,task_id,artifact_id,execution_id,fingerprint,'+
    'left_version_id,right_version_id,output_version_id,accepted_impact) VALUES(?,?,?,?,?,?,?,?,?)')
    .run(a.projectId,a.taskId,b.id,c.executionId,c.plan.fingerprint,left.versionId,right.versionId,
      b.versionId,a.acceptedImpact?1:0);
  log(d,a.projectId,a.taskId,'etl.join.succeeded',{attemptId:a.id,artifactId:b.id,
    leftRows:left.scannedRows,rightRows:right.scannedRows,outputRows:c.output.outputRows});
}

interface ReceiptRow {
  id:string;requestId:string;status:'succeeded'|'failed';startedAt:string;finishedAt:string;
  inputRows:number|null;outputRows:number|null;resultHash:string|null;errorMessage:string|null;
  artifactId:string|null;assetId:string|null;versionId:string|null;assetName:string|null;
  contentHash:string|null;schemaHash:string|null;executionId:string|null;fingerprint:string|null;
  acceptedImpact:number|null;verifiedVersion:string|null;
}
const receiptSelect='SELECT a.id,a.request_id AS requestId,a.status,a.started_at AS startedAt,'+
  'a.finished_at AS finishedAt,a.input_rows AS inputRows,a.output_rows AS outputRows,a.result_hash AS resultHash,'+
  'a.error_message AS errorMessage,b.id AS artifactId,b.asset_id AS assetId,b.version_id AS versionId,'+
  'b.asset_name AS assetName,b.content_hash AS contentHash,b.schema_hash AS schemaHash,'+
  'r.execution_id AS executionId,r.fingerprint,r.accepted_impact AS acceptedImpact,v.id AS verifiedVersion '+
  'FROM etl_attempts a LEFT JOIN etl_artifacts b ON b.attempt_id=a.id AND b.project_id=a.project_id '+
  'LEFT JOIN etl_join_runs r ON r.artifact_id=b.id AND r.project_id=b.project_id AND r.task_id=b.task_id '+
  'LEFT JOIN asset_versions v ON v.id=b.version_id AND v.asset_id=b.asset_id AND v.project_id=b.project_id '+
  ' AND v.content_hash=b.content_hash AND v.schema_hash=b.schema_hash '+
  'WHERE a.project_id=? AND a.task_id=? ';

export function directJoinEdges(d:EtlDeps,p:string,versionId:string) {
  return d.db.prepare('SELECT e.side,e.input_version_id AS inputVersionId,e.output_version_id AS outputVersionId,'+
    'e.granularity FROM etl_join_lineage_edges e JOIN etl_artifacts b ON e.artifact_id=b.id AND b.project_id=e.project_id '+
    "JOIN etl_attempts a ON a.id=b.attempt_id AND a.status='succeeded' AND a.project_id=e.project_id "+
    'WHERE e.project_id=? AND e.output_version_id=? ORDER BY e.side').all(p,versionId);
}
function mapReceipt(d:EtlDeps,t:Saved,r:ReceiptRow) {
  const {artifactId,assetId,versionId,assetName,contentHash,schemaHash,acceptedImpact,verifiedVersion,...meta}=r;
  const {left,right}=t.plan.source;
  const ok=r.status==='succeeded';
  const edges=versionId?directJoinEdges(d,t.plan.projectId,versionId):[];
  if (ok && (!artifactId || !versionId || versionId!==verifiedVersion || !r.executionId ||
      r.fingerprint!==t.plan.fingerprint || r.resultHash!==t.plan.resultHash || r.outputRows!==t.plan.outputRows ||
      r.inputRows!==left.scannedRows+right.scannedRows || (t.plan.impacts.length && !acceptedImpact) ||
      edges.length!==2 || edges[0]?.side!=='left' || edges[0].inputVersionId!==left.versionId ||
      edges[1]?.side!=='right' || edges[1].inputVersionId!==right.versionId)) inconsistent();
  if (!ok && (artifactId || r.executionId || versionId || edges.length)) inconsistent();
  return {...meta,taskId:t.id,planHash:t.planHash,acceptedImpact:!!acceptedImpact,
    artifact:ok?{id:artifactId,assetId,versionId,assetName,contentHash,schemaHash}:null,
    lineage:edges,inputVersionIds:[left.versionId,right.versionId]};
}
export function receipt(d:EtlDeps,t:Saved,id:string,replayed:boolean) {
  const row=d.db.prepare(receiptSelect+'AND a.id=?').get(t.plan.projectId,t.id,id) as unknown as ReceiptRow|undefined;
  if (!row) inconsistent();
  return {...mapReceipt(d,t,row),replayed};
}
export function attempts(d:EtlDeps,p:string,id:string,query:unknown) {
  const t=task(d,p,id);
  const start=offset(query);
  const rows=d.db.prepare(receiptSelect+'ORDER BY a.started_at DESC,a.id LIMIT 51 OFFSET ?')
    .all(p,t.id,start) as unknown as ReceiptRow[];
  return {task:show(t),items:rows.slice(0,50).map(r=>mapReceipt(d,t,r)),nextOffset:rows.length>50?start+50:null};
}
