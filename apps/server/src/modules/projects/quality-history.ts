import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { isIsoUtcDateTime } from '@datapilot/contracts';
import { AppError } from '../../errors.js';
import type { BackupAssets } from './backup-manifest.js';
import type { ProjectStorage } from './storage.js';

export const QUALITY_HISTORY_PATH='history/quality.json';
export const QUALITY_HISTORY_BYTES=512*1024;
const KIND='backup.quality-history.v1', FILE='backup-quality-history-v1.json';
const WINDOW=25, MAX=100;
type Pin={assetId:string;versionId:string;contentHash:string;schemaHash:string;rows:number};
type Report={scanned:number;rejected:number;affected:number|null;issues:number|null;stored:number;blocking:number|null};
type Source={projectId:string;id:string;completedAt:string;sourceHash:string;input:Pin};
type Check=Source&{kind:'check';report:Report};
type Clean=Source&{kind:'clean';output:Pin;beforeBatchId:string|null;afterBatchId:string;afterReport:Report;canConclude:boolean|null};
type Item={original:Check|Clean;sha256:string;mapped:{input:Pin;output:Pin|null}};
export type QualityHistoryDescriptor={formatVersion:1;path:typeof QUALITY_HISTORY_PATH;count:number;sizeBytes:number;sha256:string};

const sha=(s:Buffer|string)=>createHash('sha256').update(s).digest('hex');
const invalid=():never=>{throw new AppError(400,'BACKUP_INVALID','质检历史摘要或版本引用不一致');};
const tooLarge=():never=>{throw new AppError(413,'BACKUP_TOO_LARGE','质检历史超过 100 条或 512 KiB，未创建部分归档');};
function obj(x:unknown,keys?:string):Record<string,unknown>{
  if(!x||typeof x!=='object'||Array.isArray(x))return invalid();
  const o=x as Record<string,unknown>;
  if(keys){const wanted=keys.split(' ');if(Object.keys(o).length!==wanted.length||wanted.some(k=>!Object.hasOwn(o,k)))return invalid();}
  return o;
}
function strict(x:unknown,re:RegExp):string {return typeof x==='string'&&re.test(x)?x:invalid();}
const id=(x:unknown)=>strict(x,/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
const hash=(x:unknown)=>strict(x,/^[a-f0-9]{64}$/);
const n=(x:unknown)=>typeof x==='number'&&Number.isSafeInteger(x)&&x>=0?x:invalid();
const time=(x:unknown)=>typeof x==='string'&&isIsoUtcDateTime(x)?x:invalid();
function parse(x:unknown):unknown {
  try{return JSON.parse(typeof x==='string'?x:Buffer.isBuffer(x)?new TextDecoder('utf-8',{fatal:true}).decode(x):'');}
  catch{return invalid();}
}
function pin(x:unknown):Pin {
  const p=obj(x,'assetId versionId contentHash schemaHash rows');
  return {assetId:id(p.assetId),versionId:id(p.versionId),contentHash:hash(p.contentHash),schemaHash:hash(p.schemaHash),rows:n(p.rows)};
}
function report(x:unknown):Report {
  const p=obj(x,'scanned rejected affected issues stored blocking');
  const base={scanned:n(p.scanned),rejected:n(p.rejected)};
  const stored=n(p.stored);
  if(p.issues===null) {
    if(p.affected!==null||p.blocking!==null)return invalid();
    return {...base,affected:null,issues:null,stored,blocking:null};
  }
  const value={...base,affected:n(p.affected),issues:n(p.issues),stored,blocking:n(p.blocking)};
  if(value.affected>value.scanned||value.affected>value.issues||value.stored>value.issues||value.blocking>value.issues)return invalid();
  return value;
}
const sameData=(a:Pin,b:Pin)=>a.contentHash===b.contentHash&&a.schemaHash===b.schemaHash&&a.rows===b.rows;
const samePin=(a:Pin,b:Pin)=>sameData(a,b)&&a.assetId===b.assetId&&a.versionId===b.versionId;
function decode(bytes:Buffer,expected?:number):Item[] {
  const outer=obj(parse(bytes),'formatVersion items');
  if(outer.formatVersion!==1||!Array.isArray(outer.items)||!outer.items.length||outer.items.length>MAX||
      (expected!==undefined&&expected!==outer.items.length))return invalid();
  const seen=new Set<string>();
  return outer.items.map(raw=>{
    const i=obj(raw,'original sha256 mapped'),o=obj(i.original),m=obj(i.mapped,'input output');
    const base={projectId:id(o.projectId),id:id(o.id),completedAt:time(o.completedAt),sourceHash:hash(o.sourceHash),input:pin(o.input)};
    const input=pin(m.input), digest=hash(i.sha256);
    if(!sameData(base.input,input))return invalid();
    let original:Check|Clean;
    let output:Pin|null=null;
    if(o.kind==='check'){
      obj(o,'projectId id completedAt sourceHash input kind report');
      const r=report(o.report);
      if(m.output!==null||r.scanned>input.rows)return invalid();
      original={...base,kind:'check',report:r};
    }else if(o.kind==='clean'){
      obj(o,'projectId id completedAt sourceHash input kind output beforeBatchId afterBatchId afterReport canConclude');
      output=pin(m.output);
      const old=pin(o.output), afterReport=report(o.afterReport);
      if(!sameData(old,output)||old.assetId!==base.input.assetId||old.versionId===base.input.versionId||
          output.assetId!==input.assetId||output.versionId===input.versionId||afterReport.scanned>output.rows||
          (o.canConclude!==null&&typeof o.canConclude!=='boolean'))return invalid();
      const beforeBatchId=o.beforeBatchId===null?null:id(o.beforeBatchId),afterBatchId=id(o.afterBatchId);
      if(beforeBatchId===afterBatchId)return invalid();
      original={...base,kind:'clean',output:old,beforeBatchId,afterBatchId,afterReport,canConclude:o.canConclude};
    } else return invalid();
    const key=base.projectId+'/'+original.kind+'/'+base.id;
    if(sha(JSON.stringify(original))!==digest||seen.has(key))return invalid();
    seen.add(key);
    return {original,sha256:digest,mapped:{input,output}};
  });
}
function lookup(db:DatabaseSync,project:string) {
  const q=db.prepare("SELECT v.asset_id AS assetId,v.id AS versionId,v.content_hash AS contentHash,v.schema_hash AS schemaHash,json_extract(v.coverage,'$.scannedRows') AS rows FROM asset_versions v JOIN assets a ON a.id=v.asset_id AND a.project_id=v.project_id WHERE v.project_id=? AND v.id=? AND v.status IN ('sealed','archived')");
  return (version:string)=>pin(q.get(project,version));
}
function manifestGet(assets:BackupAssets|undefined){
  const pins=new Map<string,Pin>();
  for(const a of assets?.assets??[])for(const v of a.versions??[])
    pins.set(v.id,pin({assetId:a.sourceAssetId,versionId:v.id,contentHash:v.contentHash,schemaHash:v.schemaHash,rows:v.recordCount}));
  return (version:string)=>pins.get(version)??invalid();
}
function validate(items:Item[],get:(v:string)=>Pin){
  for(const i of items)for(const p of [i.mapped.input,i.mapped.output])if(p&&!samePin(p,get(p.versionId)))invalid();
}
export function validateQualityHistoryDescriptor(x:unknown):QualityHistoryDescriptor|undefined {
  if(x===undefined)return;
  const a=obj(x,'formatVersion path count sizeBytes sha256'),count=n(a.count),sizeBytes=n(a.sizeBytes);
  if(a.formatVersion!==1||a.path!==QUALITY_HISTORY_PATH||!count||count>MAX||!sizeBytes||sizeBytes>QUALITY_HISTORY_BYTES)return invalid();
  return {formatVersion:1,path:QUALITY_HISTORY_PATH,count,sizeBytes,sha256:hash(a.sha256)};
}
export function decodeQualityHistory(b:Buffer,d:QualityHistoryDescriptor,assets:BackupAssets|undefined) {
  if(b.length!==d.sizeBytes||sha(b)!==d.sha256)return invalid();
  const items=decode(b,d.count);validate(items,manifestGet(assets));return items;
}
function encode(items:Item[]) {
  if(items.length>MAX)return tooLarge();
  const b=Buffer.from(JSON.stringify({formatVersion:1,items}));
  if(b.length>QUALITY_HISTORY_BYTES)return tooLarge();
  return b;
}
function filename(s:ProjectStorage,d:string){return path.join(s.projectRoot(d),FILE);}
export function readQualityHistory(db:DatabaseSync,s:ProjectStorage,project:string,d:string) {
  const refs=db.prepare('SELECT uri,size_bytes,sha256 FROM evidence_records WHERE project_id=? AND kind=? LIMIT 2').all(project,KIND);
  if(!refs.length)return [];
  const f=filename(s,d), stat=lstatSync(f,{throwIfNoEntry:false});
  if(refs.length!==1||refs[0]!.uri!==FILE||!stat?.isFile()||stat.isSymbolicLink()||stat.nlink!==1||
      stat.size!==refs[0]!.size_bytes||stat.size>QUALITY_HISTORY_BYTES)return invalid();
  const b=readFileSync(f);
  if(b.length!==stat.size||sha(b)!==refs[0]!.sha256)return invalid();
  const items=decode(b);validate(items,lookup(db,project));return items;
}
export function collectQualityHistory(db:DatabaseSync,s:ProjectStorage,project:string,d:string,schema:number,assets:BackupAssets|undefined) {
  if(schema<4)return null;
  const items=readQualityHistory(db,s,project,d), get=lookup(db,project);
  const batchQuery=db.prepare("SELECT * FROM quality_batches WHERE project_id=? AND id=? AND status='completed'");
  const count=db.prepare('SELECT count(*) AS n,COALESCE(sum(CASE WHEN project_id=? AND asset_version_id=? THEN 0 ELSE 1 END),0) AS bad FROM quality_issues WHERE batch_id=?');
  function check(row:Record<string,unknown>|undefined):Check {
    if(!row)return invalid();
    const batch=id(row.id),input=get(id(row.asset_version_id)),c=obj(parse(row.counts));
    if(row.project_id!==project||row.asset_id!==input.assetId)return invalid();
    const stored=count.get(project,input.versionId,batch);
    if(stored?.bad!==0)return invalid();
    const legacyTotals=c.legacyTruncatedStats===true||(c.truncated===true&&!c.detail);
    const r=report({scanned:c.scannedRows,rejected:c.rejectedRows,affected:legacyTotals?null:c.issueRows,
      issues:legacyTotals?null:c.issueCount,stored:stored.n,blocking:legacyTotals?null:c.blockingCount});
    const sourceHash=sha(JSON.stringify([row.rule_snapshot,row.counts,row.score]));
    return {projectId:project,id:batch,completedAt:time(row.finished_at),sourceHash,input,kind:'check',report:r};
  }
  function add(original:Check|Clean){
    items.push({original,sha256:sha(JSON.stringify(original)),
      mapped:{input:original.input,output:original.kind==='clean'?original.output:null}});
  }
  for(const b of db.prepare("SELECT * FROM quality_batches WHERE project_id=? AND status='completed' ORDER BY finished_at DESC,id LIMIT ?").all(project,WINDOW))add(check(b));
  for(const c of db.prepare("SELECT * FROM cleaning_plans WHERE project_id=? AND status='executed' ORDER BY executed_at DESC,id LIMIT ?").all(project,WINDOW)){
    const input=get(id(c.asset_version_id)),output=get(id(c.result_version_id)), recheck=obj(parse(c.recheck));
    if(c.asset_id!==input.assetId)return invalid();
    const beforeBatchId=c.batch_id===null?null:id(c.batch_id), afterBatchId=id(recheck.batchId);
    if(beforeBatchId&&!samePin(check(batchQuery.get(project,beforeBatchId)).input,input))return invalid();
    const after=check(batchQuery.get(project,afterBatchId));
    if(!samePin(after.input,output)||recheck.assetVersionId!==output.versionId)return invalid();
    const coverage=recheck.coverage===undefined?null:obj(recheck.coverage).canConclude;
    const canConclude=after.report.issues===null?false:typeof coverage==='boolean'?coverage:null;
    const sourceHash=sha(JSON.stringify([c.options,c.preview,c.recheck]));
    add({projectId:project,id:id(c.id),completedAt:time(c.executed_at),sourceHash,input,kind:'clean',
      output,beforeBatchId,afterBatchId,afterReport:after.report,canConclude});
  }
  if(!items.length)return null;
  const bytes=encode(items);
  validate(decode(bytes),manifestGet(assets));
  return {bytes,descriptor:{formatVersion:1,path:QUALITY_HISTORY_PATH,count:items.length,
    sizeBytes:bytes.length,sha256:sha(bytes)} satisfies QualityHistoryDescriptor};
}
export function restoreQualityHistory(db:DatabaseSync,s:ProjectStorage,project:string,d:string,items:Item[],
  maps:{assetIds:Map<string,string>;versionIds:Map<string,string>}) {
  if(!items.length)return;
  if(!db.isTransaction)throw Error('Quality history restoration must be transactional');
  const get=lookup(db,project);
  function map(p:Pin) {
    const a=maps.assetIds.get(p.assetId), version=maps.versionIds.get(p.versionId);
    if(!a||!version)return invalid();
    const restored=get(version);
    if(restored.assetId!==a||!sameData(restored,p))return invalid();
    return restored;
  }
  const b=encode(items.map(i=>({...i,mapped:{input:map(i.mapped.input),output:i.mapped.output?map(i.mapped.output):null}})));
  decode(b);
  writeFileSync(filename(s,d),b,{flag:'wx'});
  db.prepare('INSERT INTO evidence_records(id,project_id,stage,kind,uri,sha256,size_bytes,redaction,created_by,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(randomUUID(),project,'T3',KIND,FILE,sha(b),b.length,'none','local-user',new Date().toISOString());
}
