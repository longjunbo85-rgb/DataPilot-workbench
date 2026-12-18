import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { isIsoUtcDateTime } from '@datapilot/contracts';
import { AppError } from '../../errors.js';
import { readExecutionPath, upstreamOrder } from '../etl/lineage-routes.js';
import type { BackupAssets } from './backup-manifest.js';
import type { ProjectStorage } from './storage.js';

export const ETL_HISTORY_PATH='history/etl-lineage.json';
export const ETL_HISTORY_BYTES=2*1024*1024;
const ETL_MAX=100;
const KIND='backup.etl-lineage.v1', FILE='backup-etl-lineage-v1.json';
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const DIGEST=/^[a-f0-9]{64}$/;
type Pin={assetId:string;versionId:string;contentHash:string;schemaHash:string};
type Roots={inputs:Pin[];output:Pin};
type Original=Roots&{projectId:string;artifactId:string;taskId:string;attemptId:string;
  executionId:string|null;kind:'single'|'join';layer:string;completedAt:string;outputRows:number};
type Item={original:Original;sha256:string;mapped:Roots};
export type EtlHistoryDescriptor={formatVersion:1;path:typeof ETL_HISTORY_PATH;count:number;sizeBytes:number;sha256:string};

const sha=(bytes:Buffer|string)=>createHash('sha256').update(bytes).digest('hex');
const id=(x:unknown):x is string=>typeof x==='string'&&UUID.test(x);
const hash=(x:unknown):x is string=>typeof x==='string'&&DIGEST.test(x);
function invalid():never {
  throw new AppError(400,'BACKUP_INVALID','ETL 历史血缘缺少输入或输出版本、校验值不一致或引用越界');
}
function limit():never {
  throw new AppError(413,'BACKUP_TOO_LARGE','ETL 历史血缘超过 100 条或 2 MiB，未生成不完整的备份');
}
function obj(x:unknown,n?:number):Record<string,unknown> {
  if(!x||typeof x!=='object'||Array.isArray(x)||(n!==undefined&&Object.keys(x).length!==n))invalid();
  return x as Record<string,unknown>;
}
function parse(b:Buffer):unknown {
  try{return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(b));}
  catch{return invalid();}
}
function pin(x:unknown):Pin {
  const {assetId,versionId,contentHash,schemaHash}=obj(x,4);
  if(!id(assetId)||!id(versionId)||!hash(contentHash)||!hash(schemaHash))invalid();
  return {assetId,versionId,contentHash,schemaHash};
}
function roots(inputs:unknown,output:unknown,count:number):Roots {
  if(!Array.isArray(inputs)||inputs.length!==count)invalid();
  const pins=inputs.map(pin), out=pin(output);
  if(new Set([out.versionId,...pins.map(p=>p.versionId)]).size!==count+1||
    new Set([out.assetId,...pins.map(p=>p.assetId)]).size!==count+1)invalid();
  return {inputs:pins,output:out};
}
function decode(raw:unknown,count?:number):Item[] {
  const {formatVersion,items}=obj(raw,2);
  if(formatVersion!==1||!Array.isArray(items)||!items.length||items.length>ETL_MAX||
      (count!==undefined&&items.length!==count))invalid();
  const outputs=new Map<string,Item>(), sources=new Set<string>();
  for(const value of items) {
    const {original:rawOriginal,sha256,mapped}=obj(value,3);
    const {projectId,artifactId,taskId,attemptId,executionId,kind,layer,completedAt,outputRows,inputs,output}=obj(rawOriginal,11);
    if(!id(projectId)||!id(artifactId)||!id(taskId)||!id(attemptId)||(kind!=='single'&&kind!=='join')||
        (kind==='join'?!id(executionId):executionId!==null)||
        typeof layer!=='string'||!['ODS','DWD','DIM','DWS','ADS'].includes(layer)||
        typeof completedAt!=='string'||!isIsoUtcDateTime(completedAt)||
        typeof outputRows!=='number'||!Number.isSafeInteger(outputRows)||outputRows<0||!hash(sha256))invalid();
    const inputCount=kind==='single'?1:2;
    const original:Original={projectId,artifactId,taskId,attemptId,executionId:executionId as string|null,
      kind,layer,completedAt,outputRows,...roots(inputs,output,inputCount)};
    if(sha(JSON.stringify(original))!==sha256)invalid();
    const rawMapped=obj(mapped,2);
    const refs=roots(rawMapped.inputs,rawMapped.output,inputCount);
    const sameContent=(a:Pin,b:Pin)=>a.contentHash===b.contentHash&&a.schemaHash===b.schemaHash;
    if(!sameContent(original.output,refs.output)||original.inputs.some((p,i)=>!sameContent(p,refs.inputs[i]!))||
        outputs.has(refs.output.versionId)||sources.has(projectId+'/'+artifactId))invalid();
    outputs.set(refs.output.versionId,{original,sha256,mapped:refs});
    sources.add(projectId+'/'+artifactId);
  }
  for(const output of outputs.keys()) {
    upstreamOrder(output,x=>outputs.get(x)?.mapped.inputs.map(p=>p.versionId)??[]);
  }
  return [...outputs.values()];
}

function manifestPins(assets:BackupAssets|undefined) {
  const index=new Map<string,Pin&{rowCount:number}>();
  for(const a of assets?.assets??[]) for(const v of a.versions??[]) {
    if(!a.sourceAssetId)invalid();
    index.set(v.id,{assetId:a.sourceAssetId,versionId:v.id,contentHash:v.contentHash,schemaHash:v.schemaHash,rowCount:v.recordCount});
  }
  return index;
}
function validateBindings(items:Item[],index:Map<string,Pin&{rowCount:number}>) {
  for(const {mapped,original} of items) {
    for(const p of [...mapped.inputs,mapped.output]) {
      const v=index.get(p.versionId);
      if(!v||v.assetId!==p.assetId||v.schemaHash!==p.schemaHash||v.contentHash!==p.contentHash)invalid();
    }
    if(index.get(mapped.output.versionId)?.rowCount!==original.outputRows)invalid();
  }
}
export function validateEtlHistoryDescriptor(raw:unknown):EtlHistoryDescriptor|undefined {
  if(raw===undefined)return;
  const {formatVersion,path:entry,count,sizeBytes,sha256}=obj(raw,5);
  if(formatVersion!==1||entry!==ETL_HISTORY_PATH||typeof count!=='number'||!Number.isInteger(count)||
      count<1||count>ETL_MAX||typeof sizeBytes!=='number'||!Number.isInteger(sizeBytes)||
      sizeBytes<1||sizeBytes>ETL_HISTORY_BYTES||!hash(sha256))invalid();
  return {formatVersion:1,path:ETL_HISTORY_PATH,count,sizeBytes,sha256};
}
export function decodeEtlHistory(bytes:Buffer,d:EtlHistoryDescriptor,assets:BackupAssets|undefined) {
  if(bytes.byteLength!==d.sizeBytes||sha(bytes)!==d.sha256)invalid();
  const items=decode(parse(bytes),d.count);
  validateBindings(items,manifestPins(assets));
  return items;
}

function dbPins(db:DatabaseSync,project:string) {
  const get=db.prepare(`SELECT v.asset_id AS assetId,v.id AS versionId,v.content_hash AS contentHash,v.schema_hash AS schemaHash,
      json_extract(v.coverage,'$.scannedRows') AS rowCount
    FROM asset_versions v JOIN assets a ON a.id=v.asset_id AND a.project_id=v.project_id
    WHERE v.project_id=? AND v.id=? AND v.status IN ('sealed','archived')`);
  return (version:string)=>{
    const row=get.get(project,version);
    if(!row||typeof row.rowCount!=='number')invalid();
    return {pin:pin({assetId:row.assetId,versionId:row.versionId,contentHash:row.contentHash,schemaHash:row.schemaHash}),
      rowCount:row.rowCount};
  };
}
function encode(items:Item[]) {
  if(items.length>ETL_MAX)limit();
  const bytes=Buffer.from(JSON.stringify({formatVersion:1,items}));
  if(bytes.byteLength>ETL_HISTORY_BYTES)limit();
  return bytes;
}
function file(storage:Pick<ProjectStorage,'projectRoot'>,directory:string){return path.join(storage.projectRoot(directory),FILE);}
export function readEtlHistory(db:DatabaseSync,storage:Pick<ProjectStorage,'projectRoot'>,project:string,directory:string):Item[] {
  const row=db.prepare('SELECT uri,size_bytes,sha256 FROM evidence_records WHERE project_id=? AND kind=? LIMIT 2')
    .all(project,KIND);
  if(!row.length)return [];
  const filename=file(storage,directory);
  const s=lstatSync(filename,{throwIfNoEntry:false});
  if(row.length!==1||row[0]!.uri!==FILE||!s?.isFile()||s.isSymbolicLink()||s.nlink!==1||
      s.size!==row[0]!.size_bytes||s.size>ETL_HISTORY_BYTES)invalid();
  const bytes=readFileSync(filename);
  if(bytes.byteLength!==row[0]!.size_bytes||sha(bytes)!==row[0]!.sha256)invalid();
  const items=decode(parse(bytes)), get=dbPins(db,project);
  const index=new Map<string,Pin&{rowCount:number}>();
  for(const {mapped} of items) for(const p of [...mapped.inputs,mapped.output]) {
    if(!index.has(p.versionId)) {
      const v=get(p.versionId);
      index.set(p.versionId,{...v.pin,rowCount:v.rowCount});
    }
  }
  validateBindings(items,index);
  return items;
}

export function collectEtlHistory(db:DatabaseSync,storage:ProjectStorage,project:string,directory:string,schema:number,
  assets:BackupAssets|undefined) {
  if(schema<6)return null;
  const refs=manifestPins(assets), saved=readEtlHistory(db,storage,project,directory);
  const ids=db.prepare('SELECT version_id FROM etl_artifacts WHERE project_id=? ORDER BY version_id LIMIT ?')
    .all(project,ETL_MAX+1);
  if(ids.length+saved.length>ETL_MAX)limit();
  if(!ids.length&&!saved.length)return null;
  const get=dbPins(db,project);
  const collected=ids.map(({version_id})=>{
    const trace=readExecutionPath(db,project,String(version_id)), step=trace.steps.at(-1);
    if(!step?.madeBy||step.versionId!==version_id)invalid();
    const link=step.madeBy;
    const inputs=link.inputVersionIds.map(i=>get(i).pin);
    const output=get(step.versionId).pin;
    const original:Original={projectId:project,artifactId:link.artifactId,taskId:link.taskId,attemptId:link.attemptId,
      executionId:link.executionId,kind:link.kind,layer:link.layer,completedAt:link.completedAt,
      outputRows:link.outputRows,inputs,output};
    return {original,sha256:sha(JSON.stringify(original)),mapped:{inputs,output}};
  });
  const items=[...saved,...collected];
  const bytes=encode(items);
  validateBindings(decode(parse(bytes)),refs);
  return {bytes,descriptor:{formatVersion:1,path:ETL_HISTORY_PATH,count:items.length,
    sizeBytes:bytes.byteLength,sha256:sha(bytes)} satisfies EtlHistoryDescriptor};
}

export function restoreEtlHistory(db:DatabaseSync,storage:ProjectStorage,project:string,directory:string,items:Item[],
  maps:{assetIds:Map<string,string>;versionIds:Map<string,string>}) {
  if(!items.length)return;
  if(!db.isTransaction)throw Error('ETL history restoration must be transactional');
  const get=dbPins(db,project);
  const migrate=(p:Pin)=>{
    const asset=maps.assetIds.get(p.assetId), version=maps.versionIds.get(p.versionId);
    if(!asset||!version)invalid();
    const restored=get(version).pin;
    if(restored.assetId!==asset||restored.contentHash!==p.contentHash||restored.schemaHash!==p.schemaHash)invalid();
    return restored;
  };
  const restored=items.map(({original,sha256,mapped})=>({original,sha256,
    mapped:{inputs:mapped.inputs.map(migrate),output:migrate(mapped.output)}}));
  const bytes=encode(restored);
  decode(parse(bytes));
  writeFileSync(file(storage,directory),bytes,{flag:'wx'});
  db.prepare('INSERT INTO evidence_records(id,project_id,stage,kind,uri,sha256,size_bytes,redaction,created_by,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(randomUUID(),project,'T6',KIND,FILE,sha(bytes),bytes.byteLength,'none','local-user',new Date().toISOString());
}
