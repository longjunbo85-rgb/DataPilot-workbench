import { randomUUID } from 'node:crypto';
import { isIsoUtcDateTime, type PairArchive, type PairCertificate, type PairDefinition,
  type PairReceipt, type PairReceiptSummary, type PairReport } from '@datapilot/contracts';
import { LOCAL_ACTOR_ID } from '../../constants.js';
import { withReadTransaction, withTransaction } from '../../db/transaction.js';
import { AppError } from '../../errors.js';
import { identifier, invalid, object, requireProject, sha, stale } from '../etl/engine.js';
import type { EtlDeps } from '../etl/service.js';
import { pairCertificate, parsePairQuery } from './pair.js';
import { assertArtifactDraft, logArtifactDerivation, previousDerivation } from '../projects/metric-artifacts.js';
import { artifactId } from '../projects/metric-artifact-format.js';
import { METRIC_LIMITS, reject } from './model.js';

// Bound both listing size and irreversible local receipt storage. No SQL is accepted from clients.
const MAX_DEFINITIONS=50, MAX_RECEIPTS=250, MAX_ARCHIVE_BYTES=64*1024*1024;
const same=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b);
const digest=(v:unknown)=>sha(JSON.stringify(v));
function hash(x:unknown) {
  if(typeof x!=='string'||!/^[a-f0-9]{64}$/.test(x))invalid('请提供完整的双表核对指纹。');
  return x;
}
function nameOf(x:unknown){
  if(typeof x!=='string'||!x.trim()||x.length>80||/[\u0000-\u001f\u007f]/.test(x)||Buffer.from(x).toString()!==x)
    invalid('请填写 1 至 80 个字符的口径名称。');
  return x.trim();
}
function missing():never {throw new AppError(404,'ROUTE_NOT_FOUND','当前项目未找到此双表口径或回执。');}
function broken():never {stale('双表口径或归档回执与原核验记录不一致，已停止读取。');}
function decode<T>(fn:()=>T):T {try{return fn();}catch{return broken();}}
function event(d:EtlDeps,p:string,id:string,action:'save'|'execute',fingerprint:string,receiptId:string|null){
  const type='metric.pair.'+action,meta={definitionId:id,receiptId,fingerprint};
  const result=d.audit.append({projectId:p,actorId:LOCAL_ACTOR_ID,subject:'pair-metric:'+id,
    action:type,outcome:'success',safeMetadata:meta});
  d.events.append({projectId:p,taskId:null,type,safePayload:meta});
  return result.id;
}
function origin(d:Pick<EtlDeps,'db'>,p:string,id:string,fp:string,relationId:string){
  return !!d.db.prepare("SELECT 1 FROM audit_events WHERE project_id=? AND id=? AND action='metric.pair-checked' "+
    "AND outcome='success' AND json_extract(safe_metadata,'$.fingerprint')=? AND json_extract(safe_metadata,'$.relationId')=?")
    .get(p,id,fp,relationId);
}
type StoredDefinition={id:string;body:string;definitionHash:string;fingerprint:string;origin:string};
const selectDefinition='SELECT id,definition_json AS body,definition_hash AS definitionHash,fingerprint,'+
  'origin_audit_id AS origin FROM pair_metric_definitions WHERE project_id=? ';
function restoreDef(d:Pick<EtlDeps,'db'>,p:string,row:StoredDefinition):PairDefinition {
  return decode(()=>{
    const x=JSON.parse(row.body) as Omit<PairDefinition,'definitionHash'>;
    if(x.projectId!==p||identifier(x.id)!==row.id||nameOf(x.name)!==x.name||x.rule!=='left-1n-yuan-v1'||
        !same(parsePairQuery(x.query),x.query)||x.source.left.versionId!==x.query.leftVersionId||
        x.source.right.versionId!==x.query.rightVersionId||x.source.left.assetId===x.source.right.assetId||
        hash(x.expectedFingerprint)!==row.fingerprint||identifier(x.originAuditId)!==row.origin||
        !isIsoUtcDateTime(x.confirmedAt)||!isIsoUtcDateTime(x.createdAt)||digest(x)!==row.definitionHash||
        !origin(d,p,x.originAuditId,x.expectedFingerprint,x.query.relationId))broken();
    hash(x.relationshipHash);
    for(const s of [x.source.left,x.source.right]){
      identifier(s.assetId);hash(s.contentHash);hash(s.schemaHash);hash(s.coordinateHash);
      if(!Number.isSafeInteger(s.scannedRows)||s.scannedRows<1||s.scannedRows>METRIC_LIMITS.rowsPerTable)broken();
    }
    return {...x,definitionHash:row.definitionHash};
  });
}
function find(d:EtlDeps,p:string,id:string) {
  const row=d.db.prepare(selectDefinition+'AND id=?').get(p,id);
  return row?restoreDef(d,p,row as unknown as StoredDefinition):missing();
}
export { find as findPairDefinition };
const selectSummary='SELECT id,project_id AS projectId,definition_id AS definitionId,definition_hash AS definitionHash,'+
  'fingerprint,audit_id AS auditId,created_at AS createdAt,receipt_hash AS receiptHash';
const fromReceipt=' FROM pair_metric_receipts WHERE project_id=? AND definition_id=? ';
function restoreSummary(d:Pick<EtlDeps,'db'>,definition:PairDefinition,row:unknown):PairReceiptSummary {
  return decode(()=>{
    const {receiptHash,...base}=row as PairReceiptSummary;
    if(base.projectId!==definition.projectId||base.definitionId!==definition.id||
      base.definitionHash!==definition.definitionHash||base.fingerprint!==definition.expectedFingerprint||
      !isIsoUtcDateTime(base.createdAt)||digest(base)!==receiptHash)broken();
    if(!d.db.prepare("SELECT 1 FROM audit_events WHERE project_id=? AND id=? AND action='metric.pair.execute' "+
      "AND outcome='success' AND json_extract(safe_metadata,'$.definitionId')=? "+
      "AND json_extract(safe_metadata,'$.receiptId')=? AND json_extract(safe_metadata,'$.fingerprint')=?")
      .get(base.projectId,identifier(base.auditId),base.definitionId,identifier(base.id),base.fingerprint))broken();
    return {...base,receiptHash};
  });
}
function matches(def:PairDefinition,proof:PairCertificate,fingerprint:string){
  return def.expectedFingerprint===fingerprint&&proof.rule===def.rule&&proof.projectId===def.projectId&&
    proof.relationshipHash===def.relationshipHash&&proof.confirmedAt===def.confirmedAt&&
    same(proof.query,def.query)&&same(proof.source,def.source)&&proof.verified===true&&proof.published===false&&
    proof.unit==='元'&&proof.differences===0&&same(proof.rows,proof.reference);
}
export function readReceipt(d:Pick<EtlDeps,'db'>,definition:PairDefinition,id:string):PairReceipt {
  const row=d.db.prepare(selectSummary+',report_json AS body,report_bytes AS bytes'+fromReceipt+'AND id=?')
    .get(definition.projectId,definition.id,id);
  if(!row)missing();
  return decode(()=>{
    const {body,bytes,...data}=row;
    const summary=restoreSummary(d,definition,data);
    if(typeof body!=='string'||Buffer.byteLength(body)!==bytes)broken();
    const report=JSON.parse(body) as PairReport;
    const {fingerprint,auditId,...proof}=report;
    if(auditId!==summary.auditId||digest(proof)!==fingerprint||!matches(definition,proof,fingerprint))broken();
    return {summary,definition,report};
  });
}

export function savePair(d:EtlDeps,p:string,body:unknown){
  const b=object(body,['name','query','expectedFingerprint','originAuditId','requestId','historyId']);
  const name=nameOf(b.name),query=parsePairQuery(b.query),expectedFingerprint=hash(b.expectedFingerprint);
  const originAuditId=identifier(b.originAuditId),request=identifier(b.requestId);
  const historyId=b.historyId===undefined?null:artifactId(b.historyId);
  return withTransaction(d.db,()=>{
    requireProject(d,p);
    const prior=d.db.prepare(selectDefinition+'AND request_id=?').get(p,request);
    if(prior){
      const definition=restoreDef(d,p,prior as unknown as StoredDefinition);
      if(definition.expectedFingerprint!==expectedFingerprint||definition.originAuditId!==originAuditId||
        definition.name!==name||!same(query,definition.query)||previousDerivation(d,p,definition.id)!==historyId)stale('同一保存请求不能更换口径。');
      return {definition,created:false,replayed:true};
    }
    if(historyId)assertArtifactDraft(d,p,historyId,'pair',query);
    if(!origin(d,p,originAuditId,expectedFingerprint,query.relationId))stale('仅可保存本项目已经核验的口径。请重新试算。');
    const {proof,fingerprint}=pairCertificate(d,p,query);
    if(fingerprint!==expectedFingerprint)stale('核对依据已变化，请重新选择来源试算。');
    if(d.db.prepare('SELECT 1 FROM pair_metric_definitions WHERE project_id=? AND fingerprint=?').get(p,expectedFingerprint))
      stale('该口径已经保存，请从「已存双表口径」打开。');
    if(Number(d.db.prepare('SELECT count(*) AS n FROM pair_metric_definitions WHERE project_id=?').get(p)?.n)>=MAX_DEFINITIONS)
      reject('每个项目最多保存 50 个双表口径。');
    const id=randomUUID(),data={id,projectId:p,name,rule:proof.rule,query,source:proof.source,
      relationshipHash:proof.relationshipHash,confirmedAt:proof.confirmedAt,originAuditId,
      expectedFingerprint,createdAt:new Date().toISOString()};
    const json=JSON.stringify(data);
    if(Buffer.byteLength(json)>8192)reject('双表口径信息过长，未保存。');
    d.db.prepare('INSERT INTO pair_metric_definitions '+
      '(project_id,id,request_id,origin_audit_id,definition_json,definition_hash,fingerprint) VALUES(?,?,?,?,?,?,?)')
      .run(p,id,request,originAuditId,json,sha(json),fingerprint);
    event(d,p,id,'save',fingerprint,null);
    const definition=find(d,p,id);
    if(historyId)logArtifactDerivation(d,p,historyId,definition);
    return {definition,created:true,replayed:false};
  });
}
export function executePair(d:EtlDeps,p:string,id:string,body:unknown) {
  const b=object(body,['requestId','definitionHash']),request=identifier(b.requestId),definitionHash=hash(b.definitionHash);
  return withTransaction(d.db,()=>{
    requireProject(d,p);
    const definition=find(d,p,identifier(id));
    if(definition.definitionHash!==definitionHash)stale('口径指纹不一致，请重新打开。');
    const previous=d.db.prepare('SELECT id,definition_id AS did FROM pair_metric_receipts WHERE project_id=? AND request_id=?')
      .get(p,request);
    if(previous&&previous.did!==id)stale('同一复算请求不能更换口径。');
    // Never treat an old receipt or a request retry as current evidence after a signature changes.
    const {proof,fingerprint}=pairCertificate(d,p,definition.query);
    if(!matches(definition,proof,fingerprint))stale('冻结的来源或签认依据已经变化。请按新口径重新试算。');
    if(previous)return {receipt:readReceipt(d,definition,String(previous.id)),created:false,replayed:true};
    const usage=d.db.prepare('SELECT count(*) AS n,coalesce(sum(report_bytes),0) AS bytes FROM pair_metric_receipts WHERE project_id=?')
      .get(p)!;
    const rid=randomUUID(),auditId=event(d,p,id,'execute',fingerprint,rid);
    const data={id:rid,projectId:p,definitionId:id,definitionHash,fingerprint,auditId,createdAt:new Date().toISOString()};
    const json=JSON.stringify({...proof,fingerprint,auditId}),bytes=Buffer.byteLength(json);
    if(Number(usage.n)>=MAX_RECEIPTS||Number(usage.bytes)+bytes>MAX_ARCHIVE_BYTES)
      reject('每项目双表回执上限为 250 份或 64 MiB，未覆盖历史记录。');
    d.db.prepare('INSERT INTO pair_metric_receipts (project_id,definition_id,id,request_id,definition_hash,fingerprint,'+
      'audit_id,created_at,receipt_hash,report_json,report_bytes) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
      .run(p,id,rid,request,definitionHash,fingerprint,auditId,data.createdAt,digest(data),json,bytes);
    return {receipt:readReceipt(d,definition,rid),created:true,replayed:false};
  });
}
export function pairArchive(d:EtlDeps,p:string):PairArchive {
  return withReadTransaction(d.db,()=>pairSummaries(d,p));
}
/** Caller already holds the consistent read snapshot. Never fetches report_json. */
export function pairSummaries(d:EtlDeps,p:string):PairArchive {
    requireProject(d,p);
    return pairSummariesFromStore(d,p);
}
export function pairSummariesFromStore(d:Pick<EtlDeps,'db'>,p:string):PairArchive {
    const rows=d.db.prepare(selectDefinition+'ORDER BY rowid DESC LIMIT ?').all(p,MAX_DEFINITIONS+1);
    if(rows.length>MAX_DEFINITIONS)broken();
    const list=d.db.prepare(selectSummary+fromReceipt+'ORDER BY rowid DESC LIMIT ?');
    let count=0;
    return {items:rows.map(row=>{
      const definition=restoreDef(d,p,row as unknown as StoredDefinition);
      const receipts=list.all(p,definition.id,MAX_RECEIPTS+1).map(x=>restoreSummary(d,definition,x));
      count+=receipts.length;
      if(count>MAX_RECEIPTS)broken();
      return {definition,receipts};
    })};
}
export function pairHistory(d:EtlDeps,p:string,id:string,rid:string) {
  return withReadTransaction(d.db,()=>{
    requireProject(d,p);
    return {receipt:readReceipt(d,find(d,p,identifier(id)),identifier(rid)),snapshotOnly:true as const};
  });
}
