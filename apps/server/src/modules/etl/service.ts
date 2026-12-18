import { randomBytes, randomUUID } from 'node:crypto';
import { LOCAL_ACTOR_ID } from '../../constants.js';
import { withTransaction } from '../../db/transaction.js';
import { AppError } from '../../errors.js';
import type { AuditRepository } from '../audit/repository.js';
import type { TaskEventRepository } from '../tasks/events.js';
import { definition, ETL_LAYERS, ETL_LIMITS, identifier, invalid, makePlan, object, requireProject,
  scan, sha, stale, type EngineDeps, type Output, type Plan } from './engine.js';
import { Publication } from './publish.js';

export interface EtlDeps extends EngineDeps {
  events: TaskEventRepository;
  audit: AuditRepository;
}

interface PlanRow {
  id:string; state:string; createdAt:string; updatedAt:string; planHash:string;
  json:string; assetId:string; versionId:string;
}
const plans = 'SELECT t.id, t.state, t.created_at AS createdAt, t.updated_at AS updatedAt, '+
  'p.plan_hash AS planHash,p.plan_json AS json,p.input_asset_id AS assetId,p.input_version_id AS versionId '+
  'FROM etl_execution_plans p JOIN tasks t ON t.id=p.task_id AND t.project_id=p.project_id '+
  "WHERE t.type='etl.projection.v1' AND p.project_id=? ";
function mapPlan(r:PlanRow) {
  const {json,assetId,versionId,...meta}=r;
  if (sha(json)!==meta.planHash) stale('保存的加工任务校验失败');
  const plan = JSON.parse(json) as Plan;
  if (plan.spec.assetId!==assetId || plan.spec.assetVersionId!==versionId) stale('任务的输入标识不一致');
  return {...meta,plan};
}
function getTask(d:EtlDeps,p:string,id:string) {
  const row = d.db.prepare(plans+'AND t.id=?').get(p,identifier(id)) as unknown as PlanRow|undefined;
  if (!row) throw new AppError(404,'VALIDATION_FAILED','当前项目中没有该加工任务');
  const task = mapPlan(row);
  if (task.plan.projectId!==p) stale('保存的加工任务与当前项目不符');
  return task;
}
type Task = ReturnType<typeof getTask>;
function recompute(d:EtlDeps,p:string,task:Task) {
  const now = makePlan(d,p,definition(task.plan.spec));
  if (sha(JSON.stringify(now))!==task.planHash) stale();
  return scan(d,now);
}

function log(d:EtlDeps,p:string,taskId:string,action:string,metadata:Record<string,unknown>) {
  d.events.append({projectId:p,taskId,type:action,safePayload:metadata});
  d.audit.append({projectId:p,actorId:LOCAL_ACTOR_ID,subject:'task:'+taskId,action,
    outcome:action==='etl.failed'?'failure':'success',safeMetadata:metadata});
}
export function saveTask(d:EtlDeps,p:string,body:unknown) {
  const spec = definition(body);
  return withTransaction(d.db,()=>{
    const plan = makePlan(d,p,spec);
    const json = JSON.stringify(plan);
    const hash = sha(json);
    const key = 'etl:'+hash;
    const prior = d.db.prepare('SELECT id FROM tasks WHERE project_id=? AND idempotency_key=?')
      .get(p,key) as {id:string}|undefined;
    if (prior) return {...getTask(d,p,prior.id),replayed:true};
    const id = randomUUID();
    const time = new Date().toISOString();
    d.db.prepare("INSERT INTO tasks(id,project_id,type,state,idempotency_key,created_at,updated_at) "+
      "VALUES(?,?,'etl.projection.v1','draft',?,?,?)").run(id,p,key,time,time);
    d.db.prepare('INSERT INTO etl_execution_plans(task_id,project_id,input_asset_id,input_version_id,plan_json,plan_hash) '+
      'VALUES(?,?,?,?,?,?)').run(id,p,spec.assetId,spec.assetVersionId,json,hash);
    log(d,p,id,'etl.saved',{planHash:hash,version:spec.assetVersionId});
    return {...getTask(d,p,id),replayed:false};
  });
}
function offset(query:unknown) {
  const {offset:n='0'} = object(query,['offset']);
  if (typeof n!=='string' || !/^\d{1,8}$/.test(n)) invalid('请使用有效的偏移量');
  return Number(n);
}
export function listTasks(d:EtlDeps,p:string,query:unknown) {
  requireProject(d,p);
  const skip = offset(query);
  const rows = d.db.prepare(plans+'ORDER BY t.updated_at DESC,t.id LIMIT 51 OFFSET ?')
    .all(p,skip) as unknown as PlanRow[];
  return {items:rows.slice(0,50).map(mapPlan),nextOffset:rows.length>50?skip+50:null,
    limits:ETL_LIMITS,layers:ETL_LAYERS};
}
export function preview(d:EtlDeps,p:string,id:string,body:unknown) {
  object(body===undefined?{}:body,[]);
  return withTransaction(d.db,()=>{
    requireProject(d,p);
    const task = getTask(d,p,id);
    const out = recompute(d,p,task);
    const previewHash = sha(randomBytes(32));
    const expiresAt = new Date(Date.now()+ETL_LIMITS.confirmationMinutes*60_000).toISOString();
    d.db.prepare('INSERT INTO etl_previews(project_id,task_id,token_hash,result_hash,expires_at) '+
      'VALUES(?,?,?,?,?) ON CONFLICT(task_id) DO UPDATE SET token_hash=excluded.token_hash,'+
      'result_hash=excluded.result_hash,expires_at=excluded.expires_at')
      .run(p,id,sha(previewHash),out.resultHash,expiresAt);
    const rows:string[][]=[];
    let bytes=0;
    for (const row of out.rows.slice(0,ETL_LIMITS.previewRows)) {
      bytes+=Buffer.byteLength(JSON.stringify(row));
      if (bytes>ETL_LIMITS.previewBytes) break;
      rows.push(row);
    }
    return {...out,rows,truncated:rows.length<out.outputRows,taskId:id,mode:'preview',previewHash,expiresAt};
  });
}

interface ReceiptRow {
  id:string;taskId:string;requestId:string;status:'succeeded'|'failed';startedAt:string;finishedAt:string;
  inputRows:number|null;outputRows:number|null;resultHash:string|null;errorMessage:string|null;
  artifactId:string|null;assetId:string|null;versionId:string|null;assetName:string|null;
  contentHash:string|null;schemaHash:string|null;inputVersionId:string|null;
  outputVersionId:string|null;granularity:'version'|null;
}
const receipts = 'SELECT a.id,a.task_id AS taskId,a.request_id AS requestId,a.status,a.started_at AS startedAt,'+
  'a.finished_at AS finishedAt,a.input_rows AS inputRows,a.output_rows AS outputRows,a.result_hash AS resultHash,'+
  'a.error_message AS errorMessage,b.id AS artifactId,b.asset_id AS assetId,b.version_id AS versionId,'+
  'b.asset_name AS assetName,b.content_hash AS contentHash,b.schema_hash AS schemaHash,'+
  'e.input_version_id AS inputVersionId,e.output_version_id AS outputVersionId,e.granularity '+
  'FROM etl_attempts a LEFT JOIN etl_artifacts b ON b.attempt_id=a.id AND b.project_id=a.project_id '+
  'LEFT JOIN etl_lineage_edges e ON e.artifact_id=b.id AND e.project_id=b.project_id '+
  'WHERE a.project_id=? AND a.task_id=? ';
function receipt(r:ReceiptRow) {
  const {artifactId,assetId,versionId,assetName,contentHash,schemaHash,inputVersionId,outputVersionId,granularity,...rest}=r;
  if (r.status==='succeeded' && (!artifactId || !inputVersionId || !versionId || versionId!==outputVersionId)) {
    stale('加工回执缺失产物或血缘，请复核');
  }
  return {...rest,artifact:artifactId ? {id:artifactId,assetId,versionId,assetName,contentHash,schemaHash}:null,
    lineage:granularity ? {inputVersionId,outputVersionId,granularity}:null};
}
export function history(d:EtlDeps,p:string,id:string,query:unknown) {
  requireProject(d,p);
  const task = getTask(d,p,id);
  const skip = offset(query);
  const rows = d.db.prepare(receipts+'ORDER BY a.started_at DESC,a.id LIMIT 51 OFFSET ?')
    .all(p,id,skip) as unknown as ReceiptRow[];
  return {task,items:rows.slice(0,50).map(receipt),nextOffset:rows.length>50?skip+50:null};
}
interface Attempt {
  id:string; taskId:string; projectId:string; requestId:string; tokenHash:string; startedAt:string;
}
function record(d:EtlDeps,a:Attempt,inputRows:number|null,out:Output|null,error:string|null) {
  const time = new Date().toISOString();
  d.db.prepare('INSERT INTO etl_attempts(id,project_id,task_id,request_id,token_hash,status,started_at,finished_at,'+
    'input_rows,output_rows,result_hash,error_message) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(a.id,a.projectId,a.taskId,a.requestId,a.tokenHash,out?'succeeded':'failed',a.startedAt,time,
      inputRows,out?.outputRows??null,out?.resultHash??null,error);
  d.db.prepare('UPDATE tasks SET state=?,updated_at=?,expected_version=expected_version+1 WHERE id=? AND project_id=?')
    .run(out?'published':'failed',time,a.taskId,a.projectId);
}
function successReceipt(d:EtlDeps,p:string,id:string,attemptId:string,replayed:boolean) {
  const stored = d.db.prepare(receipts+'AND a.id=?').get(p,id,attemptId) as unknown as ReceiptRow;
  return {...receipt(stored),replayed};
}
function persistOutput(d:EtlDeps,a:Attempt,task:Task,result:Output,pub:Publication) {
  const b = pub.publish(task.plan,result,a.id);
  record(d,a,result.inputRows,result,null);
  d.db.prepare('INSERT INTO etl_artifacts(id,project_id,task_id,attempt_id,asset_id,version_id,asset_name,'+
    'content_hash,schema_hash) VALUES(?,?,?,?,?,?,?,?,?)')
    .run(b.id,a.projectId,a.taskId,a.id,b.assetId,b.versionId,b.assetName,b.contentHash,b.schemaHash);
  d.db.prepare('INSERT INTO etl_lineage_edges(artifact_id,project_id,task_id,input_version_id,output_version_id,'+
    "granularity) VALUES(?,?,?,?,?,'version')")
    .run(b.id,a.projectId,a.taskId,task.plan.spec.assetVersionId,b.versionId);
  log(d,a.projectId,a.taskId,'etl.succeeded',{attemptId:a.id,artifactId:b.id,
    inputRows:result.inputRows,outputRows:result.outputRows});
  return successReceipt(d,a.projectId,a.taskId,a.id,false);
}

export function execute(d:EtlDeps,p:string,id:string,body:unknown) {
  const {confirm,previewHash,requestId} = object(body,['confirm','previewHash','requestId']);
  if (confirm!==true || typeof previewHash!=='string' || !/^[0-9a-f]{64}$/.test(previewHash)) {
    invalid('请先预览并明确确认正式执行');
  }
  const a:Attempt = {id:randomUUID(),taskId:identifier(id),projectId:p,requestId:identifier(requestId),
    tokenHash:sha(previewHash),startedAt:new Date().toISOString()};
  const pub = new Publication(d,p);
  const run = () => {
    const task = getTask(d,p,id);
    const old = d.db.prepare('SELECT id,task_id,token_hash,status,error_message FROM etl_attempts '+
      'WHERE project_id=? AND request_id=?').get(p,a.requestId);
    if (old) {
      if (old.task_id!==id || old.token_hash!==a.tokenHash) stale('本次请求标识已被其他执行占用');
      if (old.status==='failed') stale(String(old.error_message));
      return successReceipt(d,p,id,String(old.id),true);
    }
    const live = d.db.prepare('SELECT result_hash,expires_at FROM etl_previews WHERE project_id=? AND task_id=? AND token_hash=?')
      .get(p,id,a.tokenHash);
    if (!live || String(live.expires_at)<=a.startedAt) stale('预览已过期、已被替换或已使用，请重新预览');
    d.db.prepare('DELETE FROM etl_previews WHERE project_id=? AND task_id=?').run(p,id);

    let count:number|null = null;
    try {
      return withTransaction(d.db,()=>{
        const result = recompute(d,p,task);
        count=result.inputRows;
        if (live.result_hash!==result.resultHash) stale('加工结果与预览不一致，请重新预览');
        return persistOutput(d,a,task,result,pub);
      });
    } catch (error) {
      // The inner savepoint rolled back all imports, events and outputs.
      // A separate failed attempt and a consumed token survive the outer commit.
      pub.rollback();
      const failure = error instanceof AppError && error.statusCode<500 ? error :
        new AppError(500,'STORAGE_UNAVAILABLE','加工或校验失败，本次未发布产物');
      record(d,a,count,null,failure.message);
      log(d,p,id,'etl.failed',{attemptId:a.id,code:failure.code});
      return failure;
    }
  };
  let result:ReturnType<typeof run>;
  try {
    result=withTransaction(d.db,run);
  } catch (error) {
    // The outer COMMIT itself may have failed. Check references while holding
    // a fresh write lock before cleaning files that could have been reused.
    if (!d.db.isTransaction) withTransaction(d.db,()=>pub.rollback());
    throw error;
  }
  if (result instanceof AppError) throw result;
  return result;
}
