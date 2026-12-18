/** Original objects are immutable; only the separately stored per-project index gets remapped. */
import {createHash,randomUUID} from 'node:crypto';
import {lstatSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import type {DatabaseSync} from 'node:sqlite';
import {isIsoUtcDateTime,type GroupMetricDefinition,type MetricArtifactDetail,type MetricArtifactPin,
  type MetricArtifactPreflight,type MetricArtifactRef,type MetricArtifactSummary,type MetricArtifactKind,type PairDefinition,type PairRatioDefinition,
  type GroupMetricQuery,type PairQuery,type PairRatioReport,type PairLocation} from '@datapilot/contracts';
import {AppError} from '../../errors.js';
import {LOCAL_ACTOR_ID} from '../../constants.js';
import {findDefinition,openGroupReceipt} from '../group-metrics/store.js';
import {pairSummariesFromStore,readReceipt} from '../metrics/pair-archive.js';
import {ratioSummaries,readRatioReceipt} from '../pair-ratio/store.js';
import {METRIC_LIMITS} from '../metrics/model.js';
import type {AssetService} from '../assets/service.js';
import {getKnowledgeSnapshot} from '../knowledge/service.js';
import {getConfirmedRelationship} from '../relationships/service.js';
import {identifier,invalid,stale} from '../etl/engine.js';
import type {EtlDeps} from '../etl/service.js';
import type {BackupAssets} from './backup-manifest.js';
import type {ProjectStorage} from './storage.js';
import {
  ARTIFACT_INDEX,ARTIFACT_INDEX_BYTES,ARTIFACT_KIND_BYTES,ARTIFACT_OBJECTS,ARTIFACT_OMISSIONS,
  ARTIFACT_OMISSION_BYTES,PROJECT_ZIP_BYTES,RESTORE_TOTAL_BYTES,artifactBad,artifactCounts,
  artifactId,artifactLarge,artifactObjectPath,checkManifestPins,decodeArtifactIndex,decodeOmissions,
  definitionPins,expectedArtifactRefs,metricArtifactKey,omissionOf,refOf,same,sha,verifyArtifactDefinition,
  verifyArtifactReceipt,verifyBytes,type ArtifactDescriptor,type ArtifactOmissions
} from './metric-artifact-format.js';

export const METRIC_ARTIFACT_KIND='backup.metric-artifacts.v1';
const OBJECT_KIND='backup.metric-artifact-object.v1',INDEX_FILE='backup-metric-artifacts-v1.json',DIR='backup-metric-artifacts-v1';
type Storage=Pick<ProjectStorage,'projectRoot'>;
type Source={db:DatabaseSync;storage:Storage;p:string;dir:string};
export type ArtifactCollection={items:MetricArtifactSummary[];objects:Map<string,Buffer>};
const encode=(v:unknown)=>Buffer.from(JSON.stringify(v));
const attach=(x:MetricArtifactSummary[])=>x.sort((a,b)=>b.origin.createdAt.localeCompare(a.origin.createdAt)||a.id.localeCompare(b.id));
const bytesOf=(db:DatabaseSync,table:'group_metric_receipts'|'pair_metric_receipts'|'pair_ratio_receipts',p:string,id:string)=>{
  const r=db.prepare('SELECT report_json AS body, report_bytes AS size FROM '+table+' WHERE project_id=? AND id=?').get(p,id);
  if(typeof r?.body!=='string'||Buffer.byteLength(r.body)!==r.size)return artifactBad('回执原文缺失或长度不同');
  return Buffer.from(r.body);
};
function lookupAudit(db:DatabaseSync,p:string,action:string,subject:string,id?:string,revision?:number,rid?:string){
  const r=db.prepare("SELECT id,occurred_at AS at FROM audit_events WHERE project_id=? AND action=? AND subject=? "+
    "AND outcome='success' AND (? IS NULL OR id=?) AND (? IS NULL OR json_extract(safe_metadata,'$.revision')=?) "+
    "AND (? IS NULL OR json_extract(safe_metadata,'$.receiptId')=?) ORDER BY seq LIMIT 1")
    .get(p,action,subject,id??null,id??null,revision??null,revision??null,rid??null,rid??null);
  if(typeof r?.id!=='string'||typeof r.at!=='string'||!isIsoUtcDateTime(r.at))return artifactBad('原生审计引用不存在');
  return {id:identifier(r.id),at:r.at};
}
function checkDatabasePins(src:Source,items:MetricArtifactSummary[]){
  const fetch=src.db.prepare("SELECT v.asset_id AS assetId,v.content_hash AS contentHash,v.schema_hash AS schemaHash,"+
    "json_extract(v.coverage,'$.scannedRows') AS rows FROM asset_versions v WHERE v.project_id=? AND v.id=? AND v.status IN ('sealed','archived')");
  const field=src.db.prepare('SELECT 1 FROM asset_fields WHERE project_id=? AND asset_id=? AND stable_key=?');
  for(const item of items)for(const p of item.mapped){
    const a=fetch.get(src.p,p.versionId);
    if(!a||a.assetId!==p.assetId||a.contentHash!==p.contentHash||a.schemaHash!==p.schemaHash||a.rows!==p.rows||
      p.fields.some(f=>!field.get(src.p,p.assetId,f)))artifactBad('映射后的封存输入及字段校验失败');
  }
}
function plaintext(root:string,file:string,ref:MetricArtifactRef) {
  const st=lstatSync(file,{throwIfNoEntry:false}),parent=lstatSync(path.dirname(file),{throwIfNoEntry:false});
  const base=lstatSync(root,{throwIfNoEntry:false});
  if(!base?.isDirectory()||base.isSymbolicLink()||!parent?.isDirectory()||parent.isSymbolicLink()||
    !st?.isFile()||st.isSymbolicLink()||st.nlink!==1||st.size!==ref.sizeBytes)return artifactBad('恢复记录对象缺失或链接非法');
  return verifyBytes(readFileSync(file),ref);
}
function restoredObject(src:Source,r:MetricArtifactRef){
  const relative=DIR+'/'+r.sha256+'.json', root=src.storage.projectRoot(src.dir);
  const allowed=src.db.prepare('SELECT sha256,size_bytes FROM evidence_records WHERE project_id=? AND kind=? AND uri=? LIMIT 2')
    .all(src.p,OBJECT_KIND,relative);
  if(allowed.length!==1||allowed[0]?.sha256!==r.sha256||allowed[0].size_bytes!==r.sizeBytes)
    return artifactBad('本地恢复对象与只读索引不一致');
  return plaintext(root,path.join(root,relative),r);
}
export function readArtifactIndex(src:Source):MetricArtifactSummary[] {
  const anchor=src.db.prepare('SELECT uri,sha256,size_bytes FROM evidence_records WHERE project_id=? AND kind=? LIMIT 2')
    .all(src.p,METRIC_ARTIFACT_KIND);
  if(!anchor.length)return [];
  const b=anchor[0],root=src.storage.projectRoot(src.dir);
  if(anchor.length!==1||b?.uri!==INDEX_FILE||typeof b.size_bytes!=='number'||b.size_bytes>ARTIFACT_INDEX_BYTES||b.size_bytes<=0)
    return artifactBad('本地索引过大或存在重复索引');
  const items=decodeArtifactIndex(plaintext(root,path.join(root,INDEX_FILE),
    {sha256:artifactId(b.sha256),sizeBytes:b.size_bytes}),src.p);
  expectedArtifactRefs(items);
  checkDatabasePins(src,items);
  return items;
}

type DefinitionStub={id:string;revision:number|null;sizeBytes:number};
type ReceiptStub={id:string;definitionId:string;revision:number|null;sizeBytes:number};
function stubs(src:Source,schema:number){
  const {db,p}=src;
  const groups=schema<14?[]:db.prepare("SELECT definition_id AS id,revision, length(CAST(query_json AS BLOB))+length(CAST(scope_json AS BLOB))+"+
    "length(CAST(name AS BLOB))+length(CAST(meaning AS BLOB))+768 AS sizeBytes FROM group_metric_definitions WHERE project_id=? ORDER BY definition_id,revision")
    .all(p) as unknown as DefinitionStub[];
  const pairs=schema<15?[]:db.prepare('SELECT id,NULL AS revision,length(CAST(definition_json AS BLOB))+128 AS sizeBytes FROM pair_metric_definitions WHERE project_id=? ORDER BY id')
    .all(p) as unknown as DefinitionStub[];
  const ratios=schema<16?[]:db.prepare('SELECT id,NULL AS revision,length(CAST(definition_json AS BLOB)) AS sizeBytes FROM pair_ratio_definitions WHERE project_id=? ORDER BY id')
    .all(p) as unknown as DefinitionStub[];
  const tables={group:'group_metric_receipts',pair:'pair_metric_receipts',ratio:'pair_ratio_receipts'};
  const receipts=(kind:MetricArtifactKind)=>schema<({group:14,pair:15,ratio:16})[kind]?[]:
    db.prepare('SELECT id,definition_id AS definitionId,'+(kind==='group'?'revision':'NULL AS revision')+
      ',report_bytes AS sizeBytes FROM '+tables[kind]+' WHERE project_id=? ORDER BY id')
      .all(p) as unknown as ReceiptStub[];
  return {groups,pairs,ratios,groupReceipts:receipts('group'),pairReceipts:receipts('pair'),ratioReceipts:receipts('ratio')};
}
/** Read bounded summary columns, never load report_json for a capacity refusal. */
export function planMetricArtifacts(src:Source,schema:number,assetsBytes:number,assetEntries:number){
  const stored=schema<14?[]:readArtifactIndex(src);
  const summary=stubs(src,schema);
  const {groups,pairs,ratios,groupReceipts,pairReceipts,ratioReceipts}=summary;
  const omitted=stored.map(omissionOf);
  const batches=[['group',groups,groupReceipts],['pair',pairs,pairReceipts],['ratio',ratios,ratioReceipts]] as const;
  // A pair and a ratio can have the same immutable ID. Never combine their omitted receipt lists.
  for(const [kind,definitions,receipts] of batches){
    const byDef=new Map<string,string[]>();
    for(const r of receipts){
      const key=r.definitionId+':'+(r.revision??'fixed'),ids=byDef.get(key)??[];
      ids.push(r.id);byDef.set(key,ids);
    }
    for(const d of definitions)
      omitted.push({kind,projectId:src.p,definitionId:d.id,revision:d.revision,receiptIds:byDef.get(d.id+':'+(d.revision??'fixed'))??[]});
  }
  const sum=(a:{sizeBytes:number}[])=>a.reduce((n,x)=>n+x.sizeBytes,0);
  const existing=expectedArtifactRefs(stored);
  const objectEstimate=batches.reduce((n,[,defs,receipts])=>n+defs.length+receipts.length,existing.size);
  const estimatedArchiveBytes=batches.reduce((n,[,defs,receipts])=>n+sum(defs)+sum(receipts),sum([...existing.values()]))+
    (omitted.length?512+omitted.length*300+Math.ceil(objectEstimate*130):0);
  const estimatedTotalBytes=assetsBytes+estimatedArchiveBytes;
  const groupTooBig=batches.some(([kind,,receipts])=>
    sum(receipts)+sum(stored.filter(x=>x.kind===kind).flatMap(x=>x.receipts))>ARTIFACT_KIND_BYTES);
  const reason=groupTooBig?'单类回执超过 64 MiB':estimatedTotalBytes>RESTORE_TOTAL_BYTES?'指标证据与资产预计解压超过 80 MiB':
    objectEstimate>ARTIFACT_OBJECTS || (objectEstimate>0&&objectEstimate+assetEntries+4>1500)?'每个项目 ZIP 最多 1,500 条目，预计总数超限':null;
  const preflight:MetricArtifactPreflight={completeAllowed:reason===null,reason,estimatedArchiveBytes,estimatedTotalBytes,
    limits:{zipBytes:PROJECT_ZIP_BYTES,totalBytes:RESTORE_TOTAL_BYTES,objects:ARTIFACT_OBJECTS},omitted};
  return {preflight,stored,...summary};
}
export function collectMetricArtifacts(src:Source,assets:BackupAssets|undefined,plan:ReturnType<typeof planMetricArtifacts>){
  const {preflight,stored,groups,pairs,ratios,groupReceipts,ratioReceipts}=plan;
  if(!preflight.completeAllowed)return artifactLarge(preflight.reason!);
  const {db,p}=src,objects=new Map<string,Buffer>(),items=[...stored];
  for(const [hash,r] of expectedArtifactRefs(stored))objects.set(hash,restoredObject(src,r));
  const record=(kind:MetricArtifactKind,def:MetricArtifactDetail['definition'],audit:MetricArtifactSummary['origin']['audit'],
    rule:string,revision:number|null,receipts:MetricArtifactSummary['receipts'],b:Buffer=encode(def))=>{
    const definition=refOf(b),inputs=definitionPins(kind,def);
    const item:MetricArtifactSummary={id:sha(metricArtifactKey({kind,projectId:p,definitionId:def.id,revision})),
      name:def.name,kind,revision,origin:{projectId:p,definitionId:def.id,definitionHash:def.definitionHash,rule,
        createdAt:def.createdAt,inputs,audit},definition,mapped:inputs,receipts};
    objects.set(definition.sha256,b);
    items.push(item);
  };
  const byGroup=new Map(groupReceipts.map(r=>[r.definitionId+':'+r.revision,r] as const));
  for(const g of groups){
    const def=findDefinition(db,p,g.id,g.revision!), subject='group-metric:'+def.id;
    const audit=lookupAudit(db,p,'metric.group.save',subject,undefined,def.revision);
    const r=byGroup.get(g.id+':'+g.revision), receipts:MetricArtifactSummary['receipts']=[];
    if(r){
      const {report,...receipt}=openGroupReceipt(db,p,g.id,r.id);
      const b=bytesOf(db,'group_metric_receipts',p,r.id),ref=refOf(b);
      if(!same(JSON.parse(b.toString('utf8')),report))artifactBad('单表回执与原校验记录不一致');
      objects.set(ref.sha256,b);
      receipts.push({...ref,id:r.id,createdAt:receipt.createdAt,fingerprint:receipt.fingerprint,receiptHash:null,
        audit:lookupAudit(db,p,'metric.group.execute',subject,undefined,def.revision,r.id)});
    }
    record('group',def,audit,def.query.ratio?.rule??'group-check-v1',def.revision,receipts);
  }
  if(pairs.length)for(const {definition:def,receipts:rows} of pairSummariesFromStore({db},p).items){
    const receipts=rows.map(r=>{
      const {report}=readReceipt({db},def,r.id);
      const b=bytesOf(db,'pair_metric_receipts',p,r.id),ref=refOf(b);
      if(!same(JSON.parse(b.toString('utf8')),report))artifactBad('双表回执与原校验记录不一致');
      objects.set(ref.sha256,b);
      return {...ref,id:r.id,createdAt:r.createdAt,fingerprint:r.fingerprint,receiptHash:r.receiptHash,
        audit:lookupAudit(db,p,'metric.pair.execute','pair-metric:'+def.id,r.auditId)};
    });
    record('pair',def,lookupAudit(db,p,'metric.pair-checked','relationship:'+def.query.relationId,def.originAuditId),def.rule,null,receipts);
  }
  if(ratios.length||ratioReceipts.length){
    const source=ratioSummaries({db},p).items;
    if(source.length!==ratios.length||source.reduce((n,x)=>n+x.receipts.length,0)!==ratioReceipts.length)
      artifactBad('比率定义或回执关联不完整，拒绝生成不完整的项目包');
    const original=db.prepare('SELECT definition_json AS body FROM pair_ratio_definitions WHERE project_id=? AND id=?');
    for(const {definition:def,receipts:rows} of source){
      const subject='pair-ratio:'+def.id;
      const body=original.get(p,def.id)?.body;
      if(typeof body!=='string'||!same(JSON.parse(body),def))return artifactBad('比率定义原文与原校验记录不一致');
      const receipts=rows.map(r=>{
        const {report,summary}=readRatioReceipt({db},def,r.id);
        const b=bytesOf(db,'pair_ratio_receipts',p,r.id),ref=refOf(b);
        if(!same(JSON.parse(b.toString('utf8')),report)||!same(summary,r))artifactBad('比率回执与原校验记录不一致');
        objects.set(ref.sha256,b);
        return {...ref,id:r.id,createdAt:r.createdAt,fingerprint:r.fingerprint,receiptHash:r.receiptHash,
          audit:lookupAudit(db,p,'metric.pair-ratio.execute',subject,r.auditId),coverageComplete:r.coverageComplete};
      });
      record('ratio',def,lookupAudit(db,p,'metric.pair-ratio.save',subject,def.originAuditId),def.rule,null,receipts,Buffer.from(body));
    }
  }
  if(!items.length)return null;
  // Content-addressed union, no copying a second "current" definition. Duplicate origin with different bytes fails closed.
  const index=encode({formatVersion:1,projectId:p,items:attach(items)});
  const verified=decodeArtifactIndex(index,p);
  checkDatabasePins(src,verified);checkManifestPins(verified,assets);
  const expected=expectedArtifactRefs(verified);
  const totalBytes=[...expected.values()].reduce((sum,r)=>sum+r.sizeBytes,0);
  const descriptor:ArtifactDescriptor={formatVersion:1,path:ARTIFACT_INDEX,...refOf(index),
    objectCount:expected.size,totalBytes,counts:artifactCounts(verified)};
  return {descriptor,files:[{name:ARTIFACT_INDEX,bytes:index},...[...expected.values()].map(r=>({
    name:artifactObjectPath(r),bytes:verifyBytes(objects.get(r.sha256)!,r)}))]};
}
export function artifactOmissions(plan:ReturnType<typeof planMetricArtifacts>) {
  const omitted=plan.preflight.omitted;
  if(!omitted.length)return null;
  const bytes=encode(omitted);
  if(bytes.length>ARTIFACT_OMISSION_BYTES)return artifactLarge('省略清单过大');
  const descriptor:ArtifactOmissions={formatVersion:1,path:ARTIFACT_OMISSIONS,...refOf(bytes),count:omitted.length};
  decodeOmissions(bytes,descriptor);
  return {descriptor,bytes};
}
export function decodeMetricArtifacts(d:ArtifactDescriptor, project:string, assets:BackupAssets|undefined,
  read:(name:string,max:number)=>Buffer):ArtifactCollection {
  const items=decodeArtifactIndex(verifyBytes(read(d.path,d.sizeBytes),d),project);
  const versions=checkManifestPins(items,assets);
  const expected=expectedArtifactRefs(items);
  const actual=[...expected.values()].reduce((n,r)=>n+r.sizeBytes,0);
  if(actual!==d.totalBytes||expected.size!==d.objectCount||!same(artifactCounts(items),d.counts))
    artifactBad('对象总量、字节数或分类统计不符');
  const objects=new Map([...expected].map(([hash,r])=>[hash,verifyBytes(read(artifactObjectPath(r),r.sizeBytes),r)] as const));
  for(const item of items){
    const def=verifyArtifactDefinition(item,objects.get(item.definition.sha256)!);
    if(item.kind==='ratio'){
      const source=(def as PairRatioDefinition).source;
      for(const [i,s] of [source.left,source.right].entries()){
        const v=versions.get(item.mapped[i]!.versionId);
        if(v?.versionNumber!==s.versionNumber||v.acceptedParts!==s.acceptedParts||v.declaredParts!==s.declaredParts)
          artifactBad('比率来源版本号或分片信息与备份清单不同');
      }
    }
    for(const r of item.receipts)verifyArtifactReceipt(item,def,r,objects.get(r.sha256)!);
  }
  return {items,objects};
}
type RatioRows=Map<string,Record<string,string>>;
type RowReader=Pick<AssetService,'iterateVersionRows'>;
function checkRatioTrace(rows:RatioRows,report:PairRatioReport,master:boolean){
  const {query:q,trace}=report,contracts=new Set(trace.map(t=>t.key));
  const key=master?q.contractKey.key:q.receiptKey.key, date=master?q.contractDate.key:q.receiptDate.key;
  const inPeriod=(r:Record<string,string>)=>r[date]!>=q.from&&r[date]!<=q.asOf;
  const check=(p:PairLocation,contract:string,field:string|undefined,id:string|null)=>{
    const r=rows.get(p.part+':'+p.row);
    if(!r||r[key]!==contract||!inPeriod(r)||(field!==undefined&&r[field]!==id))
      artifactBad('比率回执中的合同、分组或流水与恢复后的行坐标不一致');
  };
  // All coordinates are unique (portable proof check). Count the eligible source rows as well,
  // so a forged "excluded" count cannot make an in-period row disappear. No amount is recalculated.
  let eligible=0;
  for(const r of rows.values())if(inPeriod(r)&&(master||contracts.has(r[key]!)))eligible++;
  if(eligible!==(master?report.total.contracts:report.total.receipts))artifactBad('比率回执的期间覆盖与恢复后的源行不一致');
  for(const t of trace){
    if(master)check(t.contract,t.key,q.group?.key,t.group);
    else for(const v of t.receipts)check(v.coordinate,t.key,q.receiptId.key,v.id);
  }
}
/** Verify only the freshly restored project's frozen rows, never a live business source.
 * Each mapped version is read once; keep only that version's requested ID/date cells.
 * All receipts of one immutable definition were verified against the same report fingerprint. */
function checkRatioSourceRows(p:string,assets:RowReader,items:MetricArtifactSummary[],objects:Map<string,Buffer>){
  const until=performance.now()+4500;
  const guard=()=>{if(performance.now()>until)artifactLarge('比率来源映射检查超过 4.5 秒，未导入');};
  const versions=new Map<string,{pin:MetricArtifactPin;coordinateHash:string;parts:number;fields:Set<string>;
    checks:{proof:string;master:boolean}[]}>();
  for(const item of items){
    if(item.kind!=='ratio')continue;
    guard();
    const {source,query:q}=JSON.parse(objects.get(item.definition.sha256)!.toString('utf8')) as PairRatioDefinition;
    for(const [i,s] of [source.left,source.right].entries()){
      const pin=item.mapped[i]!,key=pin.versionId;
      let v=versions.get(key);
      if(!v){
        v={pin,coordinateHash:s.coordinateHash,parts:s.acceptedParts,fields:new Set<string>(),checks:[]};
        versions.set(key,v);
      }
      if(v.coordinateHash!==s.coordinateHash||v.parts!==s.acceptedParts)artifactBad('同一恢复版本引用了不同的来源坐标结构');
      const first=item.receipts[0];
      if(!first)continue;
      const fields=i===0?[q.contractKey,q.contractDate,...(q.group?[q.group]:[])]:[q.receiptKey,q.receiptDate,q.receiptId];
      for(const x of fields)v.fields.add(x.key);
      v.checks.push({proof:first.sha256,master:i===0});
    }
  }
  for(const [id,v] of versions){
    guard();
    const rows:RatioRows=new Map(),locations=createHash('sha256'),content=createHash('sha256');
    let bytes=0;
    const result=assets.iterateVersionRows(p,id,row=>{
      guard();
      const line=JSON.stringify({r:row.r,e:row.e??null})+'\n';
      bytes+=Buffer.byteLength(line);
      if(bytes>METRIC_LIMITS.inputBytesPerTable||rows.size>=METRIC_LIMITS.rowsPerTable)
        artifactLarge('跨表比率的单表规范化行超过 4 MiB 或 5,000 行');
      const pos=(row.p+1)+':'+row.s;
      if(row.n!==rows.size+1||rows.has(pos)||row.p<0||row.p>=v.parts||row.s<1)artifactBad('比率来源的规范化行坐标无效');
      content.update(line);
      locations.update(JSON.stringify([row.n,row.p,row.s])+'\n');
      const cells:Record<string,string>=Object.create(null);
      for(const key of v.fields){
        if(!Object.hasOwn(row.r,key)||typeof row.r[key]!=='string')artifactBad('比率映射字段在源行中不可用');
        cells[key]=row.r[key]!;
      }
      rows.set(pos,cells);
    });
    if(result.rowCount!==v.pin.rows||result.partsByOrdinal.size!==v.parts||content.digest('hex')!==v.pin.contentHash||
      locations.digest('hex')!==v.coordinateHash)artifactBad('跨表比率来源内容、坐标或分片摘要不一致');
    for(const check of v.checks){
      guard();
      checkRatioTrace(rows,JSON.parse(objects.get(check.proof)!.toString('utf8')) as PairRatioReport,check.master);
    }
    guard();
  }
}
export function restoreMetricArtifacts(src:Source,history:ArtifactCollection|undefined,
  maps:{assetIds:Map<string,string>;versionIds:Map<string,string>;assets:RowReader}){
  if(!history?.items.length)return;
  if(!src.db.isTransaction)throw Error('Metric artifact restoration requires a transaction');
  const items=history.items.map(item=>({...item,mapped:item.mapped.map(pin=>{
    const assetId=maps.assetIds.get(pin.assetId),versionId=maps.versionIds.get(pin.versionId);
    if(!assetId||!versionId)return artifactBad('找不到目标资产版本，已回滚');
    return {...pin,assetId,versionId};
  })}));
  checkDatabasePins(src,items);
  checkRatioSourceRows(src.p,maps.assets,items,history.objects);
  const root=src.storage.projectRoot(src.dir),child=path.join(root,DIR);
  mkdirSync(child);
  const insert=src.db.prepare('INSERT INTO evidence_records(id,project_id,stage,kind,uri,sha256,size_bytes,redaction,created_by,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)');
  const persist=(kind:string,file:string,bytes:Buffer)=>{
    writeFileSync(path.join(root,file),bytes,{flag:'wx'});
    const ref=refOf(bytes);
    insert.run(randomUUID(),src.p,'T6',kind,file,ref.sha256,ref.sizeBytes,'partial',LOCAL_ACTOR_ID,new Date().toISOString());
  };
  for(const [hash,r] of expectedArtifactRefs(items))persist(OBJECT_KIND,DIR+'/'+hash+'.json',verifyBytes(history.objects.get(hash)!,r));
  const index=encode({formatVersion:1,projectId:src.p,items});
  decodeArtifactIndex(index,src.p);
  persist(METRIC_ARTIFACT_KIND,INDEX_FILE,index);
}
export function readArtifact(src:Source,id:string){
  const key=artifactId(id), item=readArtifactIndex(src).find(x=>x.id===key);
  if(!item)throw new AppError(404,'ROUTE_NOT_FOUND','当前项目没有这条历史口径');
  const data=restoredObject(src,item.definition),definition=verifyArtifactDefinition(item,data);
  return {item,definition,data};
}
export function downloadArtifact(src:Source,id:string,receiptId?:string){
  const {item,definition,data}=readArtifact(src,id);
  if(!receiptId)return data;
  const r=item.receipts.find(x=>x.id===identifier(receiptId));
  if(!r)throw new AppError(404,'ROUTE_NOT_FOUND','该历史定义没有这份回执');
  const bytes=restoredObject(src,r); verifyArtifactReceipt(item,definition,r,bytes);return bytes;
}

function freshSign(db:DatabaseSync,p:string,pin:MetricArtifactPin,key:string){
  const k=getKnowledgeSnapshot(db,p,pin.assetId,pin.versionId,key);
  const ready=k.status==='confirmed'&&!!k.confirmed&&!!db.prepare(
    "SELECT 1 FROM t4_knowledge_events e JOIN audit_events a ON a.project_id=e.project_id AND a.subject=e.id "+
    "WHERE e.project_id=? AND e.asset_id=? AND e.asset_version_id=? AND e.field_key=? AND e.revision=? AND e.kind='decision' "+
    "AND a.action='knowledge.confirmed' AND a.outcome='success' AND json_extract(a.safe_metadata,'$.eventId')=e.id")
    .get(p,pin.assetId,pin.versionId,key,k.revision);
  return {k,ready};
}
function freshPair(db:DatabaseSync,p:string,item:MetricArtifactSummary,id:string){
  const [a,b]=item.mapped;
  if(!a||!b||!db.prepare("SELECT 1 FROM audit_events WHERE project_id=? AND subject=? AND action='relationship.confirmed' AND outcome='success' "+
    "AND json_extract(safe_metadata,'$.relationId')=?").get(p,'relationship:'+id,id))return false;
  const rel=getConfirmedRelationship(db,p,id);
  return !!rel&&rel.leftAssetId===a.assetId&&rel.leftVersionId===a.versionId&&rel.rightAssetId===b.assetId&&rel.rightVersionId===b.versionId&&
    rel.leftKeys.length===1&&rel.rightKeys.length===1&&rel.leftKeys[0]===a.fields[0]&&rel.rightKeys[0]===b.fields[0]&&
    rel.cardinality==='1:N'&&!rel.window;
}
const deriveAction='metric.history.derived';
export function artifactDetail(src:Source,id:string):MetricArtifactDetail {
  const {item,definition}=readArtifact(src,id),{db,p}=src;
  if(item.kind==='ratio'){
    // No editing bridge exists for the immutable ratio. Do not offer migrated signatures as fresh bindings.
    return {item,definition,readOnly:true,derived:[],rebind:{fields:[],relationshipRequired:true,inputsActive:false,relationshipIds:[]}};
  }
  const deriveRows=db.prepare("SELECT json_extract(safe_metadata,'$.targetId') AS id, "+
    "json_extract(safe_metadata,'$.definitionHash') AS definitionHash,json_extract(safe_metadata,'$.revision') AS revision "+
    "FROM audit_events WHERE project_id=? AND subject=? AND action=? AND outcome='success' ORDER BY seq DESC LIMIT 100")
    .all(p,item.id,deriveAction);
  // Suggestions are exact mapped versions only. A restored T4 approval does not count as a new local sign-off.
  const inputsActive=item.mapped.every(v=>Boolean(db.prepare("SELECT 1 FROM assets a JOIN asset_versions v "+
    "ON v.id=a.active_version_id WHERE a.project_id=? AND a.id=? AND v.id=? AND v.status='sealed'").get(p,v.assetId,v.versionId)));
  const fields=item.mapped.flatMap(pin=>pin.fields.map(key=>({assetId:pin.assetId,versionId:pin.versionId,key,
    ready:freshSign(db,p,pin,key).ready})));
  const relationshipIds=item.kind==='pair'&&inputsActive?db.prepare("SELECT r.id FROM t4_relationships r WHERE r.project_id=? "+
    "AND json_extract(r.spec_json,'$.leftVersionId')=? AND json_extract(r.spec_json,'$.rightVersionId')=? "+
    "AND r.confirmed_at IS NOT NULL ORDER BY r.created_at DESC LIMIT 100").all(p,item.mapped[0]!.versionId,item.mapped[1]!.versionId)
    .map(r=>String(r.id)).filter(id=>freshPair(db,p,item,id)):[];
  return {item,definition,readOnly:true,derived:deriveRows.map(r=>({id:identifier(r.id),definitionHash:artifactId(r.definitionHash),
    revision:r.revision===null?null:Number(r.revision)})),
    rebind:{fields,relationshipRequired:item.kind==='pair',inputsActive,relationshipIds}};
}
/** Chooses no new bindings by name. Gate the normal save, then leave the normal execution gate unchanged. */
export function assertArtifactDraft(d:EtlDeps,p:string,id:string,kind:'group'|'pair',query:GroupMetricQuery|PairQuery) {
  const project=d.projects.findById(p);
  if(!project)invalid('当前项目不存在');
  const {item,definition}=readArtifact({db:d.db,storage:d.storage,dir:project.directoryName,p},id);
  if(item.kind==='ratio'||item.kind!==kind)stale('不能将其他类型的历史写入当前指标编辑器');
  const a=item.mapped[0]!;
  if(kind==='group'){
    const q=query as GroupMetricQuery,old=(definition as GroupMetricDefinition).query;
    if(a.assetId!==q.assetId||a.versionId!==q.versionId||old.group.key!==q.group.key||old.amount?.key!==q.amount?.key||
      old.ratio?.denominator.key!==q.ratio?.denominator.key)stale('新的单表草稿必须使用历史已确认的映射字段和封存版本');
  }else{
    const q=query as PairQuery,b=item.mapped[1]!;
    if(q.leftVersionId!==a.versionId||q.rightVersionId!==b.versionId||q.master.key!==a.fields[0]||
      q.detail.key!==b.fields[0]||q.amount.key!==b.fields[1]||!freshPair(d.db,p,item,q.relationId))
      stale('请对历史的两张映射表重新建立并签认同一关联键的关系，再试算保存');
  }
  for(const pin of item.mapped)for(const key of pin.fields)
    if(!freshSign(d.db,p,pin,key).ready)stale('历史映射字段须在新项目重新签认，旧口径不会作为当前依据');
}
export function logArtifactDerivation(d:EtlDeps,p:string,id:string,def:GroupMetricDefinition|PairDefinition){
  const revision='revision' in def?def.revision:null;
  d.audit.append({projectId:p,actorId:LOCAL_ACTOR_ID,subject:id,action:deriveAction,outcome:'success',
    safeMetadata:{targetId:def.id,definitionHash:def.definitionHash,revision}});
}
export function previousDerivation(d:EtlDeps,p:string,defId:string){
  const row=d.db.prepare("SELECT subject FROM audit_events WHERE project_id=? AND action=? AND outcome='success' "+
    "AND json_extract(safe_metadata,'$.targetId')=? ORDER BY seq LIMIT 1").get(p,deriveAction,defId);
  return row?artifactId(row.subject):null;
}
