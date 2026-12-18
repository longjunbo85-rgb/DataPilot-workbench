import {createHash} from 'node:crypto';
import type {FastifyInstance,FastifyReply,FastifyRequest} from 'fastify';
import {projectScopedParamSchema,type CatalogSource,type MetricArtifactSummary,
  type MetricEvidenceKind,type MetricDocumentTarget,type ProjectImpactSource,type ProjectImpactTarget,
  type ProjectImpactMetric,type ProjectImpactNode,type ProjectImpactResult,type ProjectUpstreamResult,
  type GroupMetricDefinition,type PairDefinition,type PairRatioDefinition} from '@datapilot/contracts';
import {withReadTransaction} from '../../db/transaction.js';
import {AppError} from '../../errors.js';
import {success} from '../../http/envelope.js';
import {identifier,invalid,object,stale} from '../etl/engine.js';
import type {EtlDeps} from '../etl/service.js';
import {readExecutionPath} from '../etl/lineage-routes.js';
import {readEtlHistory} from '../projects/etl-history.js';
import {findDefinition,openGroupReceipt} from '../group-metrics/store.js';
import {definition,snapshot,type Definition,type Report} from '../metric-registry/store.js';
import {inspectMetadata} from '../metric-catalog/metadata.js';
import {ratioSource} from '../metric-catalog/service.js';
import {findPairDefinition,readReceipt} from '../metrics/pair-archive.js';
import {ratioFields} from '../pair-ratio/bindings.js';
import {findRatioDefinition,readRatioReceipt} from '../pair-ratio/store.js';
import {getRelationshipReference,type Relation} from '../relationships/service.js';
import {downloadArtifact,readArtifact,readArtifactIndex} from '../projects/metric-artifacts.js';
import {readMetricHistory} from '../projects/metric-history.js';
import type {DocumentLibrary} from './documents-store.js';
import {listMetricDocumentLinks} from './metric-document-links.js';
import {getKnowledgeSnapshot} from './service.js';

const KINDS=['group','pair','ratio','triple'] as const;
const tables={
  group:{defs:'group_metric_definitions',receipts:'group_metric_receipts',id:'definition_id',versioned:true},
  pair:{defs:'pair_metric_definitions',receipts:'pair_metric_receipts',id:'id',versioned:false},
  ratio:{defs:'pair_ratio_definitions',receipts:'pair_ratio_receipts',id:'id',versioned:false},
  triple:{defs:'metric_registry_definitions',receipts:'metric_registry_receipts',id:'definition_id',versioned:true}
} as const;
const CAP={definitions:64,prior:32,history:96,etlNodes:24,etlDepth:3,hits:24,documents:24,proofBytes:16*1024*1024,proofs:8,fieldEvents:512,ms:3500};
type FieldSource=Extract<ProjectImpactSource,{kind:'field'}>;
type DocumentSource=Extract<ProjectImpactSource,{kind:'document'}>;
type ReceiptTarget=Extract<ProjectImpactTarget,{origin:'receipt'}>;
type HistoryTarget=Extract<ProjectImpactTarget,{origin:'history'}>;
type DefinitionTarget=Extract<ProjectImpactTarget,{origin:'definition'}>;
type NodeOptions=Partial<Pick<ProjectImpactNode,'children'|'source'|'target'|'unit'|'currentUnit'|'document'|'version'>>;
type Native={kind:'group';def:GroupMetricDefinition}|{kind:'pair';def:PairDefinition}|
  {kind:'ratio';def:PairRatioDefinition}|{kind:'triple';def:Definition};
type FieldPin={key:string;revision?:number;knowledgeId?:string|null;unit?:string;requiresYuan?:boolean};
type AssetPin={assetId:string;versionId:string;contentHash:string};
type Input=AssetPin & {role:string;fields:FieldPin[]};
type UseSet={inputs:Input[];relations:{id:string;expectedHash?:string}[]};
type LocalField={assetName:string;fieldName:string;logicalType:string;versionNumber:number;active:boolean;sourceEnabled:boolean;
  status:'confirmed'|'missing'|'conflict'|'candidate'|'unchecked';rev:number;candidate:string|null;unit:string|null};
type Sign={id:string;decisionId:string;revision:number;unit:string;definition:string;at:string};
type ReceiptMeta={id:string;fingerprint:string;revision:number|null;cost:number};
type Artifact=ReturnType<typeof readArtifact>;
type TripleHistory=ReturnType<typeof readMetricHistory>[number];
type EtlHistory=ReturnType<typeof readEtlHistory>[number];
type Ctx={d:EtlDeps;lib:DocumentLibrary;p:string;dir:string;archived:boolean;end:number;limited:boolean;examined:number;
  proofs:number;proofBytes:number;etlNodes:number;etlHistory?:Map<string,EtlHistory>;fields:Map<string,LocalField|null>;rels:Map<string,Relation|null>};
const digest=(v:unknown)=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const clip=(v:unknown,n=140)=>String(v??'').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,' ').trim().slice(0,n);
const readOnly='只读关联，不重跑计算，不新增回执。';
const noConversion='不自动换算；应先重新签认，再到对应指标手动复算。';
const absent=(msg='本项目不存在此精确来源。'):never=>{throw new AppError(404,'ROUTE_NOT_FOUND',msg);};

function hash(v:unknown) {
  if(typeof v!=='string'||!/^[a-f0-9]{64}$/.test(v))invalid('请提供所选原始版本的完整 SHA-256。');
  return v;
}
function revision(v:unknown,max=1_000_000) {
  if(typeof v!=='number'||!Number.isSafeInteger(v)||v<1||v>max)invalid('来源版本号无效。');
  return v;
}
function parseSource(v:unknown):ProjectImpactSource {
  const o=object(v,['kind','assetId','versionId','fieldKey','revision','id','sha256']);
  if(o.kind==='field'){
    object(v,['kind','assetId','versionId','fieldKey','revision']);
    if(typeof o.fieldKey!=='string'||!o.fieldKey||o.fieldKey.length>128||o.fieldKey.trim()!==o.fieldKey||
      /[\p{Cc}\p{Cf}]/u.test(o.fieldKey))invalid('请使用明确的字段键。');
    return {kind:'field',assetId:identifier(o.assetId),versionId:identifier(o.versionId),fieldKey:o.fieldKey,
      ...(o.revision===undefined?{}:{revision:revision(o.revision)})};
  }
  if(o.kind==='relationship'){
    object(v,['kind','id']);return {kind:'relationship',id:identifier(o.id)};
  }
  if(o.kind==='document'){
    object(v,['kind','id','revision','sha256']);
    return {kind:'document',id:identifier(o.id),revision:revision(o.revision,8),sha256:hash(o.sha256)};
  }
  return invalid('请选择字段、关系或文档的精确版本。');
}
function parseTarget(v:unknown):ProjectImpactTarget {
  const o=object(v,['kind','origin','definitionId','definitionHash','revision','receiptId','fingerprint','historyId']);
  if(o.kind==='history'&&o.origin==='history'){
    object(v,['kind','origin','historyId','definitionHash','receiptId','fingerprint']);
    const historyId=typeof o.historyId==='string'&&o.historyId.length===64?hash(o.historyId):identifier(o.historyId);
    const base={kind:o.kind,origin:o.origin,historyId,definitionHash:hash(o.definitionHash)} as const;
    if(o.receiptId===undefined&&o.fingerprint===undefined)return base;
    return {...base,receiptId:identifier(o.receiptId),fingerprint:hash(o.fingerprint)};
  }
  if(!KINDS.some(x=>x===o.kind))invalid('未知指标类型。');
  const kind=o.kind as MetricEvidenceKind;
  if(o.origin==='definition'){
    object(v,['kind','origin','definitionId','definitionHash','revision']);
    const rev=tables[kind].versioned?revision(o.revision):
      o.revision===null?null:invalid('不可变双表定义不使用修订号。');
    return {kind,origin:'definition',definitionId:identifier(o.definitionId),definitionHash:hash(o.definitionHash),revision:rev};
  }
  if(o.origin==='receipt'){
    object(v,['kind','origin','definitionId','receiptId','fingerprint']);
    return {kind,origin:'receipt',definitionId:identifier(o.definitionId),receiptId:identifier(o.receiptId),fingerprint:hash(o.fingerprint)};
  }
  return invalid('这里只追溯已存定义、已存回执或迁入历史，不执行试算。');
}
function scope<T>(d:EtlDeps,lib:DocumentLibrary,id:string,callback:(c:Ctx)=>T):T {
  const p=identifier(id);
  const run=()=>{
    const project=d.projects.findById(p);
    if(!project)throw new AppError(404,'PROJECT_NOT_FOUND','当前项目不存在。');
    if(project.id!==p||project.directoryName!=='project-'+p)stale('项目目录与标识不一致。');
    return callback({d,lib,p,dir:project.directoryName,archived:project.status!=='active',end:performance.now()+CAP.ms,
      limited:false,examined:0,proofs:0,proofBytes:0,etlNodes:0,fields:new Map(),rels:new Map()});
  };
  return d.db.isTransaction?run():withReadTransaction(d.db,run);
}
function within(c:Ctx){
  if(performance.now()<=c.end)return true;
  c.limited=true;return false;
}
function node(id:string,kind:ProjectImpactNode['kind'],title:string,relation:ProjectImpactNode['relation'],
    state:ProjectImpactNode['state'],reason:string,fingerprint:string|null,ext:NodeOptions={}):ProjectImpactNode{
  return {id,kind,title:clip(title,180),relation,state,reason:clip(reason,380),fingerprint,children:[],...ext};
}
function stateOf(s:CatalogSource):ProjectImpactNode['state']{
  return s==='valid'?'current':s==='unavailable'?'missing':s==='unchecked'?'unchecked':'changed';
}
function sqlField(c:Ctx,s:FieldSource,exact=false):LocalField|null {
  const key=[s.assetId,s.versionId,s.fieldKey].join(':');
  if(c.fields.has(key))return c.fields.get(key)??null;
  const row=c.d.db.prepare(
    "SELECT a.name AS assetName,f.name AS fieldName,f.logical_type AS logicalType,v.version_number AS versionNumber,"+
    "(a.active_version_id=v.id AND v.status='sealed') AS active,ds.status AS sourceState "+
    "FROM assets a JOIN asset_versions v ON v.project_id=a.project_id AND v.asset_id=a.id "+
    "JOIN field_mappings m ON m.project_id=v.project_id AND m.asset_version_id=v.id "+
    "JOIN asset_fields f ON f.project_id=a.project_id AND f.asset_id=a.id AND f.id=m.field_id "+
    "LEFT JOIN data_sources ds ON ds.project_id=a.project_id AND ds.id=a.source_id "+
    "WHERE a.project_id=? AND a.id=? AND v.id=? AND v.status IN ('sealed','archived') AND f.stable_key=?")
    .get(c.p,s.assetId,s.versionId,s.fieldKey);
  if(!row){c.fields.set(key,null);return null;}
  const record:LocalField={assetName:clip(row.assetName,120),fieldName:clip(row.fieldName,120),logicalType:clip(row.logicalType,24),
    versionNumber:Number(row.versionNumber),active:!c.archived&&row.active===1,sourceEnabled:row.sourceState==='enabled',
    status:'unchecked',rev:0,candidate:null,unit:null};
  const n=Number(c.d.db.prepare("SELECT count(*) AS n FROM (SELECT 1 FROM t4_knowledge_events WHERE project_id=? "+
    "AND asset_id=? AND asset_version_id=? AND field_key=? LIMIT ?)").get(c.p,s.assetId,s.versionId,s.fieldKey,CAP.fieldEvents+1)?.n);
  if(n<=CAP.fieldEvents&&within(c)){
    try{
      const k=getKnowledgeSnapshot(c.d.db,c.p,s.assetId,s.versionId,s.fieldKey);
      record.status=k.status;record.rev=k.revision;record.candidate=k.confirmed?.id??null;record.unit=k.confirmed?.unit??null;
    }catch(e){
      if(exact&&!(e instanceof AppError))throw e;
      c.limited=true;
    }
  }else c.limited=true;
  c.fields.set(key,record);return record;
}
/** The original decision, including the old unit, is read from the exact field
 * revision. A newer candidate (or a similarly named field) is never substituted. */
function signedAt(c:Ctx,s:FieldSource,rev:number):Sign|null {
  return (c.d.db.prepare("SELECT k.id,j.id AS decisionId,j.revision,k.unit,k.definition,j.created_at AS at "+
    "FROM t4_knowledge_events j JOIN t4_knowledge_events k ON k.project_id=j.project_id AND k.asset_id=j.asset_id "+
    "AND k.asset_version_id=j.asset_version_id AND k.field_key=j.field_key AND k.id=j.candidate_id AND k.kind='candidate' "+
    "WHERE j.project_id=? AND j.asset_id=? AND j.asset_version_id=? AND j.field_key=? AND j.revision=? AND j.kind='decision'")
    .get(c.p,s.assetId,s.versionId,s.fieldKey,rev) as Sign|undefined)??null;
}
function fieldNode(c:Ctx,input:AssetPin,pin:FieldPin,flavor:'source'|'design'|'execution'|'history'):ProjectImpactNode {
  const s:FieldSource={kind:'field',assetId:input.assetId,versionId:input.versionId,fieldKey:pin.key};
  const now=sqlField(c,s,flavor==='source');
  if(!now&&flavor==='source')absent('本项目未找到所选资产版本中的字段。');
  const rev=pin.revision??(flavor==='source'&&now?.status==='confirmed'?now.rev:undefined);
  const sign=rev?signedAt(c,s,rev):null;
  if(pin.revision!==undefined&&flavor==='source'&&!sign)absent('本项目未找到该字段的指定签认修订。');
  // No effective signature from an old or imported artifact may be treated as a current authorization.
  const owned=sign&&(pin.knowledgeId===undefined||pin.knowledgeId===sign.id)?sign:null;
  const unit=owned?.unit??pin.unit??(pin.requiresYuan?'元':undefined);
  const currentUnit=now?.unit??undefined;
  let state:ProjectImpactNode['state']='unchecked',why='仅为封存结构中的字段映射，未形成当前业务签认。';
  if(flavor==='history'){state='historical';why='迁入原始映射，只解释当时依赖；不继承执行资格。';}
  else if(!now||!now.sourceEnabled){state='missing';why='原资产版本、字段映射或数据源当前不可用，不用其他版本替代。';}
  else if(!now.active){state='historical';why='项目或封存资产已归档；保留所选原字段，不改绑新版。';}
  else if(unit!==undefined&&currentUnit!==undefined&&unit!==currentUnit){
    state='changed';why='字段单位由「'+(unit||'未指定')+'」变为「'+(currentUnit||'未指定')+'」。'+noConversion;
  }else if(now.status==='conflict'){state='changed';why='该字段新的业务口径有冲突。'+noConversion;}
  else if(pin.revision!==undefined&&!owned){state='missing';why='找不到原字段签认与修订组合；不替代原依据。';}
  else if(owned&&(!now.candidate||now.candidate!==owned.id||now.rev!==owned.revision)){
    state='changed';why='所用字段签认被新修订或待签候选替代。'+noConversion;
  }else if(owned&&now.candidate===owned.id){
    state='current';why='原签认 r'+owned.revision+' 和当前字段一致。';
  }else if(now.status==='candidate'){
    state='changed';why='字段当前有待签候选。'+noConversion;
  }else if(flavor==='source'){
    why='只有导入推断的字段类型「'+(now.logicalType||'未知')+'」，不是业务签认。';
  }else if(flavor==='execution'){
    why='原回执未保留这项字段签认，仅证明运行当时绑定的字段。';
  }
  const relation=flavor==='history'?'history':owned?'signed':flavor==='source'?'inferred':flavor;
  const ref=owned?{...s,revision:owned.revision}:s;
  return node('field:'+s.versionId+':'+s.fieldKey+(owned?'@'+owned.revision:''),'field',
    (now?now.assetName+' · '+now.fieldName:s.fieldKey),relation,state,why,
    owned?digest([c.p,ref,owned]):input.contentHash||null,{source:ref,...(unit===undefined?{}:{unit}),
      ...(currentUnit===undefined?{}:{currentUnit})});
}
function getRelation(c:Ctx,id:string) {
  if(!c.rels.has(id))c.rels.set(id,getRelationshipReference(c.d.db,c.p,id));
  return c.rels.get(id)??null;
}
function relationshipFields(c:Ctx,r:Relation){
  return r.knowledge.flatMap(pin=>{
    const row=c.d.db.prepare("SELECT k.asset_id AS assetId,k.asset_version_id AS versionId,k.field_key AS fieldKey "+
      "FROM t4_knowledge_events k JOIN t4_knowledge_events j ON j.project_id=k.project_id AND j.asset_id=k.asset_id "+
      "AND j.asset_version_id=k.asset_version_id AND j.field_key=k.field_key AND j.candidate_id=k.id AND j.kind='decision' "+
      "WHERE k.project_id=? AND k.id=? AND k.kind='candidate' AND j.revision=?").get(c.p,pin.id,pin.version);
    if(!row){c.limited=true;return [];}
    return [{assetId:String(row.assetId),versionId:String(row.versionId),contentHash:'',
      pin:{key:String(row.fieldKey),revision:pin.version,knowledgeId:pin.id}}];
  });
}
function relationNode(c:Ctx,id:string,expectedHash?:string,strict=false){
  const r=getRelation(c,id),source={kind:'relationship',id} as const;
  if(!r){
    if(strict)absent('本项目未找到所选关系。');
    return node('relation:'+id,'relationship','原签认关系','design','missing',
      '关系原记录不可访问，未以相似的关联替代。',expectedHash??null,{source});
  }
  const actual=digest(r);
  const state:ProjectImpactNode['state']=c.archived?'historical':
    r.status==='stale'||expectedHash!==undefined&&expectedHash!==actual?'changed':
    r.status==='candidate'||r.report.blocked?'unchecked':'current';
  const why=state==='current'?'两侧封存版本与原人工签认一致。':
    state==='historical'?'已归档项目，仅保留原签认。':
    state==='changed'?(r.staleReasons.join('；')||'关系签认或版本摘要已变化。')+' 请重新签认后手动复算。':
    '只有诊断建议，未经人工签认，不作为执行依赖。';
  return node('relation:'+id,'relationship',r.label,r.confirmedAt?'signed':'inferred',state,why,expectedHash??actual,
    {source,children:relationshipFields(c,r).map(x=>fieldNode(c,x,x.pin,'design'))});
}
function rawNative(c:Ctx,k:MetricEvidenceKind,id:string,rev?:number):Native {
  if(k==='group')return {kind:k,def:findDefinition(c.d.db,c.p,id,rev)};
  if(k==='pair')return {kind:k,def:findPairDefinition(c.d,c.p,id)};
  if(k==='ratio')return {kind:k,def:findRatioDefinition(c.d,c.p,id)};
  return {kind:k,def:definition(c.d.db,c.p,id,rev)};
}
function metricOf(n:Native):ProjectImpactMetric {
  const x=n.def;
  return {id:x.id,kind:n.kind,projectId:x.projectId,name:clip(x.name,80),
    definitionHash:x.definitionHash,revision:'revision' in x?x.revision:null};
}
function definitionTarget(m:ProjectImpactMetric):DefinitionTarget{
  if(!KINDS.some(x=>x===m.kind))throw Error('A migrated artifact is not an executable definition.');
  return {kind:m.kind as MetricEvidenceKind,origin:'definition',definitionId:m.id,definitionHash:m.definitionHash,revision:m.revision};
}
function isPrior(c:Ctx,m:ProjectImpactMetric){
  if(m.revision===null||m.kind==='history')return false;
  const t=tables[m.kind],r=c.d.db.prepare("SELECT max(revision) AS n FROM "+t.defs+" WHERE project_id=? AND "+t.id+"=?").get(c.p,m.id);
  return m.revision!==r?.n;
}
function status(c:Ctx,n:Native){
  if(c.archived||isPrior(c,metricOf(n)))return {source:'unchecked' as const,reason:'旧的指标定义仅供查阅。'};
  return n.kind==='ratio'?ratioSource(c.d,c.p,n.def):inspectMetadata(c.d,c.p,n);
}
function receiptMeta(c:Ctx,m:ProjectImpactMetric):ReceiptMeta|null {
  if(m.kind==='history')return null;
  const k=m.kind,t=tables[k];
  const r=c.d.db.prepare("SELECT id,fingerprint,report_bytes AS cost,"+(t.versioned?'revision':'NULL AS revision')+
    " FROM "+t.receipts+" WHERE project_id=? AND definition_id=? AND definition_hash=? "+
    (!t.versioned?'':"AND revision=? ")+
    "ORDER BY created_at DESC,id DESC LIMIT 1")
    .get(c.p,m.id,m.definitionHash,...(t.versioned?[m.revision]:[]));
  return (r as unknown as ReceiptMeta|undefined)??null;
}
function receiptNode(m:ProjectImpactMetric,r:ReceiptMeta,history:boolean,checked:boolean,children:ProjectImpactNode[]=[]){
  const target:ReceiptTarget={kind:m.kind as MetricEvidenceKind,origin:'receipt',definitionId:m.id,receiptId:r.id,fingerprint:r.fingerprint};
  return node('receipt:'+r.id,'receipt','原复算回执 '+r.id.slice(0,8),history?'history':'execution',history?'historical':checked?'current':'unchecked',
    checked?'已校验原回执的定义和指纹；这不是新一轮执行。':'只显示确切原回执索引；打开后校验正文，不判断业务结果。',r.fingerprint,{target,children});
}
function exactReceipt(c:Ctx,t:ReceiptTarget):{n:Native;r:ReceiptMeta;report?:Report} {
  const {kind}=t,{versioned,receipts}=tables[kind];
  // Audit fingerprints are separate from definition IDs; neither is allowed to fall back to latest.
  const r=c.d.db.prepare("SELECT id,fingerprint,report_bytes AS cost,"+(versioned?'revision':'NULL AS revision')+
    " FROM "+receipts+" WHERE project_id=? AND definition_id=? AND id=?")
    .get(c.p,t.definitionId,t.receiptId) as unknown as ReceiptMeta|undefined;
  if(!r)return absent('本项目中没有这份精确回执。');
  if(r.fingerprint!==t.fingerprint)stale('回执指纹与指定版本不一致。');
  if(!Number.isSafeInteger(r.cost)||r.cost<1||r.cost>CAP.proofBytes)stale('原回执超过只读追溯范围。');
  const n=rawNative(c,kind,t.definitionId,r.revision??undefined);
  if(n.kind==='group'){
    if(openGroupReceipt(c.d.db,c.p,n.def.id,r.id).fingerprint!==r.fingerprint)stale('原分组回执指纹变化。');
  }else if(n.kind==='pair'){
    if(readReceipt(c.d,n.def,r.id).summary.fingerprint!==r.fingerprint)stale('原双表回执指纹变化。');
  }else if(n.kind==='ratio'){
    if(readRatioReceipt(c.d,n.def,r.id).summary.fingerprint!==r.fingerprint)stale('原回款率回执指纹变化。');
  }else{
    const original=snapshot(c.d.db,c.p,n.def.id,r.id);
    if(original.fingerprint!==r.fingerprint||original.definition.definitionHash!==n.def.definitionHash)stale('原三表回执指纹变化。');
    return {n,r,report:original.report};
  }
  return {n,r};
}
function loadTripleProof(c:Ctx,m:ProjectImpactMetric,r:ReceiptMeta):Report|undefined {
  if(!within(c)||c.proofs>=CAP.proofs||r.cost<1||!Number.isSafeInteger(r.cost)||c.proofBytes+r.cost>CAP.proofBytes){
    c.limited=true;return;
  }
  c.proofs++;c.proofBytes+=r.cost;
  try{
    const original=snapshot(c.d.db,c.p,m.id,r.id);
    if(original.definition.definitionHash!==m.definitionHash||original.fingerprint!==r.fingerprint)stale('三表原回执与定义不一致。');
    return original.report;
  }catch{c.limited=true;return;}
}
function paths(c:Ctx,n:Native,proof?:Report):UseSet {
  const toKey=(keys:string[])=>keys.map(key=>({key}));
  const input=(role:string,s:AssetPin,fields:FieldPin[]):Input=>({...s,role,fields});
  if(n.kind==='group'){
    const {query,source}=n.def;
    return {inputs:[input('分组表',{assetId:query.assetId,versionId:query.versionId,contentHash:source.contentHash},
      source.bindings.map(s=>({key:s.key,revision:s.revision||undefined,knowledgeId:s.knowledgeId,unit:s.unit??undefined})))],relations:[]};
  }
  if(n.kind==='pair'){
    const {query:q,source:s,relationshipHash}=n.def;
    return {inputs:[input('主表',s.left,[q.master]),input('明细',s.right,[q.detail,{...q.amount,requiresYuan:true}])],
      relations:[{id:q.relationId,expectedHash:relationshipHash}]};
  }
  if(n.kind==='ratio'){
    const {query:q,source:s,relationshipHash}=n.def,f=ratioFields(q);
    return {inputs:[input('合同',s.left,f.left.map(x=>({...x,requiresYuan:x.key===q.contractAmount.key}))),
      input('到账流水',s.right,f.right.map(x=>({...x,requiresYuan:x.key===q.receiptAmount.key})))],
      relations:[{id:q.relationId,expectedHash:relationshipHash}]};
  }
  const q=n.def.query,roles=['subjects','contracts','receipts'] as const,labels=['主体','合同','回款流水'];
  const relations=q.relationshipIds.map((id,i)=>({id,...(proof?{expectedHash:proof.relationshipHashes[i]}:{})}));
  if(proof)return {relations,inputs:roles.map((role,i)=>{
    const src=proof.source[role];
    return input(labels[i]!,src,src.inputs.map(x=>({key:x.fieldKey,...(x.knowledge?{
      revision:x.knowledge.version,knowledgeId:x.knowledge.id}:{}),
      requiresYuan:role==='contracts'?x.fieldKey===q.contractAmount:role==='receipts'&&x.fieldKey===q.receiptAmount})));
  })};
  const [a,b]=q.relationshipIds.map(id=>getRelation(c,id));
  // T4 relation reports seal the exact historical side of a join. These are
  // design dependencies, not a guess at whichever receipt or source is newest.
  if(!a||!b)c.limited=true;
  const inputs:Input[]=[];
  if(a){
    inputs.push(input('主体',a.report.lineage.left,toKey(a.leftKeys)));
    inputs.push(input('合同',a.report.lineage.right,[
      ...toKey([...a.rightKeys,...(b?.leftKeys??[]),q.contractDate,...(q.status==='all-effective'?[]:[q.status.field])]),
      {key:q.contractAmount,requiresYuan:true}
    ]));
  }else if(b) inputs.push(input('合同',b.report.lineage.left,[
    ...toKey([...b.leftKeys,q.contractDate,...(q.status==='all-effective'?[]:[q.status.field])]),{key:q.contractAmount,requiresYuan:true}]));
  if(b) inputs.push(input('回款流水',b.report.lineage.right,[
    ...toKey([...b.rightKeys,q.receiptId,q.receiptDate]),{key:q.receiptAmount,requiresYuan:true}]));
  return {inputs,relations};
}
function pinnedField(input:AssetPin,field:string,s:FieldSource){
  return input.assetId===s.assetId&&input.versionId===s.versionId&&field===s.fieldKey;
}
function hasField(c:Ctx,uses:UseSet,s:FieldSource) {
  return uses.inputs.some(x=>x.fields.some(f=>pinnedField(x,f.key,s)))||
    uses.relations.some(x=>{const r=getRelation(c,x.id);return r&&relationshipFields(c,r).some(a=>pinnedField(a,a.pin.key,s));});
}
function useNodes(c:Ctx,uses:UseSet,s:Exclude<ProjectImpactSource,DocumentSource>,flavor:'design'|'execution'){
  if(s.kind==='relationship')return uses.relations.filter(x=>x.id===s.id).map(x=>relationNode(c,x.id,x.expectedHash));
  const matched=uses.inputs.flatMap(i=>i.fields.filter(f=>pinnedField(i,f.key,s)&&(s.revision===undefined||f.revision===s.revision))
    .map(f=>fieldNode(c,i,f,flavor)));
  for(const r of uses.relations){
    const rel=getRelation(c,r.id);if(!rel)continue;
    const children=relationshipFields(c,rel).filter(i=>pinnedField(i,i.pin.key,s)&&(s.revision===undefined||i.pin.revision===s.revision))
      .map(i=>fieldNode(c,i,i.pin,flavor));
    if(children.length)matched.push({...relationNode(c,r.id,r.expectedHash),children});
  }
  return [...new Map(matched.map(x=>[x.id,x])).values()];
}
/** Version-level production lineage only, from successful recorded artifacts.
 * A change in an ancestor column is not assumed to alter the derived metric's
 * signed field. No transformation is executed and no SQL or raw rows leave here. */
function etlUpstream(c:Ctx,i:Input,archived:boolean):ProjectImpactNode[] {
  const source={assetId:i.assetId,versionId:i.versionId};
  if(!within(c))return [];
  const live=c.d.db.prepare("SELECT 1 FROM etl_artifacts WHERE project_id=? AND asset_id=? AND version_id=?")
    .get(c.p,i.assetId,i.versionId);
  try{
    const expand=(inputs:AssetPin[],depth:number,load:(p:AssetPin,d:number)=>ProjectImpactNode[])=>{
      if(depth>=CAP.etlDepth){if(inputs.length)c.limited=true;return [];}
      const out:ProjectImpactNode[]=[];
      for(const pin of inputs){
        if(!within(c)||c.etlNodes>=CAP.etlNodes){c.limited=true;break;}
        c.etlNodes++;
        out.push(assetNode(c,{...pin,role:'加工输入',fields:[]},archived||!live?'history':'execution',load(pin,depth+1)));
      }
      return out;
    };
    if(live){
      const {steps}=readExecutionPath(c.d.db,c.p,i.versionId),pins=new Map(steps.map(v=>[v.versionId,v]));
      const load=(p:AssetPin,depth:number):ProjectImpactNode[]=>{
        const v=pins.get(p.versionId);
        if(!v||v.assetId!==p.assetId||v.contentHash!==p.contentHash)stale('加工产物与被引用的精确版本不同。');
        if(!v.madeBy)return [];
        const b=v.madeBy,a=b.inputVersionIds.map(id=>pins.get(id)??stale('加工输入不在原追溯中。'));
        return [node('etl:'+b.artifactId,'asset',b.layer+' · 已执行'+(b.kind==='join'?'双表加工':'单表加工'),
          'execution',archived?'historical':'current','原成功尝试 '+b.attemptId.slice(0,8)+' 产出 '+b.outputRows+
          ' 行。只有版本级实际血缘，不据此自动判定任一字段的下游变化。',digest([b,v.contentHash]),
          {version:{assetId:p.assetId,versionId:p.versionId},children:expand(a,depth,load)})];
      };
      return load(i,0);
    }
    if(!c.etlHistory)c.etlHistory=new Map(readEtlHistory(c.d.db,c.d.storage,c.p,c.dir).map(r=>[r.mapped.output.versionId,r]));
    const load=(p:AssetPin,depth:number):ProjectImpactNode[]=>{
      const h=c.etlHistory!.get(p.versionId);
      if(!h)return [];
      if(h.mapped.output.assetId!==p.assetId||h.mapped.output.contentHash!==p.contentHash)
        stale('迁入加工历史的原产物与当前映射不同。');
      return [node('etl-prior:'+h.original.artifactId,'asset',h.original.layer+' · 迁入加工证据',
        'history','historical','旧加工版本之间的实际依赖，只读保存原摘要，不运行旧任务。',h.sha256,
        {version:{assetId:p.assetId,versionId:p.versionId},children:expand(h.mapped.inputs,depth,load)})];
    };
    return load(i,0);
  }catch{
    c.limited=true;
    return [node('etl-unavailable:'+i.versionId,'asset','加工来源暂无法确认',archived?'history':'execution','missing',
      '无法核验原成功回执或映射；不会用未经证明的加工路径替代。',null,{version:source})];
  }
}
function assetNode(c:Ctx,i:Input,what:'design'|'execution'|'history',upstream?:ProjectImpactNode[]){
  const a=c.d.db.prepare("SELECT a.name,v.version_number AS revision,v.content_hash AS content,v.status,"+
    "(a.active_version_id=v.id) AS active FROM asset_versions v JOIN assets a ON a.project_id=v.project_id AND a.id=v.asset_id "+
    "WHERE v.project_id=? AND v.asset_id=? AND v.id=?").get(c.p,i.assetId,i.versionId);
  const state:ProjectImpactNode['state']=what==='history'?'historical':!a?'missing':
    a.content!==i.contentHash?'changed':a.active!==1||a.status!=='sealed'||c.archived?'historical':'current';
  const label=i.role+' · '+(a?clip(a.name,100)+' v'+String(a.revision):i.assetId.slice(0,8));
  return node('asset:'+i.versionId,'asset',label,what,state,
    what==='design'?'定义固定这一版资产和字段，未将设计当成执行。':what==='execution'?
      '原回执实际锁定此输入，不读取或替代封存行。':'映射后的旧封存输入，不是当前计算。',i.contentHash,
    {version:{assetId:i.assetId,versionId:i.versionId},children:[...i.fields.map(x=>fieldNode(c,i,x,what)),...(upstream??[])]});
}
function documentNode(c:Ctx,s:DocumentSource,range?:ProjectImpactNode['document'],known=false,why?:string){
  // This read validates the original SHA with the isolated library. Only metadata
  // and line numbers leave this function, not the original document contents.
  const pointer=range??{id:s.id,revision:s.revision,sha256:s.sha256,fromLine:1,toLine:1};
  try{
    const r=c.lib.range(c.p,pointer),old=r.document.latest.revision!==r.revision.revision||r.document.state!=='active';
    const title=r.revision.filename+' · v'+r.revision.revision+(range?' · '+range.fromLine+'–'+range.toLine+' 行':'');
    return node('doc:'+s.id+':'+s.revision+(range?':'+range.fromLine+':'+range.toLine:''),'document',title,
      old?'history':known?'signed':'design',old?'historical':'current',
      (old?'仅核对原文，文档已有新版或已归档。 ':'')+(why?clip(why,165)+'。 ':'')+'人工资料引用只供复核，不参与指标计算。',
      s.sha256,{source:s,...(range?{document:range}:{})});
  }catch(e){
    if(!known){if(e instanceof AppError)throw e;return absent('未找到所选文档的精确版本与摘要。');}
    return node('doc:'+s.id+':'+s.revision+(range?':'+range.fromLine+':'+range.toLine:''),'document',
      '原文 v'+s.revision,'history','missing','原文缺失或校验失败；不使用同名文件或新版替代。仅复核引用，不改变计算。',
      s.sha256,{source:s,...(range?{document:range}:{})});
  }
}
function linkNodes(c:Ctx,m:ProjectImpactMetric){
  if(m.kind==='history')return [];
  const ref:MetricDocumentTarget={kind:m.kind,definitionId:m.id,definitionHash:m.definitionHash,revision:m.revision};
  const links=listMetricDocumentLinks(c.d,c.lib,c.p,ref);
  if(links.length>CAP.documents)c.limited=true;
  return links.slice(0,CAP.documents).map(l=>{
    const s={kind:'document',id:l.document.id,revision:l.document.revision,sha256:l.document.sha256} as const;
    // listMetricDocumentLinks already validated the exact bytes and digest.
    // Display the precise range without a second library read, even if missing.
    return node('link:'+l.id,'document','引用文档 v'+s.revision+' · '+l.document.fromLine+'–'+l.document.toLine+' 行',
      l.status==='current'?'signed':'history',l.status==='missing'?'missing':l.status==='review-needed'?'historical':'current',
      clip(l.reason,165)+'。 '+l.statusReason,s.sha256,{source:s,document:l.document});
  });
}
function artifactRef(c:Ctx,a:MetricArtifactSummary):ProjectImpactMetric{
  return {projectId:c.p,kind:'history',id:a.id,name:a.name,revision:a.revision,definitionHash:a.origin.definitionHash};
}
const historyTarget=(m:ProjectImpactMetric):HistoryTarget=>({
  kind:'history',origin:'history',historyId:m.id,definitionHash:m.definitionHash
});
function artifactInputs(c:Ctx,a:MetricArtifactSummary) {
  return a.mapped.map((s,i)=>{
    const input={...s,role:a.kind==='group'?'分组表':i===0?'主表':'明细',fields:s.fields.map(key=>({key}))};
    return assetNode(c,input,'history',etlUpstream(c,input,true));
  });
}
function historyInputs(c:Ctx,h:TripleHistory){
  return h.mapped.inputs.map((a,i)=>{
    const v={...a,fields:[],role:['主体','合同','回款流水'][i]!};
    return assetNode(c,v,'history',etlUpstream(c,v,true));
  });
}
function historyTree(c:Ctx,t:HistoryTarget):{metric:ProjectImpactMetric;tree:ProjectImpactNode}{
  const src={db:c.d.db,storage:c.d.storage,p:c.p,dir:c.dir};
  if(t.historyId.length===64){
    const {item,definition:original}:Artifact=readArtifact(src,t.historyId),metric=artifactRef(c,item);
    if(metric.definitionHash!==t.definitionHash)stale('迁入定义指纹不匹配，请重新选择精确历史。');
    const defTarget=historyTarget(metric);
    const oldQuery='rule' in original?original.query:null;
    const relation=oldQuery?[node('prior-relation:'+oldQuery.relationId,'relationship','原项目关联 '+oldQuery.relationId.slice(0,8),
      'history','historical','仅为原项目的关系引用，不按名称匹配本项目任何关系。',
      (original as PairDefinition|PairRatioDefinition).relationshipHash)]:[];
    const definitionNode=node('history-definition:'+item.id,'definition',metric.name,'history','historical',
      '恢复的原定义和绑定不具备执行、复签或自动重绑资格。',metric.definitionHash,
      {target:defTarget,children:[...artifactInputs(c,item),...relation]});
    if(t.receiptId){
      const found=item.receipts.find(r=>r.id===t.receiptId);
      if(!found)return absent('迁入定义没有该原回执。');
      if(found.fingerprint!==t.fingerprint)stale('迁入回执的原指纹与指定值不同。');
      downloadArtifact(src,item.id,t.receiptId);
      return {metric,tree:node('history-receipt:'+t.receiptId,'receipt','迁入原回执 '+t.receiptId.slice(0,8),
        'history','historical','原始回执摘要和正文已校验；仅说明原工作区当时的结果。',found.fingerprint,{target:t,children:[definitionNode]})};
    }
    if(item.receipts.length>CAP.documents)c.limited=true;
    const refs=item.receipts.slice(0,CAP.documents).map(r=>node('history-receipt:'+r.id,'receipt','迁入原回执 '+r.id.slice(0,8),
      'history','historical','打开后核对原回执摘要；不视为本项目核验。',r.fingerprint,
      {target:{...defTarget,receiptId:r.id,fingerprint:r.fingerprint}}));
    definitionNode.children.push(...refs);
    return {metric,tree:definitionNode};
  }
  const row=readMetricHistory(c.d.db,c.d.storage,c.p,c.dir).find(h=>h.original.receiptId===t.historyId);
  if(!row)return absent('本项目没有该三表迁入摘要。');
  const o=row.original;
  if(o.definitionHash!==t.definitionHash||t.receiptId!==undefined&&(t.receiptId!==o.receiptId||t.fingerprint!==o.fingerprint))
    stale('指定的原回执与迁入记录不同。');
  const metric:ProjectImpactMetric={projectId:c.p,kind:'history',id:o.receiptId,definitionHash:o.definitionHash,
    name:'三表原核验摘要 · '+o.definitionId.slice(0,8),revision:o.revision};
  c.limited=true; // Old summary has no original fields, body or exact relation IDs.
  return {metric,tree:node('prior-summary:'+o.receiptId,'history',metric.name,'history','historical',
    '旧迁入摘要仅保留输入版本及原关系摘要，原始字段、关系 ID 和明细未携带。',o.fingerprint,{target:t,
      children:[...historyInputs(c,row),...o.relationshipHashes.map((h,i)=>node('prior-relation-digest:'+h,'relationship',
        '原关系摘要 '+(i+1),'history','historical','只保留原摘要，不关联任何相似关系。',h))]})};
}
const stateRank:Record<ProjectImpactResult['items'][number]['action'],number>={recompute:0,'review-only':1,none:2,'history-only':3};
function impacted(c:Ctx,n:Native,s:Exclude<ProjectImpactSource,DocumentSource>):ProjectImpactResult['items'][number]|null {
  let linked=paths(c,n);
  if(s.kind==='relationship'?!linked.relations.some(x=>x.id===s.id):!hasField(c,linked,s))return null;
  const m=metricOf(n),r=receiptMeta(c,m);
  let proof:Report|undefined;
  if(n.kind==='triple'&&r){
    proof=loadTripleProof(c,m,r);
    if(proof)linked=paths(c,n,proof);
  }
  const metadata=status(c,n),old=c.archived||isPrior(c,m),uses=useNodes(c,linked,s,proof?'execution':'design');
  if(!uses.length)return null;
  const why=uses.flatMap(n=>[...n.children,n]).find(x=>x.state==='changed')?.reason;
  const unavailable=uses.flatMap(n=>[...n.children,n]).find(x=>x.state==='missing'||x.state==='historical')?.reason;
  const action=old?'history-only':why||unavailable?'recompute':!proof&&n.kind==='triple'&&s.kind==='field'&&
    (metadata.source==='drift'||metadata.source==='conflict')?'review-only':'none';
  const reason=old?'这里只保存原依赖和回执，不要求重跑归档定义。':why??unavailable??
    (action==='review-only'?'设计确实引用该字段，但没有足够的原回执来归因；请人工核对。':
      '此项确实使用所选来源；未发现由该来源触发的变化。');
  if(r)uses.push(receiptNode(m,r,old,!!proof));
  return {metric:m,state:metadata.source,reason,action,uses};
}
const latestRows=(c:Ctx,k:MetricEvidenceKind)=>{
  const t=tables[k],sql=t.versioned?
    "SELECT "+t.id+" AS id,max(revision) AS revision FROM "+t.defs+
      " WHERE project_id=? GROUP BY "+t.id+" ORDER BY max(created_at) DESC,"+t.id+" LIMIT ?":
    "SELECT id,NULL AS revision FROM "+t.defs+" WHERE project_id=? "+
      "ORDER BY rowid DESC,id LIMIT ?";
  const rows=c.d.db.prepare(sql).all(c.p,CAP.definitions+1);
  if(rows.length>CAP.definitions)c.limited=true;
  return rows.slice(0,CAP.definitions);
};
function reverseActive(c:Ctx,src:Exclude<ProjectImpactSource,DocumentSource>){
  const items:ProjectImpactResult['items']=[];
  const inspect=(k:MetricEvidenceKind,rows:ReturnType<typeof latestRows>)=>{
    for(const row of rows){
      if(!within(c))return;
      c.examined++;
      try{
        const n=rawNative(c,k,identifier(row.id),row.revision===null?undefined:Number(row.revision)),item=impacted(c,n,src);
        if(item) items.push(item);
      }catch{c.limited=true;}
    }
  };
  for(const k of KINDS){
    if(!within(c))return items;
    inspect(k,latestRows(c,k));
  }
  // Latest native versions are always examined first. Prior native revisions
  // remain searchable as history without claiming they are affected today.
  for(const k of ['group','triple'] as const){
    if(!within(c))return items;
    const {defs,id}=tables[k];
    const older=c.d.db.prepare("SELECT d."+id+" AS id,d.revision FROM "+defs+" d "+
      "WHERE d.project_id=? AND EXISTS(SELECT 1 FROM "+defs+" n "+
      "WHERE n.project_id=d.project_id AND n."+id+"=d."+id+" AND n.revision>d.revision) "+
      "ORDER BY d.created_at DESC,d."+id+",d.revision DESC LIMIT ?").all(c.p,CAP.prior+1);
    if(older.length>CAP.prior)c.limited=true;
    inspect(k,older.slice(0,CAP.prior));
  }
  if(src.kind!=='field'||!within(c))return items;
  // Migrated single/double/ratio history only links exact restored pins. There
  // is no local fork of the original T4 revisions, and no scope inferred from
  // the older triple summary (which never retained precise field keys).
  try{
    const candidates=readArtifactIndex({db:c.d.db,storage:c.d.storage,p:c.p,dir:c.dir});
    if(candidates.length>CAP.history)c.limited=true;
    for(const a of candidates.slice(0,CAP.history)){
      if(!within(c))break;
      c.examined++;
      if(src.revision===undefined&&a.mapped.some(x=>pinnedField(x,src.fieldKey,src)&&x.fields.includes(src.fieldKey))){
        const m=artifactRef(c,a);
        items.push({metric:m,state:'unchecked',action:'history-only',reason:'比对的是该字段的映射，未继承来源签认。',
          uses:[node('history:'+a.id,'history',a.name,'history','historical',
            '原始回执不随当前字段变化；需要新的签认才可另建计算。',a.origin.definitionHash,{target:historyTarget(m)})]});
      }
    }
    if(readMetricHistory(c.d.db,c.d.storage,c.p,c.dir).some(h=>h.mapped.inputs.some(a=>a.assetId===src.assetId&&a.versionId===src.versionId)))
      c.limited=true;
  }catch{c.limited=true;}
  return items;
}
function reverseDocument(c:Ctx,s:DocumentSource){
  // Exact original pointer; even an identical SHA or filename is not a match
  // across project, document IDs, or revisions.
  const raw=c.d.db.prepare("SELECT kind,definition_id AS id,definition_hash AS hash,definition_revision AS revision,"+
    "from_line AS first,to_line AS last,reason FROM metric_document_links "+
    "WHERE project_id=? AND document_id=? AND document_revision=? AND document_sha256=? "+
    "ORDER BY created_at DESC,id LIMIT ?").all(c.p,s.id,s.revision,s.sha256,CAP.definitions+1);
  const source=documentNode(c,s,undefined,raw.length>0),items=new Map<string,ProjectImpactResult['items'][number]>();
  if(raw.length>CAP.definitions)c.limited=true;
  for(const x of raw.slice(0,CAP.definitions)){
    if(!within(c))break;
    c.examined++;
    try{
      const k=x.kind as MetricEvidenceKind,n=rawNative(c,k,identifier(x.id),x.revision===null?undefined:Number(x.revision)),m=metricOf(n);
      if(m.definitionHash!==x.hash){c.limited=true;continue;}
      const key=m.kind+':'+m.id+':'+String(m.revision),range={id:s.id,revision:s.revision,sha256:s.sha256,
        fromLine:Number(x.first),toLine:Number(x.last)};
      const use=documentNode(c,s,range,true,clip(x.reason,165));
      if(source.state==='missing')use.state='missing';
      const old=items.get(key);
      if(old)old.uses.push(use);
      else items.set(key,{metric:m,state:status(c,n).source,action:'review-only',
        reason:'资料只供业务复核；文档版本、标题或可用性不更改公式及复算资格。',uses:[use]});
    }catch{c.limited=true;}
  }
  return {source,items:[...items.values()]};
}
export function projectImpact(d:EtlDeps,lib:DocumentLibrary,id:string,raw:unknown):ProjectImpactResult {
  const s=parseSource(object(raw,['source']).source);
  return scope(d,lib,id,c=>{
    const {source,items}=s.kind==='document'?reverseDocument(c,s):
      {source:s.kind==='relationship'?relationNode(c,s.id,undefined,true):
          {...fieldNode(c,{assetId:s.assetId,versionId:s.versionId,contentHash:''},{key:s.fieldKey,revision:s.revision},'source'),source:s},
        items:reverseActive(c,s)};
    items.sort((a,b)=>stateRank[a.action]-stateRank[b.action]||a.metric.kind.localeCompare(b.metric.kind)||
      a.metric.name.localeCompare(b.metric.name,'zh-CN')||a.metric.id.localeCompare(b.metric.id)||
      (b.metric.revision??0)-(a.metric.revision??0));
    const coverage={examined:c.examined,matched:items.length,limited:c.limited||items.length>CAP.hits};
    const base={projectId:c.p,source,items:items.slice(0,CAP.hits),coverage,usedForExecution:false as const};
    return {...base,fingerprint:digest(base)};
  });
}
export function projectUpstream(d:EtlDeps,lib:DocumentLibrary,id:string,raw:unknown):ProjectUpstreamResult {
  const t=parseTarget(object(raw,['target']).target);
  return scope(d,lib,id,c=>{
    let metric:ProjectImpactMetric,tree:ProjectImpactNode;
    if(t.origin==='history'){
      ({metric,tree}=historyTree(c,t));
    }else{
      const saved=t.origin==='receipt'?exactReceipt(c,t):null;
      const n=saved?.n??(t.origin==='definition'?rawNative(c,t.kind,t.definitionId,t.revision??undefined):absent());
      metric=metricOf(n);
      if(t.origin==='definition'&&metric.definitionHash!==t.definitionHash)stale('所选定义的完整指纹不同，不切换其他版本。');
      const meta=status(c,n),old=c.archived||isPrior(c,metric);
      const uses=paths(c,n,saved?.report),defTarget=definitionTarget(metric);
      const inputs=uses.inputs.map(x=>assetNode(c,x,saved?'execution':'design',etlUpstream(c,x,old)));
      const relations=uses.relations.map(x=>relationNode(c,x.id,x.expectedHash));
      const docs=linkNodes(c,metric);
      const reason=meta.reason??'原定义依据可核对。 '+readOnly;
      const definitionNode=node('definition:'+metric.id+':'+String(metric.revision),'definition',metric.name,old?'history':'design',
        old?'historical':stateOf(meta.source),reason,metric.definitionHash,{target:defTarget});
      if(saved){
        tree=receiptNode(metric,saved.r,old||meta.source!=='valid',true,[definitionNode,...inputs,...relations,...docs]);
      }else{
        const prior=receiptMeta(c,metric);
        definitionNode.children.push(...inputs,...relations,...docs,...(prior?[receiptNode(metric,prior,old,false)]:[]));
        tree=definitionNode;
      }
    }
    let n=0;
    const count=(x:ProjectImpactNode)=>{n++;x.children.forEach(count);};count(tree);
    const base={projectId:c.p,metric,tree,coverage:{examined:n,matched:n-1,limited:c.limited},usedForExecution:false as const};
    return {...base,fingerprint:digest(base)};
  });
}
function protect(req:FastifyRequest,reply:FastifyReply) {
  reply.header('Cache-Control','no-store').header('Cross-Origin-Resource-Policy','same-origin');
  const site=req.headers['sec-fetch-site'];
  if(site==='cross-site'||site==='same-site')throw new AppError(403,'FORBIDDEN','影响分析仅供同源工作台使用。');
}
export function registerProjectImpactRoutes(app:FastifyInstance,d:EtlDeps,lib:DocumentLibrary){
  const base='/api/v1/projects/:projectId/knowledge/impact',opts={schema:{params:projectScopedParamSchema},bodyLimit:12*1024};
  app.post<{Params:{projectId:string}}>(base+'/used-by',opts,async(req,reply)=>{
    protect(req,reply);object(req.query,[]);
    return success(projectImpact(d,lib,req.params.projectId,req.body),req.id);
  });
  app.post<{Params:{projectId:string}}>(base+'/upstream',opts,async(req,reply)=>{
    protect(req,reply);object(req.query,[]);
    return success(projectUpstream(d,lib,req.params.projectId,req.body),req.id);
  });
}
