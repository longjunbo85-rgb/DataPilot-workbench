import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { isIsoUtcDateTime } from '@datapilot/contracts';
import { AppError } from '../../errors.js';
import { MAX, digest } from '../local-training/lesson.js';
import { load, verifyReceipt } from '../local-training/store.js';
import type { ProjectStorage } from './storage.js';

export const TRAINING_HISTORY_PATH='history/training-completions.json';
export const TRAINING_HISTORY_BYTES=256*1024;
const KIND='backup.training-completions.v1', FILE='backup-training-completions-v1.json';
const WINDOW=25, LIMIT=100;
type Completion={
  projectId:string;sessionId:string;id:string;at:string;attemptCount:number;lessonHash:string;
  evidenceHash:string;receiptHash:string;finalHash:string
};
export type TrainingHistoryDescriptor={formatVersion:1;path:typeof TRAINING_HISTORY_PATH;sizeBytes:number;sha256:string;count:number};

const sha=(v:Buffer)=>createHash('sha256').update(v).digest('hex');
function invalid():never {throw new AppError(400,'BACKUP_INVALID','实训归档的原回执、证据摘要或项目归属不一致');}
function limit():never {throw new AppError(413,'BACKUP_TOO_LARGE','实训归档超过 100 条或 256 KiB，未生成不完整备份');}
function obj(v:unknown,keys:string) {
  if(!v||typeof v!=='object'||Array.isArray(v))return invalid();
  const own=v as Record<string,unknown>, wanted=keys.split(' ');
  if(Object.keys(own).length!==wanted.length||wanted.some(k=>!Object.hasOwn(own,k)))return invalid();
  return own;
}
const strict=(v:unknown,re:RegExp)=>typeof v==='string'&&re.test(v)?v:invalid();
const id=(v:unknown)=>strict(v,/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
const hash=(v:unknown)=>strict(v,/^[a-f0-9]{64}$/);
const num=(v:unknown,min:number,max:number)=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=min&&v<=max?v:invalid();
export function validateTrainingHistoryDescriptor(v:unknown):TrainingHistoryDescriptor|undefined {
  if(v===undefined)return;
  const d=obj(v,'formatVersion path sizeBytes sha256 count');
  if(d.formatVersion!==1||d.path!==TRAINING_HISTORY_PATH)return invalid();
  return {formatVersion:1,path:TRAINING_HISTORY_PATH,sizeBytes:num(d.sizeBytes,1,TRAINING_HISTORY_BYTES),
    sha256:hash(d.sha256),count:num(d.count,1,LIMIT)};
}
function decode(bytes:Buffer,count?:number):Completion[] {
  let raw:unknown;
  try {raw=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));}catch{return invalid();}
  const top=obj(raw,'formatVersion items');
  if(top.formatVersion!==1||!Array.isArray(top.items)||!top.items.length||top.items.length>LIMIT||
      (count!==undefined&&count!==top.items.length))return invalid();
  const sessions=new Set<string>(),receipts=new Set<string>();
  return top.items.map(rawItem=>{
    const a=obj(rawItem,'projectId sessionId id at attemptCount lessonHash evidenceHash receiptHash finalHash');
    const attemptCount=num(a.attemptCount,4,MAX), at=typeof a.at==='string'&&isIsoUtcDateTime(a.at)?a.at:invalid();
    const item:Completion={projectId:id(a.projectId),sessionId:id(a.sessionId),id:id(a.id),at,attemptCount,
      lessonHash:hash(a.lessonHash),evidenceHash:hash(a.evidenceHash),receiptHash:hash(a.receiptHash),finalHash:hash(a.finalHash)};
    const key=item.projectId+'/'+item.sessionId;
    // Validate the native completion seal using its original identifiers; this
    // does not make a historical proof equivalent to current grading or a signature.
    const seal=digest(['a03-completed-v1',item.projectId,item.sessionId,item.lessonHash,item.id,item.at,item.attemptCount,
      item.finalHash,item.evidenceHash]);
    if(seal!==item.receiptHash||sessions.has(key)||receipts.has(item.id))return invalid();
    sessions.add(key);receipts.add(item.id);
    return item;
  });
}
export function decodeTrainingHistory(bytes:Buffer,d:TrainingHistoryDescriptor) {
  if(bytes.length!==d.sizeBytes||sha(bytes)!==d.sha256)return invalid();
  return decode(bytes,d.count);
}
const filename=(s:ProjectStorage,dir:string)=>path.join(s.projectRoot(dir),FILE);
function encode(items:Completion[]) {
  if(items.length>LIMIT)return limit();
  const b=Buffer.from(JSON.stringify({formatVersion:1,items}));
  if(b.length>TRAINING_HISTORY_BYTES)return limit();
  decode(b);
  return b;
}
export function readTrainingHistory(db:DatabaseSync,s:ProjectStorage,project:string,dir:string) {
  const rows=db.prepare('SELECT uri,sha256,size_bytes FROM evidence_records WHERE project_id=? AND kind=? LIMIT 2').all(project,KIND);
  if(!rows.length)return [];
  const f=filename(s,dir), st=lstatSync(f,{throwIfNoEntry:false});
  if(rows.length!==1||rows[0]!.uri!==FILE||!st?.isFile()||st.isSymbolicLink()||st.nlink!==1||
      st.size!==rows[0]!.size_bytes||st.size>TRAINING_HISTORY_BYTES)return invalid();
  const b=readFileSync(f);
  if(b.length!==st.size||sha(b)!==rows[0]!.sha256)return invalid();
  return decode(b);
}
export function collectTrainingHistory(db:DatabaseSync,s:ProjectStorage,project:string,dir:string,schema:number) {
  if(schema<13)return null;
  const items=readTrainingHistory(db,s,project,dir);
  const latest=db.prepare('SELECT session_id AS sid FROM local_training_completions WHERE project_id=? ORDER BY completed_at DESC,id LIMIT ?')
    .all(project,WINDOW);
  const attachments=db.prepare("SELECT COUNT(*) AS n FROM local_training_entries t JOIN project_events e ON e.project_id=t.project_id AND e.cursor=t.event_cursor AND e.task_id=t.session_id AND e.occurred_at=t.occurred_at JOIN audit_events a ON a.id=t.audit_id AND a.project_id=t.project_id AND a.subject='training:'||t.session_id AND a.action=e.type AND a.outcome='success' WHERE t.project_id=? AND t.session_id=?");
  for(const {sid} of latest){
    const sessionId=id(sid);
    const current=load({db},project,sessionId), r=verifyReceipt(current);
    if(attachments.get(project,sessionId)?.n!==r.attemptCount+1||r.projectId!==project||r.sessionId!==sessionId)return invalid();
    const {id:recordId,at,attemptCount,lessonHash,evidenceHash,receiptHash}=r;
    items.push({projectId:project,sessionId,id:recordId,at,attemptCount,lessonHash,evidenceHash,receiptHash,finalHash:current.lastHash});
  }
  if(!items.length)return null;
  const bytes=encode(items);
  return {bytes,descriptor:{formatVersion:1,path:TRAINING_HISTORY_PATH,sizeBytes:bytes.length,
    sha256:sha(bytes),count:items.length} satisfies TrainingHistoryDescriptor};
}
export function restoreTrainingHistory(db:DatabaseSync,s:ProjectStorage,project:string,dir:string,items:Completion[]) {
  if(!items.length)return;
  if(!db.isTransaction)throw Error('Training history restoration must be transactional');
  const b=encode(items);
  writeFileSync(filename(s,dir),b,{flag:'wx'});
  db.prepare('INSERT INTO evidence_records(id,project_id,stage,kind,uri,sha256,size_bytes,redaction,created_by,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(randomUUID(),project,'T10',KIND,FILE,sha(b),b.length,'partial','local-user',new Date().toISOString());
}
