import {lstatSync} from 'node:fs';
import type {
  RepaymentBasisState,TripleAnalysisQuery,TripleAnalysisSource,TripleRepaymentDetail,TripleRepaymentOffer,
  TripleRepaymentOffers,TripleRepaymentPoint,TripleRepaymentRef,TripleRepaymentSeries,TripleRepaymentSeriesInput,TripleRepaymentValue
} from '@datapilot/contracts';
import {withReadTransaction} from '../../db/transaction.js';
import {AppError} from '../../errors.js';
import {identifier,invalid,object,stale} from '../etl/engine.js';
import type {EtlDeps} from '../etl/service.js';
import {definition,reviewable,snapshot,type Definition,type Report} from '../metric-registry/store.js';
import {bindingHeader,metricLayout} from '../metrics/bindings.js';
import {checkPeriod,METRIC_LIMITS,type MetricRow} from '../metrics/model.js';
import {digest,hashOf,project} from './service.js';

const roles=['subjects','contracts','receipts'] as const;
const version=1 as const, maxOffers=80, maxPoints=8, subjectOptions=48, maxReadBytes=16*1024*1024;
const compare=(a:string,b:string)=>a<b?-1:a>b?1:0;
const absent=():never=>{throw new AppError(404,'ROUTE_NOT_FOUND','本项目没有所选三表核验回执。');};
const notQualified=():never=>stale('仅接受完整签认、原独立复算一致的合同粒度回执。明细错例、差异、缺签和迁入历史不可比较。');
const broken=():never=>stale('三表定义、回执身份、来源或独立台账不一致，未读取替代结果。');
const money=/^-?(?:0|[1-9]\d{0,43})\.\d{2}$/;
function revision(raw:unknown){
  if(typeof raw!=='number'||!Number.isSafeInteger(raw)||raw<1||raw>1e6)invalid('请提供确切的三表定义修订号。');
  return raw;
}
function subject(raw:unknown){
  if(typeof raw!=='string'||!raw||raw.trim()!==raw||Buffer.byteLength(raw)>160||Buffer.from(raw).toString()!==raw||
    /[\x00-\x1f\x7f]/.test(raw))invalid('请提供原回执中的准确主体编号。');
  return raw;
}
function reference(raw:unknown):TripleRepaymentRef{
  const v=object(raw,['kind','definitionId','revision','definitionHash','receiptId','fingerprint','evidenceHash']);
  if(v.kind!=='triple')invalid('请提供三表合同粒度回执，不能混用双表。');
  return {kind:'triple',definitionId:identifier(v.definitionId),definitionHash:hashOf(v.definitionHash),
    revision:revision(v.revision),receiptId:identifier(v.receiptId),fingerprint:hashOf(v.fingerprint),evidenceHash:hashOf(v.evidenceHash)};
}
function policy(q:Definition['query']){
  const {asOf:_,...rest}=q;return rest;
}
function auditId(d:EtlDeps,p:string,id:string,rev:number,rid:string):string|null {
  const row=d.db.prepare("SELECT id FROM audit_events WHERE project_id=? AND subject=? AND action='metric.registry.execute' "+
    "AND outcome='success' AND json_extract(safe_metadata,'$.definitionId')=? "+
    "AND json_extract(safe_metadata,'$.revision')=? AND json_extract(safe_metadata,'$.receiptId')=? ORDER BY seq ASC LIMIT 1")
    .get(p,'metric:'+id,id,rev,rid);
  return row?identifier(row.id):null;
}
function makeRef(p:string,def:Definition,rid:string,fingerprint:string,at:string,audit:string):TripleRepaymentRef{
  if(fingerprint!==def.expectedFingerprint||!Number.isFinite(Date.parse(at)))return broken();
  const x={kind:'triple' as const,definitionId:def.id,definitionHash:def.definitionHash,
    revision:def.revision,receiptId:rid,fingerprint};
  return {...x,evidenceHash:digest([p,x,at,audit])};
}
type Header={
  definitionId:string;revision:number;id:string|null;fingerprint:string|null;
  verified:number|null;eligible:number|null;status:string|null;recordedAt:string|null;
};
const headerCols='d.definition_id AS definitionId,d.revision,r.id,r.fingerprint,r.verified,r.eligible,r.status,r.created_at AS recordedAt';
const headerFrom=' FROM metric_registry_definitions d LEFT JOIN metric_registry_receipts r ON '+
  'r.project_id=d.project_id AND r.definition_id=d.definition_id AND r.revision=d.revision WHERE d.project_id=? ';
export function tripleOffers(d:EtlDeps,p:string):TripleRepaymentOffers{
  return withReadTransaction(d.db,()=>{
    project(d,p);
    const rows=d.db.prepare('SELECT '+headerCols+headerFrom+
      'ORDER BY d.created_at DESC,d.definition_id,d.revision DESC LIMIT ?').all(p,maxOffers+1) as unknown as Header[];
    const items:TripleRepaymentOffer[]=rows.slice(0,maxOffers).map(row=>{
      const v=definition(d.db,p,row.definitionId,row.revision),
        head={definitionId:v.id,definitionHash:v.definitionHash,revision:v.revision,name:v.name,from:v.query.from,asOf:v.query.asOf,
          candidatePolicyHash:digest([p,policy(v.query)])};
      const out=(state:TripleRepaymentOffer['state'],receipt:TripleRepaymentOffer['receipt']=null)=>({...head,state,receipt});
      if(v.query.mode!=='contract-grain')return out('not-contract-grain');
      if(!row.id)return out('unrun');
      if(row.status!=='matched'||row.verified!==1||row.eligible!==1||!row.recordedAt||!row.fingerprint)return out('unverified');
      const audit=auditId(d,p,v.id,v.revision,row.id);
      if(!audit)return out('missing-audit');
      return out('eligible',{ref:makeRef(p,v,row.id,row.fingerprint,row.recordedAt,audit),recordedAt:row.recordedAt});
    });
    return {version,projectId:p,readOnly:true,items:items.sort((a,b)=>compare(a.asOf,b.asOf)||
      compare(a.definitionId,b.definitionId)||a.revision-b.revision),limited:rows.length>maxOffers};
  });
}
function picked(d:EtlDeps,p:string,x:TripleRepaymentRef){
  const row=d.db.prepare('SELECT report_bytes AS bytes FROM metric_registry_receipts '+
    'WHERE project_id=? AND definition_id=? AND revision=? AND id=?').get(p,x.definitionId,x.revision,x.receiptId);
  if(!row)return absent();
  if(typeof row.bytes!=='number'||!Number.isSafeInteger(row.bytes)||row.bytes<2||row.bytes>METRIC_LIMITS.responseBytes)return broken();
  return row.bytes;
}
function projectValue(r:MetricRow):TripleRepaymentValue{
  if(!r||typeof r.subjectId!=='string'||typeof r.contractAmount!=='string'||typeof r.receiptAmount!=='string'||
    !money.test(r.contractAmount)||!money.test(r.receiptAmount)||
    !Number.isSafeInteger(r.contractCount)||r.contractCount<0||r.contractCount>5000||
    !Number.isSafeInteger(r.receiptCount)||r.receiptCount<0||r.receiptCount>5000||
    (r.contractAmount==='0.00'?r.ratePct!==null:typeof r.ratePct!=='string'||!money.test(r.ratePct)))return broken();
  return {subjectId:r.subjectId,contracts:r.contractCount,contractYuan:r.contractAmount,receipts:r.receiptCount,
    receiptYuan:r.receiptAmount,percent:r.ratePct};
}
function twoPaths(report:Report){
  if(!Array.isArray(report.rows)||!Array.isArray(report.reference)||report.rows.length>METRIC_LIMITS.rowsPerTable)
    return broken();
  const main=new Map<string,TripleRepaymentValue>(),other=new Map<string,TripleRepaymentValue>();
  for(const [rows,keys] of [[report.rows,main],[report.reference,other]] as const)for(const row of rows){
    const item=projectValue(row);
    if(keys.has(item.subjectId))return broken();
    keys.set(item.subjectId,item);
  }
  if(main.size!==other.size||Array.from(main).some(([key,v])=>digest(v)!==digest(other.get(key)??null)))return broken();
  return {main,other};
}
function normalizeSource(r:Report):TripleAnalysisSource[]{
  return roles.map(role=>{
    const s=r.source[role], {assetId,versionId,sourceId,contentHash,schemaHash,coordinateHash,scannedRows,declaredParts,acceptedParts}=s;
    if(!Number.isSafeInteger(acceptedParts)||acceptedParts<1||!Number.isSafeInteger(scannedRows)||scannedRows<0||!s.fields.length||
      s.fields.length!==s.inputs.length||s.inputs.some((i,index)=>i.fieldKey!==s.fields[index]||!i.knowledge))return broken();
    return {role,assetId:identifier(assetId),versionId:identifier(versionId),sourceId:identifier(sourceId),contentHash:hashOf(contentHash),
      schemaHash:hashOf(schemaHash),coordinateHash:hashOf(coordinateHash),scannedRows,declaredParts,acceptedParts,
      fields:s.inputs.map(i=>({fieldKey:i.fieldKey,knowledgeId:identifier(i.knowledge!.id),revision:revision(i.knowledge!.version)}))};
  });
}
function cohortOf(p:string,def:Definition,r:Report):TripleRepaymentSeries['cohort']{
  if(def.query.mode!=='contract-grain'||r.mode!=='contract-grain'||r.unit!=='元'||r.timezone!=='Asia/Shanghai'||
    r.algorithm!=='sqlite-cents-v1'||r.referenceAlgorithm!=='typescript-ledger-v1'||r.rounding!=='HALF_AWAY_FROM_ZERO'||
    r.zeroDenominator!=='NULL'||r.asOf!==def.query.asOf||r.from!==def.query.from||
    !Array.isArray(r.relationshipHashes)||r.relationshipHashes.length!==2)return notQualified();
  checkPeriod({from:r.from,asOf:r.asOf,mode:'contract-grain',activeValue:def.query.status==='all-effective'?null:def.query.status.activeValue});
  const q=policy(def.query) as TripleAnalysisQuery,relation=r.relationshipHashes.map(hashOf) as [string,string];
  const body={from:r.from,zone:r.timezone,moneyUnit:r.unit,ratioUnit:'%' as const,
    mainAlgorithm:'sqlite-cents-v1' as const,referenceAlgorithm:'typescript-ledger-v1' as const,rounding:r.rounding,zeroDenominator:r.zeroDenominator,
    query:q,relationshipHashes:relation,sources:normalizeSource(r)};
  // Actual signature, coverage and layout in the old receipt are bound. asOf is deliberately the only query field omitted.
  return {sha256:digest([p,body,r.source]),...body};
}
function open(d:EtlDeps,p:string,ref:TripleRepaymentRef){
  const original=snapshot(d.db,p,ref.definitionId,ref.receiptId);
  const {definition:def,report:r}=original;
  if(!reviewable(r))return notQualified();
  const audit=auditId(d,p,def.id,def.revision,original.id);
  if(!audit)return notQualified();
  const actual=makeRef(p,def,original.id,original.fingerprint,original.createdAt,audit);
  if(digest(actual)!==digest(ref)||ref.revision!==original.revision)return broken();
  // Save binds this definition revision to exact source metadata. Never let a report
  // without that native audit capture masquerade as a confirmed historical result.
  const save=d.db.prepare("SELECT json_extract(safe_metadata,'$.inputDigest') AS proof FROM audit_events "+
    "WHERE project_id=? AND subject=? AND action='metric.registry.save' AND outcome='success' "+
    "AND json_extract(safe_metadata,'$.definitionId')=? AND json_extract(safe_metadata,'$.revision')=? ORDER BY seq LIMIT 1")
    .get(p,'metric:'+def.id,def.id,def.revision);
  if(!save?.proof||save.proof!==digest([def.definitionHash,r.source,r.relationshipHashes]))return broken();
  return {ref:actual,def,report:r,recordedAt:original.createdAt,audit,cohort:cohortOf(p,def,r),...twoPaths(r)};
}
type Saved=ReturnType<typeof open>;

function liveBasis(d:EtlDeps,p:string,active:boolean,x:Saved):{basis:RepaymentBasisState;basisReason:string|null}{
  if(!active)return {basis:'archived',basisReason:'项目已归档，仅可回看原结果。'};
  try{
    const v=metricLayout(d,p,x.def.query);
    const source=Object.fromEntries(roles.map(role=>[role,bindingHeader(d,p,role,...v[role]).source]));
    const relations=[digest(v.first),digest(v.second)];
    for(const s of Object.values(source)){
      const folder=lstatSync(d.storage.derivedAbsolute('project-'+p,s.versionId),{throwIfNoEntry:false});
      const file=lstatSync(d.storage.rowStorePaths('project-'+p,s.versionId).rows,{throwIfNoEntry:false});
      if(!folder?.isDirectory()||folder.isSymbolicLink()||!file?.isFile()||file.isSymbolicLink()||file.nlink!==1)
        return {basis:'unavailable',basisReason:'原封存行文件当前不可访问；不读取替代版本。'};
    }
    if(digest([source,relations])!==digest([x.report.source,x.report.relationshipHashes]))
      return {basis:'drift',basisReason:'封存版本、关系或字段签认的摘要已变化。'};
    return {basis:'aligned',basisReason:null};
  }catch(e){
    return {basis:e instanceof AppError&&e.statusCode===409?'drift':'unavailable',
      basisReason:e instanceof AppError?e.message:'当前无法对照签认绑定。'};
  }
}
function point(d:EtlDeps,p:string,active:boolean,x:Saved,subjectId:string|null):TripleRepaymentPoint{
  const value=subjectId===null?null:x.main.get(subjectId)??null,reference=subjectId===null?null:x.other.get(subjectId)??null;
  return {ref:x.ref,name:x.def.name,asOf:x.def.query.asOf,recordedAt:x.recordedAt,auditId:x.audit,
    ...liveBasis(d,p,active,x),supersededRevision:definition(d.db,p,x.def.id).revision!==x.def.revision,
    valueState:subjectId===null?'choose-subject':!value?'missing-subject':value.percent===null?'undefined-ratio':'verified',
    value,reference};
}
function parse(raw:unknown):TripleRepaymentSeriesInput{
  const v=object(raw,['receipts','subjectId']);
  if(!Array.isArray(v.receipts)||!v.receipts.length||v.receipts.length>maxPoints)invalid('请选择 1 至 8 个已核验截止日。');
  const receipts=v.receipts.map(reference);
  if(new Set(receipts.map(r=>r.receiptId)).size!==receipts.length)invalid('一个截止日不能重复选用同一回执。');
  return {receipts,subjectId:v.subjectId===null?null:subject(v.subjectId)};
}
export function tripleSeries(d:EtlDeps,p:string,raw:unknown):TripleRepaymentSeries{
  const q=parse(raw);
  return withReadTransaction(d.db,()=>{
    const active=project(d,p).status==='active';
    if(q.receipts.reduce((n,r)=>n+picked(d,p,r),0)>maxReadBytes)invalid('本次回执正文合计超出 16 MiB；请减少截止日。');
    const reports=q.receipts.map(r=>open(d,p,r)).sort((a,b)=>compare(a.def.query.asOf,b.def.query.asOf)),cohort=reports[0]!.cohort;
    if(reports.some(r=>r.cohort.sha256!==cohort.sha256))invalid('只比较同一起日、关系、字段签认、封存版本、金额单位和生效规则。');
    if(new Set(reports.map(r=>r.def.query.asOf)).size!==reports.length)invalid('每个截止日只能选择一个原回执。');
    const subjects=[...new Set(reports.flatMap(r=>Array.from(r.main.keys())))].sort(compare);
    if(q.subjectId!==null&&!subjects.includes(q.subjectId))absent();
    const points=reports.map(x=>point(d,p,active,x,q.subjectId));
    const base={version,kind:'triple-repayment-trend' as const,projectId:p,readOnly:true as const,snapshotOnly:true as const,
      comparison:'cumulative-as-of' as const,subjectId:q.subjectId,cohort,points};
    return {...base,viewHash:digest(base),subjects:subjects.slice(0,subjectOptions),subjectCount:subjects.length};
  });
}
export function tripleDetail(d:EtlDeps,p:string,raw:unknown):TripleRepaymentDetail{
  const input=object(raw,['receipt','subjectId']),ref=reference(input.receipt),subjectId=subject(input.subjectId);
  return withReadTransaction(d.db,()=>{
    const {status}=project(d,p);picked(d,p,ref);
    const original=open(d,p,ref);
    const value=point(d,p,status==='active',original,subjectId);
    if(value.valueState==='missing-subject')return absent();
    return {version,projectId:p,readOnly:true,subjectId,point:value,sources:original.cohort.sources,
      rowProvenance:{status:'no-certified-coordinates',
        reason:'三表一致回执保留输入版本、字段签认与逐主体两路结果，原逐行坐标只针对差异抽样，不能用这些信息还原已核验主体的参与行。'}};
  });
}
