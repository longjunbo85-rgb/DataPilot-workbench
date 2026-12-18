import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { isIsoUtcDateTime } from '@datapilot/contracts';
import { AppError } from '../../errors.js';
import { exportStoredPublication, publicationCertificate } from '../metric-publication/service.js';
import type { ProjectStorage } from './storage.js';

const KIND = 'backup.metric-publication.archive.v1';
export const HISTORY_PATH = 'history/metric-publications.json';
export const MAX_HISTORY_BYTES = 10 * 1024 * 1024;
const MAX_COUNT = 100;
const HASH = /^[a-f0-9]{64}$/;
const ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
type Entry = ReturnType<typeof exportStoredPublication>;
export interface HistoryDescriptor {
  formatVersion: 1; path: typeof HISTORY_PATH; count: number; sizeBytes: number; sha256: string;
}
type Saved = {id:string; uri:string; size_bytes:number; sha256:string};

export const historyHash = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
function invalid():never {
  throw new AppError(400,'BACKUP_INVALID','历史指标归档缺失或校验不一致');
}
function overflow():never {
  throw new AppError(413,'BACKUP_TOO_LARGE','历史指标归档超过 100 条或 10 MiB，未生成不完整的备份');
}
function object(input:unknown):Record<string,unknown> {
  if (input===null || typeof input!=='object' || Array.isArray(input)) invalid();
  return input as Record<string,unknown>;
}
const isId = (v:unknown):v is string => typeof v==='string' && ID.test(v);
const isHash = (v:unknown):v is string => typeof v==='string' && HASH.test(v);
function parse(data:Buffer):unknown {
  try { return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(data)); }
  catch { return invalid(); }
}

function validateEntry(raw:unknown):Entry {
  const r=object(raw);
  const {id,projectId,definitionId,receiptId,revision,definitionHash,fingerprint,reviewHash,actorId,
    reason,publishedAt,archiveHash,archiveJson,publicationHash}=r;
  if (Object.keys(r).length!==14 || !isId(id)||!isId(projectId)||!isId(definitionId)||!isId(receiptId)||
      typeof revision!=='number'||!Number.isSafeInteger(revision)||revision<1||
      !isHash(definitionHash)||!isHash(fingerprint)||!isHash(reviewHash)||!isHash(archiveHash)||!isHash(publicationHash)||
      actorId!=='local-user'||typeof reason!=='string'||!reason.trim()||reason.length>300||
      typeof publishedAt!=='string'||!isIsoUtcDateTime(publishedAt)||
      typeof archiveJson!=='string'||Buffer.byteLength(archiveJson)>6*1024*1024+65536||
      historyHash(archiveJson)!==archiveHash) invalid();
  const out={id,projectId,definitionId,receiptId,revision,definitionHash,fingerprint,reviewHash,actorId,
    reason,publishedAt,archiveHash,archiveJson,publicationHash};
  if (publicationCertificate(out)!==publicationHash) invalid();
  const rawArchive=object(parse(Buffer.from(archiveJson)));
  const def=object(rawArchive.definition), review=object(rawArchive.review), report=object(rawArchive.report);
  if (def.id!==definitionId||def.projectId!==projectId||def.revision!==revision||def.definitionHash!==definitionHash||
      typeof def.name!=='string'||def.name.length>200||review.receiptId!==receiptId||review.reviewHash!==reviewHash||
      review.fingerprint!==fingerprint||report.projectId!==projectId||report.fingerprint!==fingerprint||
      report.mode!=='contract-grain'||report.status!=='matched'||report.verified!==true||
      report.eligibleForReview!==true||report.differenceCount!==0||report.issueCount!==0||
      !Array.isArray(report.missingSignatures)||report.missingSignatures.length!==0||
      !Array.isArray(report.rows)||!report.rows.length) invalid();
  return out;
}

export function validateHistoryDescriptor(raw:unknown):HistoryDescriptor|undefined {
  if (raw===undefined) return undefined;
  const {formatVersion,path: entry,count,sizeBytes,sha256}=object(raw);
  if(formatVersion!==1 || entry!==HISTORY_PATH || typeof count!=='number' ||
      !Number.isInteger(count) || count<1 || count>MAX_COUNT ||
      typeof sizeBytes!=='number'||!Number.isInteger(sizeBytes)||sizeBytes<1||
      sizeBytes>MAX_HISTORY_BYTES||!isHash(sha256)) invalid();
  return {formatVersion:1,path:HISTORY_PATH,count,sizeBytes,sha256};
}

export function decodeHistory(data:Buffer,descriptor:HistoryDescriptor):Entry[] {
  if(data.byteLength!==descriptor.sizeBytes||historyHash(data)!==descriptor.sha256) invalid();
  const {formatVersion,items}=object(parse(data));
  if(formatVersion!==1||!Array.isArray(items)||items.length!==descriptor.count) invalid();
  const seen = new Set<string>();
  return items.map(value=>{
    const item=validateEntry(value);
    const key=item.projectId+'/'+item.id;
    if(seen.has(key)) invalid();
    seen.add(key);
    return item;
  });
}

function folder(storage:ProjectStorage,directory:string) {
  return path.join(storage.projectRoot(directory),'backup-publication-history');
}
function name(id:string) {
  if(!isId(id)) invalid();
  return id+'.json';
}
function readSaved(root:string,row:Saved) {
  if(row.uri!==name(row.id)||row.size_bytes<1||row.size_bytes>MAX_HISTORY_BYTES) invalid();
  const file=path.join(root,row.uri), dirInfo=lstatSync(root,{throwIfNoEntry:false}), stats=lstatSync(file,{throwIfNoEntry:false});
  if(!dirInfo?.isDirectory()||dirInfo.isSymbolicLink()||!stats?.isFile()||stats.isSymbolicLink()||
     stats.nlink!==1||stats.size!==row.size_bytes) invalid();
  const data=readFileSync(file);
  if(data.byteLength!==row.size_bytes||historyHash(data)!==row.sha256) invalid();
  return {data,item:validateEntry(parse(data))};
}
function rows(db:DatabaseSync,projectId:string) {
  return db.prepare('SELECT id,uri,sha256,size_bytes FROM evidence_records WHERE project_id=? AND kind=? ORDER BY created_at,id LIMIT ?')
    .all(projectId,KIND,MAX_COUNT+1) as unknown as Saved[];
}

export function collectPublicationHistory(db:DatabaseSync,storage:ProjectStorage,projectId:string,directory:string,schema:number) {
  if(schema<9) return null;
  const originals=db.prepare('SELECT id,archive_bytes FROM metric_local_publications WHERE project_id=? ORDER BY published_at,id LIMIT ?')
    .all(projectId,MAX_COUNT+1);
  const copies=rows(db,projectId);
  if(originals.length+copies.length>MAX_COUNT ||
      originals.reduce((sum,row)=>sum+Number(row.archive_bytes),0)+copies.reduce((sum,row)=>sum+row.size_bytes,0)>MAX_HISTORY_BYTES) overflow();
  const items=[
    ...originals.map(row=>validateEntry(exportStoredPublication(db,projectId,String(row.id)))),
    ...copies.map(row=>readSaved(folder(storage,directory),row).item)
  ];
  if(!items.length) return null;
  const data=Buffer.from(JSON.stringify({formatVersion:1,items}));
  if(data.byteLength>MAX_HISTORY_BYTES) overflow();
  const descriptor:HistoryDescriptor={formatVersion:1,path:HISTORY_PATH,count:items.length,sizeBytes:data.byteLength,sha256:historyHash(data)};
  return {data,descriptor};
}

export function savePublicationHistory(db:DatabaseSync,storage:ProjectStorage,projectId:string,directory:string,items:Entry[]) {
  if(!items.length) return;
  if(!db.isTransaction) throw Error('History restore must be transactional');
  const root=folder(storage,directory);
  mkdirSync(root,{recursive:false});
  const insert=db.prepare('INSERT INTO evidence_records(id,project_id,stage,kind,uri,sha256,size_bytes,redaction,created_by,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)');
  for(const item of items) {
    const id=randomUUID(), uri=name(id), data=Buffer.from(JSON.stringify(item));
    writeFileSync(path.join(root,uri),data,{flag:'wx'});
    insert.run(id,projectId,'T6',KIND,uri,historyHash(data),data.byteLength,'none','local-user',new Date().toISOString());
  }
}

export function listPublicationHistory(db:DatabaseSync,storage:ProjectStorage,projectId:string,directory:string) {
  const saved=rows(db,projectId);
  if(saved.length>MAX_COUNT || saved.reduce((sum,row)=>sum+row.size_bytes,0)>MAX_HISTORY_BYTES) overflow();
  return saved.map(row=>{
    const {item}=readSaved(folder(storage,directory),row);
    const archive=object(parse(Buffer.from(item.archiveJson)));
    const def=object(archive.definition), report=object(archive.report);
    return {id:row.id,sourceProjectId:item.projectId,sourcePublicationId:item.id,name:String(def.name),
      publishedAt:item.publishedAt,revision:item.revision,publicationHash:item.publicationHash,
      rowCount:(report.rows as unknown[]).length};
  });
}

export function downloadPublicationHistory(db:DatabaseSync,storage:ProjectStorage,projectId:string,directory:string,id:string) {
  const row=db.prepare('SELECT id,uri,sha256,size_bytes FROM evidence_records WHERE project_id=? AND kind=? AND id=?')
    .get(projectId,KIND,id) as Saved|undefined;
  if(!row) throw new AppError(404,'ROUTE_NOT_FOUND','找不到本项目的历史指标归档');
  return readSaved(folder(storage,directory),row).data;
}
