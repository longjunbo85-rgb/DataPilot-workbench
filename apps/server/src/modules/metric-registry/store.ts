import type { DatabaseSync } from 'node:sqlite';
import { AppError } from '../../errors.js';
import { invalid, object, sha } from '../etl/engine.js';
import { parseMetricQuery, type MetricQuery, type verifyProjectMetrics } from '../metrics/bindings.js';

export type Report=ReturnType<typeof verifyProjectMetrics>;
export type Definition={
  id:string; projectId:string; revision:number; name:string; query:MetricQuery;
  expectedFingerprint:string; createdAt:string; definitionHash:string;
};
type Saved=Omit<Definition,'query'> & {queryJson:string};
type ReceiptRow={
  id:string; definitionId:string; revision:number; fingerprint:string; status:Report['status'];
  verified:number; eligible:number; createdAt:string;
};
type ReviewRow={
  receiptId:string; fingerprint:string; actorId:string; reason:string; reviewedAt:string; reviewHash:string;
};

export function inconsistent():never {
  throw new AppError(409,'CONFLICT','指标定义、核验快照或签认记录不一致，请复核');
}
function absent():never {
  throw new AppError(404,'ROUTE_NOT_FOUND','当前项目中没有该指标定义或核验快照');
}
function offset(query:unknown) {
  const {offset:value='0'}=object(query,['offset']);
  if (typeof value!=='string' || !/^\d{1,8}$/.test(value)) invalid('分页偏移量无效');
  return Number(value);
}

const definitions=`SELECT definition_id AS id,project_id AS projectId,revision,name,query_json AS queryJson,
  expected_fingerprint AS expectedFingerprint,created_at AS createdAt,definition_hash AS definitionHash
  FROM metric_registry_definitions d WHERE project_id=? `;
function decode(r:Saved):Definition {
  const query=parseMetricQuery(JSON.parse(r.queryJson));
  const data={id:r.id,projectId:r.projectId,revision:r.revision,name:r.name,query,
    expectedFingerprint:r.expectedFingerprint,createdAt:r.createdAt};
  if (sha(JSON.stringify(data))!==r.definitionHash) inconsistent();
  return {...data,definitionHash:r.definitionHash};
}
export function definition(db:DatabaseSync,p:string,id:string,revision?:number) {
  const row=revision===undefined?
    db.prepare(definitions+'AND definition_id=? ORDER BY revision DESC LIMIT 1').get(p,id):
    db.prepare(definitions+'AND definition_id=? AND revision=?').get(p,id,revision);
  if (!row) absent();
  return decode(row as unknown as Saved);
}
export function insertDefinition(db:DatabaseSync,data:Omit<Definition,'definitionHash'>) {
  const hash=sha(JSON.stringify(data));
  db.prepare(`INSERT INTO metric_registry_definitions
    (project_id,definition_id,revision,name,query_json,expected_fingerprint,created_at,definition_hash)
    VALUES(?,?,?,?,?,?,?,?)`).run(data.projectId,data.id,data.revision,data.name,JSON.stringify(data.query),
      data.expectedFingerprint,data.createdAt,hash);
  return definition(db,data.projectId,data.id,data.revision);
}

const pageSize=25;
export function list(db:DatabaseSync,p:string,query:unknown) {
  const start=offset(query);
  const rows=db.prepare(definitions+`AND revision=(SELECT max(revision) FROM metric_registry_definitions x
    WHERE x.project_id=d.project_id AND x.definition_id=d.definition_id)
    ORDER BY created_at DESC,definition_id LIMIT ? OFFSET ?`).all(p,pageSize+1,start) as unknown as Saved[];
  return {items:rows.slice(0,pageSize).map(decode),nextOffset:rows.length>pageSize?start+pageSize:null,snapshotOnly:true};
}
const receiptCols=`id,definition_id AS definitionId,revision,fingerprint,status,verified,eligible,created_at AS createdAt`;
function summary(row:ReceiptRow) {
  return {id:row.id,definitionId:row.definitionId,revision:row.revision,fingerprint:row.fingerprint,
    status:row.status,verified:!!row.verified,eligibleForReview:!!row.eligible,createdAt:row.createdAt};
}
export function history(db:DatabaseSync,p:string,id:string,query:unknown) {
  const current=definition(db,p,id);
  const start=offset(query);
  const rows=db.prepare(definitions+'AND definition_id=? ORDER BY revision DESC LIMIT ? OFFSET ?')
    .all(p,id,pageSize+1,start) as unknown as Saved[];
  const versions=rows.slice(0,pageSize).map(decode);
  const source=db.prepare('SELECT '+receiptCols+' FROM metric_registry_receipts '+
    'WHERE project_id=? AND definition_id=? AND revision BETWEEN ? AND ? ORDER BY revision DESC');
  const receipts=versions.length?source.all(p,id,versions.at(-1)!.revision,versions[0]!.revision) as unknown as ReceiptRow[]:[];
  return {definition:current,versions,receipts:receipts.map(summary),snapshotOnly:true,
    nextOffset:rows.length>pageSize?start+pageSize:null};
}

export function reviewable(report:Report) {
  return report.mode==='contract-grain' && report.query.mode==='contract-grain' &&
    report.status==='matched' && report.verified===true && report.eligibleForReview===true &&
    report.issueCount===0 && report.differenceCount===0 && report.missingSignatures.length===0 &&
    report.rows.length>0 && report.rows.length===report.reference.length &&
    Object.values(report.source).every(source=>source.inputs.length>0 &&
      source.inputs.every(field=>field.knowledge && field.knowledge.version>0));
}
export function storeReceipt(db:DatabaseSync,def:Definition,id:string,report:Report) {
  const json=JSON.stringify(report), bytes=Buffer.byteLength(json);
  const used=db.prepare('SELECT sum(report_bytes) AS n FROM metric_registry_receipts WHERE project_id=?')
    .get(def.projectId);
  if (Number(used?.n??0)+bytes>128*1024*1024) {
    throw new AppError(422,'VALIDATION_FAILED','该项目核验快照合计超过 128 MiB，未写入或截断');
  }
  db.prepare(`INSERT INTO metric_registry_receipts
    (project_id,definition_id,revision,id,definition_hash,fingerprint,status,verified,eligible,report_json,report_bytes,created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(def.projectId,def.id,def.revision,id,def.definitionHash,report.fingerprint,report.status,
      Number(report.verified),Number(report.eligibleForReview),json,bytes,new Date().toISOString());
}

// A receipt is a historical snapshot even if the inputs later become unavailable.
// The stored digest includes both calculations, source pins, field signatures and provenance.
export function snapshot(db:DatabaseSync,p:string,id:string,receiptId:string) {
  const row=db.prepare('SELECT '+receiptCols+',definition_hash AS definitionHash,report_json AS json '+
    'FROM metric_registry_receipts WHERE project_id=? AND definition_id=? AND id=?')
    .get(p,id,receiptId) as unknown as (ReceiptRow & {definitionHash:string;json:string})|undefined;
  if (!row) absent();
  const def=definition(db,p,id,row.revision);
  const report=JSON.parse(row.json) as Report;
  const {fingerprint,...payload}=report;
  if (def.definitionHash!==row.definitionHash || def.expectedFingerprint!==row.fingerprint ||
      report.projectId!==p || fingerprint!==row.fingerprint || sha(JSON.stringify(payload))!==fingerprint ||
      JSON.stringify(report.query)!==JSON.stringify(def.query) || report.status!==row.status ||
      report.verified!==!!row.verified || report.eligibleForReview!==!!row.eligible) inconsistent();
  const saved=db.prepare(`SELECT receipt_id AS receiptId,fingerprint,actor_id AS actorId,reason,
      reviewed_at AS reviewedAt,review_hash AS reviewHash FROM metric_registry_reviews
      WHERE project_id=? AND definition_id=? AND revision=?`).get(p,id,row.revision) as unknown as ReviewRow|undefined;
  if (saved) {
    const {reviewHash,...review}=saved;
    if (review.receiptId!==row.id || review.fingerprint!==fingerprint || !reviewable(report) ||
        sha(JSON.stringify({definitionHash:def.definitionHash,...review}))!==reviewHash) inconsistent();
  }
  return {definition:def, ...summary(row), report, review:saved??null};
}
