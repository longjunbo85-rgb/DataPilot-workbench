import {randomUUID} from 'node:crypto';
import {PAIR_RATIO_RULE,isIsoUtcDateTime,type PairRatioArchive,type PairRatioDefinition,type PairRatioReport,
  type PairRatioReceipt,type PairRatioReceiptSummary,type PairSource} from '@datapilot/contracts';
import {LOCAL_ACTOR_ID} from '../../constants.js';
import {withReadTransaction,withTransaction} from '../../db/transaction.js';
import {AppError} from '../../errors.js';
import {identifier,invalid,object,requireProject,sha,stale} from '../etl/engine.js';
import type {EtlDeps} from '../etl/service.js';
import {METRIC_LIMITS,reject} from '../metrics/model.js';
import {checkPairRatio,parsePairRatioQuery,recheckPairRatioCommit,ratioDeadline} from './bindings.js';
import {assertPairRatioCalculation} from './engine.js';

const MAX_DEFINITIONS=50, MAX_RECEIPTS=250, MAX_ARCHIVE_BYTES=64*1024*1024;
const same=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b);
const digest=(v:unknown)=>sha(JSON.stringify(v));
const missing=():never=>{throw new AppError(404,'ROUTE_NOT_FOUND','当前项目没有该双表回款率定义或回执。');};
const broken=():never=>stale('双表回款率定义、原回执或审计摘要不一致，未返回结果。');
function hash(v:unknown) {
  if(typeof v!=='string'||!/^[a-f0-9]{64}$/.test(v))invalid('需要完整的比率指纹');
  return v;
}
function nameOf(v:unknown){
  if(typeof v!=='string'||!v.trim()||v.length>80||/[\u0000-\u001f\u007f]/.test(v)||Buffer.from(v).toString()!==v)
    invalid('请输入不超过 80 字的双表回款率名称');
  return v.trim();
}
function safe<T>(fn:()=>T):T{try{return fn();}catch{return broken();}}
function exactKeys(value:unknown,keys:string){
  const allowed=keys.split(' '),x=object(value,allowed);
  if(allowed.some(k=>!Object.hasOwn(x,k)))broken();
}
function sourceOf(s:PairSource){
  exactKeys(s,'assetId versionId versionNumber scannedRows contentHash schemaHash coordinateHash declaredParts acceptedParts');
  for(const v of [s.assetId,s.versionId])identifier(v);
  for(const v of [s.contentHash,s.schemaHash,s.coordinateHash])hash(v);
  if(!Number.isSafeInteger(s.versionNumber)||s.versionNumber<1||
    !Number.isSafeInteger(s.scannedRows)||s.scannedRows<1||s.scannedRows>METRIC_LIMITS.rowsPerTable||
    !Number.isSafeInteger(s.acceptedParts)||s.acceptedParts<1||s.acceptedParts>500||
    (s.declaredParts!==null&&s.declaredParts!==s.acceptedParts))broken();
}
export function validateRatioDefinition(def:PairRatioDefinition):PairRatioDefinition {
  return safe(()=>{
    exactKeys(def,'id projectId name rule query source relationshipHash confirmedAt originAuditId expectedFingerprint createdAt definitionHash');
    const {definitionHash,...base}=def;
    for(const i of [base.id,base.projectId,base.originAuditId])identifier(i);
    for(const h of [base.relationshipHash,base.expectedFingerprint,definitionHash])hash(h);
    const q=parsePairRatioQuery(base.query);
    exactKeys(base.source,'left right');
    const {left,right}=base.source;
    sourceOf(left);sourceOf(right);
    if(def.rule!==PAIR_RATIO_RULE||!same(q,base.query)||nameOf(base.name)!==base.name||left.versionId!==q.leftVersionId||
      right.versionId!==q.rightVersionId||left.assetId===right.assetId||!isIsoUtcDateTime(base.createdAt)||
      !isIsoUtcDateTime(base.confirmedAt)||base.confirmedAt>base.createdAt||digest(base)!==definitionHash)broken();
    return def;
  });
}
function summaryBase(x:Omit<PairRatioReceiptSummary,'receiptHash'>) {
  const {id,projectId,definitionId,definitionHash,fingerprint,auditId,createdAt,coverageComplete}=x;
  return {id,projectId,definitionId,definitionHash,fingerprint,auditId,createdAt,coverageComplete};
}
function verifySummary(def:PairRatioDefinition,s:PairRatioReceiptSummary){
  exactKeys(s,'id projectId definitionId definitionHash fingerprint auditId createdAt coverageComplete receiptHash');
  if(s.projectId!==def.projectId||s.definitionId!==def.id||s.definitionHash!==def.definitionHash||s.fingerprint!==def.expectedFingerprint||
    !isIsoUtcDateTime(s.createdAt)||s.createdAt<def.createdAt||typeof s.coverageComplete!=='boolean'||
    digest(summaryBase(s))!==s.receiptHash)broken();
  identifier(s.id);identifier(s.auditId);
}
export function validateRatioReport(def:PairRatioDefinition,summary:PairRatioReceiptSummary,report:PairRatioReport):PairRatioReport {
  return safe(()=>{
    verifySummary(def,summary);
    exactKeys(report,'rule zone projectId query source relationshipHash confirmedAt rows groups total reference trace excluded verified coverageComplete published fingerprint');
    const {fingerprint,...body}=report;
    if(body.rule!==PAIR_RATIO_RULE||body.zone!=='Asia/Shanghai'||body.published!==false||body.verified!==true||
      body.projectId!==def.projectId||body.relationshipHash!==def.relationshipHash||body.confirmedAt!==def.confirmedAt||
      !same(def.source,body.source)||!same(def.query,body.query)||summary.coverageComplete!==body.coverageComplete||
      fingerprint!==summary.fingerprint||digest(body)!==fingerprint)broken();
    const {rows,groups,total,reference,trace,excluded,verified,coverageComplete}=report;
    assertPairRatioCalculation({rows,groups,total,reference,trace,excluded,verified,coverageComplete},report.query);
    if(total.contracts!==rows.length||total.contracts+excluded.contracts!==def.source.left.scannedRows||
       total.receipts+excluded.receiptsOutOfPeriod+excluded.receiptsOutsideCohort!==def.source.right.scannedRows||
       trace.some(t=>t.contract.part>def.source.left.acceptedParts||t.receipts.some(r=>r.coordinate.part>def.source.right.acceptedParts)))
      broken();
    return report;
  });
}
type Db=Pick<EtlDeps,'db'>;
const sel='SELECT id,definition_json AS body,origin_audit_id AS origin,definition_hash AS definitionHash,'+
  'fingerprint FROM pair_ratio_definitions WHERE project_id=? ';
function fromDef(d:Db,p:string,row:Record<string,unknown>):PairRatioDefinition {
  return safe(()=>{
    const def=validateRatioDefinition(JSON.parse(String(row.body)) as PairRatioDefinition);
    if(def.projectId!==p||def.id!==row.id||def.originAuditId!==row.origin||def.definitionHash!==row.definitionHash||
      def.expectedFingerprint!==row.fingerprint||!d.db.prepare("SELECT 1 FROM audit_events WHERE project_id=? AND id=? "+
    "AND action='metric.pair-ratio.save' AND outcome='success' AND subject=? AND json_extract(safe_metadata,'$.definitionId')=? "+
    "AND json_extract(safe_metadata,'$.fingerprint')=?").get(p,def.originAuditId,'pair-ratio:'+def.id,def.id,def.expectedFingerprint))broken();
    return def;
  });
}
export function findRatioDefinition(d:Db,p:string,id:string){
  const r=d.db.prepare(sel+'AND id=?').get(p,identifier(id));
  return r?fromDef(d,p,r):missing();
}
const receiptSel='SELECT id,project_id AS projectId,definition_id AS definitionId,definition_hash AS definitionHash,fingerprint,'+
  'audit_id AS auditId,created_at AS createdAt,coverage_complete AS covered,receipt_hash AS receiptHash';
const receiptFrom=' FROM pair_ratio_receipts WHERE project_id=? AND definition_id=? ';
function fromSummary(d:Db,def:PairRatioDefinition,row:Record<string,unknown>){
  return safe(()=>{
    const {covered,receiptHash,...rest}=row;
    if(covered!==0&&covered!==1)broken();
    const s={...summaryBase({...rest,coverageComplete:covered===1} as Omit<PairRatioReceiptSummary,'receiptHash'>),
      receiptHash:hash(receiptHash)};
    verifySummary(def,s);
    if(!d.db.prepare("SELECT 1 FROM audit_events WHERE project_id=? AND id=? AND action='metric.pair-ratio.execute' "+
      "AND outcome='success' AND subject=? AND json_extract(safe_metadata,'$.definitionId')=? AND "+
      "json_extract(safe_metadata,'$.receiptId')=? AND json_extract(safe_metadata,'$.fingerprint')=?")
      .get(s.projectId,s.auditId,'pair-ratio:'+def.id,def.id,s.id,s.fingerprint))broken();
    return s;
  });
}
export function ratioSummaries(d:Db,p:string,id?:string):PairRatioArchive {
  const defs=d.db.prepare(sel+'AND (? IS NULL OR id=?) ORDER BY rowid DESC LIMIT ?').all(p,id??null,id??null,MAX_DEFINITIONS+1);
  if(defs.length>MAX_DEFINITIONS)broken();
  const list=d.db.prepare(receiptSel+receiptFrom+'ORDER BY rowid DESC LIMIT ?');
  let n=0;
  return {items:defs.map(x=>{
    const definition=fromDef(d,p,x),receipts=list.all(p,definition.id,MAX_RECEIPTS+1).map(r=>fromSummary(d,definition,r));
    n+=receipts.length;
    if(n>MAX_RECEIPTS)broken();
    return {definition,receipts};
  })};
}
export function readRatioReceipt(d:Db,definition:PairRatioDefinition,id:string):PairRatioReceipt {
  const {projectId}=definition;
  const r=d.db.prepare(receiptSel+',report_json AS body,report_bytes AS bytes'+receiptFrom+'AND id=?')
    .get(projectId,definition.id,identifier(id));
  if(!r)return missing();
  const {body,bytes,...meta}=r;
  if(typeof body!=='string'||Buffer.byteLength(body)!==bytes||Buffer.byteLength(body)>METRIC_LIMITS.responseBytes)return broken();
  const summary=fromSummary(d,definition,meta),report=safe(()=>JSON.parse(body) as PairRatioReport);
  return {summary,definition,report:validateRatioReport(definition,summary,report)};
}
function event(d:EtlDeps,p:string,id:string,report:PairRatioReport,rid:string|null) {
  const action=rid?'metric.pair-ratio.execute':'metric.pair-ratio.save';
  const safe={definitionId:id,receiptId:rid,fingerprint:report.fingerprint,
    relationId:report.query.relationId,coverageComplete:report.coverageComplete};
  const audit=d.audit.append({projectId:p,actorId:LOCAL_ACTOR_ID,subject:'pair-ratio:'+id,
    action,outcome:'success',safeMetadata:safe}).id;
  d.events.append({projectId:p,type:action,taskId:null,safePayload:safe});
  return audit;
}
export function saveRatio(d:EtlDeps,p:string,body:unknown) {
  const o=object(body,['name','query','expectedFingerprint','requestId']),name=nameOf(o.name),q=parsePairRatioQuery(o.query),
    fingerprint=hash(o.expectedFingerprint),request=identifier(o.requestId);
  requireProject(d,p);
  function previous(){
    const row=d.db.prepare(sel+'AND request_id=?').get(p,request);
    if(!row)return;
    const def=fromDef(d,p,row);
    if(def.name!==name||def.expectedFingerprint!==fingerprint||!same(def.query,q))
      stale('该保存请求已经使用，不能更换指标定义');
    return {definition:def,created:false,replayed:true};
  }
  const prior=previous();if(prior)return prior;
  const deadline=ratioDeadline(),frozen=checkPairRatio(d,p,q,deadline),report=frozen.report;
  if(report.fingerprint!==fingerprint)stale('试算结果已失效，请重新读取并复算后保存');
  if(!report.total.contracts)reject('该期间内没有生效合同，不能将空期间当成可复算定义');
  return withTransaction(d.db,()=>{
    deadline();const cached=previous();if(cached)return cached;
    recheckPairRatioCommit(d,p,frozen);
    if(d.db.prepare('SELECT 1 FROM pair_ratio_definitions WHERE project_id=? AND fingerprint=?').get(p,fingerprint))
      stale('该完整口径已保存，请到已存双表回款率打开');
    if(Number(d.db.prepare('SELECT count(*) n FROM pair_ratio_definitions WHERE project_id=?').get(p)?.n)>=MAX_DEFINITIONS)
      reject('每项目至多 50 个双表回款率定义');
    const id=randomUUID(),originAuditId=event(d,p,id,report,null);
    const base={id,projectId:p,name,rule:PAIR_RATIO_RULE,query:q,source:report.source,
      relationshipHash:report.relationshipHash,confirmedAt:report.confirmedAt,originAuditId,expectedFingerprint:fingerprint,
      createdAt:new Date().toISOString()};
    const definition={...base,definitionHash:digest(base)},data=JSON.stringify(definition);
    d.db.prepare('INSERT INTO pair_ratio_definitions(project_id,id,request_id,origin_audit_id,definition_json,definition_hash,fingerprint) VALUES(?,?,?,?,?,?,?)')
      .run(p,id,request,originAuditId,data,definition.definitionHash,fingerprint);
    return {definition,created:true,replayed:false};
  });
}
export function executeRatio(d:EtlDeps,p:string,id:string,body:unknown){
  const o=object(body,['requestId','definitionHash']),request=identifier(o.requestId),hashValue=hash(o.definitionHash);
  requireProject(d,p);
  const def=findRatioDefinition(d,p,id);
  if(def.definitionHash!==hashValue)stale('定义指纹与当前双表回款率不符');
  const deadline=ratioDeadline(),frozen=checkPairRatio(d,p,def.query,deadline),report=frozen.report;
  if(report.fingerprint!==def.expectedFingerprint)stale('冻结口径、签认或来源已变化，旧回执不能当成当前结果');
  const data=JSON.stringify(report),size=Buffer.byteLength(data);
  const out=withTransaction(d.db,()=>{
    deadline();recheckPairRatioCommit(d,p,frozen);
    const cached=d.db.prepare('SELECT id,definition_id AS definitionId FROM pair_ratio_receipts WHERE project_id=? AND request_id=?').get(p,request);
    if(cached){
      if(cached.definitionId!==id)stale('同一执行请求不能复用到其他回款率定义');
      return {cached:identifier(cached.id),summary:null};
    }
    const used=d.db.prepare('SELECT count(*) n,coalesce(sum(report_bytes),0) AS bytes FROM pair_ratio_receipts WHERE project_id=?').get(p);
    if(Number(used?.n)>=MAX_RECEIPTS||Number(used?.bytes)+size>MAX_ARCHIVE_BYTES)
      reject('本项目回款率回执已达 250 份或 64 MiB 上限，未写入或覆盖');
    const rid=randomUUID(),auditId=event(d,p,id,report,rid);
    const base=summaryBase({id:rid,projectId:p,definitionId:id,definitionHash:hashValue,fingerprint:report.fingerprint,auditId,
      createdAt:new Date().toISOString(),coverageComplete:report.coverageComplete});
    const summary={...base,receiptHash:digest(base)};
    d.db.prepare('INSERT INTO pair_ratio_receipts(project_id,definition_id,id,request_id,definition_hash,fingerprint,'+
      'audit_id,created_at,receipt_hash,report_json,report_bytes,coverage_complete) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(p,id,rid,request,hashValue,base.fingerprint,auditId,base.createdAt,summary.receiptHash,data,size,base.coverageComplete?1:0);
    return {cached:null,summary};
  });
  if(out.cached)return {receipt:readRatioReceipt(d,def,out.cached),created:false,replayed:true};
  return {receipt:{summary:out.summary!,definition:def,report},created:true,replayed:false};
}
export const listRatio=(d:EtlDeps,p:string)=>withReadTransaction(d.db,()=>{
  if(!d.projects.findById(p))missing();
  return ratioSummaries(d,p);
});
export const ratioHistory=(d:EtlDeps,p:string,id:string,rid:string)=>withReadTransaction(d.db,()=>{
  const def=findRatioDefinition(d,p,id);
  return {receipt:readRatioReceipt(d,def,rid),snapshotOnly:true as const};
});
