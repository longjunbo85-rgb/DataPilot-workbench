import {randomUUID} from 'node:crypto';
import {lstatSync,mkdirSync,realpathSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import type {A07AssetPin,A07Comparison,A07LearnerAttempt,A07LearnerCode,A07LearnerHeader,A07LearnerProgress,
  A07LearnerRows,A07Prediction,A07Row} from '@datapilot/contracts';
import {LOCAL_ACTOR_ID as actor} from '../../constants.js';
import {AppError} from '../../errors.js';
import {digest,sha,smallRead} from '../connector-lab/fixture.js';
import {identifier,invalid,object,requireProject,stale} from '../etl/engine.js';
import {runPilot} from '../pilots/routes.js';
import {manifestHash} from './fixture.js';
import type {Pipes} from './pipeline.js';

export const learnerVersion='a07-learner-v1',learnerLimit=4;
const eventType='training.a07.learner.v1',kind='training.a07.learner-attempt.private.v1',folder='a07-learner-private-v1';
const hex=/^[a-f0-9]{64}$/u;
const expectedCols=['col_receipt_id','col_amount'];
const expectedRows:A07LearnerRows=[
  {receiptId:'P01',amount:'20.00',part:1,row:2},
  {receiptId:'P02',amount:'30.00',part:1,row:3}
];
type AttemptBody={header:Omit<A07LearnerHeader,'attemptSha256'>;projectId:string;requestId:string;revision:number;
  signatureSha256:string;sql:string;predicted:A07Prediction;queryRows:A07LearnerRows};
type Entry={sequence:number;requestId:string;commandHash:string;basisSha256:string;previous:string|null;
  objectId:string;objectSha256:string;header:A07LearnerHeader;hash:string};
export type LearnerRecord={pointer:Entry;attempt:A07LearnerAttempt};
export type LearnerCommand=ReturnType<typeof learnerCommand>;

function cents(v:unknown){
  if(typeof v!=='string'||!/^[0-9]{1,12}(?:\.[0-9]{1,2})?$/u.test(v))throw new AppError(400,'VALIDATION_FAILED',
    '金额和百分比请填非负数字文本，最多两位小数；无比率填写空值。');
  return v;
}
function int(v:unknown){
  if(typeof v!=='number'||!Number.isInteger(v)||v<0||v>9)return invalid('合同和到账笔数请填写 0 到 9 的整数。');
  return v;
}
function month(v:unknown):[A07Row,A07Row]{
  if(!Array.isArray(v)||v.length!==2)return invalid('请填写 A、B 两个科研单位的完整结果。');
  function read(raw:unknown,subjectId:string):A07Row{
    const r=object(raw,['subjectId','contractCount','contractAmount','receiptCount','receiptAmount','ratePct']);
    if(r.subjectId!==subjectId)return invalid('请按 A、B 的顺序填写对应科研单位。');
    return {subjectId,contractCount:int(r.contractCount),contractAmount:cents(r.contractAmount),
      receiptCount:int(r.receiptCount),receiptAmount:cents(r.receiptAmount),ratePct:r.ratePct===null?null:cents(r.ratePct)};
  }
  return [read(v[0],'U001'),read(v[1],'U002')];
}
export function learnerCommand(raw:unknown){
  const b=object(raw,['requestId','revision','attemptCount','confirm','sql','predicted']);
  const requestId=identifier(b.requestId);
  if(b.confirm!==true||typeof b.revision!=='number'||!Number.isInteger(b.revision)||b.revision<1||b.revision>10||
    typeof b.attemptCount!=='number'||!Number.isInteger(b.attemptCount)||b.attemptCount<0||b.attemptCount>learnerLimit)
    return invalid('请读取当前保存点后，明确确认这次本机提交。');
  if(typeof b.sql!=='string'||!b.sql.trim()||Buffer.byteLength(b.sql)>1024||b.sql.includes('\0')||
    Buffer.from(b.sql).toString('utf8')!==b.sql)return invalid('请输入至多 1024 字节的受限 SELECT，不接受空白或非法文本。');
  const guess=object(b.predicted,['june','july']),predicted:A07Prediction={june:month(guess.june),july:month(guess.july)};
  const cmd={requestId,revision:b.revision,attemptCount:b.attemptCount,sql:b.sql,predicted};
  return {...cmd,commandHash:digest([learnerVersion,cmd])};
}
function exact(a:unknown,b:unknown){return digest(a)===digest(b);}
const fail=()=>stale('学员提交凭据缺失或摘要不一致。保留原记录，不自动重算或覆盖。');
const compareDecimal=(i:string,j:string)=>{
  const n=(x:string)=>{const [a,b='']=x.split('.');return BigInt(a!)*100n+BigInt(b.padEnd(2,'0'));};
  return n(i)===n(j);
};
export function markLearner(query:A07LearnerRows,p:A07Prediction,answer:A07Comparison):A07LearnerCode{
  const sorted=[...query].sort((a,b)=>a.receiptId.localeCompare(b.receiptId));
  if(!exact(sorted,expectedRows))return 'query-evidence';
  for(const k of ['june','july'] as const){
    const actual=p[k][1],want=answer[k].ledgerRows[1];
    if(!want||actual.ratePct!==null&&want.ratePct===null)return 'zero-denominator';
  }
  for(const k of ['june','july'] as const){
    const predicted=p[k],target=answer[k].ledgerRows;
    for(const [i,r] of predicted.entries()){
      const x=target[i];
      if(!x||x.subjectId!==r.subjectId)return fail();
      if(x.contractCount!==r.contractCount||!compareDecimal(x.contractAmount,r.contractAmount))return 'contract-grain';
      if(x.receiptCount!==r.receiptCount||!compareDecimal(x.receiptAmount,r.receiptAmount))return 'receipt-window';
      if(x.ratePct===null?r.ratePct!==null:r.ratePct===null||!compareDecimal(r.ratePct,x.ratePct))return 'ratio';
    }
  }
  return 'matched';
}
export async function learnerQuery(d:Pipes,p:string,pin:A07AssetPin,sql:string,signal:AbortSignal){
  const result=await runPilot(d,p,{assetId:pin.assetId,assetVersionId:pin.versionId,params:['C01'],sql},signal);
  const s=result.source;
  if(s.projectId!==p||s.assetId!==pin.assetId||s.assetVersionId!==pin.versionId||s.contentHash!==pin.contentHash||
    s.schemaHash!==pin.schemaHash||s.scannedRows!==3||result.lineage.length!==result.rows.length)
    return stale('SQL 来源不是当前已签认的三行治理到账版本。');
  if(!exact(result.columns,expectedCols))return invalid('请按「到账编号、金额」顺序输出且不多选列。');
  if(result.truncated)return invalid('查询结果不完整，不能提交截断的证据；请核对 LIMIT。');
  const queryRows:A07LearnerRows=result.rows.map((values,i)=>{
    const [receiptId,amount]=values,coord=result.lineage[i];
    if(!coord||values.length!==2||typeof receiptId!=='string'||typeof amount!=='string')return fail();
    return {receiptId,amount,part:coord.part,row:coord.row};
  });
  return {queryRows,querySha256:result.fingerprint};
}
function canonicalProject(d:Pipes,directoryName:string){
  const selected=d.storage.projectRoot(directoryName),parent=path.dirname(selected);
  const base=lstatSync(parent,{throwIfNoEntry:false});
  if(!base?.isDirectory()||base.isSymbolicLink())return fail();
  // Normalize only the configured projects root (Windows can expose an 8.3 parent alias).
  // The project component and private directory are still checked, never followed.
  return path.join(realpathSync.native(parent),directoryName);
}
function privatePath(d:Pipes,p:string,objectSha:string,create=false){
  if(!hex.test(objectSha))return fail();
  const parent=canonicalProject(d,requireProject(d,p).directoryName);
  const direct=(dir:string)=>{
    const s=lstatSync(dir,{throwIfNoEntry:false});
    if(!s?.isDirectory()||s.isSymbolicLink()||path.relative(dir,realpathSync.native(dir)))fail();
  };
  direct(parent);
  const root=path.join(parent,folder);
  if(create&&!lstatSync(root,{throwIfNoEntry:false}))mkdirSync(root);
  direct(root);
  return path.join(root,objectSha+'.json');
}
export function readLearner(d:Pipes,p:string):LearnerRecord[]{
  const rows=d.db.prepare('SELECT safe_payload AS value FROM project_events WHERE project_id=? AND type=? ORDER BY cursor LIMIT ?')
    .all(p,eventType,learnerLimit+1);
  if(rows.length>learnerLimit)return fail();
  const result:LearnerRecord[]=[];
  try {
    for(const [i,item] of rows.entries()){
      const full=JSON.parse(String(item.value)) as Entry,{hash,...pointer}=full;
      if(!hex.test(hash)||digest([p,pointer])!==hash||i+1!==pointer.sequence||
        pointer.previous!==(result.at(-1)?.pointer.hash??null)||!hex.test(pointer.objectSha256)||!hex.test(pointer.commandHash)||
        !hex.test(pointer.basisSha256)||identifier(pointer.requestId)!==pointer.requestId||identifier(pointer.objectId)!==pointer.objectId)
        return fail();
      const uri=folder+'/'+pointer.objectSha256+'.json';
      const ref=d.db.prepare('SELECT sha256,size_bytes,uri,redaction FROM evidence_records WHERE id=? AND project_id=? AND kind=?')
        .get(pointer.objectId,p,kind);
      if(!ref||ref.uri!==uri||ref.sha256!==pointer.objectSha256||ref.redaction!=='none')return fail();
      const bytes=smallRead(privatePathForRead(d,p,pointer.objectSha256));
      if(bytes.length!==ref.size_bytes||sha(bytes)!==pointer.objectSha256)return fail();
      const body=JSON.parse(bytes.toString('utf8')) as AttemptBody;
      const header={...body.header,attemptSha256:sha(bytes)};
      if(body.projectId!==p||body.requestId!==pointer.requestId||body.signatureSha256!==pointer.basisSha256||
        body.header.sequence!==pointer.sequence||!exact(header,pointer.header)||
        learnerCommand({requestId:body.requestId,revision:body.revision,attemptCount:i,confirm:true,
          sql:body.sql,predicted:body.predicted}).commandHash!==pointer.commandHash)return fail();
      result.push({pointer:full,attempt:{...header,requestId:body.requestId,sql:body.sql,predicted:body.predicted,queryRows:body.queryRows}});
    }
  }catch{return fail();}
  return result;
}
/** Archived project may read its own submission; no active asset or DB review is used on this path. */
function privatePathForRead(d:Pipes,p:string,s:string){
  const owner=d.projects.findById(p);
  if(!owner||owner.directoryName!=='project-'+p||!hex.test(s))return fail();
  const parent=canonicalProject(d,owner.directoryName);
  const root=path.join(parent,folder);
  for(const dir of [parent,root]){
    const f=lstatSync(dir,{throwIfNoEntry:false});
    if(!f?.isDirectory()||f.isSymbolicLink()||path.relative(dir,realpathSync.native(dir)))return fail();
  }
  return path.join(root,s+'.json');
}
export function progress(records:LearnerRecord[]):A07LearnerProgress{
  const latest=records.at(-1)?.pointer.header??null;
  return {mode:'learner',attemptCount:records.length,maxAttempts:learnerLimit,latest,canReveal:records.length>0,canSeal:latest?.passed===true};
}
export function storeLearner(d:Pipes,p:string,cmd:LearnerCommand,basisSha256:string,
  records:LearnerRecord[],query:Awaited<ReturnType<typeof learnerQuery>>,code:A07LearnerCode):A07LearnerAttempt{
  const sequence=records.length+1,at=new Date().toISOString();
  if(!d.db.isTransaction||sequence>learnerLimit)return fail();
  const body:AttemptBody={header:{sequence,at,passed:code==='matched',code,querySha256:query.querySha256},projectId:p,
    requestId:cmd.requestId,revision:cmd.revision,signatureSha256:basisSha256,sql:cmd.sql,predicted:cmd.predicted,queryRows:query.queryRows};
  const bytes=Buffer.from(JSON.stringify(body),'utf8'),objectSha256=sha(bytes);
  const dst=privatePath(d,p,objectSha256,true);
  // An orphan left before commit is inaccessible: reads require both the event and the private evidence row.
  try{writeFileSync(dst,bytes,{flag:'wx'});}catch(e){
    if((e as NodeJS.ErrnoException).code!=='EEXIST'||!smallRead(dst).equals(bytes))throw e;
  }
  if(!smallRead(dst).equals(bytes))return fail();
  const objectId=randomUUID(),header={...body.header,attemptSha256:objectSha256};
  d.db.prepare('INSERT INTO evidence_records(id,project_id,stage,kind,uri,sha256,size_bytes,redaction,created_by,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(objectId,p,'T10',kind,folder+'/'+objectSha256+'.json',objectSha256,bytes.length,'none',actor,at);
  const pointer:Omit<Entry,'hash'>={sequence,requestId:cmd.requestId,commandHash:cmd.commandHash,basisSha256,
    previous:records.at(-1)?.pointer.hash??null,objectId,objectSha256,header};
  d.events.append({projectId:p,taskId:null,type:eventType,safePayload:{...pointer,hash:digest([p,pointer])}});
  d.audit.append({projectId:p,actorId:actor,subject:'training.a07.learner:'+p,action:'training.a07.learner.submit',
    outcome:'success',safeMetadata:{fixtureHash:manifestHash,sequence,attemptSha256:objectSha256}});
  return {...header,requestId:body.requestId,sql:body.sql,predicted:body.predicted,queryRows:body.queryRows};
}

