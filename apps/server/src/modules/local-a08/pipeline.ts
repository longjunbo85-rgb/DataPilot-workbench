import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import type { ErrorCode, IngestBatch, PairCertificate, PairField, PairLocation, PairQuery, PairSource } from '@datapilot/contracts';
import { LOCAL_ACTOR_ID } from '../../constants.js';
import { withReadTransaction,withTransaction } from '../../db/transaction.js';
import { AppError } from '../../errors.js';
import { repoRoot } from '../../paths.js';
import { identifier, requireProject, safeDirs, stale } from '../etl/engine.js';
import type { EtlDeps } from '../etl/service.js';
import { changeKnowledge,getKnowledgeSnapshot } from '../knowledge/service.js';
import { pairCertificate,parsePairQuery } from '../metrics/pair.js';
import { ProjectRepository } from '../projects/repository.js';
import { confirmRelationship,createCandidate,getRelationshipReference } from '../relationships/service.js';

/** The caller owns durable orchestration. This file operates only on the
 * dedicated database project explicitly registered by that orchestrator. */
export type A08Fault='missing-part'|'duplicate-dim'|'unit-drift'|'wrong-group';
type Stage='fixture'|'ingest'|'relationship'|'signature'|'verification'|'golden';
type Part={ordinal:number;name:string;rows:number;sha256:string;partitionKey:string|null;period:string|null};
export type A08SourcePin={assetId:string;versionId:string;batchId:string;contentHash:string;schemaHash:string;rows:number;
  table:string;declaredParts:number|null;parts:Part[]};
export type A08Prepared={
  projectId:string;group:number;fault:A08Fault|null;dimension:A08SourcePin;fact:A08SourcePin;
  query:PairQuery;fixtureDigest:string;
};
export type A08Assessment={nativeMatched:boolean;actualRows:number;actualAmountFen:string|null;
  positionMismatches:number;mismatchedCategories:string[]};
export type A08Diagnostic={group:number;fault:A08Fault|null;stage:Stage;nativeCheck:string;nativeCode:string;
  assessment?:A08Assessment;relation?:{id:string;leftDuplicates:number;blocked:boolean}};
export type A08MetricKind='count'|'amount';
export type A08MetricVerification={id:string;kind:A08MetricKind;unit:'行'|'分';value:string;
  byCategory:{key:string;value:string}[];fingerprint:string};
export type A08GroupVerification={
  group:number;fixtureDigest:string;fingerprint:string;traceDigest:string;elapsedMs:number;
  native:{rule:PairCertificate['rule'];versionPins:{left:PairSource;right:PairSource};scannedRows:number;independentlyMatched:true};
  metrics:A08MetricVerification[];
  trace:{masterCount:number;detailCount:number;physicalParts:{ordinal:number;period:string|null;rows:number;sha256:string}[];
    matchedPositions:number;first:{key:string;dimension:PairLocation;fact:PairLocation}[];
    digest:string};
  sources:{dimension:A08SourcePin;fact:A08SourcePin};
};
export class A08PipelineError extends AppError {
  constructor(status:number,code:ErrorCode,message:string,readonly diagnostic:A08Diagnostic,cause?:unknown) {
    super(status,code,message,{cause});this.name='A08PipelineError';
  }
}
export const A08_FIXTURE_SHA='386498d71fe77c364b40c3977a95502f80600044bd4bef9a52e9b743bd449c67';
const KIND=['missing-part','duplicate-dim','unit-drift','wrong-group'] as const;
const DIM_KEYS=['category_id','label'],FACT_KEYS=['fact_id','category_id','biz_day','amount'];
const HEX=/^[a-f0-9]{64}$/;
const sha=(x:Buffer|string)=>createHash('sha256').update(x).digest('hex');
const digest=(x:unknown)=>sha(JSON.stringify(x));
const nameFor=(k:number)=>String(k).padStart(2,'0');
const err=(k:number,fault:A08Fault|null,stage:Stage,nativeCheck:string,why:string):never=>{
  throw new A08PipelineError(422,'VALIDATION_FAILED',why,{group:k,fault,stage,nativeCheck,nativeCode:'VALIDATION_FAILED'});
};
function caught(k:number,fault:A08Fault|null,stage:Stage,check:string,cause:unknown,
    extra:Pick<A08Diagnostic,'assessment'|'relation'>={}):never{
  if(cause instanceof A08PipelineError)throw cause;
  if(cause instanceof AppError)throw new A08PipelineError(cause.statusCode,cause.code,cause.message,
    {group:k,fault,stage,nativeCheck:check,nativeCode:cause.code,...extra},cause);
  throw new A08PipelineError(503,'CONFLICT','合成案例的本地来源或核验不可用，未生成成功回执。',
    {group:k,fault,stage,nativeCheck:check,nativeCode:'CONFLICT',...extra},cause);
}
function isObj(v:unknown):v is Record<string,unknown>{return typeof v==='object'&&v!==null&&!Array.isArray(v);}
const same=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b);
function marker(d:EtlDeps,p:string){
  requireProject(d,identifier(p));
  // Project configuration can travel in a ZIP; a genuine local A08 run cannot.
  // Never permit an ordinary project, a ZIP restore or a config flag to admit writes here.
  if(d.db.prepare("SELECT 1 FROM engineering_a08_runs WHERE project_id=? LIMIT 1").get(p))return;
  const exists=d.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='engineering_a08_workflows'").get();
  if(exists&&d.db.prepare("SELECT 1 FROM engineering_a08_workflows WHERE project_id=? LIMIT 1").get(p))return;
  throw new AppError(403,'FORBIDDEN','A08 仅能使用本次创建的合成专用项目。');
}
function args(k:number,fault:A08Fault|null){
  if(!Number.isSafeInteger(k)||k<1||k>6||fault!==null&&!KIND.some(x=>x===fault)||(fault==='missing-part'&&k!==6))
    throw new AppError(400,'VALIDATION_FAILED','A08 固定为 6 组；缺时间分片只作用于第 6 组。');
}

function safeDir(f:string) {
  const s=lstatSync(f);
  if(!s.isDirectory()||s.isSymbolicLink()||path.relative(f,realpathSync.native(f)))throw Error('A08 fixture directory is not local-safe');
}
function fixtureBytes(file:string,root:string,cap:number) {
  const rel=path.relative(root,file);
  if(!rel||path.isAbsolute(rel)||rel==='..'||rel.startsWith('..'+path.sep))throw Error('A08 fixture escapes installed bundle');
  let current=root;
  for(const sub of rel.split(path.sep).slice(0,-1)){current=path.join(current,sub);safeDir(current);}
  const s=lstatSync(file);
  if(!s.isFile()||s.isSymbolicLink()||s.nlink!==1||s.size<1||s.size>cap||path.relative(file,realpathSync.native(file)))
    throw Error('A08 fixture is not a bounded regular file');
  const b=readFileSync(file);
  if(b.length!==s.size)throw Error('A08 fixture changed while reading');
  return b;
}
type FixtureFile={name:string;original:Buffer;rows:number;period:string|null;ordinal:number};
function loadFixtures(root:string,k:number,fault:A08Fault|null){
  const named=nameFor(k),dimName='dim_g'+named,factName='fact_g'+named;
  const bundle=path.resolve(root),expectedRoot=path.join(repoRoot,'fixtures','synthetic','a08');
  if(path.relative(expectedRoot,bundle))throw new AppError(403,'FORBIDDEN','A08 只读取本安装包自带的合成样例。');
  try{
    safeDir(bundle);
    const manifest=fixtureBytes(path.join(bundle,'manifest.json'),bundle,256*1024);
    if(sha(manifest)!==A08_FIXTURE_SHA)return err(k,fault,'fixture','manifest.sha256','A08 合成案例清单不是本版本已复验的原始字节。');
    const json=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(manifest)) as unknown;
    if(!isObj(json)||json.format!=='datapilot.a08.synthetic.v1'||!Array.isArray(json.groups)||json.groups.length!==6)
      return err(k,fault,'fixture','manifest','A08 合成清单结构或组数无效。');
    const group=json.groups[k-1] as unknown;
    if(!isObj(group)||group.k!==k||!isObj(group.dimension)||!isObj(group.fact)||group.dimension.table!==dimName||
      group.fact.table!==factName||!Array.isArray(group.fact.parts)||group.fact.parts.length!==(k===6?2:1))
      return err(k,fault,'fixture','manifest','A08 合成清单与固定表和分片不一致。');
    const read=(v:unknown,relative:string,rows:number,ordinal:number,period:string|null,cols:string[])=>{
      if(!isObj(v)||v.path!==relative||v.rows!==rows||typeof v.sha256!=='string'||!HEX.test(v.sha256)||
        typeof v.bytes!=='number'||(cols===FACT_KEYS&&(v.ordinal!==ordinal||(period!==null&&v.partition!==period))))
        return err(k,fault,'fixture','manifest','A08 合成文件名、行数或日期分片不一致。');
      const original=fixtureBytes(path.join(bundle,relative),bundle,256*1024);
      if(original.length!==v.bytes||sha(original)!==v.sha256)
        return err(k,fault,'fixture','checksum','A08 样例文件长度或 SHA-256 不符。');
      const text=new TextDecoder('utf-8',{fatal:true}).decode(original);
      if(!text.startsWith(cols.join(',')+'\n')||!text.endsWith('\n')||text.includes('\r')||text.split('\n').length!==rows+2)
        return err(k,fault,'fixture','csv-header','A08 样例文件表头、行数或编码不符。');
      return {name:path.basename(relative),original,rows,period,ordinal};
    };
    const dim=read(group.dimension,'dimensions/'+dimName+'.csv',4,1,null,DIM_KEYS);
    const facts=group.fact.parts.map((v,i)=>read(v,'facts/'+factName+(k===6?'_part_00'+(i+1)+'of002':'')+'.csv',
      k===6?500:1000,i+1,k===6?'2026-0'+(i+1):null,FACT_KEYS));
    return {dim,facts,dimName,factName,fixtureDigest:sha(manifest)};
  }catch(e){return caught(k,fault,'fixture','checksum',e);}
}

function injectFile(f:FixtureFile,variant:'duplicate-dim'|'wrong-group'|null) {
  if(!variant)return {...f,buffer:f.original};
  if(variant==='duplicate-dim')return {...f,rows:f.rows+1,buffer:Buffer.concat([f.original,Buffer.from('C1,反例重复维键\n')])};
  const lines=f.original.toString('utf8').split('\n');
  const a=lines[1]!.split(','),b=lines[2]!.split(',');
  if(a[1]!=='C1'||b[1]!=='C2'||a[3]===b[3])throw Error('A08 independent wrong-bin fixture has drifted');
  // Swap category, not amount or ID; each category count and the global
  // amount are unchanged. Independent golden facts/positions must detect it.
  [a[1],b[1]]=[b[1]!,a[1]!];
  lines[1]=a.join(',');lines[2]=b.join(',');
  return {...f,buffer:Buffer.from(lines.join('\n'))};
}
function importTable(d:EtlDeps,p:string,source:string,k:number,fault:A08Fault|null,table:string,
    files:(FixtureFile&{buffer:Buffer})[],declaredParts:number|null,expectedFields:string[]):A08SourcePin {
  const first=d.assets.startBatch(p,source);
  let next:IngestBatch=first;
  for(const f of files)next=d.assets.uploadFile(p,next.id,{name:f.name,relativePath:f.name,buffer:f.buffer});
  const g=next.groups[0];
  if(next.groups.length!==1||!g||!same(g.header,expectedFields))return err(k,fault,'ingest','ingest.groups','合成表的物理分组或字段映射与清单不同。');
  const result=d.assets.commitBatch(p,next.id,[{groupId:g.id,tableName:table,declaredParts,mode:'row_parts'}],LOCAL_ACTOR_ID,[g.id]);
  const item=result.assets[0];
  if(result.replayed||result.assets.length!==1||!item) return err(k,fault,'ingest','ingest.seal','未产生唯一合成封存版本。');
  const detail=d.assets.getAsset(p,item.assetId),active=detail.activeVersion;
  if(!active||active.version.id!==item.versionId||active.version.sourceBatchId!==next.id||detail.name!==table||
    detail.sourceId!==source||active.version.status!=='sealed'||active.version.coverage.declaredParts!==declaredParts||
    active.version.coverage.missingParts||!active.profileCoverage.fullScan||active.version.coverage.rejectedRows||
    active.version.coverage.unreadRanges.length||active.version.coverage.acceptedParts!==files.length||
    active.version.coverage.scannedRows!==files.reduce((n,f)=>n+f.rows,0)||!same(detail.fields.map(f=>f.name),expectedFields)||
    active.parts.length!==files.length||active.mappings.length!==expectedFields.length)
    return err(k,fault,'ingest','ingest.seal','封存资产未保留完整合成行、列映射或分片清单。');
  const parts=active.parts.map((a,i):Part=>{
    const f=files[i]!;
    if(a.ordinal!==i||a.sourceName!==f.name||a.acceptedRows!==f.rows||a.rejectedRows||
      a.sha256!==sha(f.buffer)||a.sizeBytes!==f.buffer.length||(f.period?String(f.ordinal):null)!==a.partitionKey)
      return err(k,fault,'ingest','ingest.part','封存的物理分片摘要、行数或时段与所选文件不同。');
    return {ordinal:i+1,name:f.name,rows:f.rows,sha256:a.sha256,partitionKey:a.partitionKey,period:f.period};
  });
  return {assetId:item.assetId,versionId:item.versionId,batchId:next.id,contentHash:active.version.contentHash,
    schemaHash:active.version.schemaHash,rows:active.version.coverage.scannedRows,table,declaredParts,parts};
}
function sign(d:EtlDeps,p:string,a:A08SourcePin,field:string,unit:string,prev=0):PairField{
  const identity={assetId:a.assetId,assetVersionId:a.versionId,fieldKey:field};
  const candidate=changeKnowledge(d,p,{...identity,kind:'candidate',expectedRevision:prev,definition:'A08 合成 · '+field+' · '+(unit||'关联键'),
    unit,sourceRef:'本地 A08 合成规范，不含业务数据'});
  const knowledgeId=candidate.candidates.at(-1)?.id;
  if(!knowledgeId)throw Error('A08 field candidate missing');
  const decision=changeKnowledge(d,p,{...identity,kind:'decision',expectedRevision:prev+1,candidateId:knowledgeId,
    reason:prev===0?'按人工固定合成验收模板确认字段':'故意重新签认新单位，旧指标不得自动换算'});
  return {key:field,revision:decision.revision,knowledgeId};
}

export function prepareGroup(d:EtlDeps,p:string,scope:{group:number;fault:A08Fault|null},fixtureRoot:string):A08Prepared {
  const {group:k,fault}=scope;
  args(k,fault);
  marker(d,p);
  // Native file imports finalize file promotion independently from the
  // orchestration checkpoint. An interrupted setup is reconciled, not rerun.
  if(d.db.isTransaction)throw new AppError(409,'CONFLICT','A08 导入需在已持久化准备意图之后、外层写事务之外运行。');
  const {dim,facts,dimName,factName,fixtureDigest}=loadFixtures(fixtureRoot,k,fault);
  let dimension:A08SourcePin,fact:A08SourcePin;
  try{
    const source=d.assets.createDataSource(p,{name:'A08 合成数据组 '+nameFor(k),kind:'local_file'},LOCAL_ACTOR_ID).id;
    dimension=importTable(d,p,source,k,fault,dimName,[injectFile(dim,fault==='duplicate-dim'?'duplicate-dim':null)],null,DIM_KEYS);
    const files=(fault==='missing-part'?facts.slice(0,1):facts).map((f,i)=>injectFile(f,i===0&&fault==='wrong-group'?'wrong-group':null));
    fact=importTable(d,p,source,k,fault,factName,files,k===6?2:null,FACT_KEYS);
    if(fault==='missing-part')return err(k,fault,'ingest','ingest.seal','缺片反例不应封存。未生成成功回执。');
  }catch(e){return caught(k,fault,'ingest','ingest.seal',e);}
  const field='col_category_id';
  let master:PairField,detail:PairField,amount:PairField;
  try{
    master=sign(d,p,dimension,field,'');
    detail=sign(d,p,fact,field,'');
    amount=sign(d,p,fact,'col_amount','元');
  }catch(e){return caught(k,fault,'signature','knowledge.confirmed',e);}
  const left=dimension,right=fact;
  let diag:A08Diagnostic['relation'];
  try{
    const relationDeps={...d,projects:new ProjectRepository(d.db,d.events,d.audit)};
    const created=createCandidate(relationDeps,p,{leftAssetId:left.assetId,leftVersionId:left.versionId,leftKeys:[field],
      rightAssetId:right.assetId,rightVersionId:right.versionId,rightKeys:[field],cardinality:'1:N',knowledgeIds:[master.knowledgeId,detail.knowledgeId]});
    diag={id:created.id,leftDuplicates:created.report.leftDuplicates,blocked:created.report.blocked};
    const relation=confirmRelationship(relationDeps,p,created.id,'本地 A08 合成维类到事实表 1:N');
    if(fault==='duplicate-dim'||relation.status!=='confirmed'||!relation.confirmedAt)
      return err(k,fault,'relationship','relationship.confirm','没有得到真实有效的维表 1:N 签认。');
    return {projectId:p,group:k,fault,dimension,fact,query:{relationId:relation.id,leftVersionId:left.versionId,
      rightVersionId:right.versionId,master,detail,amount},fixtureDigest};
  }catch(e){return caught(k,fault,'relationship','relationship.confirm',e,{relation:diag});}
}
function sourcePinsMatch(d:EtlDeps,p:string,quote:A08Prepared) {
  if(quote.projectId!==p||quote.query.leftVersionId!==quote.dimension.versionId||quote.query.rightVersionId!==quote.fact.versionId||
     quote.dimension.assetId===quote.fact.assetId||quote.dimension.table!=='dim_g'+nameFor(quote.group)||
     quote.fact.table!=='fact_g'+nameFor(quote.group)||!HEX.test(quote.fixtureDigest))
    stale('A08 核验请求并非当前合成项目已封存的同一组六个批次范围。');
  for(const pin of [quote.dimension,quote.fact]){
    const v=d.assets.getVersion(p,pin.versionId);
    if(!v||v.assetId!==pin.assetId||v.sourceBatchId!==pin.batchId||v.contentHash!==pin.contentHash||
      v.schemaHash!==pin.schemaHash||v.status!=='sealed'||v.coverage.scannedRows!==pin.rows||
      v.coverage.acceptedParts!==pin.parts.length||v.coverage.missingParts||v.coverage.rejectedRows)
      stale('A08 绑定版本、封存摘要或分片已变化，未用现有新版替代。');
    const rows=d.assets.listVersionParts(pin.versionId);
    if(rows.length!==pin.parts.length||rows.some((part,i)=>{
      const required=pin.parts[i]!;
      return part.ordinal+1!==required.ordinal||part.sha256!==required.sha256||part.acceptedRows!==required.rows||
        part.partitionKey!==required.partitionKey||part.sourceName!==required.name;
    }))stale('该合成版本的物理分片摘要与准备时的冻结来源不同。');
  }
}
function injectUnit(d:EtlDeps,p:string,quote:A08Prepared){
  if(quote.fault!=='unit-drift')return;
  const {fact,query}=quote,now=getKnowledgeSnapshot(d.db,p,fact.assetId,fact.versionId,query.amount.key);
  if(now.status==='confirmed'&&now.revision===query.amount.revision&&now.confirmed?.id===query.amount.knowledgeId&&now.confirmed.unit==='元')
    withTransaction(d.db,()=>sign(d,p,fact,query.amount.key,'万元',now.revision));
  const recent=getKnowledgeSnapshot(d.db,p,fact.assetId,fact.versionId,query.amount.key);
  if(recent.status!=='confirmed'||recent.revision<=query.amount.revision||recent.confirmed?.unit!=='万元')
    return err(quote.group,quote.fault,'signature','knowledge.confirmed','未能以原生字段字典证明单位已从元变为万元。');
}
function exactFen(v:string|null) {
  if(v===null)return null;
  if(!/^-?\d+\.\d{2}$/.test(v))throw Error('A08 expected exact yuan string');
  return BigInt(v.replace('.','')).toString();
}
function positions(k:number,j:number) {
  const details:PairLocation[]=[];
  for(let i=j;i<=1000;i+=4){
    if(k===6&&i>500)details.push({part:2,row:i-499});
    else details.push({part:1,row:i+1});
  }
  return details;
}
/** A second (dataset-specific) acceptance oracle. The native SQLite and
 * its independent ledger deliberately know nothing about this synthetic
 * arithmetic series. Golden amounts and physical coordinates cannot be
 * inferred from either produced result, nor are they parsed from the CSV. */
function golden(k:number,proof:PairCertificate):A08Assessment {
  let positionMismatches=0;
  const mismatchedCategories:string[]=[],locations=new Set<string>();
  for(let j=1;j<=4;j++){
    const key='C'+j,i=proof.rows.findIndex(x=>x.key===key),row=proof.rows[i],trace=proof.trace[i],ref=proof.reference[i];
    const pos=positions(k,j);
    const amountFen=String(12_450_000+25_000*j+250*k);
    if(!trace||trace.master.part!==1||trace.master.row!==j+1)positionMismatches++;
    let badPositions=0;
    for(const [n,x] of (trace?.details??[]).entries()){
      const y=pos[n],place=x.part+':'+x.row;
      if(!y||x.part!==y.part||x.row!==y.row||locations.has(place))badPositions++;
      locations.add(place);
    }
    if((trace?.details.length??0)<250)badPositions+=250-(trace?.details.length??0);
    positionMismatches+=badPositions;
    if(!row||!ref||!same(row,ref)||row.count!==250||row.measured!==250||exactFen(row.sumYuan)!==amountFen||badPositions||
      !trace||trace.master.part!==1||trace.master.row!==j+1)mismatchedCategories.push(key);
  }
  return {nativeMatched:proof.verified&&proof.differences===0&&same(proof.rows,proof.reference),
    actualRows:proof.totals.details,actualAmountFen:exactFen(proof.totals.sumYuan),positionMismatches,mismatchedCategories};
}
function samePin(s:PairSource,p:A08SourcePin) {
  return s.assetId===p.assetId&&s.versionId===p.versionId&&s.contentHash===p.contentHash&&s.schemaHash===p.schemaHash&&
    s.scannedRows===p.rows&&s.acceptedParts===p.parts.length&&s.declaredParts===p.declaredParts;
}

export function verifyGroup(d:EtlDeps,p:string,prepared:A08Prepared,metrics:readonly A08MetricKind[]):A08GroupVerification {
  const k=prepared.group,fault=prepared.fault;
  args(k,fault);marker(d,p);
  if(!Array.isArray(metrics)||metrics.length<1||metrics.length>2||new Set(metrics).size!==metrics.length||
    metrics.some(x=>x!=='count'&&x!=='amount'))
    throw new AppError(400,'VALIDATION_FAILED','仅支持本组合成计数和金额两项可独立核验的指标。');
  const start=performance.now();
  try{sourcePinsMatch(d,p,prepared);injectUnit(d,p,prepared);}
  catch(e){return caught(k,fault,'signature','knowledge.pin',e);}
  let original:ReturnType<typeof pairCertificate>;
  try{
    const run=()=>pairCertificate(d,p,prepared.query);
    original=d.db.isTransaction?run():withReadTransaction(d.db,run);
  }catch(e){return caught(k,fault,'verification','metric.pair.independent',e);}
  const {proof,fingerprint}=original;
  const assessment=golden(k,proof);
  if(!assessment.nativeMatched||proof.rows.length!==4||proof.totals.masters!==4||proof.totals.unmatched!==0||
    proof.totals.measured!==1000||assessment.actualRows!==1000||assessment.actualAmountFen!==String(50_050_000+1000*k)||
    assessment.mismatchedCategories.length||assessment.positionMismatches||
    !samePin(proof.source.left,prepared.dimension)||!samePin(proof.source.right,prepared.fact))
    throw new A08PipelineError(422,'VALIDATION_FAILED',assessment.nativeMatched?
      '原生两路计算一致，但独立金标发现分类金额、来源坐标或冻结覆盖不符，拒绝验收。':
      'A08 双路核验未一致或封存来源不符，拒绝验收。',
      {group:k,fault,stage:'golden',nativeCheck:'metric.pair.and.external-arithmetic',nativeCode:'VALIDATION_FAILED',assessment});
  // Fault paths may never be accepted even if a later implementation
  // accidentally neutralizes a failure injection.
  if(fault!==null)return err(k,fault,'golden','a08.fault-must-fail','预设的负例未造成期望的阻断，不能判作成功。');
  if(digest(proof)!==fingerprint) return err(k,fault,'verification','metric.pair.fingerprint','原生证书与其 SHA-256 不符。');
  const traceDigest=digest(proof.trace);
  const first=proof.trace.map((t,i)=>({key:proof.rows[i]!.key,dimension:t.master,fact:t.details[0]!}));
  const accepted=metrics.map((kind):A08MetricVerification=>{
    const count=kind==='count',id='A08-G'+nameFor(k)+(count?'-COUNT':'-AMOUNT');
    const body={id,kind,unit:count?'行' as const:'分' as const,
      value:count?String(proof.totals.details):exactFen(proof.totals.sumYuan)!,
      byCategory:proof.rows.map(r=>({key:r.key,value:count?String(r.count):exactFen(r.sumYuan)!}))};
    return {...body,fingerprint:digest({body,nativeFingerprint:fingerprint,traceDigest,fixtureDigest:prepared.fixtureDigest})};
  });
  return {group:k,fingerprint,traceDigest,fixtureDigest:prepared.fixtureDigest,elapsedMs:Math.round(performance.now()-start),
    native:{rule:proof.rule,versionPins:proof.source,scannedRows:proof.totals.details,independentlyMatched:true},metrics:accepted,
    trace:{masterCount:proof.totals.masters,detailCount:proof.totals.details,physicalParts:prepared.fact.parts.map(
      ({ordinal,period,rows,sha256})=>({ordinal,period,rows,sha256})),matchedPositions:proof.totals.masters+proof.totals.details,
      first,digest:traceDigest},sources:{dimension:prepared.dimension,fact:prepared.fact}};
}
/** The current signed metadata fingerprint for an exact, dedicated A08
 * project and fixed metric group. The timestamp is the underlying T4 approval,
 * not when this projection was checked. No result status or UI label is hashed. */
export type A08DependencyAsset=A08SourcePin & {
  sourceId:string;versionNumber:number;coordinateHash:string;rowStoreBytes:number;
};
export type A08DependencyField=PairField & {
  assetId:string;versionId:string;unit:string;decisionId:string;auditId:string;meaningHash:string;
};
export type A08DependencySnapshot={
  version:1;projectId:string;group:number;fixtureDigest:string;
  assets:{dimension:A08DependencyAsset;fact:A08DependencyAsset};
  fields:{master:A08DependencyField;detail:A08DependencyField;amount:A08DependencyField};
  relationship:{id:string;fingerprint:string;confirmedAt:string;auditId:string;knowledge:{id:string;revision:number}[]};
};
export type A08DependencyInspection={
  state:'current'|'reconfirm'|'blocked';fingerprint:string|null;reason:string|null;
  snapshot:A08DependencySnapshot|null;proposed:A08Prepared|null;
};
type DependencyOptions={expectedFingerprint?:string;replacementRelationId?:string};

function originalRoles(prepared:A08Prepared){
  if(prepared.fixtureDigest!==A08_FIXTURE_SHA||prepared.dimension.rows!==4||prepared.fact.rows!==1000||prepared.fault!==null||
    prepared.query.master.key!=='col_category_id'||prepared.query.detail.key!=='col_category_id'||
    prepared.query.amount.key!=='col_amount')
    stale('此旧反例、临时输入或角色不是本工作流认可的标准合成资产。不能替换为其他范围。');
}
function currentAsset(d:EtlDeps,p:string,dir:string,a:A08SourcePin,s:PairSource):A08DependencyAsset {
  const row=d.db.prepare(
    "SELECT a.source_id AS sourceId,v.version_number AS versionNumber FROM assets a "+
    "JOIN asset_versions v ON v.project_id=a.project_id AND v.asset_id=a.id AND v.id=a.active_version_id AND v.status='sealed' "+
    "JOIN data_sources ds ON ds.project_id=a.project_id AND ds.id=a.source_id AND ds.kind='local_file' AND ds.status='enabled' "+
    "WHERE a.project_id=? AND a.id=? AND v.id=?").get(p,a.assetId,a.versionId);
  if(!row||!Number.isSafeInteger(row.versionNumber)||Number(row.versionNumber)<1||
    !samePin(s,a)||s.versionNumber!==row.versionNumber||!HEX.test(s.coordinateHash))
    return stale('原封存资产不可用、非当前版本、来源已停用或坐标绑定不一致，不自动换表。');
  const dirStats=lstatSync(d.storage.derivedAbsolute(dir,a.versionId),{throwIfNoEntry:false});
  const file=lstatSync(d.storage.rowStorePaths(dir,a.versionId).rows,{throwIfNoEntry:false});
  if(!dirStats?.isDirectory()||dirStats.isSymbolicLink()||!file?.isFile()||file.isSymbolicLink()||
    file.nlink!==1||file.size<1||file.size>4*1024*1024+512*1024)
    return stale('封存行文件缺失、不可安全读取或超过范围。不能重新启用或替换原来源。');
  return {assetId:a.assetId,versionId:a.versionId,batchId:a.batchId,contentHash:a.contentHash,schemaHash:a.schemaHash,rows:a.rows,
    table:a.table,declaredParts:a.declaredParts,parts:a.parts.map(({ordinal,name,rows,sha256,partitionKey,period})=>
      ({ordinal,name,rows,sha256,partitionKey,period})),sourceId:identifier(row.sourceId),
    versionNumber:Number(row.versionNumber),coordinateHash:s.coordinateHash,rowStoreBytes:file.size};
}
/** Confirmed local decisions include the original audit. A restored decision
 * projection or a pending candidate is not a replacement authorization. */
function currentField(d:EtlDeps,p:string,a:A08SourcePin,f:PairField):A08DependencyField {
  const {assetId,versionId}=a,{key}=f;
  const current=getKnowledgeSnapshot(d.db,p,assetId,versionId,key),item=current.confirmed;
  if(current.status!=='confirmed'||!item||!Number.isSafeInteger(current.revision)||current.revision<1)
    return stale('字段 '+key+' 未签认或存在冲突。保留旧结果，不作为当前依赖。');
  const decision=d.db.prepare(
    "SELECT k.id AS decisionId,a.id AS auditId FROM t4_knowledge_events k "+
    "JOIN audit_events a ON a.project_id=k.project_id AND a.subject=k.id "+
    "AND a.action='knowledge.confirmed' AND a.outcome='success' AND a.actor_id=? "+
    "AND json_extract(a.safe_metadata,'$.eventId')=k.id AND json_extract(a.safe_metadata,'$.revision')=k.revision "+
    "WHERE k.project_id=? AND k.asset_id=? AND k.asset_version_id=? AND k.field_key=? AND k.kind='decision' "+
    "AND k.candidate_id=? AND k.revision=? ORDER BY a.seq DESC LIMIT 2")
    .all(LOCAL_ACTOR_ID,p,assetId,versionId,key,item.id,current.revision);
  if(decision.length!==1)return stale('字段 '+key+' 缺少当前项目的原签认审计；旧导入或历史记录不能授权执行。');
  return {assetId,versionId,key,knowledgeId:identifier(item.id),revision:current.revision,unit:item.unit??'',
    decisionId:identifier(decision[0]!.decisionId),auditId:identifier(decision[0]!.auditId),
    meaningHash:digest([item.definition,item.unit,item.sourceRef])};
}
const currentPin=(f:A08DependencyField):PairField=>({key:f.key,revision:f.revision,knowledgeId:f.knowledgeId});
function dependencyCheck(d:EtlDeps,p:string,prepared:A08Prepared,options:DependencyOptions):A08DependencyInspection {
  const fail=(reason:string):A08DependencyInspection=>({state:'blocked',fingerprint:null,reason,snapshot:null,proposed:null});
  try{
    marker(d,p);
    args(prepared.group,prepared.fault);originalRoles(prepared);sourcePinsMatch(d,p,prepared);
    const project=requireProject(d,p),{query,dimension,fact}=prepared;
    safeDirs(d.storage,project.directoryName);
    const master=currentField(d,p,dimension,query.master),detail=currentField(d,p,fact,query.detail),amount=currentField(d,p,fact,query.amount);
    if(master.unit!==detail.unit||master.unit!=='')
      return fail('当前维表与事实表关联键的单位不符合固定合成口径，不会换算或重新匹配字段。');
    if(amount.unit!=='元')
      return fail('当前金额签认单位为「'+(amount.unit||'未指定')+'」，固定口径只接受元。先由本人重新签认后再确认，系统不自动换算。');
    const rid=options.replacementRelationId===undefined?query.relationId:identifier(options.replacementRelationId);
    const relation=getRelationshipReference(d.db,p,rid);
    if(!relation||relation.status!=='confirmed'||relation.report.blocked||!relation.confirmedAt||
      relation.cardinality!=='1:N'||relation.window||relation.leftAssetId!==dimension.assetId||relation.rightAssetId!==fact.assetId||
      relation.leftVersionId!==dimension.versionId||relation.rightVersionId!==fact.versionId||
      !same(relation.leftKeys,[query.master.key])||!same(relation.rightKeys,[query.detail.key]))
      return fail('找不到精确的当前人工签认 1:N 关系。若关联键已重签，须在原资产和原字段上另行评估、确认关系，不能自动替代。');
    const {left,right}=relation.report.lineage;
    const knowledge=relation.knowledge.map(({id,version})=>({id,revision:version})).sort((a,b)=>a.id.localeCompare(b.id));
    const sign=[master,detail].map(f=>({id:f.knowledgeId,revision:f.revision})).sort((a,b)=>a.id.localeCompare(b.id));
    if(!same(knowledge,sign))return fail('所选关系未绑定当前的两项原关联键签认；不能继承旧关系。');
    const proof=d.db.prepare(
      "SELECT id FROM audit_events WHERE project_id=? AND subject=? AND action='relationship.confirmed' AND "+
      "outcome='success' AND actor_id=? AND json_extract(safe_metadata,'$.relationId')=? ORDER BY seq DESC LIMIT 2")
      .all(p,'relationship:'+rid,LOCAL_ACTOR_ID,rid);
    if(proof.length!==1)return fail('同一项目没有该关系的确切确认审计。只读迁入的历史关系不具备当前资格。');
    const snapshot:A08DependencySnapshot={version:1,projectId:p,group:prepared.group,fixtureDigest:prepared.fixtureDigest,
      assets:{dimension:currentAsset(d,p,project.directoryName,dimension,left),fact:currentAsset(d,p,project.directoryName,fact,right)},
      fields:{master,detail,amount},
      relationship:{id:rid,fingerprint:digest(relation),confirmedAt:relation.confirmedAt,auditId:identifier(proof[0]!.id),knowledge}};
    const fingerprint=digest(snapshot),currentQuery:PairQuery={relationId:rid,leftVersionId:dimension.versionId,rightVersionId:fact.versionId,
      master:currentPin(master),detail:currentPin(detail),amount:currentPin(amount)};
    if(!same(currentQuery,parsePairQuery(query))||options.expectedFingerprint!==undefined&&fingerprint!==options.expectedFingerprint){
      return {state:'reconfirm',fingerprint,snapshot,proposed:{...prepared,query:currentQuery},
        reason:'本组当前签认或依赖指纹与批准记录不同，旧回执只保留历史。确认相同封存资产的新签认后，才可仅重跑本组。'};
    }
    return {state:'current',fingerprint,reason:null,snapshot,proposed:null};
  }catch(e){
    if(e instanceof AppError&&[403,404,409,422].includes(e.statusCode))return fail(e.message);
    return fail('无法核对精确的本地封存依赖与坐标元数据。没有执行核验或替换来源。');
  }
}

/** Inspect without running a tool or changing task, authority, data, or
 * receipt. Native guarded execution still verifies sealed bytes and
 * coordinates, and independently calculates both SQL/ledger results. */
export function inspectGroupDependencies(d:EtlDeps,p:string,prepared:A08Prepared,options:DependencyOptions={}):A08DependencyInspection {
  if(options.expectedFingerprint!==undefined&&
    (typeof options.expectedFingerprint!=='string'||!HEX.test(options.expectedFingerprint)))
    throw new AppError(400,'VALIDATION_FAILED','需要原批准的完整依赖指纹。');
  const check=()=>dependencyCheck(d,p,prepared,options);
  return d.db.isTransaction?check():withReadTransaction(d.db,check);
}

/** Authorization and acknowledgement are the caller's separately persisted
 * workflow gates. This guard cannot repair or reconfirm by itself. */
export function verifyGuardedGroup(d:EtlDeps,p:string,prepared:A08Prepared,metrics:readonly A08MetricKind[],approvedFingerprint:string) {
  if(typeof approvedFingerprint!=='string'||!HEX.test(approvedFingerprint))
    throw new AppError(400,'VALIDATION_FAILED','缺少所选组已批准的确切依赖指纹。');
  const verify=()=>{
    const checked=inspectGroupDependencies(d,p,prepared,{expectedFingerprint:approvedFingerprint});
    if(checked.state!=='current'||checked.fingerprint!==approvedFingerprint)
      throw new A08PipelineError(409,'CONFLICT',checked.reason??'该组依赖尚未确认。',
        {group:prepared.group,fault:prepared.fault,stage:'signature',nativeCheck:'a08.dependency.guard',nativeCode:'CONFLICT'});
    const result=verifyGroup(d,p,prepared,metrics);
    // Compare native proof lineage to the original signed coordinate/content
    // evidence. No silently switched bytes, metadata-only pass, or second scan.
    if(!checked.snapshot||result.native.versionPins.left.coordinateHash!==checked.snapshot.assets.dimension.coordinateHash||
      result.native.versionPins.right.coordinateHash!==checked.snapshot.assets.fact.coordinateHash)
      stale('实际来源坐标与已确认依赖不同，不记录成功。');
    return {...result,dependencyFingerprint:approvedFingerprint};
  };
  return d.db.isTransaction?verify():withReadTransaction(d.db,verify);
}
