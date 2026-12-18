import {createHash} from 'node:crypto';
import {lstatSync} from 'node:fs';
import path from 'node:path';
import type {EvidenceCoordinate,EvidenceInput,MetricEvidenceKind,MetricDocumentTarget,MetricEvidenceResult,MetricEvidenceRows,
  MetricEvidenceTarget,GroupMetricDefinition,GroupMetricReport,PairDefinition,PairCertificate,PairRatioDefinition,PairRatioReport} from '@datapilot/contracts';
import {withReadTransaction} from '../../db/transaction.js';
import {AppError} from '../../errors.js';
import {identifier,invalid,object,stale} from '../etl/engine.js';
import type {EtlDeps} from '../etl/service.js';
import {findDefinition,openGroupReceipt} from '../group-metrics/store.js';
import {catalogForSearch} from '../metric-catalog/service.js';
import {definition,snapshot,type Definition,type Report} from '../metric-registry/store.js';
import {verifyProjectMetrics} from '../metrics/bindings.js';
import {verifyGroupMetric} from '../metrics/group.js';
import {pairCertificate,parsePairQuery} from '../metrics/pair.js';
import {findPairDefinition,readReceipt} from '../metrics/pair-archive.js';
import {checkPairRatio,parsePairRatioQuery,ratioFields} from '../pair-ratio/bindings.js';
import {findRatioDefinition,readRatioReceipt} from '../pair-ratio/store.js';
import type {DocumentLibrary} from './documents-store.js';
import {listMetricDocumentLinks} from './metric-document-links.js';

const kinds=['group','pair','ratio','triple'] as const;
const maxCoordinates=64,maxSelection=12,maxRows=5000,bytesPerVersion=4*1024*1024;
const titles={group:'单表分组指标',pair:'双表主从核对',ratio:'双表回款率',triple:'三表回款指标'};
type Summary=MetricEvidenceResult['summary'];
export type PinnedEvidenceInput=EvidenceInput&{schemaHash:string;coordinateHash?:string};
type Pin=PinnedEvidenceInput;
type Place=Pick<EvidenceCoordinate,'part'|'row'|'label'>;
type Def=GroupMetricDefinition|PairDefinition|PairRatioDefinition|Definition;
type Built={summary:Summary;rule:string;pins:Pin[];loc:Array<{pin:Pin;points:Place[]}>;limited:boolean};
const noRows='原证据只给出已保留的坐标；没有坐标时不补造参与行。';

function digest(raw:unknown){
  if(typeof raw!=='string'||!/^[0-9a-f]{64}$/.test(raw))invalid('依据引用必须携带完整 SHA-256。');
  return raw;
}
function whole(v:unknown,limit:number){
  if(typeof v!=='number'||!Number.isSafeInteger(v)||v<1||v>limit)invalid('引用版本或来源行号无效。');
  return v;
}
function targetOf(raw:unknown):MetricEvidenceTarget {
  const o=object(raw,['kind','origin','query','receiptId','definitionId','fingerprint','definitionHash','revision']);
  if(!kinds.some(x=>o.kind===x))invalid('未知指标依据类型。');
  const kind=o.kind as MetricEvidenceKind;
  if(o.origin==='trial'){
    object(raw,['kind','origin','query','fingerprint']);
    if(o.query===null||typeof o.query!=='object')invalid('试算依据缺少原查询。');
    return {kind,origin:'trial',query:o.query,fingerprint:digest(o.fingerprint)};
  }
  if(o.origin==='receipt'){
    object(raw,['kind','origin','definitionId','receiptId','fingerprint']);
    return {kind,origin:'receipt',definitionId:identifier(o.definitionId),receiptId:identifier(o.receiptId),fingerprint:digest(o.fingerprint)};
  }
  if(o.origin==='definition'){
    object(raw,['kind','origin','definitionId','definitionHash','revision']);
    const revision=kind==='group'||kind==='triple'?whole(o.revision,1000000):o.revision===null?null:invalid('不可变双表口径不使用虚构版本。');
    return {kind,origin:'definition',definitionId:identifier(o.definitionId),definitionHash:digest(o.definitionHash),revision};
  }
  return invalid('依据入口必须是可核对的试算、定义或原回执。');
}
function pin(role:string,ref:{assetId:string;versionId:string;contentHash:string;schemaHash:string;scannedRows:number;coordinateHash?:string},
  fields:string[]):Pin{
  return {role,assetId:ref.assetId,versionId:ref.versionId,contentHash:ref.contentHash,schemaHash:ref.schemaHash,
    coordinateHash:ref.coordinateHash,fields,rows:ref.scannedRows};
}
function points(p:Pin,arr:Place[]){return {pin:p,points:arr};}
const groupRule=(r:GroupMetricReport|GroupMetricDefinition)=>r.query.ratio?
  '按原文本分组。只计分子与分母都存在的记录，先分别精确合计，再相除；零分母不出比率。':
  r.query.amount?'按原文本分组，对有效金额按分相加，空金额保留缺失。':'按原文本分组计行，不按金额或文本去重。';
function groupBasis(r:GroupMetricReport|GroupMetricDefinition,report?:GroupMetricReport):Built{
  const {source,query}=r,fields=source.bindings.map(x=>x.key);
  const pins=[pin('分组表',{assetId:query.assetId,versionId:query.versionId,contentHash:source.contentHash,
    schemaHash:source.schemaHash,scannedRows:source.inputRows},fields)];
  return {rule:groupRule(r),pins,loc:[],limited:!!report,summary:{
    conclusion:report?(report.verified?'按封存版本分组后，两路复算一致。':'这次分组的两路结果不一致。'):'冻结的分组定义，不是一次执行结果。',
    period:'封存全表；不限制日期。',unit:query.ratio?'元 / %':query.amount?'行 / 元':'记录行',
    coverage:'封存 '+source.inputRows+' 行 · '+source.parts+' 个分片'+(report?' · '+report.rows.length+' 组':''),
    independent:report?'SQLite 分组与独立台账逐组比较。原分组回执只存汇总和输入锁定，不存逐行位置。':
      '需要手动复算后才能得到独立校验结果。',
    next:'若字段释义、单位或封存版本变化，到原编辑器重选并试算。'
  }};
}
function pairBasis(r:PairCertificate|PairDefinition,report?:PairCertificate):Built{
  const {source:{left,right},query}=r;
  const a=pin('主表',left,[query.master.key]),b=pin('明细表',right,[query.detail.key,query.amount.key]);
  return {rule:'已签认的单键 1:N；按主键保留主表记录，再汇总对应明细，不按金额去重。',
    pins:[a,b],loc:report?[
      points(a,report.trace.map((t,i)=>({...t.master,label:report.rows[i]!.key}))),
      points(b,report.trace.flatMap((t,i)=>t.details.map((v,j)=>({...v,label:report.rows[i]!.key+' · 明细 '+(j+1)}))))
    ]:[],limited:false,summary:{
      conclusion:report?'主从汇总与独立台账一致。':'冻结的双表口径，不是一次执行结果。',
      period:'封存全表；关系不含日期窗口。',unit:'元',
      coverage:'主表 '+left.scannedRows+' 行 / 明细 '+right.scannedRows+' 行'+(report?' · 无明细 '+report.totals.unmatched+' 项':''),
      independent:report?'SQLite 保留每个主键与 TypeScript 明细账逐项对照；没有重新执行或发布旧回执。':
        '到原编辑器确认复算后显示独立记录。',
      next:'原有未匹配或缺失依然是缺失；换版和字段重签后重新试算，不能沿用旧口径。'
    }};
}
function ratioBasis(r:PairRatioReport|PairRatioDefinition,report?:PairRatioReport):Built{
  const {source:{left,right},query}=r,fields=ratioFields(query);
  const a=pin('合同',left,fields.left.map(x=>x.key)),b=pin('到账流水',right,fields.right.map(x=>x.key));
  const coverage=report?
    '期间 '+report.total.contracts+' 份合同 / '+report.total.receipts+' 笔到账 / '+report.total.refunds+' 笔退款':
    '封存 '+left.scannedRows+' 份合同 / '+right.scannedRows+' 笔到账；实际参与以回执为准。';
  return {rule:'先按合同预汇总期间流水，再计一次合同额；上海自然日含首尾，两侧均须入期。',
    pins:[a,b],loc:report?[
      points(a,report.trace.map(t=>({...t.contract,label:t.key}))),
      points(b,report.trace.flatMap(t=>t.receipts.map(x=>({...x.coordinate,label:x.id}))))
    ]:[],limited:false,summary:{
      conclusion:report?.total.percent!=null?(report.total.percent+'% · 整数分合计后相除。'):
        !report?'冻结的合同粒度定义，不是一次执行结果。':!report.total.contracts?'期内无合同，不给出比率。':
        !report.coverageComplete?'已知金额仅为小计，覆盖不足不出比率。':'分母为零，不给出比率。',
      period:query.from+' 至 '+query.asOf+' · 上海自然日 · '+(query.noReceipts==='missing'?'无流水不计零':'已确认无流水即未到账'),
      unit:'元 / %',coverage,independent:report?'先预汇总的 SQLite 与不依赖主路径的 TypeScript 逐合同台账一致。':
        '本地定义未提供独立回执；需要明确复算。',
      next:'回执用于核对同期已生效合同，不自动判定撤销或跨期存量。'
    }};
}
function tripleBasis(r:Report|Definition,report?:Report):Built{
  const roles=['subjects','contracts','receipts'] as const,names=['主体','合同','回款'];
  const pins=report?roles.map((k,i)=>pin(names[i]!,report.source[k],report.source[k].fields)):[];
  const loc=report?roles.map((k,i)=>points(pins[i]!,report.trace.flatMap(t=>t.records.filter(v=>v.table===k)
    .map(({part,row,id})=>({part,row,label:id}))))):[];
  const status=report?.status;
  return {rule:r.query.mode==='detail-join'?'明细关联仅作重计问题教学，不能作为已审核结果。':
    '按合同预汇总回款后回到主体，包括没有合同的主体。',
    pins,loc,limited:!!report&&(report.traceTruncated||!report.trace.length),
    summary:{
      conclusion:status==='matched'?'按合同粒度核对一致。':status==='blocked'?'有输入问题，已阻断核算。':
        status==='mismatch'?'主路径与独立复算有差异。':status==='teaching-only'?'教学错例，仅供核对差异。':'冻结定义，没有执行结果。',
      period:r.query.from+' 至 '+r.query.asOf+' · 上海自然日',unit:'元 / %',
      coverage:report?report.rows.length+' 个主体结果 · '+report.differenceCount+' 处差异 · '+report.issueCount+' 项阻断':
        '定义已固定规则；回执保留参与范围与封存输入。',
      independent:report?'原有 SQLite 与整数分独立台账比较；三表只保存部分差异追溯。':
        '没有可声明的一致结果；查看原回执或手动重新试算。',
      next:'查阅差异、来源版本和签认依据；旧发布仅表示当时留档，不代表当前通过。'
    }};
}

function native(d:EtlDeps,p:string,t:MetricEvidenceTarget):{built:Built;def?:Def;fingerprint?:string}{
  if(t.origin==='trial'){
    switch(t.kind){
      case 'group':{const r=verifyGroupMetric(d,p,t.query);return {built:groupBasis(r,r),fingerprint:r.fingerprint};}
      case 'pair':{const x=pairCertificate(d,p,parsePairQuery(t.query));return {built:pairBasis(x.proof,x.proof),fingerprint:x.fingerprint};}
      case 'ratio':{const r=checkPairRatio(d,p,parsePairRatioQuery(t.query)).report;return {built:ratioBasis(r,r),fingerprint:r.fingerprint};}
      case 'triple':{const r=verifyProjectMetrics(d,p,t.query);return {built:tripleBasis(r,r),fingerprint:r.fingerprint};}
    }
  }
  if(t.origin==='receipt'){
    const {definitionId:id,receiptId:rid}=t;
    switch(t.kind){
      case 'group':{const {definition:def,report,fingerprint}=openGroupReceipt(d.db,p,id,rid);return {def,built:groupBasis(report,report),fingerprint};}
      case 'pair':{const def=findPairDefinition(d,p,id),{report}=readReceipt(d,def,rid);return {def,built:pairBasis(report,report),fingerprint:report.fingerprint};}
      case 'ratio':{const def=findRatioDefinition(d,p,id),{report}=readRatioReceipt(d,def,rid);return {def,built:ratioBasis(report,report),fingerprint:report.fingerprint};}
      case 'triple':{const {definition:def,report,fingerprint}=snapshot(d.db,p,id,rid);return {def,built:tripleBasis(report,report),fingerprint};}
    }
  }
  if(t.origin==='definition'){
    const {definitionId:id,revision:rev}=t;
    switch(t.kind){
      case 'group':{const def=findDefinition(d.db,p,id,rev!);return {def,built:groupBasis(def)};}
      case 'pair':{const def=findPairDefinition(d,p,id);return {def,built:pairBasis(def)};}
      case 'ratio':{const def=findRatioDefinition(d,p,id);return {def,built:ratioBasis(def)};}
      case 'triple':{const def=definition(d.db,p,id,rev!);return {def,built:tripleBasis(def)};}
    }
  }
  return invalid('无法核查该依据。');
}

function checkTarget(d:EtlDeps,library:DocumentLibrary,p:string,target:MetricEvidenceTarget,includeLinks=true){
  const project=d.projects.findById(identifier(p));
  if(!project)throw new AppError(404,'PROJECT_NOT_FOUND','本项目不存在');
  const {built,def,fingerprint}=native(d,p,target);
  if(target.origin==='definition'?(target.definitionHash!==def?.definitionHash):(target.fingerprint!==fingerprint))
    stale('指定的指标指纹和原证据不同。没有用其他版本替换。');
  if(def&&def.projectId!==p)stale('指标依据不属于当前项目。');
  const metric:MetricDocumentTarget|null=def?{kind:target.kind,definitionId:def.id,definitionHash:def.definitionHash,
    revision:'revision' in def?def.revision:null}:null;
  let state:MetricEvidenceResult['state']='current',
    reason='当前试算的来源及指纹已只读核对，未写入回执。';
  if(metric){
    try {
      const item=catalogForSearch(d,p,{kind:metric.kind,id:metric.definitionId})[0];
      if(!item||(item?.definitionHash!==metric.definitionHash)||item.source==='drift'||item.source==='conflict'){
        state='stale';
        reason=item?.reason??'当前定义或签认已经变化；打开的是原始版本。';
      }else if(item.source==='unavailable'){
        state='unavailable';reason=item.reason??'原证据可查，但当前来源无法核对。';
      }else if(project.status==='archived'||target.origin==='receipt'||item.source==='unchecked'){
        state='historical';reason=item.source==='unchecked'?'原证据存在，当前来源未完全复核。':'这是原回执或归档版本，不是一次新执行。';
      }else reason='定义来自当前项目元数据；未执行指标或作出业务确认。';
    }catch{
      state='unavailable';reason='已核对原回执摘要，但无法检查现在的来源；未替换其他版本。';
    }
  }
  // Round-robin source roles so a large first table cannot crowd every receipt row out.
  const sequence:EvidenceCoordinate[]=[];
  const max=Math.max(0,...built.loc.map(x=>x.points.length));
  const seen=new Set<string>();
  for(let i=0;i<max&&sequence.length<maxCoordinates;i++)for(const {pin,points} of built.loc){
    const pt=points[i];if(!pt||sequence.length>=maxCoordinates)continue;
    const k=pin.versionId+':'+pt.part+':'+pt.row;
    if(seen.has(k))continue;
    seen.add(k);
    sequence.push({role:pin.role,assetId:pin.assetId,versionId:pin.versionId,part:pt.part,row:pt.row,label:pt.label});
  }
  const docLinks=metric&&includeLinks?listMetricDocumentLinks(d,library,p,metric):[];
  const result:MetricEvidenceResult={projectId:p,target,title:def?.name??titles[target.kind],state,stateReason:reason,
    rule:built.rule,summary:{...built.summary,next:built.summary.next+(sequence.length?'':' '+noRows)},metric,inputs:built.pins.map(({schemaHash:_s,coordinateHash:_c,...safe})=>safe),
    coordinates:sequence,coordinatesLimited:built.limited||maxCoordinates<=sequence.length,
    inspectedRows:false,usedForExecution:false,links:docLinks};
  return {result,pins:built.pins,dir:project.directoryName};
}

export function resolveMetricEvidence(d:EtlDeps,library:DocumentLibrary,p:string,raw:unknown) {
  const target=targetOf(object(raw,['target']).target);
  const read=()=>checkTarget(d,library,p,target).result;
  return d.db.isTransaction?read():withReadTransaction(d.db,read);
}
function requests(value:unknown) {
  if(!Array.isArray(value)||!value.length||value.length>maxSelection)invalid('请明确选择 1 至 12 条原回执行。');
  return value.map(raw=>{
    const c=object(raw,['role','assetId','versionId','part','row','label']);
    if(typeof c.role!=='string'||typeof c.label!=='string'||c.role.length>32||c.label.length>256||/[\x00-\x1f\x7f]/.test(c.role+c.label))invalid('保留的来源位置无效。');
    return {role:c.role,assetId:identifier(c.assetId),versionId:identifier(c.versionId),
      part:whole(c.part,500),row:whole(c.row,Number.MAX_SAFE_INTEGER),label:c.label};
  });
}
const known=(c:EvidenceCoordinate)=>[c.role,c.assetId,c.versionId,c.part,c.row,c.label].join('\0');
const labelKey=(c:EvidenceCoordinate)=>c.part+':'+c.row;
function content(d:EtlDeps,p:string,dir:string,pin:Pin,chosen:EvidenceCoordinate[],deadline:number){
  const metadata=d.db.prepare("SELECT v.status,v.content_hash AS contentHash,v.schema_hash AS schemaHash,"+
    "json_extract(v.coverage,'$.scannedRows') AS rows,s.status AS sourceStatus FROM asset_versions v "+
    "JOIN assets a ON a.project_id=v.project_id AND a.id=v.asset_id "+
    "LEFT JOIN data_sources s ON a.project_id=s.project_id AND a.source_id=s.id "+
    "WHERE v.project_id=? AND v.asset_id=? AND v.id=?").get(p,pin.assetId,pin.versionId);
  if(!metadata||metadata.sourceStatus!=='enabled'||!['sealed','archived'].includes(String(metadata.status))||
     metadata.contentHash!==pin.contentHash||metadata.schemaHash!==pin.schemaHash||metadata.rows!==pin.rows)
    return {failure:'该封存版本或数据源已停用、不可访问或摘要不同；不使用最新版本替代。'};
  if(pin.rows>maxRows)return {failure:'封存版本超过本次原行读取的范围。'};
  const folder=lstatSync(d.storage.derivedAbsolute(dir,pin.versionId),{throwIfNoEntry:false}),
    store=lstatSync(d.storage.rowStorePaths(dir,pin.versionId).rows,{throwIfNoEntry:false}),
    project=lstatSync(d.storage.projectRoot(dir),{throwIfNoEntry:false}),
    derived=lstatSync(path.join(d.storage.projectRoot(dir),'derived'),{throwIfNoEntry:false});
  if(!project?.isDirectory()||project.isSymbolicLink()||!derived?.isDirectory()||derived.isSymbolicLink()||
     !folder?.isDirectory()||folder.isSymbolicLink()||!store?.isFile()||store.isSymbolicLink()||store.nlink!==1||
     store.size>bytesPerVersion+512*1024)return {failure:'封存行文件缺失、不可安全读取或超过范围。'};
  const selectors=new Set(chosen.map(labelKey)),results=new Map<string,MetricEvidenceRows['items'][number]['values']>();
  const sha=createHash('sha256'),loc=createHash('sha256');
  let hitBytes=0,rows=0;
  try {
    const actual=d.assets.iterateVersionRows(p,pin.versionId,r=>{
      const encoded=JSON.stringify({r:r.r,e:r.e??null})+'\n';
      hitBytes+=Buffer.byteLength(encoded);
      if(performance.now()>deadline||++rows>maxRows||hitBytes>bytesPerVersion||r.n!==rows||
        !Number.isSafeInteger(r.p)||r.p<0||!Number.isSafeInteger(r.s)||r.s<1)throw Error('sealed-row-store-invalid');
      sha.update(encoded);loc.update(JSON.stringify([r.n,r.p,r.s])+'\n');
      const key=(r.p+1)+':'+r.s;
      if(!selectors.has(key))return;
      if(results.has(key))throw Error('coordinate-not-unique');
      results.set(key,pin.fields.map(field=>{
        const value=r.r[field];
        if(!Object.hasOwn(r.r,field)||typeof value!=='string')throw Error('field-absent');
        const points=Array.from(value);
        return {field,raw:points.slice(0,512).join(''),truncated:points.length>512};
      }));
    });
    if(actual.rowCount!==pin.rows||sha.digest('hex')!==pin.contentHash||
      (pin.coordinateHash&&loc.digest('hex')!==pin.coordinateHash))throw Error('version-proof-mismatch');
  }catch{return {failure:'原始封存行无法通过只读完整性检查，未返回替代行。'};}
  return {results};
}

export function readPinnedEvidenceRows(
  d:EtlDeps,p:string,rawSelection:unknown,pins:readonly PinnedEvidenceInput[],offered:readonly EvidenceCoordinate[]
):MetricEvidenceRows {
  const select=requests(rawSelection);
  const read=()=>{
    const project=d.projects.findById(identifier(p));
    if(!project)throw new AppError(404,'PROJECT_NOT_FOUND','本项目不存在');
    if(project.directoryName!=='project-'+p||project.id!==p)
      stale('证据不属于当前项目的封存目录。');
    return pinnedRows(d,p,project.directoryName,select,pins,offered);
  };
  return d.db.isTransaction?read():withReadTransaction(d.db,read);
}

// Server-only input: callers have already authenticated the immutable receipt.
// An input pin, offered list or folder can never come from a client request.
function pinnedRows(d:EtlDeps,p:string,dir:string,select:EvidenceCoordinate[],
  pins:readonly PinnedEvidenceInput[],offered:readonly EvidenceCoordinate[]):MetricEvidenceRows {
  if(pins.length>4||offered.length>maxCoordinates)invalid('封存证据范围超出本次原行查证限制。');
  const allowed=new Set(offered.map(known)),seen=new Set<string>();
  for(const c of select){
    if(!allowed.has(known(c))||seen.has(known(c)))invalid('有坐标并非指定证据明确列出的参与行。');
    seen.add(known(c));
  }
  const end=performance.now()+3500;
  const results=new Map<string,ReturnType<typeof content>>();
  const inputKey=(c:{role:string;versionId:string;assetId:string})=>[c.role,c.versionId,c.assetId].join('\0');
  for(const pin of pins){
    const key=inputKey(pin),selected=select.filter(c=>inputKey(c)===key);
    if(!selected.length)continue;
    if(results.has(key))stale('证据包含重复的封存范围，不返回替代记录。');
    results.set(key,content(d,p,dir,pin,selected,end));
  }
  return {projectId:p,usedForExecution:false,items:select.map(coordinate=>{
    const group=results.get(inputKey(coordinate)),values=group?.results?.get(labelKey(coordinate));
    return values?{coordinate,status:'present',reason:null,values}:
      {coordinate,status:'unavailable',reason:group?.failure??'指定行在原封存版本中没有找到。',values:[]};
  })};
}
export function readMetricEvidenceRows(d:EtlDeps,library:DocumentLibrary,p:string,raw:unknown):MetricEvidenceRows {
  const r=object(raw,['target','selection']),t=targetOf(r.target),select=requests(r.selection);
  const read=()=>{
    const {result,pins,dir}=checkTarget(d,library,p,t,false);
    return pinnedRows(d,p,dir,select,pins,result.coordinates);
  };
  return d.db.isTransaction?read():withReadTransaction(d.db,read);
}
