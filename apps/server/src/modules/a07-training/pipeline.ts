import {randomUUID} from 'node:crypto';
import {realpathSync} from 'node:fs';
import path from 'node:path';
import {
  A07_ORDER,type A07AssetPin,type A07Raw,type A07Clean,type A07Comparison,type A07ComparePoint,type A07Evidence,
  type A07Preview,type A07Signature,type A07Table,type CleaningPlan
} from '@datapilot/contracts';
import {LOCAL_ACTOR_ID as actor} from '../../constants.js';
import {identifier,requireProject,stale} from '../etl/engine.js';
import type {EtlDeps} from '../etl/service.js';
import type {ProjectRepository} from '../projects/repository.js';
import type {QualityService} from '../quality/service.js';
import {changeKnowledge,getKnowledgeSnapshot} from '../knowledge/service.js';
import {confirmRelationship,createCandidate} from '../relationships/service.js';
import {verifyProjectMetrics,type MetricQuery} from '../metrics/bindings.js';
import {executeDefinition,saveDefinition} from '../metric-registry/service.js';
import {snapshot as registrySnapshot} from '../metric-registry/store.js';
import {digest,sha,smallRead} from '../connector-lab/fixture.js';
import {a07Material,manifestHash,named,tables,type LessonFiles} from './fixture.js';

export type Pipes=EtlDeps & {projects:ProjectRepository;quality:QualityService;bundleRoot:string};
export type NativeReceipt={definitionId:string;receiptId:string;fingerprint:string};
export type A07Final={evidence:A07Evidence;receipts:[NativeReceipt,NativeReceipt]};
const exact=(a:unknown,b:unknown)=>digest(a)===digest(b);
function assert(test:unknown,note='A07 的原件、来源行或版本指纹未闭合。'):asserts test{if(!test)stale(note);}

/** Coordinates/values/bytes are checked against the pinned fixture; never use an active pointer as evidence. */
export function pin(d:Pipes,p:string,t:A07Table,id:string,material:LessonFiles,clean=false) {
  const v=d.assets.getVersion(p,identifier(id));
  const files=named(material,t),expected=tables[t];
  assert(v?.status==='sealed'&&v.coverage.scannedRows===expected.rows-(clean?1:0)&&
    v.coverage.acceptedParts===files.length&&v.coverage.declaredParts===expected.declared&&
    v.coverage.rejectedRows===0&&v.coverage.missingParts===0&&!v.coverage.unreadRanges.length&&
    (clean?v.versionNumber===2&&t==='receipts':v.versionNumber===1&&v.parentId===null));
  const parent=realpathSync.native(path.dirname(d.storage.projectRoot(requireProject(d,p).directoryName)));
  const parts=d.assets.listVersionParts(id);
  assert(parts.length===files.length);
  for(const [i,x] of parts.entries()){
    const spec=files[i]!.meta;
    assert(x.ordinal===i&&x.sourceName===spec.name&&x.sha256===spec.sha256&&x.sizeBytes===spec.bytes&&
      x.acceptedRows===spec.rows&&x.rowCount===spec.rows&&x.rejectedRows===0&&x.status==='accepted'&&
      x.format==='csv'&&x.sourceRef==='original/'+x.sha256+'.csv');
    const b=smallRead(path.join(parent,'project-'+p,x.sourceRef));
    assert(sha(b)===spec.sha256&&b.length===spec.bytes);
  }
  const lines=files.flatMap((s,i)=>s.rows.map(r=>({part:i+1,row:r.line,values:r.values}))).filter(r=>!clean||r.part!==2||r.row!==2);
  const encoded:string[]=[],locations:Array<{part:number;row:number}>=[];
  const scanned=d.assets.iterateVersionRows(p,id,r=>{
    const line=lines[r.n-1];assert(line&&r.n===encoded.length+1&&line.part===r.p+1&&line.row===r.s);
    assert(!Object.keys(r.e??{}).length&&Object.keys(r.r).length===Object.keys(line.values).length&&
      Object.entries(line.values).every(([k,value])=>r.r['col_'+k]===value));
    encoded.push(JSON.stringify({r:r.r,e:r.e??null})+'\n');locations.push({part:r.p+1,row:r.s});
  });
  assert(scanned.rowCount===lines.length&&encoded.length===lines.length&&v.contentHash===sha(encoded.join('')));
  const result:A07AssetPin={assetId:v.assetId,versionId:id,schemaHash:v.schemaHash,contentHash:v.contentHash,
    rows:v.coverage.scannedRows,table:t,originalParts:files.map(({meta:f})=>({ordinal:f.ordinal,sha256:f.sha256,rows:f.rows,name:f.name}))};
  return {pin:result,version:v,locations};
}
export function readImport(d:Pipes,p:string,batchId:string){
  const material=a07Material(d.bundleRoot),batch=d.assets.getBatch(p,batchId);
  const sealed=d.db.prepare('SELECT v.id,a.name FROM asset_versions v JOIN assets a ON a.id=v.asset_id AND a.project_id=v.project_id WHERE v.project_id=? AND v.source_batch_id=? ORDER BY a.name LIMIT 4')
    .all(p,batch.id);
  assert(sealed.length===3&&batch.request.a07Fixture===manifestHash,'未找到同一批次的三份原始封存，未重复导入。');
  const out={} as A07Raw;
  for(const t of A07_ORDER){
    const x=sealed.find(r=>r.name===tables[t].label);
    assert(x);out[t]=pin(d,p,t,identifier(x.id),material).pin;
  }
  return out;
}

export function importRaw(d:Pipes,p:string,batchId:string){
  const files=a07Material(d.bundleRoot);
  let batch=d.assets.getBatch(p,batchId);
  assert(batch.status==='staging'&&batch.request.a07Fixture===manifestHash&&batch.files.length===0);
  for(const {meta,bytes} of files.files)batch=d.assets.uploadFile(p,batchId,{name:meta.name,relativePath:meta.name,buffer:bytes});
  assert(batch.groups.length===3&&batch.files.length===4);
  const groups=A07_ORDER.map(t=>{
    const packets=named(files,t).map(x=>batch.files.find(f=>f.name===x.meta.name)?.id);
    const g=batch.groups.find(x=>x.fileIds.length===packets.length&&packets.every(s=>!!s&&x.fileIds.includes(s)));
    assert(g&&g.mode==='row_parts'&&!g.missingParts.length&&g.supported);
    return {groupId:g.id,tableName:tables[t].label,mode:'row_parts' as const,declaredParts:tables[t].declared};
  });
  d.assets.commitBatch(p,batchId,groups,actor,groups.map(x=>x.groupId));
  return readImport(d,p,batchId);
}

/** Exact duplicate gate is a projection of the native cleaning plan; a business-key collision is not a duplicate. */
export function inspectPlan(plan:CleaningPlan):A07Preview{
  if(plan.preview.conflicts.length)stale('同一到账编号对应不同原值；只能保留待复核，不能执行清洗。');
  const sample=plan.preview.sampleChanges.filter(c=>c.action==='remove_exact_duplicates');
  const n=plan.preview.rowCount,removed=plan.preview.duplicateRows;
  assert(plan.options.removeExactDuplicates&&plan.options.actions.length===0&&
    exact(plan.options.keyFields,['col_receipt_id'])&&plan.preview.suspectedDuplicateRows===0&&
    n===4&&removed===1&&sample.length===1&&sample[0]!.partOrdinal===1&&sample[0]!.sourceRow===2,
    '清洗计划没有证明第 2 片第 2 行是唯一精确重复。');
  return {planId:plan.id,baseVersionId:plan.assetVersionId,inputRows:n,outputRows:n-removed,removed,conflicts:0,
    drop:{part:sample[0]!.partOrdinal+1,row:sample[0]!.sourceRow}};
}
export function previewClean(d:Pipes,p:string,raw:A07Raw){
  const a=raw.receipts,files=a07Material(d.bundleRoot);
  assert(exact(pin(d,p,'receipts',a.versionId,files).pin,a));
  assert(d.assets.getAsset(p,a.assetId).activeVersionId===a.versionId,'到账版本已变化，请另建合成练习。');
  const plan=d.quality.createPlan(p,{assetVersionId:a.versionId,keyFields:['col_receipt_id'],
    options:{actions:[],removeExactDuplicates:true}});
  return inspectPlan(plan);
}
export function readClean(d:Pipes,p:string,raw:A07Raw,preview:A07Preview):A07Clean {
  const plan=d.quality.getPlan(p,preview.planId);
  assert(plan.status==='executed'&&plan.resultVersionId&&exact(inspectPlan(plan),preview),'没有同一份清洗计划的完成证据。');
  const material=a07Material(d.bundleRoot);
  const previous=pin(d,p,'receipts',raw.receipts.versionId,material);
  const clean=pin(d,p,'receipts',plan.resultVersionId,material,true);
  assert(exact(previous.pin,raw.receipts)&&clean.pin.assetId===previous.pin.assetId&&clean.version.parentId===previous.pin.versionId&&
    clean.pin.contentHash!==previous.pin.contentHash&&clean.pin.schemaHash===previous.pin.schemaHash);
  return {asset:clean.pin,parentVersionId:previous.pin.versionId,removed:preview.removed,keptSource:clean.locations};
}
export function executeClean(d:Pipes,p:string,raw:A07Raw,preview:A07Preview){
  assert(exact(inspectPlan(d.quality.getPlan(p,preview.planId)),preview));
  assert(exact(pin(d,p,'receipts',raw.receipts.versionId,a07Material(d.bundleRoot)).pin,raw.receipts));
  d.quality.executePlan(p,preview.planId,{expectedVersionId:preview.baseVersionId},actor);
  return readClean(d,p,raw,preview);
}

const keys={
  units:['subject_id'],
  funding:['subject_id','contract_id','amount','start_day'],
  receipts:['contract_id','receipt_id','amount','paid_day']
} as const;
export function signInputs(d:Pipes,p:string,raw:A07Raw,clean:A07Clean):A07Signature{
  const material=a07Material(d.bundleRoot),pins={units:raw.units,funding:raw.funding,receipts:clean.asset};
  const signed={} as Record<A07Table,string[]>;
  for(const t of A07_ORDER){
    const a=pins[t];assert(exact(pin(d,p,t,a.versionId,material,t==='receipts').pin,a));
    assert(d.assets.getAsset(p,a.assetId).activeVersionId===a.versionId,'签认的不是当前清洗版本。');
    signed[t]=keys[t].map(k=>{
      const ref={assetId:a.assetId,assetVersionId:a.versionId,fieldKey:'col_'+k};
      const prior=getKnowledgeSnapshot(d.db,p,ref.assetId,ref.assetVersionId,ref.fieldKey);
      assert(prior.revision===0,'实验输入已有独立签认，请不要覆盖，另建 A07 项目。');
      const unit=k==='amount'?'元':'';
      const c=changeKnowledge(d,p,{...ref,expectedRevision:0,kind:'candidate',
        definition:'A07 科研资助 · '+k+(unit?' / 数值单位元':''),unit,sourceRef:'A07 内置口径 a07-v1 · 含首尾日 · 全部合同有效'});
      const candidateId=c.candidates.at(-1)?.id;
      assert(candidateId);
      const a07=changeKnowledge(d,p,{...ref,expectedRevision:1,kind:'decision',
        candidateId,reason:'学员明确确认当前封存版本、主键、日期和金额单位的固定样例口径'});
      assert(a07.status==='confirmed');
      return candidateId;
    });
  }
  function relation(x:A07Table,y:A07Table,k:string){
    const a=pins[x],b=pins[y],key='col_'+k;
    const c=createCandidate(d,p,{leftAssetId:a.assetId,leftVersionId:a.versionId,rightAssetId:b.assetId,rightVersionId:b.versionId,
      leftKeys:[key],rightKeys:[key],cardinality:'1:N',knowledgeIds:[...signed[x],...signed[y]]});
    const r=confirmRelationship(d,p,c.id,'学员已确认 A07 固定关系；依据真实键和已封存版本。');
    assert(r.status==='confirmed'&&!r.report.blocked);
    return r.id;
  }
  const relationships:[string,string]=[relation('units','funding','subject_id'),relation('funding','receipts','contract_id')];
  return {relationships,fields:9,hash:digest({signed,relationships}),unit:'元'};
}

const track=(m:'detail-join'|'contract-grain',to:string,s:A07Signature):MetricQuery=>({relationshipIds:s.relationships,
  contractAmount:'col_amount',contractDate:'col_start_day',receiptId:'col_receipt_id',receiptAmount:'col_amount',receiptDate:'col_paid_day',
  status:'all-effective',from:'2026-01-01',asOf:to,mode:m});
type Native=ReturnType<typeof verifyProjectMetrics>;
export function projectPoint(r:Native):A07ComparePoint{
  assert(r.status==='mismatch'||r.status==='matched');
  return {mode:r.mode,status:r.status,from:r.from,asOf:r.asOf,sqlRows:r.rows,ledgerRows:r.reference,fingerprint:r.fingerprint};
}
/** Independent original plan oracle. Never seeds the displayed/recorded result. */
const oracleB={subjectId:'U002',contractCount:1,contractAmount:'0.00',receiptCount:0,receiptAmount:'0.00',ratePct:null};
const juneA={subjectId:'U001',contractCount:2,contractAmount:'150.00',receiptCount:2,receiptAmount:'50.00',ratePct:'33.33'};
const julyA={...juneA,receiptCount:3,receiptAmount:'60.00',ratePct:'40.00'};
const wrongA={...juneA,contractCount:3,contractAmount:'250.00',ratePct:'20.00'};
export function compare(d:Pipes,p:string,raw:A07Raw,clean:A07Clean,s:A07Signature){
  const material=a07Material(d.bundleRoot);
  for(const t of A07_ORDER)assert(exact(pin(d,p,t,raw[t].versionId,material).pin,raw[t]));
  assert(exact(pin(d,p,'receipts',clean.asset.versionId,material,true).pin,clean.asset));
  const w=verifyProjectMetrics(d,p,track('detail-join','2026-06-30',s));
  const j=verifyProjectMetrics(d,p,track('contract-grain','2026-06-30',s));
  const y=verifyProjectMetrics(d,p,track('contract-grain','2026-07-31',s));
  const check=(r:Native)=>{
    assert(!r.issueCount&&!r.missingSignatures.length&&r.source.subjects.versionId===raw.units.versionId&&
      r.source.contracts.versionId===raw.funding.versionId&&r.source.receipts.versionId===clean.asset.versionId&&
      r.source.receipts.contentHash===clean.asset.contentHash);
  };
  [w,j,y].forEach(check);
  assert(w.status==='mismatch'&&!w.verified&&!w.eligibleForReview&&exact(w.rows,[wrongA,oracleB])&&
    exact(w.reference,[juneA,oracleB]));
  for(const [r,rows] of [[j,[juneA,oracleB]],[y,[julyA,oracleB]]] as const){
    assert(r.status==='matched'&&r.verified&&r.eligibleForReview&&exact(r.rows,rows)&&exact(r.reference,rows));
  }
  const trace=w.trace.find(x=>x.subjectId==='U001');
  const coords=trace?.records.filter(x=>x.id==='C01'||x.id==='P01'||x.id==='P02');
  assert(coords&&exact(coords.map(x=>[x.table,x.id,x.part,x.row]),[
    ['contracts','C01',1,2],['receipts','P01',1,2],['receipts','P02',1,3]
  ]));
  const body={wrong:projectPoint(w),june:projectPoint(j),july:projectPoint(y),
    duplicateContract:{contractId:'C01',overcount:'100.00',sources:coords.map(({table,part,row})=>({table,part,row}))}};
  const comparison:A07Comparison={...body,comparisonHash:digest(body)};
  return {comparison,native:[j,y] as const};
}
function archive(d:Pipes,p:string,r:Native):NativeReceipt{
  assert(r.verified&&r.eligibleForReview&&r.status==='matched');
  const {definition}=saveDefinition(d,p,{requestId:randomUUID(),query:r.query,expectedFingerprint:r.fingerprint,
    name:'A07 · '+r.asOf+' 资助到账率',expectedRevision:0});
  const {receipt}=executeDefinition(d,p,definition.id,{requestId:randomUUID(),definitionHash:definition.definitionHash,revision:definition.revision});
  assert(receipt.fingerprint===r.fingerprint&&receipt.report.verified&&receipt.report.eligibleForReview&&receipt.published===false);
  return {definitionId:definition.id,receiptId:receipt.id,fingerprint:receipt.fingerprint};
}
export function seal(d:Pipes,p:string,raw:A07Raw,preview:A07Preview,clean:A07Clean,s:A07Signature,rechecked:ReturnType<typeof compare>):A07Final {
  assert(preview.drop);
  const receipts:[NativeReceipt,NativeReceipt]=[archive(d,p,rechecked.native[0]),archive(d,p,rechecked.native[1])];
  const body:Omit<A07Evidence,'evidenceSha256'>={format:'datapilot.a07.anonymous-receipt.v1',
    synthetic:true,timezone:'Asia/Shanghai',fixtureRevision:'a07-v1',fixtureHash:manifestHash,
    raw:A07_ORDER.map(t=>({table:t,rows:raw[t].rows,schemaHash:raw[t].schemaHash,contentHash:raw[t].contentHash,files:raw[t].originalParts})),
    cleaned:{rows:clean.asset.rows,removed:clean.removed,contentHash:clean.asset.contentHash,schemaHash:clean.asset.schemaHash,
      parentContentHash:raw.receipts.contentHash,dropped:preview.drop,keptSource:clean.keptSource},
    signed:{unit:'元',relationships:2,fields:s.fields,bindingSha256:s.hash},
    comparison:rechecked.comparison,nativeReceiptHashes:[receipts[0].fingerprint,receipts[1].fingerprint],at:new Date().toISOString()};
  return {evidence:{...body,evidenceSha256:digest(body)},receipts};
}

/** History rechecks the persisted native seal, not a new calculation or an active binding. */
export function validatedEvidence(d:Pipes,p:string,stored:A07Final):A07Evidence{
  const {evidence,receipts}=stored,{evidenceSha256,...core}=evidence;
  assert(digest(core)===evidenceSha256&&receipts.length===2);
  for(const [i,r] of receipts.entries()){
    const native=registrySnapshot(d.db,p,r.definitionId,r.receiptId);
    assert(native.fingerprint===r.fingerprint&&native.fingerprint===evidence.nativeReceiptHashes[i]&&
      exact(projectPoint(native.report),i===0?evidence.comparison.june:evidence.comparison.july));
  }
  return evidence;
}
