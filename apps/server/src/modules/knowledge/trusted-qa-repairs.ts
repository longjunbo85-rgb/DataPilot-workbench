import {randomUUID} from 'node:crypto';
import {
  isIsoUtcDateTime,type EvidenceCoordinate,type MetricRepairProposal,type MetricRepairReceipt,
  type TrustedRepairDetail,type TrustedRepairList,type TrustedRepairListItem,type TrustedRepairPayload,
  type TrustedRepairRef,type TrustedRepairSubject,type TrustedRepairContract,type TrustedRepairLine,type TrustedRepairMetric
} from '@datapilot/contracts';
import { AppError } from '../../errors.js';
import { withReadTransaction } from '../../db/transaction.js';
import { identifier,invalid,object,sha,stale } from '../etl/engine.js';
import type { EtlDeps } from '../etl/service.js';
import type { MetricDeps,MetricSnapshot,checkMetricSnapshot } from '../metrics/bindings.js';
import type { MetricRow } from '../metrics/model.js';
import { getConfirmedRelationship } from '../relationships/service.js';
import { readPinnedEvidenceRows } from './metric-evidence.js';
import { signedSearchSources } from './provenance.js';

type Report=ReturnType<typeof checkMetricSnapshot>;
const roles=['subjects','contracts','receipts'] as const, names=['主体','合同','回款'] as const;
const payloadLimit=6*1024*1024, archiveLimit=64*1024*1024, recordsLimit=48, visible=24, coordLimit=64;
const missing=():never=>{throw new AppError(404,'ROUTE_NOT_FOUND','本项目没有这份已保存的纠偏证据。');};
const broken=():never=>stale('纠偏证据未通过原项目、指纹或精确分位校验，没有使用替代数据。');
const hex=(v:unknown):v is string=>typeof v==='string'&&/^[0-9a-f]{64}$/.test(v);
const count=(v:number)=>Number.isSafeInteger(v)&&v>=0;
const plain=(v:unknown):v is string=>typeof v==='string'&&v.length>0&&Buffer.byteLength(v)<=160&&
  !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(v)&&Buffer.from(v).toString()===v;
const day=(v:unknown):v is string=>typeof v==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(v);
function cents(text:string){
  if(typeof text!=='string'||!/^[-]?(?:0|[1-9]\d{0,46})\.\d{2}$/.test(text)||text==='-0.00')return broken();
  return BigInt(text.replace('.',''));
}
function inputCents(value:string){
  const m=/^([+-]?)(\d+)(?:\.(\d{1,2}))?$/.exec(value);
  if(!m)return broken();
  const scaled=BigInt(m[2]!)*100n+BigInt((m[3]??'').padEnd(2,'0'));
  return m[1]==='-'?-scaled:scaled;
}
function display(n:bigint):string{
  if(n<0n)return '-'+display(-n);
  return (n/100n).toString()+'.'+(n%100n).toString().padStart(2,'0');
}
export function parseRepairRef(v:unknown):TrustedRepairRef{
  const r=object(v,['id','sha256']);
  if(!hex(r.sha256))invalid('需要原纠偏证据的完整 SHA-256。');
  return {id:identifier(r.id),sha256:r.sha256};
}
export function trustedQaProject(d:MetricDeps,p:string){
  const x=d.projects.findById(identifier(p));
  if(!x)throw new AppError(404,'PROJECT_NOT_FOUND','项目不存在。');
  if(x.id!==p||x.directoryName!=='project-'+p)return broken();
  return x;
}
function frame(row:MetricRow):TrustedRepairMetric{
  return {contractAmount:row.contractAmount,receiptAmount:row.receiptAmount,
    contractCount:row.contractCount,receiptCount:row.receiptCount,ratePct:row.ratePct};
}
function safeCoordinate(c:EvidenceCoordinate,id:string){
  if(!plain(id)||c.label!==id||!Number.isSafeInteger(c.part)||c.part<1||c.part>500||
    !Number.isSafeInteger(c.row)||c.row<1)return broken();
}
function validateMoney(s:TrustedRepairSubject,pins:TrustedRepairPayload['inputs']){
  const {before:b,after:a,contracts:cs,coordinate}=s;
  const pin=(c:EvidenceCoordinate,i:number,id:string)=>{
    const p=pins[i]!;
    safeCoordinate(c,id);
    if(c.role!==p.role||c.assetId!==p.assetId||c.versionId!==p.versionId)return broken();
  };
  pin(coordinate,0,s.subjectId);
  let amount=0n,delta=0n,receipts=0,extraCopies=0;
  for(const x of cs){
    pin(x.coordinate,1,x.id);
    const m=cents(x.contractAmount);
    if(m<0n||x.receiptCount!==x.receipts.length||Math.max(0,x.receiptCount-1)!==x.extraCopies||
      cents(x.extraAmount)!==m*BigInt(x.extraCopies))return broken();
    for(const r of x.receipts)pin(r.coordinate,2,r.id);
    amount+=m;delta+=cents(x.extraAmount);receipts+=x.receiptCount;extraCopies+=x.extraCopies;
  }
  if(![b.contractCount,b.receiptCount,a.contractCount,a.receiptCount].every(count)||
    cents(a.contractAmount)!==amount||cents(s.extraAmount)!==delta||cents(b.contractAmount)!==amount+delta||
    a.contractCount!==cs.length||b.contractCount!==cs.length+extraCopies||
    a.receiptCount!==receipts||b.receiptCount!==receipts||cents(a.receiptAmount)!==cents(b.receiptAmount))return broken();
  // Bind the correctness of both stored percentages without re-running the source.
  for(const v of [b,a]){
    const denominator=cents(v.contractAmount),number=cents(v.receiptAmount),absolute=number<0n?-number:number;
    const bound=denominator?(absolute*20000n+denominator)/(2n*denominator):null;
    if(bound===null?v.ratePct!==null:v.ratePct!==display(number<0n?-bound:bound))return broken();
  }
}
function build(d:MetricDeps,p:string,proposal:MetricRepairProposal,proof:MetricRepairReceipt,
  before:Report,corrected:Report,s:MetricSnapshot):TrustedRepairPayload{
  if(before.projectId!==p||corrected.projectId!==p||before.mode!=='detail-join'||corrected.mode!=='contract-grain'||
    corrected.status!=='matched'||!corrected.verified||corrected.differenceCount!==0||
    before.fingerprint!==proof.proof.beforeFingerprint||corrected.fingerprint!==proof.proof.afterFingerprint||
    before.query.from!==corrected.query.from||before.query.asOf!==corrected.query.asOf||
    before.relationshipHashes.length!==2||JSON.stringify(before.source)!==JSON.stringify(corrected.source))return broken();
  const inputs=roles.map((k,i)=>{
    const {assetId,versionId,contentHash,schemaHash,coordinateHash,scannedRows,fields}=before.source[k];
    return {assetId,versionId,contentHash,schemaHash,coordinateHash,rows:scannedRows,fields,role:names[i]!};
  });
  const relationships=before.query.relationshipIds.map((id,i)=>{
    const exact=getConfirmedRelationship(d.db,p,id);
    const r=signedSearchSources(d.db,p,'relationship',false,id).list[0]?.load().resolved;
    if(!exact||sha(JSON.stringify(exact))!==before.relationshipHashes[i]||r?.kind!=='relationship'||r.state!=='current')return broken();
    return {type:'relationship' as const,id,fingerprint:r.fingerprint};
  });
  const location=(k:typeof roles[number],i:number,id:string):EvidenceCoordinate=>{
    const pin=inputs[roles.indexOf(k)]!,c=s.coordinates[k][i];
    if(!c)return broken();
    const coordinate={role:pin.role,assetId:pin.assetId,versionId:pin.versionId,part:c.part,row:c.row,label:id};
    safeCoordinate(coordinate,id);
    return coordinate;
  };
  const {from,asOf}=before.query,within=(x:string)=>x>=from&&x<=asOf;
  const payments=new Map<string,TrustedRepairLine[]>();
  for(const [i,r] of s.input.receipts.entries())if(within(r.paidDay)){
    const list=payments.get(r.contractId)??[];
    list.push({id:r.receiptId,coordinate:location('receipts',i,r.receiptId)});payments.set(r.contractId,list);
  }
  const contracts=new Map<string,TrustedRepairContract[]>(),status=before.query.status;
  for(const [i,c] of s.input.contracts.entries()){
    if(!within(c.startDay)||status!=='all-effective'&&status.activeValue!==c.status)continue;
    const matches=payments.get(c.contractId)??[],copies=Math.max(0,matches.length-1),money=inputCents(c.amount);
    const list=contracts.get(c.subjectId)??[];
    list.push({id:c.contractId,coordinate:location('contracts',i,c.contractId),contractAmount:display(money),
      receiptCount:matches.length,extraCopies:copies,extraAmount:display(money*BigInt(copies)),receipts:matches});
    contracts.set(c.subjectId,list);
  }
  const oldRows=new Map(before.rows.map(r=>[r.subjectId,r])),newRows=new Map(corrected.rows.map(r=>[r.subjectId,r]));
  const subjects=s.input.subjects.map(({subjectId},i)=>{
    const b=oldRows.get(subjectId),a=newRows.get(subjectId);
    if(!b||!a)return broken();
    const subject={subjectId,coordinate:location('subjects',i,subjectId),before:frame(b),after:frame(a),contracts:contracts.get(subjectId)??[],
      extraAmount:display(cents(b.contractAmount)-cents(a.contractAmount))};
    validateMoney(subject,inputs);
    return subject;
  });
  if(!subjects.length||subjects.length!==oldRows.size||subjects.length!==newRows.size||
    new Set(subjects.map(x=>x.subjectId)).size!==subjects.length)return broken();
  return {format:'datapilot.trusted-repair.v1',projectId:p,from,asOf,unit:'元',timezone:'Asia/Shanghai',
    scopeHash:proposal.plan.scopeHash,planHash:proposal.planHash,proofHash:proof.proofHash,
    beforeFingerprint:before.fingerprint,afterFingerprint:corrected.fingerprint,beforeMode:'detail-join',afterMode:'contract-grain',
    differenceCount:before.differenceCount,inputs,relationships,relationshipHashes:before.relationshipHashes,subjects};
}

/** Call only from the explicit repair action, inside the verified input transaction. */
export function storeTrustedRepair(d:MetricDeps,p:string,proposal:MetricRepairProposal,proof:MetricRepairReceipt,
  before:Report,after:Report,snap:MetricSnapshot):TrustedRepairRef{
  if(!d.db.isTransaction)throw Error('Trusted repair requires caller transaction');
  const body=build(d,p,proposal,proof,before,after,snap);
  const json=JSON.stringify(body),bytes=Buffer.byteLength(json),fingerprint=sha(json);
  const key=[p,body.scopeHash,body.beforeFingerprint,body.afterFingerprint] as const;
  const existing=d.db.prepare(`SELECT id,body_sha256 AS digest,body_bytes AS bytes,body_json AS json
    FROM trusted_metric_repair_receipts WHERE project_id=? AND scope_hash=? AND before_fingerprint=? AND after_fingerprint=?`).get(...key);
  if(existing){
    if(existing.digest!==fingerprint||existing.bytes!==bytes||existing.json!==json)return broken();
    return {id:identifier(existing.id),sha256:fingerprint};
  }
  const budget=d.db.prepare('SELECT count(*) AS n,coalesce(sum(body_bytes),0) AS bytes FROM trusted_metric_repair_receipts WHERE project_id=?').get(p);
  if(bytes>payloadLimit||Number(budget?.n)>=recordsLimit||Number(budget?.bytes)+bytes>archiveLimit)
    throw new AppError(422,'VALIDATION_FAILED','纠偏证据超过保存容量；未删历史。可以取消留档后只读复算。');
  const id=randomUUID(),confirmedAt=new Date().toISOString();
  const ordered=[...body.subjects].sort((a,b)=>Number(b.contracts.some(x=>x.extraCopies>0))-Number(a.contracts.some(x=>x.extraCopies>0))||
    a.subjectId.localeCompare(b.subjectId));
  const summary:TrustedRepairListItem={id,sha256:fingerprint,from:body.from,asOf:body.asOf,confirmedAt,
    subjects:ordered.slice(0,40).map(x=>x.subjectId),subjectsLimited:ordered.length>40};
  const meta=JSON.stringify(summary);
  d.db.prepare(`INSERT INTO trusted_metric_repair_receipts(project_id,id,scope_hash,before_fingerprint,after_fingerprint,
    body_sha256,body_bytes,body_json,summary_json,summary_sha256,recorded_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
    .run(p,id,body.scopeHash,body.beforeFingerprint,body.afterFingerprint,fingerprint,bytes,json,meta,sha(meta),confirmedAt);
  return {id,sha256:fingerprint};
}
function decodeSummary(r:Record<string,unknown>):TrustedRepairListItem{
  if(typeof r.summary!=='string'||sha(r.summary)!==r.summaryHash)return broken();
  const v=JSON.parse(r.summary) as TrustedRepairListItem;
  if(v.id!==r.id||v.sha256!==r.digest||!hex(v.sha256)||identifier(v.id)!==v.id||
    !day(v.from)||!day(v.asOf)||v.from>v.asOf||!isIsoUtcDateTime(v.confirmedAt)||v.confirmedAt!==r.confirmedAt||
    !Array.isArray(v.subjects)||v.subjects.length<1||v.subjects.length>40||!v.subjects.every(plain)||
    typeof v.subjectsLimited!=='boolean')return broken();
  return v;
}
export function listTrustedRepairs(d:MetricDeps,p:string):TrustedRepairList{
  trustedQaProject(d,p);
  const found=d.db.prepare(`SELECT id,body_sha256 AS digest,summary_json AS summary,summary_sha256 AS summaryHash,recorded_at AS confirmedAt
    FROM trusted_metric_repair_receipts WHERE project_id=? ORDER BY recorded_at DESC,id LIMIT ?`).all(p,visible+1);
  return {projectId:p,items:found.slice(0,visible).map(decodeSummary),limited:found.length>visible,readOnly:true};
}
function decode(d:MetricDeps,p:string,ref:TrustedRepairRef){
  trustedQaProject(d,p);
  const r=d.db.prepare(`SELECT id,body_json AS json,body_bytes AS bytes,body_sha256 AS digest,before_fingerprint AS beforeFingerprint,
    after_fingerprint AS afterFingerprint,scope_hash AS scopeHash,recorded_at AS confirmedAt,
    summary_json AS summary,summary_sha256 AS summaryHash FROM trusted_metric_repair_receipts WHERE project_id=? AND id=?`).get(p,ref.id);
  if(!r)return missing();
  if(typeof r.json!=='string'||r.digest!==ref.sha256||Buffer.byteLength(r.json)!==r.bytes||
    Number(r.bytes)>payloadLimit||sha(r.json)!==ref.sha256)return broken();
  const summary=decodeSummary(r);
  const a=JSON.parse(r.json) as TrustedRepairPayload;
  if(a.format!=='datapilot.trusted-repair.v1'||a.projectId!==p||a.beforeMode!=='detail-join'||a.afterMode!=='contract-grain'||
    a.unit!=='元'||a.timezone!=='Asia/Shanghai'||a.from!==summary.from||a.asOf!==summary.asOf||
    a.scopeHash!==r.scopeHash||a.beforeFingerprint!==r.beforeFingerprint||a.afterFingerprint!==r.afterFingerprint||
    ![a.scopeHash,a.planHash,a.proofHash,a.beforeFingerprint,a.afterFingerprint,...a.relationshipHashes].every(hex)||
    !count(a.differenceCount)||a.inputs.length!==3||new Set(a.inputs.map(v=>v.versionId)).size!==3||
    a.relationshipHashes.length!==2||a.relationships.length!==2||
    !a.relationships.every(v=>v.type==='relationship'&&hex(v.fingerprint)&&identifier(v.id)===v.id)||
    a.inputs.some((v,i)=>v.role!==names[i]||identifier(v.versionId)!==v.versionId||identifier(v.assetId)!==v.assetId||
      ![v.contentHash,v.schemaHash,v.coordinateHash].every(hex)||!count(v.rows)||v.rows>5000||
      !Array.isArray(v.fields)||v.fields.length<1||v.fields.length>5||!v.fields.every(plain))||
    a.subjects.length!==a.inputs[0]!.rows||a.subjects.length>5000||new Set(a.subjects.map(s=>s.subjectId)).size!==a.subjects.length||
    summary.subjects.some(id=>!a.subjects.some(s=>s.subjectId===id)))return broken();
  for(const s of a.subjects)validateMoney(s,a.inputs);
  return {body:a,summary,encoded:r.json};
}
export function trustedRepairCoordinates(s:readonly TrustedRepairSubject[]){
  const coordinates:EvidenceCoordinate[]=[];
  let limited=false;
  const push=(c:EvidenceCoordinate)=>{if(coordinates.length<coordLimit)coordinates.push(c);else limited=true;};
  for(const subject of s){
    push(subject.coordinate);
    // First give each retained contract a position, then the matching receipts.
    for(const c of subject.contracts)push(c.coordinate);
    for(const c of subject.contracts)for(const r of c.receipts)push(r.coordinate);
    if(limited)break;
  }
  return {coordinates,coordinatesLimited:limited};
}
export function readTrustedRepair(d:MetricDeps,p:string,ref:TrustedRepairRef):TrustedRepairDetail{
  const read=()=>{
    const {body,summary}=decode(d,p,ref);
    return {...body,reference:ref,confirmedAt:summary.confirmedAt,state:'historical' as const,usedForExecution:false as const,
      ...trustedRepairCoordinates(body.subjects)};
  };
  return d.db.isTransaction?read():withReadTransaction(d.db,read);
}
/** Exact canonical payload bytes; the pointer digest is the file digest. */
export function downloadTrustedRepair(d:MetricDeps,p:string,ref:TrustedRepairRef){
  const read=()=>Buffer.from(decode(d,p,ref).encoded,'utf8');
  return d.db.isTransaction?read():withReadTransaction(d.db,read);
}
export function trustedRepairRows(d:EtlDeps,p:string,raw:unknown){
  const v=object(raw,['repair','selection','subjectId']),ref=parseRepairRef(v.repair);
  if(v.subjectId!==undefined&&!plain(v.subjectId))invalid('需要原证据中的主体编号。');
  return withReadTransaction(d.db,()=>{
    const a=readTrustedRepair(d,p,ref);
    const subjects=v.subjectId===undefined?a.subjects:a.subjects.filter(s=>s.subjectId===v.subjectId);
    if(!subjects.length)return missing();
    return readPinnedEvidenceRows(d,p,v.selection,a.inputs,trustedRepairCoordinates(subjects).coordinates);
  });
}
