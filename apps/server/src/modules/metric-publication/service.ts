import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { LOCAL_ACTOR_ID } from '../../constants.js';
import { withReadTransaction, withTransaction } from '../../db/transaction.js';
import { AppError } from '../../errors.js';
import { identifier, invalid, object, requireProject, sha, stale } from '../etl/engine.js';
import { openReceipt, type RegistryDeps } from '../metric-registry/service.js';
import { definition, reviewable, snapshot } from '../metric-registry/store.js';
import { verifyProjectMetrics } from '../metrics/bindings.js';

export type PublicationDeps=RegistryDeps;
type Saved=ReturnType<typeof snapshot>;
type Archive={
  definition:Saved['definition']; review:NonNullable<Saved['review']>; report:Saved['report'];
};
type RecordMeta={
  id:string; projectId:string; definitionId:string; revision:number; receiptId:string;
  definitionHash:string; fingerprint:string; reviewHash:string; actorId:string; reason:string;
  publishedAt:string; archiveHash:string;
};
type RecordRow=RecordMeta & {archiveJson:string; publicationHash:string};
const SCOPE='project-local' as const;
const MAX_BYTES=128*1024*1024;
const PAGE_SIZE=5; // Every displayed publication is checked, not inferred from a stale metadata index.

function digest(value:unknown) {
  if (typeof value!=='string' || !/^[a-f0-9]{64}$/.test(value)) invalid('请核对原始核验指纹与本地签认指纹');
  return value;
}
function confirmation(p:string,id:string,rid:string,input:unknown) {
  if (Buffer.isBuffer(input)) invalid('请提交本地发布确认');
  const {requestId,confirm,expectedFingerprint,expectedReviewHash,reason}=object(input,
    ['requestId','confirm','expectedFingerprint','expectedReviewHash','reason']);
  if (confirm!==true || typeof reason!=='string' || !reason.trim() || reason.length>300 ||
      /[\u0000-\u001f\u007f]/.test(reason) || Buffer.from(reason).toString()!==reason) {
    invalid('请二次明确确认发布到本项目，并填写不超过 300 字的发布依据');
  }
  const action={scope:SCOPE,projectId:p,definitionId:identifier(id),receiptId:identifier(rid),
    fingerprint:digest(expectedFingerprint),reviewHash:digest(expectedReviewHash),reason:reason.trim()};
  return {...action,requestId:identifier(requestId),requestHash:sha(JSON.stringify(action))};
}
type Confirm=ReturnType<typeof confirmation>;

function integrity():never {
  throw new AppError(409,'CONFLICT','发布归档与签认、快照或定义不一致，已停止读取');
}
function unavailable():never {
  throw new AppError(404,'ROUTE_NOT_FOUND','当前项目中没有该发布归档');
}
function proof(saved:Saved):Archive {
  if (!saved.review || saved.review.fingerprint!==saved.fingerprint ||
      saved.review.actorId!==LOCAL_ACTOR_ID || !reviewable(saved.report)) {
    stale('只能发布当前版本、全字段签认且独立复算一致的已签认合同粒度指标，教学结果不能发布');
  }
  return {definition:saved.definition,review:saved.review,report:saved.report};
}
function matchApproval(c:Confirm,data:Archive) {
  if (data.definition.projectId!==c.projectId || data.definition.id!==c.definitionId ||
      data.review.receiptId!==c.receiptId || data.review.reviewHash!==c.reviewHash ||
      data.report.fingerprint!==c.fingerprint || data.definition.expectedFingerprint!==c.fingerprint) {
    stale('确认的指标、核验指纹或签认指纹已变化，请重新核对');
  }
}

// openReceipt owns its read transaction. The write gate runs the underlying computations again
// inside BEGIN IMMEDIATE, never nests transactions, and never trusts a browser-supplied report.
function recheck(d:PublicationDeps,c:Confirm):Archive {
  if (!d.db.isTransaction) integrity();
  const saved=snapshot(d.db,c.projectId,c.definitionId,c.receiptId);
  const data=proof(saved);
  matchApproval(c,data);
  const latest=definition(d.db,c.projectId,c.definitionId);
  if (latest.revision!==saved.revision || latest.definitionHash!==saved.definition.definitionHash) {
    stale('指标已有新版，不能发布原签认');
  }
  const actual=verifyProjectMetrics(d,c.projectId,latest.query);
  if (!reviewable(actual) || actual.fingerprint!==c.fingerprint ||
      JSON.stringify(actual)!==JSON.stringify(data.report)) {
    stale('指标输入、关系、签认或复算结果已变化，请重新核验');
  }
  return data;
}
export function publicationCertificate(m:RecordMeta) {
  // Explicit field order makes verification independent from SELECT column order.
  return sha(JSON.stringify({
    format:1,scope:SCOPE,id:m.id,projectId:m.projectId,definitionId:m.definitionId,revision:m.revision,
    receiptId:m.receiptId,definitionHash:m.definitionHash,fingerprint:m.fingerprint,reviewHash:m.reviewHash,
    actorId:m.actorId,reason:m.reason,publishedAt:m.publishedAt,archiveHash:m.archiveHash
  }));
}
function record(d:Pick<PublicationDeps,'db'>,p:string,id:string) {
  const row=d.db.prepare(`SELECT id,project_id AS projectId,definition_id AS definitionId,revision,
      receipt_id AS receiptId,definition_hash AS definitionHash,fingerprint,review_hash AS reviewHash,
      actor_id AS actorId,reason,published_at AS publishedAt,archive_hash AS archiveHash,
      archive_json AS archiveJson,publication_hash AS publicationHash
    FROM metric_local_publications WHERE project_id=? AND id=?`).get(p,id) as unknown as RecordRow|undefined;
  if (!row) unavailable();
  if (row.actorId!==LOCAL_ACTOR_ID || row.publicationHash!==publicationCertificate(row) ||
      row.archiveHash!==sha(row.archiveJson)) integrity();
  return row;
}
/** The original stored bytes and certificate, without re-signing or changing source identifiers. */
export function exportStoredPublication(db: DatabaseSync, projectId: string, publicationId: string) {
  return record({db}, projectId, publicationId);
}
function view(row:RecordRow,data:Archive,staleReason:string|null) {
  if (row.definitionId!==data.definition.id || row.projectId!==data.definition.projectId ||
      row.revision!==data.definition.revision || row.definitionHash!==data.definition.definitionHash ||
      row.receiptId!==data.review.receiptId || row.reviewHash!==data.review.reviewHash ||
      row.fingerprint!==data.report.fingerprint || row.archiveJson!==JSON.stringify(data)) integrity();
  const {archiveJson,...meta}=row;
  const archived=JSON.parse(archiveJson) as Archive;
  return {...meta,scope:SCOPE,externalPublished:false as const,localPublished:true as const,
    current:staleReason===null,staleReason,...archived};
}

export function getPublication(d:PublicationDeps,p:string,id:string) {
  const row=withReadTransaction(d.db,()=>{
    requireProject(d,p);
    return record(d,p,identifier(id));
  });
  const {receipt}=openReceipt(d,p,row.definitionId,row.receiptId);
  if (!receipt.review || receipt.current!==receipt.reviewCurrent) integrity();
  return {publication:view(row,proof(receipt),receipt.staleReason)};
}
export function listPublications(d:PublicationDeps,p:string,query:unknown) {
  const {offset='0',receiptId}=object(query,['offset','receiptId']);
  if (typeof offset!=='string' || !/^\d{1,8}$/.test(offset)) invalid('归档分页偏移量无效');
  const rid=receiptId===undefined?null:identifier(receiptId);
  const start=Number(offset);
  const page=withReadTransaction(d.db,()=>{
    requireProject(d,p);
    return d.db.prepare(`SELECT id FROM metric_local_publications
      WHERE project_id=? AND (? IS NULL OR receipt_id=?) ORDER BY published_at DESC,id DESC LIMIT ? OFFSET ?`)
      .all(p,rid,rid,PAGE_SIZE+1,start);
  });
  const items=page.slice(0,PAGE_SIZE).map(entry=>{
    const {publication:item}=getPublication(d,p,String(entry.id));
    return {
      id:item.id,projectId:item.projectId,definitionId:item.definitionId,revision:item.revision,
      receiptId:item.receiptId,name:item.definition.name,fingerprint:item.fingerprint,reviewHash:item.reviewHash,
      publishedAt:item.publishedAt,publicationHash:item.publicationHash,scope:item.scope,externalPublished:false,
      localPublished:true,current:item.current,staleReason:item.staleReason,rowCount:item.report.rows.length
    };
  });
  return {items,nextOffset:page.length>PAGE_SIZE?start+PAGE_SIZE:null};
}

function insert(d:PublicationDeps,c:Confirm,data:Archive) {
  const archiveJson=JSON.stringify(data), bytes=Buffer.byteLength(archiveJson);
  const used=d.db.prepare('SELECT sum(archive_bytes) AS n FROM metric_local_publications WHERE project_id=?')
    .get(c.projectId);
  if (bytes>6*1024*1024+65536 || Number(used?.n??0)+bytes>MAX_BYTES) {
    throw new AppError(422,'VALIDATION_FAILED','归档超过单份 6 MiB 加 64 KiB 元数据或项目累计 128 MiB 限额，未发布');
  }
  const meta:RecordMeta={
    id:randomUUID(),projectId:c.projectId,definitionId:c.definitionId,revision:data.definition.revision,
    receiptId:c.receiptId,definitionHash:data.definition.definitionHash,fingerprint:c.fingerprint,
    reviewHash:c.reviewHash,actorId:LOCAL_ACTOR_ID,reason:c.reason,
    publishedAt:new Date().toISOString(),archiveHash:sha(archiveJson)
  };
  d.db.prepare(`INSERT INTO metric_local_publications
    (id,project_id,definition_id,revision,receipt_id,definition_hash,fingerprint,review_hash,
      actor_id,reason,published_at,archive_json,archive_bytes,archive_hash,publication_hash)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(meta.id,meta.projectId,meta.definitionId,meta.revision,meta.receiptId,meta.definitionHash,meta.fingerprint,
      meta.reviewHash,meta.actorId,meta.reason,meta.publishedAt,archiveJson,bytes,meta.archiveHash,publicationCertificate(meta));
  const action='metric.local.published';
  const metadata={publicationId:meta.id,definitionId:meta.definitionId,revision:meta.revision,receiptId:meta.receiptId};
  d.audit.append({projectId:c.projectId,actorId:LOCAL_ACTOR_ID,subject:'metric:'+c.definitionId,
    action,outcome:'success',safeMetadata:metadata});
  d.events.append({projectId:c.projectId,taskId:null,type:action,safePayload:metadata});
  return meta.id;
}

export function publishLocal(d:PublicationDeps,p:string,id:string,rid:string,body:unknown) {
  const c=confirmation(p,id,rid,body);
  const {receipt}=openReceipt(d,p,id,rid);
  const result=withTransaction(d.db,()=>{
    requireProject(d,p);
    const prior=d.db.prepare(`SELECT publication_id AS id, request_hash AS hash FROM metric_local_publication_requests
      WHERE project_id=? AND request_id=?`).get(p,c.requestId);
    if (prior) {
      if (prior.hash!==c.requestHash) stale('发布请求标识已被其他内容占用');
      // Exact replay is a read of the original publication, never a new release or reactivation.
      return {priorId:String(prior.id)};
    }
    if (d.db.prepare('SELECT 1 FROM metric_registry_requests WHERE project_id=? AND request_id=?').get(p,c.requestId)) {
      stale('请为本地发布生成独立请求标识，不能复用保存、执行或签认的标识');
    }
    if (!receipt.current || !receipt.reviewCurrent || !receipt.review) {
      stale(receipt.staleReason??'请先完成当前核验结果的本地人工签认');
    }
    matchApproval(c,proof(receipt));
    const approved=recheck(d,c);
    const existing=d.db.prepare('SELECT id FROM metric_local_publications WHERE project_id=? AND receipt_id=?')
      .get(p,rid);
    const publicationId=existing?String(existing.id):insert(d,c,approved);
    const publication=view(record(d,p,publicationId),approved,null);
    if (publication.reason!==c.reason) stale('该回执已完成本地发布，原发布依据不可改写');
    d.db.prepare(`INSERT INTO metric_local_publication_requests
      (project_id,request_id,publication_id,request_hash) VALUES(?,?,?,?)`).run(p,c.requestId,publicationId,c.requestHash);
    return {publication,created:!existing,replayed:!!existing};
  });
  if (result.priorId!==undefined) {
    const {publication}=getPublication(d,p,result.priorId);
    if (publication.receiptId!==rid || publication.definitionId!==id || publication.reason!==c.reason ||
        publication.fingerprint!==c.fingerprint || publication.reviewHash!==c.reviewHash) integrity();
    return {publication,created:false,replayed:true};
  }
  return result;
}
