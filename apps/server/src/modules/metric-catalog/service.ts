import type { CatalogKind, CatalogArchive, CatalogCounts, CatalogDetail, CatalogItem, CatalogList, CatalogReceipt, MetricArtifactSummary, PairRatioDefinition } from '@datapilot/contracts';
import { withReadTransaction } from '../../db/transaction.js';
import { AppError } from '../../errors.js';
import { identifier, invalid, object, requireProject, safeDirs, sha, stale } from '../etl/engine.js';
import type { EtlDeps } from '../etl/service.js';
import { findDefinition, openGroupReceipt } from '../group-metrics/store.js';
import { exportStoredPublication } from '../metric-publication/service.js';
import { definition, snapshot } from '../metric-registry/store.js';
import { pairSummaries, pairSummariesFromStore, readReceipt } from '../metrics/pair-archive.js';
import { readArtifact, readArtifactIndex } from '../projects/metric-artifacts.js';
import { artifactId } from '../projects/metric-artifact-format.js';
import { checkPairRatio, ratioFields, ratioLayout } from '../pair-ratio/bindings.js';
import { ratioSummaries, readRatioReceipt } from '../pair-ratio/store.js';
import { readMetricHistory } from '../projects/metric-history.js';
import { inspectMetadata, recheck, type Binding, type Reading } from './metadata.js';

type Entry={item:CatalogItem; searchReceipts?:CatalogReceipt[]; binding?:Binding; historical?:ReturnType<typeof readMetricHistory>[number]; artifact?:MetricArtifactSummary; ratio?:PairRatioDefinition};
type Summary={id:string;revision:number;createdAt:string;fingerprint:string;status:string;receiptCount:number};
const state=(s:string):CatalogReceipt['verification']=>s==='matched'?'matched':s==='mismatch'?'different':'blocked';
const key=(x:CatalogItem)=>x.kind+':'+x.id;
const assistant=(x:Binding,read:Reading)=>x.kind==='triple'&&['valid','unchecked'].includes(read.source);
const archived=(d:EtlDeps,p:string,rid:string)=>{
  const row=d.db.prepare(`SELECT r.review_hash AS reviewHash,m.id AS publicationId FROM metric_registry_reviews r
    LEFT JOIN metric_local_publications m ON m.project_id=r.project_id AND m.receipt_id=r.receipt_id
    AND m.definition_hash=(SELECT definition_hash FROM metric_registry_receipts WHERE project_id=r.project_id AND id=r.receipt_id)
    AND m.review_hash=r.review_hash WHERE r.project_id=? AND r.receipt_id=?`).get(p,rid);
  return {archive:row?.publicationId?'published' as const:row?'signed' as const:'unsigned' as const,
    publication:row?.publicationId as string|undefined};
};
function recent(d:EtlDeps,p:string,id:string,group:boolean){
  // Select only the indexed summary columns, never the report body or json_extract(report_json,…).
  const table=group?'group_metric_receipts':'metric_registry_receipts';
  const sel=group?"'matched' AS status":'status';
  const row=d.db.prepare(`SELECT id,revision,created_at AS createdAt,fingerprint,${sel},
    (SELECT count(*) FROM ${table} WHERE project_id=? AND definition_id=?) AS receiptCount
    FROM ${table} WHERE project_id=? AND definition_id=? ORDER BY revision DESC LIMIT 1`)
    .get(p,id,p,id) as unknown as Summary|undefined;
  const latest=row?{id:row.id,revision:row.revision,createdAt:row.createdAt,fingerprint:row.fingerprint,
    verification:state(row.status)}:null;
  return {latest,count:row?.receiptCount??0};
}
function active(d:EtlDeps,p:string,x:Binding,versions:number,latest:CatalogReceipt|null,count:number):Entry {
  const {id,definitionHash,name,createdAt}=x.def,revision=x.kind==='pair'?null:x.def.revision;
  const read=inspectMetadata(d,p,x);
  const current=latest?.revision===revision?latest:null;
  const archive:CatalogArchive=x.kind!=='triple'?'unsupported':current?archived(d,p,current.id).archive:'unsigned';
  const q=x.kind==='triple'?x.def.query:null;
  return {binding:x,item:{projectId:p,kind:x.kind,id,definitionHash,revision,name,createdAt,versionCount:versions,
    receiptCount:count,latest,verification:current?.verification??'unrun',archive,source:read.source,reason:read.reason,
    assistant:assistant(x,read),...(q?{period:{from:q.from,asOf:q.asOf,mode:q.mode}}:{})}};
}

export function ratioSource(d:EtlDeps,p:string,def:PairRatioDefinition):{source:CatalogItem['source'];reason:string|null} {
  try{
    const live=ratioLayout(d,p,def.query);
    if(live.relationshipHash!==def.relationshipHash||live.confirmedAt!==def.confirmedAt||
      JSON.stringify(live.source)!==JSON.stringify(def.source))return {source:'drift',reason:'封存输入或签认关系已经变化。'};
    return {source:'valid',reason:null};
  }catch(e){
    if(e instanceof AppError)return {source:e.statusCode===409?'drift':'unavailable',reason:e.message};
    return {source:'unavailable',reason:'封存的比率来源当前不可用。'};
  }
}
function ratioEntry(d:EtlDeps,p:string,x:ReturnType<typeof ratioSummaries>['items'][number]):Entry {
  const {definition:def,receipts}=x,r=receipts[0],read=ratioSource(d,p,def);
  const verification=r?(r.coverageComplete?'matched':'blocked'):'unrun';
  return {ratio:def,item:{projectId:p,kind:'ratio',id:def.id,definitionHash:def.definitionHash,revision:null,
    name:def.name,createdAt:def.createdAt,versionCount:1,receiptCount:receipts.length,
    latest:r?{id:r.id,revision:null,fingerprint:r.fingerprint,createdAt:r.createdAt,verification:r.coverageComplete?'matched':'blocked'}:null,
    verification,source:read.source,reason:read.reason??(r&&!r.coverageComplete?'两路复算一致，但金额覆盖不完整。':null),
    archive:'unsupported',assistant:false}};
}

/** One caller-owned snapshot. Only immutable definition/receipt summaries and bounded restored metadata. */
function entries(d:EtlDeps,p:string,only?:{kind:string;id:string},guard?:()=>void,search=false,bound?:{limit:number;cut:boolean}) {
  // Read-only references can still explain an archived project. No execution
  // or regular catalog endpoint can opt into this path via a request option.
  const project=search?d.projects.findById(identifier(p)):requireProject(d,p);
  if(!project)throw new AppError(404,'PROJECT_NOT_FOUND','项目不存在。');
  if(project.id!==p||project.directoryName!=='project-'+p)stale('项目目录与项目标识不一致。');
  const dir=project.directoryName;
  // A new project has no derived assets directory until the first import.
  if(d.db.prepare('SELECT 1 FROM asset_versions WHERE project_id=? LIMIT 1').get(p))safeDirs(d.storage,dir);
  const rows:Entry[]=[];
  for(const kind of ['group','triple'] as const){
    if(only&&only.kind!==kind)continue;
    const table=kind==='group'?'group_metric_definitions':'metric_registry_definitions';
    const defs=d.db.prepare(`SELECT definition_id AS id,count(*) AS n FROM ${table} WHERE project_id=?
      AND (? IS NULL OR definition_id=?) GROUP BY definition_id ORDER BY max(created_at) DESC,definition_id LIMIT ?`).all(p,only?.id??null,only?.id??null,bound?bound.limit+1:-1);
    if(bound&&defs.length>bound.limit){defs.pop();bound.cut=true;}
    for(const idRow of defs){
      guard?.();
      const id=identifier(idRow.id);
      const x:Binding=kind==='group'?{kind,def:findDefinition(d.db,p,id)}:{kind,def:definition(d.db,p,id)};
      const {latest,count}=recent(d,p,id,kind==='group');
      rows.push(active(d,p,x,Number(idRow.n),latest,count));
    }
  }
  if(!only||only.kind==='pair')for(const {definition:def,receipts} of (search?pairSummariesFromStore(d,p):pairSummaries(d,p)).items){
    if(only&&only.id!==def.id)continue;
    guard?.();
    const r=receipts[0];
    const e=active(d,p,{kind:'pair',def},1,r?{id:r.id,revision:null,fingerprint:r.fingerprint,
      createdAt:r.createdAt,verification:'matched'}:null,receipts.length);
    if(search)e.searchReceipts=receipts.map(({id,createdAt,fingerprint})=>({id,createdAt,fingerprint,revision:null,verification:'matched'}));
    rows.push(e);
  }
  if(!only||only.kind==='ratio')for(const x of ratioSummaries(d,p,only?.id).items){
    guard?.();
    const e=ratioEntry(d,p,x);
    if(search)e.searchReceipts=x.receipts.map(({id,createdAt,fingerprint,coverageComplete})=>({
      id,createdAt,fingerprint,revision:null,verification:coverageComplete?'matched':'blocked'}));
    rows.push(e);
  }
  if(!only||only.kind==='history')for(const h of readMetricHistory(d.db,d.storage,p,dir)) {
    guard?.();
    const o=h.original;
    if(only&&only.id!==o.receiptId)continue;
    rows.push({historical:h,item:{kind:'history',projectId:p,id:o.receiptId,definitionHash:o.definitionHash,
      name:'三表核验摘要 · '+o.definitionId.slice(0,8),createdAt:o.definedAt,revision:o.revision,versionCount:0,receiptCount:0,
      latest:{id:o.receiptId,revision:o.revision,createdAt:o.verifiedAt,fingerprint:o.fingerprint,verification:state(o.status)},
      source:'unchecked',reason:'迁入的原核验摘要，不继承旧授权或签认。',verification:state(o.status),archive:'foreign',assistant:false}});
  }
  if(!only||only.kind==='history')for(const a of readArtifactIndex({db:d.db,storage:d.storage,p,dir})){
    guard?.();
    if(only&&only.id!==a.id)continue;
    const recent=[...a.receipts].sort((x,y)=>y.createdAt.localeCompare(x.createdAt)||y.id.localeCompare(x.id))[0];
    const historicalStatus=recent&&recent.coverageComplete===false?'blocked':'matched';
    rows.push({artifact:a,item:{kind:'history',projectId:p,id:a.id,definitionHash:a.origin.definitionHash,revision:a.revision,
      name:a.name,createdAt:a.origin.createdAt,versionCount:0,receiptCount:a.receipts.length,
      latest:recent?{id:recent.id,revision:a.revision,createdAt:recent.createdAt,fingerprint:recent.fingerprint,verification:historicalStatus}:null,
      source:'unchecked',reason:'迁入的原始定义和回执，不继承旧授权或签认。',verification:recent?historicalStatus:'unrun',archive:'foreign',assistant:false}});
  }
  if(search&&project.status!=='active')for(const e of rows)if(e.item.kind!=='history'){
    e.item.source='drift';e.item.reason='项目已归档，原指标只供查阅。';e.item.assistant=false;
  }
  return rows.sort((a,b)=>key(a.item)<key(b.item)?-1:key(a.item)>key(b.item)?1:0);
}
function totals(rows:Entry[]) {
  const c:CatalogCounts={definitions:0,versions:0,receipts:0,history:0,group:0,pair:0,triple:0,assistant:0};
  for(const {item:x} of rows){
    if(x.kind==='ratio')c.ratio=(c.ratio??0)+1;else c[x.kind]++;
    if(x.kind==='history')continue;
    c.definitions++;c.versions+=x.versionCount;c.receipts+=x.receiptCount;
    if(x.assistant)c.assistant++;
  }
  return c;
}
export function catalogInventory(d:EtlDeps,p:string,guard?:()=>void) {
  const rows=entries(d,p,undefined,guard);
  const refs=rows.map(({item:x})=>[x.kind,x.id,x.revision,x.definitionHash,x.source,x.assistant]);
  return {counts:totals(rows),digest:sha(JSON.stringify(refs))};
}
function field<T extends string>(raw:unknown,options:readonly T[]):T|undefined {
  if(raw===undefined)return;
  if(typeof raw!=='string'||!options.includes(raw as T))invalid('目录筛选项无效。');
  return raw as T;
}
function parse(query:unknown) {
  const q=object(query,['kind','source','verification','archive','q','limit','cursor','assistant']);
  const name=q.q??'',size=q.limit??'12';
  if(typeof name!=='string'||name.length>80||/[\p{Cc}]/u.test(name)||
    typeof size!=='string'||!/^([1-9]|[1-4]\d|50)$/.test(size))invalid('指标名称最多 80 字，每页 1 至 50 条。');
  return {name:name.trim().toLowerCase(),limit:Number(size),cursor:q.cursor,
    kind:field(q.kind,['group','pair','ratio','triple','history']),
    source:field(q.source,['valid','unchecked','unavailable','drift','conflict']),
    verification:field(q.verification,['unrun','matched','different','blocked']),
    archive:field(q.archive,['foreign','unsigned','signed','published','unsupported']),
    assistant:field(q.assistant,['yes'])};
}

export function catalog(d:EtlDeps,p:string,query:unknown):CatalogList {
  const {cursor,...f}=parse(query);
  const tag=sha(JSON.stringify([1,p,f])).slice(0,24);
  const after=cursor??'';
  if(typeof after!=='string'||(cursor!==undefined&&(!after.startsWith(tag+'.')||
    !/^[a-f0-9]{24}\.(group|pair|ratio|triple|history):([a-f0-9-]{36}|[a-f0-9]{64})$/.test(after))))invalid('目录游标无效或筛选条件已改变。');
  if(after){const id=after.split(':')[1];if(after.includes('.history:')&&id?.length===64)artifactId(id);else identifier(id);}
  return withReadTransaction(d.db,()=>{
    const rows=entries(d,p);
    const filtered=rows.map(r=>r.item).filter(x=>(!f.kind||f.kind===x.kind)&&(!f.source||f.source===x.source)&&
      (!f.verification||f.verification===x.verification)&&(!f.archive||f.archive===x.archive)&&
      (!f.assistant||x.assistant)&&x.name.toLowerCase().includes(f.name));
    const page=filtered.filter(x=>key(x)>after.slice(tag.length+1)).slice(0,f.limit+1);
    const items=page.slice(0,f.limit);
    return {version:1,projectId:p,scope:'metadata',counts:totals(rows),items,total:filtered.length,
      nextCursor:page.length>f.limit?tag+'.'+key(items.at(-1)!):null};
  });
}

export function catalogDetail(d:EtlDeps,p:string,kind:string,id:string,query:unknown):CatalogDetail {
  const {hash}=object(query,['hash']);
  if(kind==='history'&&id.length===64)artifactId(id);else identifier(id);
  if(typeof hash!=='string'||!/^[a-f0-9]{64}$/.test(hash))invalid('需要目录中完整的定义指纹。');
  return withReadTransaction(d.db,()=>{
    const row=entries(d,p,{kind,id})[0];
    if(!row)throw new AppError(404,'ROUTE_NOT_FOUND','本项目没有这项指标。');
    const {item,binding:x,historical:h,artifact,ratio}=row;
    if(item.definitionHash!==hash)stale('指标已有新版，请刷新目录后再打开。');
    const checkedAt=new Date().toISOString();
    if(h)return {item,historyOnly:true,checkedAt,definition:h,relations:h.original.relationshipHashes,
      rule:'迁入摘要 · '+(h.original.mode==='contract-grain'?'合同粒度':'明细教学错例'),
      inputs:h.mapped.inputs.map((a,i)=>({assetId:a.assetId,versionId:a.versionId,contentHash:a.contentHash,fields:[],
        role:['主体','合同','回款'][i]??'映射输入'}))};
    if(artifact){
      const def=readArtifact({db:d.db,storage:d.storage,p,dir:'project-'+p},id).definition;
      return {item,historyOnly:true,historyArtifactId:id,checkedAt,definition:def,relations:[],
        rule:(artifact.kind==='group'?'迁入单表 · ':artifact.kind==='ratio'?'迁入双表回款率 · ':'迁入双表 · ')+artifact.origin.rule,
        inputs:artifact.mapped.map((a,i)=>({...a,role:artifact.kind==='group'?'分组表':i?'明细表':'主表'}))};
    }
    if(ratio){
      if(item.latest)readRatioReceipt(d,ratio,item.latest.id);
      let current=ratioSource(d,p,ratio);
      if(current.source==='valid')try{
        if(checkPairRatio(d,p,ratio.query).report.fingerprint!==ratio.expectedFingerprint)
          current={source:'drift',reason:'实际输入或复算结果与封存口径不一致。'};
      }catch(e){
        current={source:e instanceof AppError&&e.statusCode===409?'drift':'unavailable',
          reason:e instanceof AppError?e.message:'当前比率输入不可读取。'};
      }
      const pins=ratioFields(ratio.query);
      return {item:{...item,source:current.source,reason:current.reason??item.reason},historyOnly:false,checkedAt,
        inputs:([['left','合同'],['right','回款流水']] as const).map(([side,role])=>{
          const v=ratio.source[side];
          return {assetId:v.assetId,versionId:v.versionId,contentHash:v.contentHash,fields:pins[side].map(x=>x.key),role};
        }),
        rule:'合同生效与到账均在所选上海自然日（含首尾），每份合同只计一次。',
        relations:[ratio.query.relationId],definition:ratio};
    }
    if(!x)stale();
    const r=item.latest;
    // Only one specific receipt is read; corruption never becomes a green status.
    if(r){
      if(x.kind==='group')openGroupReceipt(d.db,p,id,r.id);
      else if(x.kind==='pair')readReceipt(d,x.def,r.id);
      else {
        snapshot(d.db,p,id,r.id);
        const record=archived(d,p,r.id);
        if(record.publication)exportStoredPublication(d.db,p,record.publication);
      }
    }
    const read=recheck(d,p,x,inspectMetadata(d,p,x));
    return {item:{...item,source:read.source,reason:read.reason,assistant:assistant(x,read)},historyOnly:false,checkedAt,
      inputs:read.inputs,rule:read.rule,relations:read.relations,definition:x.def};
  });
}

/** Reuse the catalog's validated summary rows, never the receipt bodies.
 * The lexical search caller owns one stable, project-scoped read snapshot. */
export function catalogSearchSources(d:EtlDeps,p:string,only?:{kind:CatalogKind;id:string},bound?:{limit:number;cut:boolean}) {
  if(!d.db.isTransaction)throw new Error('Expected project search snapshot');
  return entries(d,p,only,undefined,true,bound);
}

export function catalogForSearch(d:EtlDeps,p:string,only?:{kind:CatalogKind;id:string}):CatalogItem[]{
  const read=()=>catalogSearchSources(d,p,only).map(x=>x.item);
  return d.db.isTransaction?read():withReadTransaction(d.db,read);
}
