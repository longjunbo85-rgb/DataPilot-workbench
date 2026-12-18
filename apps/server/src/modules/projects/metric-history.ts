import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { isIsoUtcDateTime } from '@datapilot/contracts';
import { AppError } from '../../errors.js';
import { snapshot } from '../metric-registry/store.js';
import type { BackupAssets } from './backup-manifest.js';
import type { ProjectStorage } from './storage.js';

export const METRIC_HISTORY_PATH='history/metric-verifications.json';
export const METRIC_HISTORY_BYTES=512*1024;
const KIND='backup.metric-verifications.v1', FILE='backup-metric-verifications-v1.json', WINDOW=25, MAX=100;
type Pin={assetId:string;versionId:string;contentHash:string;schemaHash:string;rows:number};
type Proof={projectId:string;definitionId:string;revision:number;definitionHash:string;definedAt:string;
  receiptId:string;verifiedAt:string;fingerprint:string;status:'blocked'|'mismatch'|'teaching-only'|'matched';
  mode:'contract-grain'|'detail-join';issueCount:number;differenceCount:number;relationshipHashes:string[];inputs:Pin[]};
type Item={original:Proof;originalHash:string;mapped:{projectId:string;inputs:Pin[]}};
export type MetricHistoryDescriptor={formatVersion:1;path:typeof METRIC_HISTORY_PATH;count:number;sizeBytes:number;sha256:string};
const sha=(b:Buffer|string)=>createHash('sha256').update(b).digest('hex');
function bad():never {throw new AppError(400,'BACKUP_INVALID','指标核验回执、来源项目或封存输入版本不一致');}
function large():never {throw new AppError(413,'BACKUP_TOO_LARGE','指标核验历史超过 100 条或 512 KiB，未生成不完整备份');}
const s=(x:unknown,r:RegExp)=>typeof x==='string'&&r.test(x)?x:bad();
const id=(x:unknown)=>s(x,/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
const hash=(x:unknown)=>s(x,/^[a-f0-9]{64}$/);
const n=(x:unknown,min=0,max=Number.MAX_SAFE_INTEGER)=>typeof x==='number'&&Number.isSafeInteger(x)&&x>=min&&x<=max?x:bad();
const time=(x:unknown)=>typeof x==='string'&&isIsoUtcDateTime(x)?x:bad();
function obj(x:unknown,keys:string) {
  if(!x||typeof x!=='object'||Array.isArray(x))return bad();
  const d=x as Record<string,unknown>,want=keys.split(' ');
  if(Object.keys(d).length!==want.length||want.some(k=>!Object.hasOwn(d,k)))return bad();
  return d;
}
function pin(x:unknown):Pin {
  const p=obj(x,'assetId versionId contentHash schemaHash rows');
  return {assetId:id(p.assetId),versionId:id(p.versionId),contentHash:hash(p.contentHash),schemaHash:hash(p.schemaHash),rows:n(p.rows)};
}
function pins(x:unknown):Pin[] {
  if(!Array.isArray(x)||x.length!==3)return bad();
  const p=x.map(pin);
  if(new Set(p.map(v=>v.assetId)).size!==3||new Set(p.map(v=>v.versionId)).size!==3)return bad();
  return p;
}
const sameData=(a:Pin,b:Pin)=>a.contentHash===b.contentHash&&a.schemaHash===b.schemaHash&&a.rows===b.rows;
const same=(a:Pin,b:Pin)=>sameData(a,b)&&a.assetId===b.assetId&&a.versionId===b.versionId;
const key=(p:Proof)=>p.projectId+'/'+p.definitionId+'/'+p.revision;
function decode(b:Buffer,project:string,count?:number):Item[] {
  let data:unknown;
  try {data=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(b));} catch {return bad();}
  const d=obj(data,'formatVersion items');
  if(d.formatVersion!==1||!Array.isArray(d.items)||!d.items.length||d.items.length>MAX||
      (count!==undefined&&count!==d.items.length))return bad();
  const seen=new Set<string>(),seenReceipt=new Set<string>();
  return d.items.map(x=>{
    const item=obj(x,'original originalHash mapped');
    const p=obj(item.original,'projectId definitionId revision definitionHash definedAt receiptId verifiedAt fingerprint status mode issueCount differenceCount relationshipHashes inputs');
    const m=obj(item.mapped,'projectId inputs');
    const {status,mode}=p;
    if(status!=='blocked'&&status!=='mismatch'&&status!=='teaching-only'&&status!=='matched')return bad();
    if(mode!=='contract-grain'&&mode!=='detail-join')return bad();
    if(!Array.isArray(p.relationshipHashes)||p.relationshipHashes.length!==2||
        p.relationshipHashes[0]===p.relationshipHashes[1])return bad();
    const original:Proof={projectId:id(p.projectId),definitionId:id(p.definitionId),revision:n(p.revision,1,1000000),
      definitionHash:hash(p.definitionHash),definedAt:time(p.definedAt),receiptId:id(p.receiptId),verifiedAt:time(p.verifiedAt),
      fingerprint:hash(p.fingerprint),status,mode,issueCount:n(p.issueCount),differenceCount:n(p.differenceCount),
      relationshipHashes:p.relationshipHashes.map(hash),inputs:pins(p.inputs)};
    const mapped={projectId:id(m.projectId),inputs:pins(m.inputs)},originalHash=hash(item.originalHash);
    if(mapped.projectId!==project||seen.has(key(original))||seenReceipt.has(original.receiptId)||
       original.verifiedAt<original.definedAt||(status==='matched'&&(mode!=='contract-grain'||original.issueCount||original.differenceCount))||
       sha(JSON.stringify(original))!==originalHash||original.inputs.some((p,i)=>
         !(original.projectId===project?same:sameData)(p,mapped.inputs[i]!)))return bad();
    seen.add(key(original));seenReceipt.add(original.receiptId);
    return {original,originalHash,mapped};
  });
}
function encode(items:Item[],project:string) {
  if(items.length>MAX)return large();
  const b=Buffer.from(JSON.stringify({formatVersion:1,items}));
  if(b.length>METRIC_HISTORY_BYTES)return large();
  decode(b,project);
  return b;
}
function checkPins(items:Item[],lookup:(v:string)=>Pin) {
  for(const item of items)for(const p of item.mapped.inputs)if(!same(p,lookup(p.versionId)))bad();
}
function pinLookup(db:DatabaseSync,project:string) {
  const query=db.prepare("SELECT v.asset_id AS assetId,v.id AS versionId,v.content_hash AS contentHash,v.schema_hash AS schemaHash,json_extract(v.coverage,'$.scannedRows') AS rows FROM asset_versions v JOIN assets a ON a.id=v.asset_id AND a.project_id=v.project_id WHERE v.project_id=? AND v.id=? AND v.status IN ('sealed','archived')");
  return (v:string)=>pin(query.get(project,v));
}
function checkAssets(items:Item[],assets:BackupAssets|undefined) {
  const byId=new Map<string,Pin>();
  for(const a of assets?.assets??[])for(const v of a.versions??[])
    byId.set(v.id,pin({assetId:a.sourceAssetId,versionId:v.id,contentHash:v.contentHash,schemaHash:v.schemaHash,rows:v.recordCount}));
  checkPins(items,id=>byId.get(id)??bad());
}
export function validateMetricHistoryDescriptor(x:unknown):MetricHistoryDescriptor|undefined {
  if(x===undefined)return;
  const d=obj(x,'formatVersion path count sizeBytes sha256');
  if(d.formatVersion!==1||d.path!==METRIC_HISTORY_PATH)return bad();
  return {formatVersion:1,path:METRIC_HISTORY_PATH,count:n(d.count,1,MAX),sizeBytes:n(d.sizeBytes,1,METRIC_HISTORY_BYTES),sha256:hash(d.sha256)};
}
export function decodeMetricHistory(b:Buffer,d:MetricHistoryDescriptor,project:string,assets:BackupAssets|undefined) {
  if(b.length!==d.sizeBytes||sha(b)!==d.sha256)return bad();
  const items=decode(b,project,d.count);
  checkAssets(items,assets);
  return items;
}
const filename=(storage:Pick<ProjectStorage,'projectRoot'>,dir:string)=>path.join(storage.projectRoot(dir),FILE);
export function readMetricHistory(db:DatabaseSync,storage:Pick<ProjectStorage,'projectRoot'>,p:string,dir:string) {
  const rows=db.prepare('SELECT uri,sha256,size_bytes FROM evidence_records WHERE project_id=? AND kind=? LIMIT 2').all(p,KIND);
  if(!rows.length)return [];
  const f=filename(storage,dir),st=lstatSync(f,{throwIfNoEntry:false});
  if(rows.length!==1||rows[0]!.uri!==FILE||!st?.isFile()||st.isSymbolicLink()||st.nlink!==1||
      st.size!==rows[0]!.size_bytes||st.size>METRIC_HISTORY_BYTES)return bad();
  const b=readFileSync(f);
  if(b.length!==st.size||sha(b)!==rows[0]!.sha256)return bad();
  const items=decode(b,p);
  checkPins(items,pinLookup(db,p));
  return items;
}
export function collectMetricHistory(db:DatabaseSync,storage:ProjectStorage,p:string,dir:string,schema:number,assets:BackupAssets|undefined) {
  if(schema<8)return null;
  const items=readMetricHistory(db,storage,p,dir);
  const latest=db.prepare('SELECT definition_id AS definitionId,id FROM metric_registry_receipts WHERE project_id=? ORDER BY created_at DESC,id LIMIT ?').all(p,WINDOW);
  for(const row of latest){
    const defId=id(row.definitionId),receiptId=id(row.id);
    const {definition,report,createdAt}=snapshot(db,p,defId,receiptId);
    if(definition.projectId!==p||report.projectId!==p)return bad();
    const inputs=[report.source.subjects,report.source.contracts,report.source.receipts].map(x=>pin({
      assetId:x.assetId,versionId:x.versionId,contentHash:x.contentHash,schemaHash:x.schemaHash,rows:x.scannedRows}));
    // No rows, monetary values, freeform labels, query literals, old approvals or replay keys.
    const original:Proof={projectId:p,definitionId:defId,revision:definition.revision,definitionHash:definition.definitionHash,
      definedAt:definition.createdAt,receiptId,verifiedAt:createdAt,fingerprint:report.fingerprint,status:report.status,
      mode:report.mode,issueCount:report.issueCount,differenceCount:report.differenceCount,
      relationshipHashes:report.relationshipHashes,inputs};
    items.push({original,originalHash:sha(JSON.stringify(original)),mapped:{projectId:p,inputs}});
  }
  if(!items.length)return null;
  checkPins(items,pinLookup(db,p));
  checkAssets(items,assets);
  const bytes=encode(items,p);
  return {bytes,descriptor:{formatVersion:1,path:METRIC_HISTORY_PATH,count:items.length,sizeBytes:bytes.length,sha256:sha(bytes)} satisfies MetricHistoryDescriptor};
}
export function restoreMetricHistory(db:DatabaseSync,storage:ProjectStorage,p:string,dir:string,items:Item[],
  maps:{assetIds:Map<string,string>;versionIds:Map<string,string>}) {
  if(!items.length)return;
  if(!db.isTransaction)throw Error('Metric verification history restoration must be transactional');
  const remapped=items.map(item=>({...item,mapped:{projectId:p,inputs:item.mapped.inputs.map(o=>({
    ...o,assetId:maps.assetIds.get(o.assetId)??bad(),versionId:maps.versionIds.get(o.versionId)??bad()}))}}));
  checkPins(remapped,pinLookup(db,p));
  const b=encode(remapped,p);
  writeFileSync(filename(storage,dir),b,{flag:'wx'});
  db.prepare('INSERT INTO evidence_records(id,project_id,stage,kind,uri,sha256,size_bytes,redaction,created_by,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(randomUUID(),p,'T6',KIND,FILE,sha(b),b.length,'partial','local-user',new Date().toISOString());
}
