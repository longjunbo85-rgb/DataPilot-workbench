import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { isIsoUtcDateTime } from '@datapilot/contracts';
import { AppError } from '../../errors.js';
import { digest, graph, planHash as nativePlanHash } from '../local-workflow/model.js';
import { loadRun } from '../local-workflow/store.js';
import type { ProjectStorage } from './storage.js';

export const WORKFLOW_HISTORY_PATH='history/workflow-completions.json';
export const WORKFLOW_HISTORY_BYTES=256*1024;
const K='backup.workflow-completions.v1', F='backup-workflow-completions-v1.json', WINDOW=25, MAX=100;
const order=['project.counts','metric.verify','reference.summary'] as const;
type Node={tool:typeof order[number];at:string;revision:number;receiptHash:string;dependencyHash:string|null;resultHash:string};
type Proof={projectId:string;workflowId:string;runId:string;completedAt:string;planHash:string;
  metric:{definitionId:string;revision:number;definitionHash:string};
  fingerprint:string;subjectCount:number;nodes:Node[]};
type Item={original:Proof;archiveHash:string};
export type WorkflowHistoryDescriptor={formatVersion:1;path:typeof WORKFLOW_HISTORY_PATH;sizeBytes:number;sha256:string;count:number};

const sha=(x:Buffer)=>createHash('sha256').update(x).digest('hex');
function invalid():never {throw new AppError(400,'BACKUP_INVALID','工作流回执的归属、指标版本或依赖摘要不一致');}
function tooLarge():never {throw new AppError(413,'BACKUP_TOO_LARGE','工作流归档超过 100 条或 256 KiB，未生成不完整备份');}
const strict=(x:unknown,r:RegExp)=>typeof x==='string'&&r.test(x)?x:invalid();
const id=(x:unknown)=>strict(x,/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
const hash=(x:unknown)=>strict(x,/^[a-f0-9]{64}$/);
const num=(x:unknown,lo=0,hi=Number.MAX_SAFE_INTEGER)=>typeof x==='number'&&Number.isSafeInteger(x)&&x>=lo&&x<=hi?x:invalid();
const time=(x:unknown)=>typeof x==='string'&&isIsoUtcDateTime(x)?x:invalid();
function obj(x:unknown,keys:string) {
  if(!x||typeof x!=='object'||Array.isArray(x))return invalid();
  const d=x as Record<string,unknown>,want=keys.split(' ');
  if(Object.keys(d).length!==want.length||want.some(k=>!Object.hasOwn(d,k)))return invalid();
  return d;
}
export function validateWorkflowHistoryDescriptor(x:unknown):WorkflowHistoryDescriptor|undefined {
  if(x===undefined)return;
  const d=obj(x,'formatVersion path sizeBytes sha256 count');
  if(d.formatVersion!==1||d.path!==WORKFLOW_HISTORY_PATH)return invalid();
  return {formatVersion:1,path:WORKFLOW_HISTORY_PATH,sizeBytes:num(d.sizeBytes,1,WORKFLOW_HISTORY_BYTES),
    sha256:hash(d.sha256),count:num(d.count,1,MAX)};
}
function decode(b:Buffer,count?:number):Item[] {
  let raw:unknown;
  try{raw=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(b));}catch{return invalid();}
  const o=obj(raw,'formatVersion items');
  if(o.formatVersion!==1||!Array.isArray(o.items)||!o.items.length||o.items.length>MAX||
      (count!==undefined&&count!==o.items.length))return invalid();
  const runs=new Set<string>();
  return o.items.map(x=>{
    const item=obj(x,'original archiveHash');
    const p=obj(item.original,'projectId workflowId runId completedAt planHash metric fingerprint subjectCount nodes');
    const m=obj(p.metric,'definitionId revision definitionHash');
    if(!Array.isArray(p.nodes)||p.nodes.length!==order.length)return invalid();
    let previousHash:string|null=null,previousAt='',previousRevision=1;
    const seals=new Set<string>();
    const nodes=p.nodes.map((r,i)=>{
      const node=obj(r,'tool at revision receiptHash dependencyHash resultHash');
      const at=time(node.at),revision=num(node.revision,previousRevision+1,65),receiptHash=hash(node.receiptHash);
      if(node.tool!==order[i]||at<previousAt||node.dependencyHash!==previousHash||seals.has(receiptHash))return invalid();
      const clean:Node={tool:order[i]!,at,revision,receiptHash,dependencyHash:previousHash,resultHash:hash(node.resultHash)};
      previousHash=receiptHash;previousAt=at;previousRevision=revision;seals.add(receiptHash);
      return clean;
    });
    const original:Proof={projectId:id(p.projectId),workflowId:id(p.workflowId),runId:id(p.runId),
      completedAt:time(p.completedAt),planHash:hash(p.planHash),
      metric:{definitionId:id(m.definitionId),revision:num(m.revision,1),definitionHash:hash(m.definitionHash)},
      fingerprint:hash(p.fingerprint),subjectCount:num(p.subjectCount),nodes};
    const key=original.projectId+'/'+original.runId,archiveHash=hash(item.archiveHash);
    if(runs.has(key)||original.completedAt!==previousAt||digest(original)!==archiveHash||
        nativePlanHash(original.projectId,original.metric,original.fingerprint,graph())!==original.planHash)return invalid();
    runs.add(key);
    return {original,archiveHash};
  });
}
export function decodeWorkflowHistory(b:Buffer,d:WorkflowHistoryDescriptor) {
  if(b.length!==d.sizeBytes||sha(b)!==d.sha256)return invalid();
  return decode(b,d.count);
}
const filename=(s:ProjectStorage,p:string)=>path.join(s.projectRoot(p),F);
function encode(items:Item[]){
  if(items.length>MAX)return tooLarge();
  const b=Buffer.from(JSON.stringify({formatVersion:1,items}));
  if(b.length>WORKFLOW_HISTORY_BYTES)return tooLarge();
  decode(b);
  return b;
}
export function readWorkflowHistory(db:DatabaseSync,s:ProjectStorage,p:string,dir:string) {
  const rows=db.prepare('SELECT uri,sha256,size_bytes FROM evidence_records WHERE project_id=? AND kind=? LIMIT 2').all(p,K);
  if(!rows.length)return [];
  const f=filename(s,dir),st=lstatSync(f,{throwIfNoEntry:false});
  if(rows.length!==1||rows[0]!.uri!==F||!st?.isFile()||st.isSymbolicLink()||st.nlink!==1||
      st.size!==rows[0]!.size_bytes||st.size>WORKFLOW_HISTORY_BYTES)return invalid();
  const b=readFileSync(f);
  if(b.length!==st.size||sha(b)!==rows[0]!.sha256)return invalid();
  return decode(b);
}
export function collectWorkflowHistory(db:DatabaseSync,s:ProjectStorage,p:string,dir:string,schema:number) {
  if(schema<12)return null;
  const items=readWorkflowHistory(db,s,p,dir);
  const latest=db.prepare("SELECT t.id FROM tasks t JOIN local_workflow_runs r ON r.project_id=t.project_id AND r.run_id=t.id WHERE t.project_id=? AND t.type='workflow.local.read.v1' AND t.state='verified' ORDER BY t.updated_at DESC,t.id LIMIT ?")
    .all(p,WINDOW);
  const corroborate=db.prepare("SELECT COUNT(*) AS n FROM local_workflow_receipts t JOIN project_events e ON e.project_id=t.project_id AND e.cursor=t.event_cursor AND e.task_id=t.run_id AND e.occurred_at=t.occurred_at JOIN audit_events a ON a.id=t.audit_id AND a.project_id=t.project_id AND a.subject='workflow:'||t.run_id AND a.action=e.type WHERE t.project_id=? AND t.run_id=?");
  for(const row of latest) {
    const runId=id(row.id),{run,basis}=loadRun({db},p,runId),w=run.workflow;
    const executed=run.timeline.filter(n=>n.kind==='executed');
    const checked=executed[1]?.result,reported=executed[2]?.result;
    if(run.state!=='completed'||run.nextTool!==null||run.projectId!==p||w.projectId!==p||
        corroborate.get(p,runId)?.n!==run.timeline.length||executed.length!==3||
        !checked||!('verified' in checked)||checked.verified!==true||checked.fingerprint!==w.expectedFingerprint||
        checked.differenceCount!==0||!reported||!('snapshotOnly' in reported)||reported.snapshotOnly!==true||
        !basis||reported.subjectCount!==checked.subjectCount||basis.subjectCount!==checked.subjectCount)return invalid();
    const original:Proof={projectId:p,workflowId:w.id,runId,completedAt:run.updatedAt,planHash:w.planHash,
      metric:w.metric,fingerprint:w.expectedFingerprint,subjectCount:checked.subjectCount,
      nodes:executed.map((r,i)=>{
        if(r.tool!==order[i]||r.result===null)return invalid();
        return {tool:order[i]!,at:r.at,revision:r.revision,receiptHash:r.receiptHash,
          dependencyHash:r.dependencyHash,resultHash:digest(r.result)};
      })};
    items.push({original,archiveHash:digest(original)});
  }
  if(!items.length)return null;
  const bytes=encode(items);
  return {bytes,descriptor:{formatVersion:1,path:WORKFLOW_HISTORY_PATH,sizeBytes:bytes.length,
    sha256:sha(bytes),count:items.length} satisfies WorkflowHistoryDescriptor};
}
export function restoreWorkflowHistory(db:DatabaseSync,s:ProjectStorage,p:string,dir:string,items:Item[]){
  if(!items.length)return;
  if(!db.isTransaction)throw Error('Workflow history restoration must be transactional');
  const b=encode(items);
  writeFileSync(filename(s,dir),b,{flag:'wx'});
  db.prepare('INSERT INTO evidence_records(id,project_id,stage,kind,uri,sha256,size_bytes,redaction,created_by,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(randomUUID(),p,'T9',K,F,sha(b),b.length,'partial','local-user',new Date().toISOString());
}
