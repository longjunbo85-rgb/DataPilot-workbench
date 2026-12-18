import {createHash,randomUUID} from 'node:crypto';
import {lstatSync,readFileSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import type {DatabaseSync} from 'node:sqlite';
import {isIsoUtcDateTime} from '@datapilot/contracts';
import {AppError} from '../../errors.js';
import {definition,ETL_LAYERS,type Plan} from '../etl/engine.js';
import type {BackupAssets} from './backup-manifest.js';
import type {ProjectStorage} from './storage.js';

export const DRAFT_ARCHIVE_PATH='history/etl-drafts.json';
export const DRAFT_ARCHIVE_BYTES=256*1024;
const KIND='backup.etl-drafts.v1',FILE='backup-etl-drafts-v1.json',MAX=100;
type Pin={assetId:string;versionId:string;schemaHash:string;contentHash:string};
type Filter={field:string;op:'isEmpty'|'notEmpty'|'eq'|'ne'|'contains'}|null;
type Design={columns:string[];filter:Filter;sum:string|null;layer:typeof ETL_LAYERS[number]|null};
type Original={projectId:string;taskId:string;savedAt:string;input:Pin;design:Design};
type Item={original:Original;sha256:string;mapped:{projectId:string;input:Pin}};
export type DraftArchiveDescriptor={formatVersion:1;path:typeof DRAFT_ARCHIVE_PATH;count:number;sizeBytes:number;sha256:string};
const sha=(v:Buffer|string)=>createHash('sha256').update(v).digest('hex');
function bad():never {throw new AppError(400,'BACKUP_INVALID','加工草稿的来源、设计或封存输入不一致');}
function large():never {throw new AppError(413,'BACKUP_TOO_LARGE','加工草稿归档超过 100 条或 256 KiB，未生成不完整备份');}
const str=(x:unknown,r:RegExp)=>typeof x==='string'&&r.test(x)?x:bad();
const id=(x:unknown)=>str(x,/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
const hash=(x:unknown)=>str(x,/^[a-f0-9]{64}$/);
const time=(x:unknown)=>typeof x==='string'&&isIsoUtcDateTime(x)?x:bad();
const field=(x:unknown)=>typeof x==='string'&&x.length>0&&x.length<=128&&x===x.trim()&&
  !/[\u0000-\u001f\u007f]/u.test(x)&&Buffer.from(x).toString()===x?x:bad();
const n=(x:unknown,lo:number,hi:number)=>typeof x==='number'&&Number.isSafeInteger(x)&&x>=lo&&x<=hi?x:bad();
function obj(x:unknown,keys:string) {
  if(!x||typeof x!=='object'||Array.isArray(x))return bad();
  const d=x as Record<string,unknown>,k=keys.split(' ');
  if(Object.keys(d).length!==k.length||k.some(s=>!Object.hasOwn(d,s)))return bad();
  return d;
}
function pin(x:unknown):Pin {
  const p=obj(x,'assetId versionId schemaHash contentHash');
  return {assetId:id(p.assetId),versionId:id(p.versionId),schemaHash:hash(p.schemaHash),contentHash:hash(p.contentHash)};
}
const layer=(x:unknown)=>(ETL_LAYERS as readonly unknown[]).includes(x)?x as Design['layer']:null;
function design(x:unknown):Design {
  const d=obj(x,'columns filter sum layer'),sum=d.sum===null?null:field(d.sum);
  if(!Array.isArray(d.columns)||!d.columns.length||d.columns.length>(sum===null?32:30))return bad();
  const columns=d.columns.map(field);
  if(new Set(columns).size!==columns.length||(sum!==null&&columns.includes(sum))||
      (d.layer!==null&&layer(d.layer)===null))return bad();
  let filter:Filter=null;
  if(d.filter!==null){
    const f=obj(d.filter,'field op'),op=f.op;
    if(op!=='isEmpty'&&op!=='notEmpty'&&op!=='eq'&&op!=='ne'&&op!=='contains')return bad();
    filter={field:field(f.field),op};
  }
  return {columns,filter,sum,layer:layer(d.layer)};
}
const data=(a:Pin,b:Pin)=>a.schemaHash===b.schemaHash&&a.contentHash===b.contentHash;
const same=(a:Pin,b:Pin)=>data(a,b)&&a.assetId===b.assetId&&a.versionId===b.versionId;
function decode(bytes:Buffer,p:string,count?:number):Item[] {
  let raw:unknown;
  try{raw=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));}catch{return bad();}
  const d=obj(raw,'formatVersion items');
  if(d.formatVersion!==1||!Array.isArray(d.items)||!d.items.length||d.items.length>MAX||
      (count!==undefined&&count!==d.items.length))return bad();
  const tasks=new Set<string>();
  return d.items.map(x=>{
    const a=obj(x,'original sha256 mapped'),o=obj(a.original,'projectId taskId savedAt input design'),m=obj(a.mapped,'projectId input');
    const original:Original={projectId:id(o.projectId),taskId:id(o.taskId),savedAt:time(o.savedAt),input:pin(o.input),design:design(o.design)};
    const input=pin(m.input),digest=hash(a.sha256);
    if(m.projectId!==p||tasks.has(original.taskId)||sha(JSON.stringify(original))!==digest||
       !(original.projectId===p?same:data)(original.input,input))return bad();
    tasks.add(original.taskId);
    return {original,sha256:digest,mapped:{projectId:p,input}};
  });
}
function verify(items:Item[],get:(version:string)=>{pin:Pin;fields:Set<string>}) {
  for(const {original:o,mapped:m} of items){
    const f=get(m.input.versionId),d=o.design;
    if(!same(m.input,f.pin)||[...d.columns,d.sum,d.filter?.field].some(k=>k!=null&&!f.fields.has(k)))bad();
  }
}
const matchesFields=(d:Design,fields:Set<string>)=>[...d.columns,d.sum,d.filter?.field].every(k=>k==null||fields.has(k));
function lookup(db:DatabaseSync,p:string) {
  const q=db.prepare("SELECT v.asset_id AS assetId,v.id AS versionId,v.content_hash AS contentHash,v.schema_hash AS schemaHash FROM asset_versions v JOIN assets a ON a.id=v.asset_id AND a.project_id=v.project_id WHERE v.project_id=? AND v.id=? AND v.status IN ('sealed','archived')");
  const f=db.prepare('SELECT stable_key FROM asset_fields WHERE asset_id=?');
  return (v:string)=>{
    const input=pin(q.get(p,v));
    return {pin:input,fields:new Set(f.all(input.assetId).map(r=>String(r.stable_key)))};
  };
}
function verifyZip(items:Item[],assets:BackupAssets|undefined) {
  const m=new Map<string,{pin:Pin;fields:Set<string>}>();
  for(const a of assets?.assets??[]){
    const fields=new Set(a.fields.map(f=>f.stableKey));
    for(const v of a.versions??[])m.set(v.id,{pin:pin({assetId:a.sourceAssetId,versionId:v.id,schemaHash:v.schemaHash,contentHash:v.contentHash}),fields});
  }
  verify(items,v=>m.get(v)??bad());
}
function encode(items:Item[],p:string) {
  if(items.length>MAX)return large();
  const bytes=Buffer.from(JSON.stringify({formatVersion:1,items}));
  if(bytes.length>DRAFT_ARCHIVE_BYTES)return large();
  decode(bytes,p);
  return bytes;
}
export function validateDraftArchiveDescriptor(x:unknown):DraftArchiveDescriptor|undefined {
  if(x===undefined)return;
  const d=obj(x,'formatVersion path count sizeBytes sha256');
  if(d.formatVersion!==1||d.path!==DRAFT_ARCHIVE_PATH)return bad();
  return {formatVersion:1,path:DRAFT_ARCHIVE_PATH,count:n(d.count,1,MAX),sizeBytes:n(d.sizeBytes,1,DRAFT_ARCHIVE_BYTES),sha256:hash(d.sha256)};
}
export function decodeDraftArchive(b:Buffer,d:DraftArchiveDescriptor,p:string,assets:BackupAssets|undefined) {
  if(b.length!==d.sizeBytes||sha(b)!==d.sha256)return bad();
  const items=decode(b,p,d.count);
  verifyZip(items,assets);
  return items;
}
const file=(s:ProjectStorage,d:string)=>path.join(s.projectRoot(d),FILE);
export function readDraftArchive(db:DatabaseSync,s:ProjectStorage,p:string,dir:string){
  const rows=db.prepare('SELECT uri,sha256,size_bytes FROM evidence_records WHERE project_id=? AND kind=? LIMIT 2').all(p,KIND);
  if(!rows.length)return [];
  const f=file(s,dir),st=lstatSync(f,{throwIfNoEntry:false});
  if(rows.length!==1||rows[0]!.uri!==FILE||!st?.isFile()||st.isSymbolicLink()||st.nlink!==1||
      st.size!==rows[0]!.size_bytes||st.size>DRAFT_ARCHIVE_BYTES)return bad();
  const b=readFileSync(f);
  if(b.length!==st.size||sha(b)!==rows[0]!.sha256)return bad();
  const items=decode(b,p);
  verify(items,lookup(db,p));
  return items;
}
export function collectDraftArchive(db:DatabaseSync,s:ProjectStorage,p:string,dir:string,schema:number,assets:BackupAssets|undefined){
  if(schema<6)return null;
  const items=readDraftArchive(db,s,p,dir),get=lookup(db,p);
  const rows=db.prepare("SELECT t.id,t.created_at,p.project_id AS planProject,p.input_asset_id,p.input_version_id,p.plan_json,p.plan_hash FROM tasks t JOIN etl_execution_plans p ON p.task_id=t.id WHERE t.project_id=? AND t.type='etl.projection.v1' AND t.state='draft' AND NOT EXISTS(SELECT 1 FROM etl_attempts a WHERE a.task_id=t.id) ORDER BY t.created_at DESC,t.id LIMIT ?").all(p,MAX+1);
  if(rows.length+items.length>MAX)return large();
  for(const r of rows){
    const json=String(r.plan_json);
    if(r.planProject!==p||sha(json)!==r.plan_hash)return bad();
    const plan=JSON.parse(json) as Plan,spec=definition(plan.spec);
    if(plan.projectId!==p||plan.sql!==null||plan.engine!==(spec.aggregate?'decimal-group-v1':'text-projection-v1')||
       spec.assetId!==r.input_asset_id||spec.assetVersionId!==r.input_version_id)return bad();
    const x=get(spec.assetVersionId);
    if(!same(x.pin,pin({assetId:spec.assetId,versionId:spec.assetVersionId,contentHash:plan.contentHash,schemaHash:plan.schemaHash})))return bad();
    const d=design({columns:spec.columns.map(c=>c.source),filter:spec.filter?{field:spec.filter.field,op:spec.filter.op}:null,
      sum:spec.aggregate?.sum??null,layer:layer(spec.layer)});
    if(!matchesFields(d,x.fields))return bad();
    // Names, aliases, literal filters, SQL, knowledge proofs, execution receipts and confirmation tokens never leave the source.
    const original:Original={projectId:p,taskId:id(r.id),savedAt:time(r.created_at),input:x.pin,design:d};
    items.push({original,sha256:sha(JSON.stringify(original)),mapped:{projectId:p,input:x.pin}});
  }
  if(!items.length)return null;
  verifyZip(items,assets);
  const bytes=encode(items,p);
  return {bytes,descriptor:{formatVersion:1,path:DRAFT_ARCHIVE_PATH,count:items.length,sizeBytes:bytes.length,sha256:sha(bytes)} satisfies DraftArchiveDescriptor};
}
export function restoreDraftArchive(db:DatabaseSync,s:ProjectStorage,p:string,dir:string,items:Item[],
  maps:{assetIds:Map<string,string>;versionIds:Map<string,string>}) {
  if(!items.length)return;
  if(!db.isTransaction)throw Error('Draft archive restore requires a transaction');
  const mapped=items.map(i=>{
    const v=i.mapped.input;
    return {...i,mapped:{projectId:p,input:{...v,assetId:maps.assetIds.get(v.assetId)??bad(),versionId:maps.versionIds.get(v.versionId)??bad()}}};
  });
  verify(mapped,lookup(db,p));
  const bytes=encode(mapped,p);
  writeFileSync(file(s,dir),bytes,{flag:'wx'});
  db.prepare('INSERT INTO evidence_records(id,project_id,stage,kind,uri,sha256,size_bytes,redaction,created_by,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(randomUUID(),p,'T5',KIND,FILE,sha(bytes),bytes.length,'partial','local-user',new Date().toISOString());
}
