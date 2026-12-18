import type {
  EvidenceCoordinate,PairRatioDefinition,PairRatioReceipt,PairRatioReceiptSummary,PairRatioRow,RepaymentBasisState,
  RepaymentDrill,RepaymentOffers,RepaymentPoint,RepaymentReceiptRef,RepaymentSeries,RepaymentSeriesRequest,RepaymentValueState
} from '@datapilot/contracts';
import {withReadTransaction} from '../../db/transaction.js';
import {AppError} from '../../errors.js';
import {identifier,invalid,object,sha,stale} from '../etl/engine.js';
import type {EtlDeps} from '../etl/service.js';
import {readPinnedEvidenceRows,type PinnedEvidenceInput} from '../knowledge/metric-evidence.js';
import {ratioSource} from '../metric-catalog/service.js';
import {ratioFields} from '../pair-ratio/bindings.js';
import {findRatioDefinition,ratioSummaries,readRatioReceipt} from '../pair-ratio/store.js';

const version=1 as const,maxPoints=8,groupListLimit=48,pageSize=20,maxReceiptCoordinates=6;
export const digest=(x:unknown)=>sha(JSON.stringify(x));
const compare=(a:string,b:string)=>a<b?-1:a>b?1:0;

const missing=():never=>{throw new AppError(404,'ROUTE_NOT_FOUND','本项目没有所选分析回执或记录。');};
export function project(d:EtlDeps,p:string){
  const found=d.projects.findById(identifier(p));
  if(!found||found.id!==p||found.directoryName!=='project-'+p)
    throw new AppError(404,'PROJECT_NOT_FOUND','项目不存在。');
  return found;
}
export function hashOf(v:unknown){
  if(typeof v!=='string'||!(/^[a-f0-9]{64}$/).test(v))invalid('请选择带原始 SHA-256 校验值的已存回执。');
  return v;
}
function rawKey(v:unknown){
  if(typeof v!=='string'||Buffer.byteLength(v)>160||Buffer.from(v).toString()!==v||/[\x00-\x1f\x7f]/u.test(v))
    invalid('分组键或合同编号无效。');
  return v;
}
const groupOf=(v:unknown)=>v===null?null:rawKey(v);
function reference(raw:unknown):RepaymentReceiptRef{
  const r=object(raw,['kind','revision','definitionId','definitionHash','receiptId','receiptHash','fingerprint']);
  if(r.kind!=='ratio'||r.revision!==null)invalid('请选择无修订号的双表回款率口径，不能混用其他指标。');
  return {kind:'ratio',revision:null,definitionId:identifier(r.definitionId),definitionHash:hashOf(r.definitionHash),
    receiptId:identifier(r.receiptId),receiptHash:hashOf(r.receiptHash),fingerprint:hashOf(r.fingerprint)};
}
function refOf(d:PairRatioDefinition,s:PairRatioReceiptSummary):RepaymentReceiptRef{
  return {kind:'ratio',revision:null,definitionId:d.id,definitionHash:d.definitionHash,receiptId:s.id,
    receiptHash:s.receiptHash,fingerprint:s.fingerprint};
}
function basisOf(def:PairRatioDefinition){
  const {asOf:_,...q}=def.query;
  const data={
    from:q.from,zone:'Asia/Shanghai' as const,moneyUnit:'元' as const,ratioUnit:'%' as const,rule:def.rule,
    noReceipts:q.noReceipts,groupField:q.group?.key??null,relationId:q.relationId,relationshipHash:def.relationshipHash,
    confirmedAt:def.confirmedAt,query:q,source:def.source
  };
  return {sha256:digest([def.projectId,data]),...data};
}
function stateOf(d:EtlDeps,p:string,active:boolean,def:PairRatioDefinition):{basis:RepaymentBasisState;basisReason:string|null} {
  if(!active)return {basis:'archived',basisReason:'项目已归档，本页仅比较当时回执。'};
  const read=ratioSource(d,p,def);
  return {basis:read.source==='valid'?'aligned':read.source==='drift'?'drift':'unavailable',basisReason:read.reason};
}
export function repaymentOffers(d:EtlDeps,p:string):RepaymentOffers{
  return withReadTransaction(d.db,()=>{
    project(d,p);
    const items=ratioSummaries(d,p).items.map(({definition:v,receipts})=>({
      definitionId:v.id,definitionHash:v.definitionHash,name:v.name,from:v.query.from,asOf:v.query.asOf,
      cohortHash:basisOf(v).sha256,groupField:v.query.group?.key??null,noReceipts:v.query.noReceipts,
      receipts:receipts.map(s=>({ref:refOf(v,s),recordedAt:s.createdAt,coverageComplete:s.coverageComplete}))
    })).sort((a,b)=>compare(a.asOf,b.asOf)||compare(a.definitionId,b.definitionId));
    return {version,projectId:p,readOnly:true,items};
  });
}
function open(d:EtlDeps,p:string,ref:RepaymentReceiptRef) {
  const def=findRatioDefinition(d,p,ref.definitionId);
  if(def.definitionHash!==ref.definitionHash)stale('定义指纹已经变化，未使用其他口径。');
  const saved=readRatioReceipt(d,def,ref.receiptId);
  if(saved.summary.receiptHash!==ref.receiptHash||saved.summary.fingerprint!==ref.fingerprint)
    stale('原回执及证据指纹与所选记录不符。');
  return saved;
}
function requireGroup(def:PairRatioDefinition,group:string|null){
  if(group!==null&&!def.query.group)invalid('所选口径未按字段分组，不能选择分组。');
}
function parse(raw:unknown):RepaymentSeriesRequest{
  const r=object(raw,['receipts','group']);
  if(!Array.isArray(r.receipts)||r.receipts.length<1||r.receipts.length>maxPoints)
    invalid('请选择 1 至 8 个现有回执。');
  const receipts=r.receipts.map(reference);
  if(new Set(receipts.map(x=>x.receiptId)).size!==receipts.length)invalid('同一个回执不能重复作为趋势点。');
  return {receipts,group:groupOf(r.group)};
}
const valueState=(row:PairRatioRow|null):RepaymentValueState=>!row?'missing-group':!row.coverageComplete?'incomplete':
  row.percent===null?'undefined-ratio':'verified';
function measure({report:r}:PairRatioReceipt,group:string|null){
  if(group===null)return {value:r.total,reference:r.reference.total};
  return {value:r.groups.find(g=>g.key===group)??null,reference:r.reference.groups.find(g=>g.key===group)??null};
}
export function repaymentSeries(d:EtlDeps,p:string,raw:unknown):RepaymentSeries {
  const q=parse(raw);
  return withReadTransaction(d.db,()=>{
    const {status}=project(d,p);
    const src=q.receipts.map(x=>open(d,p,x))
      .sort((a,b)=>compare(a.definition.query.asOf,b.definition.query.asOf));
    const cohort=basisOf(src[0]!.definition);
    for(const x of src){
      if(basisOf(x.definition).sha256!==cohort.sha256)invalid('不能比较不同来源版本、签认、开始日、分组或无流水策略。请选同一口径族。');
      requireGroup(x.definition,q.group);
    }
    if(new Set(src.map(s=>s.definition.query.asOf)).size!==src.length)invalid('每个截止日只能选一个原始回执。');
    const groups=[...new Set(src.flatMap(x=>x.report.groups.map(g=>g.key)))].sort(compare);
    const points:RepaymentPoint[]=src.map(x=>{
      const {definition:def,summary:s,report:r}=x, {value,reference}=measure(x,q.group);
      return {ref:refOf(def,s),name:def.name,recordedAt:s.createdAt,asOf:def.query.asOf,
        ...stateOf(d,p,status==='active',def),auditId:s.auditId,valueState:valueState(value),value,reference,excluded:r.excluded};
    });
    const result:Omit<RepaymentSeries,'viewHash'>={
      version,kind:'pair-ratio-trend',projectId:p,readOnly:true,snapshotOnly:true,comparison:'cumulative-as-of',
      group:q.group,groups:groups.slice(0,groupListLimit),groupCount:groups.length,cohort,points
    };
    const {groups:_choices,groupCount:_count,...selected}=result;
    return {...result,viewHash:digest(selected)};
  });
}
function inputPins(s:PairRatioReceipt):[PinnedEvidenceInput,PinnedEvidenceInput] {
  const {source,query}=s.report,fields=ratioFields(query);
  const pins=(role:string,v:PairRatioReportSource,keys:string[]):PinnedEvidenceInput=>{
    const {assetId,versionId,contentHash,schemaHash,coordinateHash,scannedRows:rows}=v;
    return {role,assetId,versionId,contentHash,schemaHash,coordinateHash,fields:keys,rows};
  };
  return [pins('合同',source.left,fields.left.map(x=>x.key)),pins('到账流水',source.right,fields.right.map(x=>x.key))];
}
type PairRatioReportSource=PairRatioReceipt['report']['source']['left'];
type Trace=PairRatioReceipt['report']['trace'][number];
function recordCoordinates([left,right]:[PinnedEvidenceInput,PinnedEvidenceInput],v:Trace):EvidenceCoordinate[] {
  const coordinate=(p:PinnedEvidenceInput,loc:{part:number;row:number},label:string)=>
    ({role:p.role,assetId:p.assetId,versionId:p.versionId,part:loc.part,row:loc.row,label});
  return [coordinate(left,v.contract,v.key),...v.receipts.slice(0,maxReceiptCoordinates).map(r=>coordinate(right,r.coordinate,r.id))];
}
export function repaymentDrill(d:EtlDeps,p:string,raw:unknown):RepaymentDrill{
  const r=object(raw,['receipt','group','offset']),ref=reference(r.receipt),group=groupOf(r.group),offset=r.offset??0;
  if(typeof offset!=='number'||!Number.isSafeInteger(offset)||offset<0||offset>5000||offset%pageSize!==0)
    invalid('查证分页位置无效。');
  return withReadTransaction(d.db,()=>{
    project(d,p);
    const x=open(d,p,ref);requireGroup(x.definition,group);
    const {report}=x,pins=inputPins(x),built=new Map(report.rows.map(y=>[y.key,y])),
      independent=new Map(report.reference.rows.map(y=>[y.key,y]));
    const scoped=group===null?report.trace:report.trace.filter(t=>t.group===group);
    if(offset&&offset>=scoped.length)invalid('超出该分组的合同明细范围。');
    const rows=scoped.slice(offset,offset+pageSize).map(t=>{
      const value=built.get(t.key),reference=independent.get(t.key);
      if(!value||!reference)stale('原回执缺少该合同的计算或独立复算明细。');
      return {value,reference,coordinates:recordCoordinates(pins,t),coordinateCount:t.receipts.length+1};
    });
    return {version,projectId:p,readOnly:true,receipt:ref,group,total:scoped.length,
      nextOffset:offset+pageSize<scoped.length?offset+pageSize:null,rows};
  });
}
export function repaymentRows(d:EtlDeps,p:string,raw:unknown){
  const r=object(raw,['receipt','group','contract','selection']),ref=reference(r.receipt),group=groupOf(r.group),
    contract=rawKey(r.contract);
  return withReadTransaction(d.db,()=>{
    project(d,p);
    const x=open(d,p,ref);requireGroup(x.definition,group);
    const trace=x.report.trace.find(v=>v.key===contract&&(group===null||v.group===group));
    if(!trace)return missing();
    const pins=inputPins(x);
    return {receipt:ref,group,contract,...readPinnedEvidenceRows(d,p,r.selection,pins,recordCoordinates(pins,trace))};
  });
}
