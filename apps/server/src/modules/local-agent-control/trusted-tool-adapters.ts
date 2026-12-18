import type { MetricDocumentTarget, ProjectImpactSource, ProjectImpactTarget,
  TrustedToolBinding, TrustedToolResult, TrustedToolTarget } from '@datapilot/contracts';
import { AppError } from '../../errors.js';
import { withReadTransaction, withTransaction } from '../../db/transaction.js';
import { identifier, invalid, object, requireProject, sha, stale } from '../etl/engine.js';
import type { EtlDeps } from '../etl/service.js';
import { execute as executeGroup } from '../group-metrics/service.js';
import { findDefinition, isHash, REVISION_MAX } from '../group-metrics/store.js';
import type { DocumentLibrary } from '../knowledge/documents-store.js';
import { projectImpact, projectUpstream } from '../knowledge/project-impact.js';
import { inspectMetadata } from '../metric-catalog/metadata.js';
import { ratioSource } from '../metric-catalog/service.js';
import { executePair, findPairDefinition } from '../metrics/pair-archive.js';
import { executeRatio, findRatioDefinition } from '../pair-ratio/store.js';

export const TRUSTED_TOOL_REGISTRY_VERSION=2 as const;
type VerifyTarget=Extract<TrustedToolTarget,{definition:MetricDocumentTarget}>;
type ReadTarget=Exclude<TrustedToolTarget,VerifyTarget>;
type Prepared=
  |{mode:'read';basis:string;outcome:TrustedToolResult}
  |{mode:'verify';basis:string;expectedFingerprint:string};

const isVerify=(t:TrustedToolTarget):t is VerifyTarget=>t.tool==='metric.group.verify'||
  t.tool==='metric.pair.verify'||t.tool==='metric.ratio.verify';
const oldId=(v:unknown)=>typeof v==='string'&&v.length===64?hash(v):identifier(v);
function hash(v:unknown) {
  if(!isHash(v))invalid('工具引用需要完整 SHA-256 指纹。');
  return v;
}
function revision(v:unknown,max=1e6) {
  if(typeof v!=='number'||!Number.isSafeInteger(v)||v<1||v>max)invalid('工具引用需要确切版本号。');
  return v;
}
function metricKind(v:unknown):MetricDocumentTarget['kind'] {
  if(v!=='group'&&v!=='pair'&&v!=='ratio'&&v!=='triple')invalid('只允许本项目已登记的指标类型。');
  return v;
}
function definitionOf(x:Record<string,unknown>):MetricDocumentTarget{
  const kind=metricKind(x.kind);
  const version=kind==='group'?revision(x.revision,REVISION_MAX):kind==='triple'?revision(x.revision):
    x.revision===null?null:invalid('固定双表定义不能附加或推断修订号。');
  return {kind,definitionId:identifier(x.definitionId),definitionHash:hash(x.definitionHash),revision:version};
}
function traceReference(raw:unknown):ProjectImpactTarget{
  const x=object(raw,['kind','origin','definitionId','definitionHash','revision','receiptId','fingerprint','historyId']);
  if(x.kind==='history'&&x.origin==='history'){
    object(x,['kind','origin','historyId','definitionHash','receiptId','fingerprint']);
    const base={kind:x.kind,origin:x.origin,historyId:oldId(x.historyId),definitionHash:hash(x.definitionHash)} as const;
    return x.receiptId===undefined&&x.fingerprint===undefined?base:
      {...base,receiptId:identifier(x.receiptId),fingerprint:hash(x.fingerprint)};
  }
  if(x.origin==='definition'){
    object(x,['kind','origin','definitionId','definitionHash','revision']);
    return {origin:x.origin,...definitionOf(x)};
  }
  if(x.origin==='receipt'){
    object(x,['kind','origin','definitionId','receiptId','fingerprint']);
    return {kind:metricKind(x.kind),origin:x.origin,definitionId:identifier(x.definitionId),
      receiptId:identifier(x.receiptId),fingerprint:hash(x.fingerprint)};
  }
  return invalid('只允许精确的已存定义、原回执或迁入历史引用，不能提交试算、SQL 或临时查询。');
}
function traceSource(raw:unknown):ProjectImpactSource{
  const x=object(raw,['kind','assetId','versionId','fieldKey','id','revision','sha256']);
  if(x.kind==='document'){
    object(x,['kind','id','revision','sha256']);
    return {kind:x.kind,id:identifier(x.id),revision:revision(x.revision,8),sha256:hash(x.sha256)};
  }
  if(x.kind==='relationship'){
    object(x,['kind','id']);return {kind:x.kind,id:identifier(x.id)};
  }
  if(x.kind==='field'){
    object(x,['kind','assetId','versionId','fieldKey','revision']);
    if(typeof x.fieldKey!=='string'||!x.fieldKey.length||x.fieldKey.length>128||x.fieldKey.trim()!==x.fieldKey||
      /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(x.fieldKey)||Buffer.from(x.fieldKey).toString()!==x.fieldKey)
      invalid('必须选择封存版本中的确切字段键。');
    return {kind:x.kind,assetId:identifier(x.assetId),versionId:identifier(x.versionId),fieldKey:x.fieldKey,
      ...(x.revision===undefined?{}:{revision:revision(x.revision)})};
  }
  return invalid('追溯仅支持所选字段、关系或文件原版本。');
}

export function validateTrustedTarget(raw:unknown):TrustedToolTarget{
  const b=object(raw,['tool','target','source','definition']),{tool}=b;
  if(tool==='evidence.read'){
    object(b,['tool','target']);
    return {tool,target:traceReference(b.target)};
  }
  if(tool==='impact.read'){
    if(Object.hasOwn(b,'source')){
      object(b,['tool','source']);return {tool,source:traceSource(b.source)};
    }
    object(b,['tool','target']);return {tool,target:traceReference(b.target)};
  }
  if(tool!=='metric.group.verify'&&tool!=='metric.pair.verify'&&tool!=='metric.ratio.verify')
    invalid('此版本没有允许的工具；旧计划不会获得新的执行范围。');
  object(b,['tool','definition']);
  const definition=definitionOf(object(b.definition,['kind','definitionId','definitionHash','revision']));
  if(tool==='metric.group.verify'&&definition.kind==='group'&&definition.revision!==null)
    return {tool,definition:{...definition,kind:'group',revision:definition.revision}};
  if(tool==='metric.pair.verify'&&definition.kind==='pair')
    return {tool,definition:{...definition,kind:'pair',revision:null}};
  if(tool==='metric.ratio.verify'&&definition.kind==='ratio')
    return {tool,definition:{...definition,kind:'ratio',revision:null}};
  return invalid('工具与已存定义不匹配。不执行迁入、三表或试算引用。');
}

const bound=(p:string,t:TrustedToolTarget,proof:string)=>sha(JSON.stringify({
  policy:TRUSTED_TOOL_REGISTRY_VERSION,projectId:p,tool:t.tool,target:t,proof
}));

/** Metadata only at authorization and just before execute. Exact version
 * decoders recheck the original signed pins. The verifier subsequently
 * re-reads the actual source and matches its full independent fingerprint. */
const incompleteRatio=()=>new AppError(422,'VALIDATION_FAILED',
  '这一定义的金额覆盖不完整，只能在原指标页作诊断；未新增助理回执。');

function prepareVerification(d:EtlDeps,p:string,t:VerifyTarget):Prepared{
  requireProject(d,p);
  const {definitionId:id,definitionHash,revision:rev}=t.definition;
  const validHash=(def:{projectId:string;definitionHash:string;expectedFingerprint:string})=>{
    if(def.projectId!==p||def.definitionHash!==definitionHash)
      stale('批准的是所选项目内的确切指标定义；当前指纹不符。');
    return hash(def.expectedFingerprint);
  };
  let expectedFingerprint:string;
  if(t.tool==='metric.group.verify'){
    const def=findDefinition(d.db,p,id);
    if(def.revision!==rev)stale('只能核验当前修订；旧定义可在原证据中查阅。');
    expectedFingerprint=validHash(def);
    if(inspectMetadata(d,p,{kind:'group',def}).source!=='valid')
      stale('单表封存版本、字段签认或单位已变化，请回到证据重选并试算。');
  }else if(t.tool==='metric.pair.verify'){
    const def=findPairDefinition(d,p,id);
    expectedFingerprint=validHash(def);
    if(inspectMetadata(d,p,{kind:'pair',def}).source!=='valid')
      stale('双表主从版本、已签关系或字段已变化，请重新核对。');
  }else{
    const def=findRatioDefinition(d,p,id);
    expectedFingerprint=validHash(def);
    if(ratioSource(d,p,def).source!=='valid')
      stale('双表比率的合同、流水、日期绑定或单位签认已变化，请重新核对。');
    if(d.db.prepare('SELECT 1 FROM pair_ratio_receipts WHERE project_id=? AND definition_id=? '+
      'AND fingerprint=? AND coverage_complete=0 LIMIT 1').get(p,id,expectedFingerprint))throw incompleteRatio();
  }
  return {mode:'verify',basis:bound(p,t,expectedFingerprint),expectedFingerprint};
}

function prepareRead(d:EtlDeps,library:DocumentLibrary,p:string,t:ReadTarget):Prepared{
  if(t.tool==='impact.read'&&t.source!==undefined){
    const x=projectImpact(d,library,p,{source:t.source});
    const summary=x.source.state==='missing'?'原资料缺失，仅保留原引用，不以同名新版替代。':
      '只读检查影响，显示 '+x.items.length+' 项已定位指标。';
    return {mode:'read',basis:bound(p,t,x.fingerprint),outcome:{
      kind:'impact',fingerprint:x.fingerprint,reference:null,
      summary:summary+(x.coverage.limited?'仅检查了部分范围。':'')+'没有改动定义或启动复算。'
    }};
  }
  // The upstream reader validates exact native and restored receipt bodies
  // within its read budget. It never calls verifyPair or starts a trial.
  if(!t.target)return invalid('工具缺少确切的依据引用。');
  const x=projectUpstream(d,library,p,{target:t.target});
  if(t.tool==='impact.read')return {mode:'read',basis:bound(p,t,x.fingerprint),outcome:{
    kind:'impact',fingerprint:x.fingerprint,reference:t.target,
    summary:'已只读追溯指定依据的上游。'+(x.coverage.limited?'存在未纳入的来源。':'')+'没有启动新核验。'
  }};
  const historic=t.target.origin!=='definition'||x.tree.state!=='current';
  const summary=historic?'已打开确切原证据，仅说明原口径或当时的记录，不视为新核验。':
    '已打开确切指标定义。定义来源不等于执行结果，没有新增回执。';
  // For the read-only evidence tool, lock the original proof, not today's
  // unrelated calculations or business-document metadata.
  const fingerprint=hash(x.tree.fingerprint??x.fingerprint);
  return {mode:'read',basis:bound(p,t,fingerprint),outcome:{
    kind:'evidence',fingerprint,reference:t.target,summary:summary+(x.coverage.limited?'来源展示范围有限。':'')
  }};
}

function prepare(d:EtlDeps,library:DocumentLibrary,p:string,t:TrustedToolTarget):Prepared {
  return isVerify(t)?prepareVerification(d,p,t):prepareRead(d,library,p,t);
}

export function bindTrustedTool(d:EtlDeps,library:DocumentLibrary,p:string,raw:unknown):TrustedToolBinding{
  const t=validateTrustedTarget(raw),id=identifier(p);
  const read=()=>({fingerprint:prepare(d,library,id,t).basis});
  return d.db.isTransaction?read():withReadTransaction(d.db,read);
}

function verification(p:string,t:VerifyTarget,original:string,proof:{
  id:string;projectId:string;definitionId:string;definitionHash:string;fingerprint:string;
},summary:string,createdReceipt:boolean):TrustedToolResult{
  if(proof.projectId!==p||proof.definitionId!==t.definition.definitionId||proof.definitionHash!==t.definition.definitionHash||
    proof.fingerprint!==original)stale('新回执与批准的项目、定义或复算指纹不同。');
  const fp=hash(proof.fingerprint);
  return {kind:'verification',fingerprint:fp,summary,createdReceipt,reference:{
    kind:t.definition.kind,origin:'receipt',definitionId:proof.definitionId,receiptId:identifier(proof.id),fingerprint:fp
  }};
}

/** Call only from the v2 authorized state transition below its project,
 * generation, nonce, allowance and CAS gates. There is no route to bypass
 * them. Native durable writes join the same main SQLite transaction;
 * the savepoint also rolls back a domain write if postflight rejects it. */
export function invokeTrustedTool(d:EtlDeps,library:DocumentLibrary,p:string,raw:unknown,operationId:string,
    expectedBinding:string):TrustedToolResult{
  if(!d.db.isTransaction)throw new AppError(409,'CONFLICT','必须在已确认的受控执行事务内打开工具。');
  const t=validateTrustedTarget(raw),id=identifier(p),requestId=identifier(operationId);
  const expected=hash(expectedBinding),snapshot=prepare(d,library,id,t);
  if(snapshot.basis!==expected)
    stale('工具授权时所见的版本、指纹或范围已变化，请重新创建授权。');
  if(snapshot.mode==='read')return snapshot.outcome;
  if(!isVerify(t))return invalid('工具执行范围不一致。');
  return withTransaction(d.db,()=>{
    const {definitionId,definitionHash,revision}=t.definition;
    const payload={requestId,definitionHash};
    if(t.tool==='metric.group.verify'){
      const {receipt,created}=executeGroup(d,p,definitionId,{...payload,revision});
      return verification(p,t,snapshot.expectedFingerprint,{id:receipt.id,projectId:receipt.definition.projectId,
        definitionId:receipt.definitionId,definitionHash:receipt.definition.definitionHash,fingerprint:receipt.fingerprint},
        created?'封存单表按两路复算一致，已新增回执。':'已按原口径复核，使用该修订的既有回执，未重复归档。',created);
    }
    if(t.tool==='metric.pair.verify'){
      const x=executePair(d,p,definitionId,payload);
      return verification(p,t,snapshot.expectedFingerprint,x.receipt.summary,x.created?
        '按原签认关系完成双表主从独立复算，已新增回执。':'原双表核验回执可查，未重复归档。',x.created);
    }
    const x=executeRatio(d,p,definitionId,payload);
    if(!x.receipt.report.coverageComplete)throw incompleteRatio();
    return verification(p,t,snapshot.expectedFingerprint,x.receipt.summary,
      '按原签认关系完成双表回款率复算，金额覆盖完整。'+(x.created?'已新增回执。':'未重复归档。'),x.created);
  });
}
