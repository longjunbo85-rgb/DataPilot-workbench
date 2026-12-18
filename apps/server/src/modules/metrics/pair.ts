import type { PairCertificate, PairField, PairQuery, PairReport } from '@datapilot/contracts';
import { LOCAL_ACTOR_ID } from '../../constants.js';
import { withTransaction } from '../../db/transaction.js';
import type { AuditRepository } from '../audit/repository.js';
import { identifier, invalid, object, requireProject, safeDirs, sha, stale } from '../etl/engine.js';
import { getKnowledgeSnapshot } from '../knowledge/service.js';
import { getConfirmedRelationship } from '../relationships/service.js';
import { bind, type MetricDeps } from './bindings.js';
import { METRIC_LIMITS, reject } from './model.js';
import { computePair } from './pair-engine.js';

export type PairDeps=MetricDeps & {audit:AuditRepository};
export function parsePairQuery(body:unknown):PairQuery {
  const q=object(body,['relationId','leftVersionId','rightVersionId','master','detail','amount']);
  function pin(value:unknown):PairField {
    const f=object(value,['key','revision','knowledgeId']);
    if(typeof f.key!=='string'||!f.key||f.key!==f.key.trim()||f.key.includes('\0')||f.key.length>128||
      typeof f.revision!=='number'||!Number.isSafeInteger(f.revision)||f.revision<1) invalid('请选择已签认字段及版本。');
    return {key:f.key,revision:f.revision,knowledgeId:identifier(f.knowledgeId)};
  }
  const master=pin(q.master),detail=pin(q.detail),amount=pin(q.amount);
  if(detail.key===amount.key)invalid('明细键和金额必须是不同的字段。');
  return {relationId:identifier(q.relationId),leftVersionId:identifier(q.leftVersionId),
    rightVersionId:identifier(q.rightVersionId),master,detail,amount};
}

/** Caller holds a single transaction spanning both scans and any saved record. */
export function pairCertificate(d:PairDeps,p:string,q:PairQuery){
  safeDirs(d.storage,requireProject(d,p).directoryName);
  const r=getConfirmedRelationship(d.db,p,q.relationId);
  if(!r?.confirmedAt)stale('该关系未签认或已失效。请刷新来源后重选。');
  if(r.cardinality!=='1:N'||r.window||r.leftKeys.length!==1||r.rightKeys.length!==1||
    r.leftAssetId===r.rightAssetId||r.leftVersionId===r.rightVersionId)invalid('请选择两张不同表的单键 1:N 关系，不支持日期窗口。');
  const {left,right}=r.report.lineage;
  if(q.leftVersionId!==r.leftVersionId||q.rightVersionId!==r.rightVersionId||
    left.assetId!==r.leftAssetId||right.assetId!==r.rightAssetId||left.versionId!==r.leftVersionId||
    right.versionId!==r.rightVersionId||q.master.key!==r.leftKeys[0]||q.detail.key!==r.rightKeys[0])
    stale('所选版本或关联字段与签认关系不符，请刷新来源。');
  function resolve(side:typeof left,f:PairField) {
    const k=getKnowledgeSnapshot(d.db,p,side.assetId,side.versionId,f.key);
    if(k.status!=='confirmed'||k.revision!==f.revision||k.confirmed?.id!==f.knowledgeId)
      stale('字段签认已变化或存在冲突，请刷新来源，重新核实字段口径。');
    return k.confirmed.unit??'';
  }
  if(resolve(left,q.master)!==resolve(right,q.detail))stale('主表和明细表的键单位不同，请核实签认口径。');
  if(resolve(right,q.amount)!=='元')stale('明细金额须在当前版本签认为「元」，不做单位转换。');
  const a=bind(d,p,'master',left,[q.master.key],null);
  const b=bind(d,p,'detail',right,[q.detail.key,q.amount.key],null);
  if(a.missing.length||b.missing.length)stale('签认缺失，请重新核对。');
  const calculation=computePair(a,b);
  const {masters,details,unmatched}=calculation.totals;
  if(r.report.leftDuplicates||r.report.leftMissing||r.report.rightMissing||r.report.rightUnmatched||
    r.report.matchedPairs!==details||r.report.leftUnmatched!==unmatched||
    r.report.leftRows!==masters||r.report.rightRows!==details)stale('本次全量核对与关系诊断不一致，未生成回执。');
  const proof:PairCertificate={rule:'left-1n-yuan-v1',projectId:p,query:q,unit:'元',
    relationshipHash:sha(JSON.stringify(r)),confirmedAt:r.confirmedAt,source:{left,right},
    ...calculation,differences:0,verified:true,published:false};
  const bytes=JSON.stringify(proof);
  if(Buffer.byteLength(bytes)>METRIC_LIMITS.responseBytes-256)reject('双表回执超过 6 MiB，请缩小输入后重试。');
  const fingerprint=sha(bytes);
  return {proof,fingerprint};
}

export function verifyPair(d:PairDeps,p:string,body:unknown):PairReport {
  const q=parsePairQuery(body);
  // Same SQLite transaction as the success audit. No writes to source tables or data files.
  return withTransaction(d.db,()=>{
    const {proof,fingerprint}=pairCertificate(d,p,q);
    const {masters,details,unmatched}=proof.totals;
    const {id:auditId}=d.audit.append({projectId:p,actorId:LOCAL_ACTOR_ID,subject:'relationship:'+q.relationId,
      action:'metric.pair-checked',outcome:'success',safeMetadata:{rule:proof.rule,relationId:q.relationId,
        leftVersionId:q.leftVersionId,rightVersionId:q.rightVersionId,fingerprint,masters,details,unmatched}});
    return {...proof,fingerprint,auditId};
  });
}
