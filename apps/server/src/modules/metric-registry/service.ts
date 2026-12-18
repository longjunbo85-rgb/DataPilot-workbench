import { randomUUID } from 'node:crypto';
import { LOCAL_ACTOR_ID } from '../../constants.js';
import { withReadTransaction, withTransaction } from '../../db/transaction.js';
import { AppError } from '../../errors.js';
import { identifier, invalid, object, requireProject, sha, stale } from '../etl/engine.js';
import type { EtlDeps } from '../etl/service.js';
import { parseMetricQuery, verifyProjectMetrics } from '../metrics/bindings.js';
import {
  definition, history, inconsistent, insertDefinition, list, reviewable, snapshot, storeReceipt,
  type Definition, type Report
} from './store.js';

export type RegistryDeps=EtlDeps;
type Action='save'|'execute'|'review';
type Request={action:Action; requestId:string; hash:string};
type Prior={action:Action; hash:string; id:string; revision:number; receiptId:string|null};

function text(v:unknown,max:number):string {
  if (typeof v!=='string' || !v.trim() || v.length>max || /[\u0000-\u001f\u007f]/.test(v) ||
      Buffer.from(v).toString()!==v) invalid('请填写有效的指标名称或签认依据');
  return v.trim();
}
function hash(v:unknown):string {
  if (typeof v!=='string' || !/^[0-9a-f]{64}$/.test(v)) invalid('请提供有效的核验或定义指纹');
  return v;
}
function revision(v:unknown,min=1):number {
  if (typeof v!=='number' || !Number.isSafeInteger(v) || v<min || v>1_000_000) invalid('请指定有效的指标定义版本');
  return v;
}
function conflict():never {
  throw new AppError(409,'REVISION_CONFLICT','指标定义已更新，请刷新并核对后再操作');
}
function intent(action:Action,id:unknown,payload:object):Request {
  return {action,requestId:identifier(id),hash:sha(JSON.stringify({action,payload}))};
}
function replay(d:RegistryDeps,p:string,req:Request) {
  requireProject(d,p);
  const prior=d.db.prepare(`SELECT action,request_hash AS hash,definition_id AS id,revision,receipt_id AS receiptId
    FROM metric_registry_requests WHERE project_id=? AND request_id=?`).get(p,req.requestId) as unknown as Prior|undefined;
  if (prior && (prior.action!==req.action || prior.hash!==req.hash)) stale('请求标识已被不同操作占用');
  return prior;
}
// The business record, replay key and sanitized audit/event entries commit together.
function log(d:RegistryDeps,def:Definition,req:Request,receiptId:string|null,inputDigest?:string) {
  const {projectId,id:definitionId,revision}=def;
  d.db.prepare(`INSERT INTO metric_registry_requests
    (project_id,request_id,action,request_hash,definition_id,revision,receipt_id) VALUES(?,?,?,?,?,?,?)`)
    .run(projectId,req.requestId,req.action,req.hash,definitionId,revision,receiptId);
  const action='metric.registry.'+req.action;
  const metadata={definitionId,revision,receiptId,...(inputDigest?{inputDigest}:{})};
  d.audit.append({projectId,actorId:LOCAL_ACTOR_ID,subject:'metric:'+definitionId,
    action,outcome:'success',safeMetadata:metadata});
  d.events.append({projectId,taskId:null,type:action,safePayload:metadata});
}

function compute(d:RegistryDeps,p:string,def:Definition) {
  const current=verifyProjectMetrics(d,p,def.query);
  if (current.fingerprint!==def.expectedFingerprint) stale('核验依据或计算结果已变化，请重新试算并另存为新版');
  return current;
}
export function saveDefinition(d:RegistryDeps,p:string,body:unknown) {
  const b=object(body,['name','definitionId','requestId','expectedRevision','query','expectedFingerprint']);
  const name=text(b.name,80), query=parseMetricQuery(b.query), expectedFingerprint=hash(b.expectedFingerprint);
  const expectedRevision=revision(b.expectedRevision,0);
  const priorId=b.definitionId===undefined?null:identifier(b.definitionId);
  if (!!priorId!==(expectedRevision>0) || expectedRevision>=1_000_000) invalid('新建请从 0 开始，修订请指定原指标与当前版本');
  const req=intent('save',b.requestId,{priorId,expectedRevision,name,query,expectedFingerprint});
  return withTransaction(d.db,()=>{
    const prior=replay(d,p,req);
    if (prior) return {definition:definition(d.db,p,prior.id,prior.revision),replayed:true,created:false};
    if (priorId) {
      const current=definition(d.db,p,priorId);
      if (current.revision!==expectedRevision) conflict();
      if (current.name===name && current.expectedFingerprint===expectedFingerprint) stale('指标口径与输入未变，请直接核验当前版本');
    }
    const report=verifyProjectMetrics(d,p,query);
    if (report.fingerprint!==expectedFingerprint) stale('核验指纹已变化，请重新试算，不能沿用旧结果');
    const def=insertDefinition(d.db,{id:priorId??randomUUID(),projectId:p,revision:expectedRevision+1,
      name,query,expectedFingerprint,createdAt:new Date().toISOString()});
    // Non-sensitive dependency digest for metadata preflight. Do not mutate older events.
    log(d,def,req,null,sha(JSON.stringify([def.definitionHash,report.source,report.relationshipHashes])));
    return {definition:def,replayed:false,created:true};
  });
}

export function readDefinitions(d:RegistryDeps,p:string,query:unknown,id?:string) {
  return withReadTransaction(d.db,()=>{
    requireProject(d,p);
    return id?history(d.db,p,identifier(id),query):list(d.db,p,query);
  });
}

// Summary lists are explicitly historical. Re-open a receipt to recompute its current applicability.
// Never silently refresh a past calculation, even when all output amounts happen to be equal.
function detail(d:RegistryDeps,p:string,id:string,receiptId:string,checked?:Report) {
  const saved=snapshot(d.db,p,id,receiptId);
  const latest=definition(d.db,p,id);
  let staleReason:string|null=null;
  if (latest.revision!==saved.revision) staleReason='指标定义已修订，此快照仅供历史追溯';
  else {
    try {
      const live=checked??verifyProjectMetrics(d,p,saved.definition.query);
      if (live.fingerprint!==saved.fingerprint) staleReason='输入、签认口径或计算指纹已变化，此快照仅供历史追溯';
    } catch {
      // Loss of access to any dependency must never make a historical sign-off current.
      staleReason='无法重新确认输入版本、关系或签认口径，此快照仅供历史追溯';
    }
  }
  const current=staleReason===null;
  return {...saved,current,staleReason,canReview:current && !saved.review && reviewable(saved.report),
    reviewCurrent:current && !!saved.review,published:false as const};
}
export function openReceipt(d:RegistryDeps,p:string,id:string,receiptId:string) {
  return withReadTransaction(d.db,()=>{
    requireProject(d,p);
    return {receipt:detail(d,p,identifier(id),identifier(receiptId))};
  });
}

export function executeDefinition(d:RegistryDeps,p:string,id:string,body:unknown) {
  const b=object(body,['requestId','revision','definitionHash']);
  const rev=revision(b.revision), definitionHash=hash(b.definitionHash);
  const req=intent('execute',b.requestId,{id:identifier(id),rev,definitionHash});
  return withTransaction(d.db,()=>{
    const prior=replay(d,p,req);
    if (prior) {
      if (!prior.receiptId || prior.id!==id || prior.revision!==rev) inconsistent();
      return {receipt:detail(d,p,id,prior.receiptId),replayed:true,created:false};
    }
    const def=definition(d.db,p,id);
    if (def.revision!==rev || def.definitionHash!==definitionHash) conflict();
    const report=compute(d,p,def);
    const old=d.db.prepare('SELECT id FROM metric_registry_receipts WHERE project_id=? AND definition_id=? AND revision=?')
      .get(p,id,rev);
    const receiptId=old?String(old.id):randomUUID();
    if (!old) storeReceipt(d.db,def,receiptId,report);
    const receipt=detail(d,p,id,receiptId,report);
    if (!receipt.current) inconsistent();
    log(d,def,req,receiptId);
    return {receipt,replayed:false,created:!old};
  });
}

export function reviewReceipt(d:RegistryDeps,p:string,id:string,receiptId:string,body:unknown) {
  const b=object(body,['requestId','confirm','expectedFingerprint','reason']);
  if (b.confirm!==true) invalid('请明确确认仅对当前本地核验结果签认');
  const expectedFingerprint=hash(b.expectedFingerprint), reason=text(b.reason,300);
  const req=intent('review',b.requestId,{id:identifier(id),receiptId:identifier(receiptId),expectedFingerprint,reason});
  return withTransaction(d.db,()=>{
    const prior=replay(d,p,req);
    const current=detail(d,p,id,receiptId);
    if (prior) {
      if (prior.receiptId!==receiptId || prior.id!==id || !current.review) inconsistent();
      return {receipt:current,replayed:true,created:false};
    }
    if (current.fingerprint!==expectedFingerprint) stale('签认目标与当前核验指纹不符');
    if (current.review) stale('该版本已签认，不能改写签认依据');
    if (!current.canReview) stale(current.staleReason??'仅可签认全部字段已确认、独立复算一致且非教学错例的合同粒度结果');
    const review={receiptId,fingerprint:expectedFingerprint,actorId:LOCAL_ACTOR_ID,reason,reviewedAt:new Date().toISOString()};
    const reviewHash=sha(JSON.stringify({definitionHash:current.definition.definitionHash,...review}));
    d.db.prepare(`INSERT INTO metric_registry_reviews
      (project_id,definition_id,revision,receipt_id,fingerprint,actor_id,reason,reviewed_at,review_hash)
      VALUES(?,?,?,?,?,?,?,?,?)`)
      .run(p,id,current.revision,receiptId,expectedFingerprint,review.actorId,reason,review.reviewedAt,reviewHash);
    log(d,current.definition,req,receiptId);
    const receipt=detail(d,p,id,receiptId,current.report);
    if (!receipt.reviewCurrent) inconsistent();
    return {receipt,replayed:false,created:true};
  });
}
