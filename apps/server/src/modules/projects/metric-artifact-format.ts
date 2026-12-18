import {createHash} from 'node:crypto';
import {isIsoUtcDateTime,type GroupMetricDefinition,type GroupMetricReport,type PairDefinition,type PairReport,
  type MetricArtifactAudit,type MetricArtifactCounts,type MetricArtifactOmission,type MetricArtifactPin,
  type MetricArtifactRef,type MetricArtifactSummary,type MetricArtifactKind,type MetricArtifactDetail,
  type PairRatioDefinition,type PairRatioReport,type PairRatioReceiptSummary} from '@datapilot/contracts';
import {AppError} from '../../errors.js';
import {validProof,validateArchivedGroupDefinition} from '../group-metrics/store.js';
import {parsePairQuery} from '../metrics/pair.js';
import {METRIC_LIMITS} from '../metrics/model.js';
import {ratioFields} from '../pair-ratio/bindings.js';
import {validateRatioDefinition,validateRatioReport} from '../pair-ratio/store.js';
import type {BackupAssets} from './backup-manifest.js';

export const ARTIFACT_PREFIX='history/metric-artifacts/';
export const ARTIFACT_INDEX=ARTIFACT_PREFIX+'index.json';
export const ARTIFACT_OMISSIONS=ARTIFACT_PREFIX+'omitted.json';
export const ARTIFACT_INDEX_BYTES=4*1024*1024, ARTIFACT_OBJECT_BYTES=6*1024*1024+256;
export const ARTIFACT_KIND_BYTES=64*1024*1024, ARTIFACT_OBJECTS=1450, ARTIFACT_OMISSION_BYTES=10*1024*1024;
export const RESTORE_TOTAL_BYTES=80*1024*1024, PROJECT_ZIP_BYTES=64*1024*1024;
export const artifactObjectPath=(ref:MetricArtifactRef)=>ARTIFACT_PREFIX+'objects/'+ref.sha256+'.json';
export const sha=(v:Buffer|string)=>createHash('sha256').update(v).digest('hex');
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const fullHash=/^[a-f0-9]{64}$/;
const controls=/[\p{Cc}]/u;
export const artifactBad=(m:string):never=>{throw new AppError(400,'BACKUP_INVALID','指标历史：'+m);};
export const artifactLarge=(m:string):never=>{throw new AppError(413,'BACKUP_TOO_LARGE','指标历史：'+m+'。请选择精简备份；本版不支持分卷，原项目仍可逐份下载。');};
export const artifactId=(v:unknown)=>typeof v==='string'&&fullHash.test(v)?v:artifactBad('对象 SHA-256 无效');
const id=(v:unknown)=>typeof v==='string'&&uuid.test(v)?v:artifactBad('原始项目、定义、回执或输入 ID 无效');
const date=(v:unknown)=>typeof v==='string'&&isIsoUtcDateTime(v)?v:artifactBad('原始时间无效');
const int=(v:unknown,min:number,max:number)=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=min&&v<=max?v:artifactBad('数量、修订号或文件声明长度无效');
const text=(v:unknown,max:number)=>typeof v==='string'&&v.length>0&&v.length<=max&&!controls.test(v)&&v.trim()===v?v:artifactBad('名称、口径说明或字段键无效');
export const same=(v:unknown,w:unknown)=>JSON.stringify(v)===JSON.stringify(w);
const kind=(v:unknown):MetricArtifactKind=>v==='group'||v==='pair'||v==='ratio'?v:artifactBad('指标归档类型未知');
const revision=(k:MetricArtifactKind,v:unknown)=>k==='group'?int(v,1,50):v===null?null:artifactBad('不可变双表口径没有修订号');
const record=(v:unknown,keys:string)=>{
  const o=v as Record<string,unknown>, ks=keys.split(' ');
  if(!o||typeof o!=='object'||Array.isArray(o)||Object.keys(o).length!==ks.length||ks.some(k=>!Object.hasOwn(o,k)))
    return artifactBad('对象结构含未知字段或缺少必要字段');
  return o;
};
const array=(v:unknown,min:number,max:number)=>Array.isArray(v)&&v.length>=min&&v.length<=max?v as unknown[]:artifactBad('对象清单数量无效');
const auditRef=(v:unknown):MetricArtifactAudit=>{
  const x=record(v,'id at');return {id:id(x.id),at:date(x.at)};
};
const pin=(v:unknown,maxFields=3):MetricArtifactPin=>{
  const o=record(v,'assetId versionId contentHash schemaHash rows fields'),fields=array(o.fields,1,maxFields).map(f=>text(f,128));
  if(new Set(fields).size!==fields.length)artifactBad('同一输入字段重复');
  return {assetId:id(o.assetId),versionId:id(o.versionId),contentHash:artifactId(o.contentHash),
    schemaHash:artifactId(o.schemaHash),rows:int(o.rows,1,5000),fields};
};
const refs=(v:{sha256:unknown;sizeBytes:unknown}|Record<string,unknown>):MetricArtifactRef=>({
  sha256:artifactId(v.sha256),sizeBytes:int(v.sizeBytes,1,ARTIFACT_OBJECT_BYTES)});
export const metricArtifactKey=(o:Pick<MetricArtifactOmission,'kind'|'projectId'|'definitionId'|'revision'>)=>
  o.kind+':'+o.projectId+':'+o.definitionId+':'+(o.revision??'fixed');
export function artifactCounts(items:MetricArtifactSummary[]):MetricArtifactCounts {
  return items.reduce<MetricArtifactCounts>((o,i)=>{
    if(i.kind==='group'){o.groupDefinitions++;o.groupReceipts+=i.receipts.length;}
    else if(i.kind==='ratio'){
      o.ratioDefinitions=(o.ratioDefinitions??0)+1;
      o.ratioReceipts=(o.ratioReceipts??0)+i.receipts.length;
    }
    else {o.pairDefinitions++;o.pairReceipts+=i.receipts.length;}
    return o;
  },{groupDefinitions:0,groupReceipts:0,pairDefinitions:0,pairReceipts:0});
}
export const omissionOf=(s:MetricArtifactSummary):MetricArtifactOmission=>({
  kind:s.kind,projectId:s.origin.projectId,definitionId:s.origin.definitionId,revision:s.revision,receiptIds:s.receipts.map(r=>r.id)});
export const refOf=(b:Buffer):MetricArtifactRef=>({sha256:sha(b),sizeBytes:b.length});
function pinData(p:MetricArtifactPin){return [p.contentHash,p.schemaHash,p.rows,p.fields];}
export function definitionPins(kind:MetricArtifactKind,definition:MetricArtifactDetail['definition']):MetricArtifactPin[] {
  if(kind==='group'){
    const d=definition as GroupMetricDefinition;
    return [pin({assetId:d.query.assetId,versionId:d.query.versionId,contentHash:d.source.contentHash,
      schemaHash:d.source.schemaHash,rows:d.source.inputRows,fields:d.source.bindings.map(b=>b.key)})];
  }
  const {left,right}=(definition as PairDefinition|PairRatioDefinition).source;
  const of=(s:typeof left,fields:string[])=>pin({assetId:s.assetId,versionId:s.versionId,contentHash:s.contentHash,
    schemaHash:s.schemaHash,rows:s.scannedRows,fields},kind==='ratio'?4:3);
  if(kind==='ratio'){
    const fields=ratioFields((definition as PairRatioDefinition).query);
    return [of(left,fields.left.map(x=>x.key)),of(right,fields.right.map(x=>x.key))];
  }
  const q=(definition as PairDefinition).query;
  return [of(left,[q.master.key]),of(right,[q.detail.key,q.amount.key])];
}

export function artifactJson(bytes:Buffer):unknown {
  try{return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));}
  catch{return artifactBad('不是有效的 UTF-8 JSON');}
}
export function decodeArtifactIndex(bytes:Buffer,projectId:string) {
  if(bytes.length>ARTIFACT_INDEX_BYTES)artifactLarge('索引超过 4 MiB');
  const index=record(artifactJson(bytes),'formatVersion projectId items');
  if(index.formatVersion!==1||index.projectId!==projectId)artifactBad('索引项目或格式不一致');
  const keys=new Set<string>(),receiptKeys=new Set<string>();
  const ratioOrigins=new Map<string,{definitions:number;receipts:number;audits:Set<string>}>();
  return array(index.items,1,ARTIFACT_OBJECTS).map((v):MetricArtifactSummary=>{
    const row=record(v,'id kind name revision origin definition mapped receipts'), k=kind(row.kind),rev=revision(k,row.revision);
    const o=record(row.origin,'projectId definitionId definitionHash rule createdAt inputs audit');
    const op=id(o.projectId), np=k==='group'?1:2;
    if(k==='group'?(o.rule!=='group-check-v1'&&o.rule!=='paired-sums-percent-2dp-half-away-v1'):
      o.rule!==(k==='ratio'?'pair-ratio-v1':'left-1n-yuan-v1'))artifactBad('原规则版本未知');
    const parsePin=(v:unknown)=>pin(v,k==='ratio'?4:3);
    const inputs=array(o.inputs,np,np).map(parsePin), mapped=array(row.mapped,np,np).map(parsePin);
    const origin={projectId:op,definitionId:id(o.definitionId),definitionHash:artifactId(o.definitionHash),
      rule:String(o.rule),createdAt:date(o.createdAt),inputs,audit:auditRef(o.audit)};
    const logical=metricArtifactKey({...origin,kind:k,revision:rev}), key=artifactId(row.id);
    if(key!==sha(logical)||keys.has(logical)||(k==='group'&&origin.audit.at<origin.createdAt)||
      new Set(mapped.map(x=>x.assetId)).size!==np||new Set(inputs.map(x=>x.assetId)).size!==np||
      inputs.some((x,i)=>!(op===projectId?same(x,mapped[i]):same(pinData(x),pinData(mapped[i]!)))))
      artifactBad('原始定义重复或封存来源映射不一致');
    keys.add(logical);
    const receipts=array(row.receipts,0,k==='group'?1:250).map(v=>{
      const r=record(v,'id sha256 sizeBytes createdAt fingerprint audit receiptHash'+(k==='ratio'?' coverageComplete':'')), rid=id(r.id);
      const current={...refs(r),id:rid,createdAt:date(r.createdAt),fingerprint:artifactId(r.fingerprint),
        audit:auditRef(r.audit),receiptHash:k==='group'?null:artifactId(r.receiptHash),
        ...(k==='ratio'?{coverageComplete:typeof r.coverageComplete==='boolean'?r.coverageComplete:artifactBad('跨表比率缺少覆盖状态')}:{})};
      if(k==='ratio'&&(current.audit.at<origin.createdAt||current.audit.at>current.createdAt||current.audit.id===origin.audit.id))
        artifactBad('跨表比率回执的审计时序或引用无效');
      const rk=k+':'+op+':'+rid;
      if(receiptKeys.has(rk)||current.createdAt<origin.createdAt||(k==='group'&&r.receiptHash!==null))artifactBad('回执 ID 重复或时间不一致');
      receiptKeys.add(rk);
      return current;
    });
    const definition=refs(record(row.definition,'sha256 sizeBytes'));
    if(k==='ratio'){
      // Enforce migration 016's native limits per original project, also after multiple cold moves.
      const stats=ratioOrigins.get(op)??{definitions:0,receipts:0,audits:new Set<string>()};
      stats.definitions++;stats.receipts+=receipts.length;
      if(stats.definitions>50||stats.receipts>250||definition.sizeBytes>12288||receipts.some(r=>r.sizeBytes>METRIC_LIMITS.responseBytes))
        artifactLarge('跨表比率的来源定义数、回执数或原对象长度超限');
      for(const {id} of [origin.audit,...receipts.map(r=>r.audit)]){
        if(stats.audits.has(id))artifactBad('跨表比率重复引用原项目审计');
        stats.audits.add(id);
      }
      ratioOrigins.set(op,stats);
    }
    return {id:key,kind:k,name:text(row.name,80),revision:rev,origin,definition,mapped,receipts};
  });
}

export type ArtifactDescriptor={
  formatVersion:1;path:typeof ARTIFACT_INDEX;sizeBytes:number;sha256:string;totalBytes:number;objectCount:number;counts:MetricArtifactCounts;
};
export function artifactDescriptor(v:unknown):ArtifactDescriptor|undefined{
  if(v===undefined)return;
  const x=record(v,'formatVersion path sizeBytes sha256 totalBytes objectCount counts'),
    // The original v1 shape stays exact when no ratio was exported.
    withRatio=x.counts!==null&&typeof x.counts==='object'&&Object.hasOwn(x.counts,'ratioDefinitions'),
    c=record(x.counts,'groupDefinitions groupReceipts pairDefinitions pairReceipts'+(withRatio?' ratioDefinitions ratioReceipts':''));
  if(x.formatVersion!==1||x.path!==ARTIFACT_INDEX)artifactBad('索引地址或格式无效');
  if(Number(x.sizeBytes)>ARTIFACT_INDEX_BYTES||Number(x.totalBytes)>RESTORE_TOTAL_BYTES||Number(x.objectCount)>ARTIFACT_OBJECTS)
    artifactLarge('归档索引或对象总量超过限制');
  return {formatVersion:1,path:ARTIFACT_INDEX,sizeBytes:int(x.sizeBytes,1,ARTIFACT_INDEX_BYTES),sha256:artifactId(x.sha256),
    totalBytes:int(x.totalBytes,1,RESTORE_TOTAL_BYTES),objectCount:int(x.objectCount,1,ARTIFACT_OBJECTS),
    counts:{groupDefinitions:int(c.groupDefinitions,0,ARTIFACT_OBJECTS),groupReceipts:int(c.groupReceipts,0,ARTIFACT_OBJECTS),
      pairDefinitions:int(c.pairDefinitions,0,ARTIFACT_OBJECTS),pairReceipts:int(c.pairReceipts,0,ARTIFACT_OBJECTS),
      ...(withRatio?{ratioDefinitions:int(c.ratioDefinitions,1,ARTIFACT_OBJECTS),ratioReceipts:int(c.ratioReceipts,0,ARTIFACT_OBJECTS)}:{})}};
}
export type ArtifactOmissions={formatVersion:1;path:typeof ARTIFACT_OMISSIONS;sizeBytes:number;sha256:string;count:number};
export function omissionDescriptor(v:unknown):ArtifactOmissions|undefined {
  if(v===undefined)return;
  const o=record(v,'formatVersion path sizeBytes sha256 count');
  if(o.formatVersion!==1||o.path!==ARTIFACT_OMISSIONS)artifactBad('省略清单格式无效');
  return {formatVersion:1,path:ARTIFACT_OMISSIONS,sizeBytes:int(o.sizeBytes,1,ARTIFACT_OMISSION_BYTES),sha256:artifactId(o.sha256),count:int(o.count,1,15000)};
}
export function decodeOmissions(bytes:Buffer,d:ArtifactOmissions){
  verifyBytes(bytes,d);
  const seen=new Set<string>(), receipts=new Set<string>();
  const items=array(artifactJson(bytes),d.count,d.count).map((v):MetricArtifactOmission=>{
    const o=record(v,'kind projectId definitionId revision receiptIds'),k=kind(o.kind);
    const item={kind:k,projectId:id(o.projectId),definitionId:id(o.definitionId),revision:revision(k,o.revision),
      receiptIds:array(o.receiptIds,0,k==='group'?1:250).map(id)};
    const key=metricArtifactKey(item);
    if(seen.has(key))artifactBad('省略清单含重复口径');
    seen.add(key);
    for(const r of item.receiptIds){
      const k=key.slice(0,key.lastIndexOf(':'))+':'+r;
      if(receipts.has(k))artifactBad('省略清单含重复回执');
      receipts.add(k);
    }
    return item;
  });
  return items;
}
export function checkManifestPins(items:MetricArtifactSummary[], assets:BackupAssets|undefined) {
  const versions=new Map<string,{pin:Omit<MetricArtifactPin,'fields'>;fields:Set<string>;versionNumber:number;acceptedParts:number;declaredParts:number|null}>();
  for(const a of assets?.assets??[])for(const v of a.versions??[])versions.set(v.id,{
    pin:{assetId:a.sourceAssetId!,versionId:v.id,contentHash:v.contentHash,schemaHash:v.schemaHash,rows:v.recordCount},
    fields:new Set(a.fields.map(f=>f.stableKey)),versionNumber:v.versionNumber,acceptedParts:v.parts.length,declaredParts:v.declaredParts});
  for(const {mapped} of items)for(const {fields,...p} of mapped){
    const v=versions.get(p.versionId);
    if(!v||!same(p,v.pin)||fields.some(f=>!v.fields.has(f)))artifactBad('对象来源版本或字段在备份资产中找不到');
  }
  return versions;
}
export function expectedArtifactRefs(items:MetricArtifactSummary[]) {
  const refs=new Map<string,MetricArtifactRef>();
  const sizes:Record<MetricArtifactKind,number>={group:0,pair:0,ratio:0};
  for(const entry of items)for(const ref of [entry.definition,...entry.receipts]){
    const old=refs.get(ref.sha256);
    if(old&&old.sizeBytes!==ref.sizeBytes)artifactBad('同一对象声明了不同字节数');
    if(!old)refs.set(ref.sha256,ref);
    if(ref!==entry.definition)sizes[entry.kind]+=ref.sizeBytes;
  }
  if(refs.size>ARTIFACT_OBJECTS||Object.values(sizes).some(n=>n>ARTIFACT_KIND_BYTES))
    artifactLarge('对象数量超过 1450 或单类型证据超过 64 MiB');
  return refs;
}
export function verifyBytes(b:Buffer,ref:MetricArtifactRef) {
  if(!Buffer.isBuffer(b)||b.length!==ref.sizeBytes||sha(b)!==ref.sha256)artifactBad('原始正文缺失、字节数或 SHA-256 不符');
  return b;
}

export function verifyArtifactDefinition(item:MetricArtifactSummary,bytes:Buffer) {
  const raw=artifactJson(verifyBytes(bytes,item.definition)), o=item.origin;
  try {
    const x=record(raw,item.kind==='group'?
      'id projectId revision name meaning query source expectedFingerprint createdAt definitionHash':
      'id projectId name rule query source relationshipHash confirmedAt originAuditId expectedFingerprint createdAt definitionHash');
    const {definitionHash,...base}=x;
    if(definitionHash!==o.definitionHash||sha(JSON.stringify(base))!==definitionHash||x.projectId!==o.projectId||
        x.name!==item.name||x.id!==o.definitionId||x.createdAt!==o.createdAt)artifactBad('定义正文与索引的标识或定义摘要不同');
    artifactId(x.expectedFingerprint);
    const definition=raw as MetricArtifactDetail['definition'];
    if(item.kind==='group'){
      const d=definition as GroupMetricDefinition;
      text(d.meaning,240);
      record(d.source,'contentHash schemaHash inputRows parts declaredParts bindings');
      for(const binding of d.source.bindings)record(binding,'key name knowledgeId revision unit');
      if(!same(d,validateArchivedGroupDefinition(d))||d.revision!==item.revision||
        o.rule!==(d.query.ratio?.rule??'group-check-v1'))artifactBad('单表定义版本或封存口径不一致');
    }else{
      const d=definition as PairDefinition|PairRatioDefinition;
      record(d.source,'left right');
      artifactId(d.relationshipHash);
      if(item.kind==='ratio')validateRatioDefinition(d as PairRatioDefinition);
      else if(!same(d.query,parsePairQuery(d.query)))artifactBad('双表字段与查询定义不一致');
      if(d.rule!==o.rule||d.originAuditId!==o.audit.id||
         date(d.confirmedAt)>o.audit.at||o.audit.at>o.createdAt||d.source.left.versionId!==d.query.leftVersionId||
        d.source.right.versionId!==d.query.rightVersionId)artifactBad('双表签认关系或起始审计不一致');
      for(const s of [d.source.left,d.source.right]){
        record(s,'assetId versionId versionNumber scannedRows contentHash schemaHash coordinateHash declaredParts acceptedParts');
        artifactId(s.coordinateHash);int(s.versionNumber,1,10000);int(s.acceptedParts,1,500);
        if(s.declaredParts!==null&&s.declaredParts!==s.acceptedParts)artifactBad('双表封存分片不完整');
      }
    }
    if(!same(definitionPins(item.kind,definition),o.inputs))artifactBad('定义正文未绑定清单中的封存版本');
    return definition;
  } catch(e) {
    if(e instanceof AppError&&e.code==='BACKUP_INVALID')throw e;
    return artifactBad('原始指标定义不能通过原口径的结构或哈希检查');
  }
}

export function verifyArtifactReceipt(item:MetricArtifactSummary,def:MetricArtifactDetail['definition'],
  r:MetricArtifactSummary['receipts'][number],b:Buffer){
  const raw=artifactJson(verifyBytes(b,r));
  try {
    if((item.kind==='group'?r.audit.at<r.createdAt:r.audit.at>r.createdAt)||r.fingerprint!==def.expectedFingerprint)artifactBad('回执、定义和执行审计的关联无效');
    if(item.kind==='group'){
      record(raw,'projectId query version published scope method verified source rows reference differences fingerprint');
      const d=def as GroupMetricDefinition, proof=raw as GroupMetricReport;
      validProof(d,proof);
      return;
    }
    if(item.kind==='ratio'){
      if(typeof r.coverageComplete!=='boolean'||!r.receiptHash)return artifactBad('跨表比率缺少覆盖状态或回执摘要');
      const summary:PairRatioReceiptSummary={id:r.id,projectId:def.projectId,definitionId:def.id,definitionHash:def.definitionHash,
        fingerprint:r.fingerprint,auditId:r.audit.id,createdAt:r.createdAt,coverageComplete:r.coverageComplete,receiptHash:r.receiptHash};
      // Validate the original result and both ledgers without making it a runnable target definition.
      validateRatioReport(def as PairRatioDefinition,summary,raw as PairRatioReport);
      return;
    }
    record(raw,'rule projectId query unit relationshipHash confirmedAt source rows reference trace totals differences verified published fingerprint auditId');
    const d=def as PairDefinition, {fingerprint,auditId,...proof}=raw as PairReport;
    const hash=sha(JSON.stringify({id:r.id,projectId:d.projectId,definitionId:d.id,definitionHash:d.definitionHash,
      fingerprint,auditId,createdAt:r.createdAt}));
    if(fingerprint!==d.expectedFingerprint||fingerprint!==sha(JSON.stringify(proof))||r.receiptHash!==hash||
       auditId!==r.audit.id||proof.projectId!==d.projectId||proof.rule!==d.rule||proof.confirmedAt!==d.confirmedAt||
       proof.relationshipHash!==d.relationshipHash||!same(proof.source,d.source)||!same(proof.query,d.query)||
       proof.unit!=='元'||proof.published!==false||proof.verified!==true||proof.differences!==0||!same(proof.rows,proof.reference))
      artifactBad('双表审计引用、回执摘要或独立复算不一致');
    const left=d.source.left,right=d.source.right;
    if(!Array.isArray(proof.rows)||proof.rows.length!==left.scannedRows||
      !Array.isArray(proof.trace)||proof.trace.length!==proof.rows.length)artifactBad('双表来源坐标数量不一致');
    const mids=new Set<string>(),lcoords=new Set<string>(),rcoords=new Set<string>();
    const pos=(v:unknown,parts:number,used:Set<string>)=>{
      const x=record(v,'part row'),key=int(x.part,1,parts)+':'+int(x.row,1,Number.MAX_SAFE_INTEGER);
      if(used.has(key))artifactBad('来源行坐标重复');
      used.add(key);
    };
    let total=0,measured=0,unmatched=0,cent=0n;
    for(const [i,row] of proof.rows.entries()){
      record(row,'key count measured sumYuan');
      const trace=record(proof.trace[i],'master details');
      text(row.key,160);
      int(row.count,0,right.scannedRows);int(row.measured,0,row.count);
      if(mids.has(row.key)||(row.measured===0?row.sumYuan!==null:
        typeof row.sumYuan!=='string'||!(/^-?\d{1,42}\.\d{2}$/.test(row.sumYuan))))artifactBad('双表汇总账本不合法');
      mids.add(row.key);
      pos(trace.master,left.acceptedParts,lcoords);
      for(const x of array(trace.details,row.count,row.count))pos(x,right.acceptedParts,rcoords);
      total+=row.count;measured+=row.measured;unmatched+=row.count?0:1;
      if(row.sumYuan!==null)cent+=BigInt(row.sumYuan.replace('.',''));
    }
    const abs=(cent<0n?-cent:cent).toString().padStart(3,'0');
    const sum=measured?(cent<0n?'-':'')+abs.slice(0,-2)+'.'+abs.slice(-2):null;
    if(total!==right.scannedRows||!same(proof.totals,{masters:left.scannedRows,details:total,unmatched,measured,sumYuan:sum}))
      artifactBad('双表来源数量与汇总不一致');
  } catch(e) {
    if(e instanceof AppError&&e.code==='BACKUP_INVALID')throw e;
    return artifactBad('原始回执未通过完整性和独立核验检查');
  }
}
