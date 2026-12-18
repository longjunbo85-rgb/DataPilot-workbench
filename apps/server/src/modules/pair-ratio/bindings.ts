import {lstatSync} from 'node:fs';
import {PAIR_RATIO_RULE,type PairRatioPin,type PairRatioQuery,type PairRatioInput,type PairRatioReport, type PairSource}
  from '@datapilot/contracts';
import {AppError} from '../../errors.js';
import {withReadTransaction} from '../../db/transaction.js';
import {identifier,invalid,object,requireProject,safeDirs,sha,stale} from '../etl/engine.js';
import type {EtlDeps} from '../etl/service.js';
import {getKnowledgeSnapshot} from '../knowledge/service.js';
import {bind,bindingHeader,type MetricDeps} from '../metrics/bindings.js';
import {checkPeriod,METRIC_LIMITS,reject} from '../metrics/model.js';
import {getConfirmedRelationship} from '../relationships/service.js';
import {computePairRatio} from './engine.js';

const timeBudget=4500;
export function ratioDeadline(){
  const deadline=performance.now()+timeBudget;
  return ()=>{
    if(performance.now()>deadline)throw new AppError(422,'VALIDATION_FAILED',
      '双表回款率读取或复算超过 4.5 秒，未保存结果。请缩小封存输入后重试。');
  };
}

export function parsePairRatioQuery(body:unknown):PairRatioQuery {
  const x=object(body,[
    'rule','relationId','leftVersionId','rightVersionId','contractKey','contractAmount','contractDate','group',
    'receiptKey','receiptId','receiptAmount','receiptDate','from','asOf','noReceipts'
  ]);
  if(x.rule!==PAIR_RATIO_RULE||(x.noReceipts!=='missing'&&x.noReceipts!=='confirmed-zero'))
    invalid('请指定双表回款率规则，并明确期间无流水是否按未到账处理');
  const {from,asOf}=x;
  if(typeof from!=='string'||typeof asOf!=='string')invalid('请使用上海自然日 YYYY-MM-DD');
  checkPeriod({from,asOf,mode:'contract-grain',activeValue:null});
  const pin=(v:unknown):PairRatioPin=>{
    const f=object(v,['key','revision','knowledgeId']);
    if(typeof f.key!=='string'||!f.key||f.key!==f.key.trim()||f.key.length>128||
      f.key.includes('\0')||typeof f.revision!=='number'||!Number.isSafeInteger(f.revision)||f.revision<1)
      invalid('所有合同、流水和日期字段必须有当前签认版本');
    return {key:f.key,revision:f.revision,knowledgeId:identifier(f.knowledgeId)};
  };
  const contractKey=pin(x.contractKey),contractAmount=pin(x.contractAmount),contractDate=pin(x.contractDate),
    group=x.group===null?null:pin(x.group),receiptKey=pin(x.receiptKey),receiptId=pin(x.receiptId),
    receiptAmount=pin(x.receiptAmount),receiptDate=pin(x.receiptDate);
  const left=[contractKey,contractAmount,contractDate,...(group?[group]:[])];
  if(new Set(left.map(v=>v.key)).size!==left.length||new Set([receiptKey,receiptId,receiptAmount,receiptDate].map(v=>v.key)).size!==4)
    invalid('同一张表的关联键、业务 ID、金额、日期和分组字段不能复用');
  const leftVersionId=identifier(x.leftVersionId),rightVersionId=identifier(x.rightVersionId);
  if(leftVersionId===rightVersionId)invalid('合同表与回款流水表必须不同');
  return {rule:PAIR_RATIO_RULE,relationId:identifier(x.relationId),leftVersionId,rightVersionId,contractKey,contractAmount,
    contractDate,group,receiptKey,receiptId,receiptAmount,receiptDate,from,asOf,noReceipts:x.noReceipts};
}
export function ratioFields(q:PairRatioQuery){
  return {left:[q.contractKey,q.contractAmount,q.contractDate,...(q.group?[q.group]:[])],
    right:[q.receiptKey,q.receiptId,q.receiptAmount,q.receiptDate]};
}

const matching=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b);
/** No receipt body and no original data read. Still verifies all current signed roles and headers. */
export function ratioLayout(d:MetricDeps,p:string,q:PairRatioQuery) {
  const dir=requireProject(d,p).directoryName;
  safeDirs(d.storage,dir);
  const r=getConfirmedRelationship(d.db,p,q.relationId);
  if(!r?.confirmedAt)stale('合同与回款关联未签认、已失效或不可访问');
  if(r.cardinality!=='1:N'||r.window||r.leftKeys.length!==1||r.rightKeys.length!==1||r.leftAssetId===r.rightAssetId)
    invalid('请选择合同到流水的一条无关系日期窗的单键 1:N 签认关系');
  const {left,right}=r.report.lineage;
  if(q.leftVersionId!==r.leftVersionId||q.rightVersionId!==r.rightVersionId||left.assetId!==r.leftAssetId||right.assetId!==r.rightAssetId||
    left.versionId!==r.leftVersionId||right.versionId!==r.rightVersionId||q.contractKey.key!==r.leftKeys[0]||
    q.receiptKey.key!==r.rightKeys[0])stale('合同主键、流水关联键或封存版本与签认关系不一致');
  const fields=ratioFields(q);
  function signed(e:PairSource,f:PairRatioPin) {
    const s=getKnowledgeSnapshot(d.db,p,e.assetId,e.versionId,f.key);
    if(s.status!=='confirmed'||s.confirmed?.id!==f.knowledgeId||s.revision!==f.revision)
      stale('字段「'+f.key+'」签认已变化、冲突或缺失，请重新核对');
    return s.confirmed.unit;
  }
  const a=fields.left.map(f=>signed(left,f)),b=fields.right.map(f=>signed(right,f));
  if(a[0]!==b[0])stale('合同主键和流水关联键必须使用相同单位');
  if(a[1]!=='元'||b[2]!=='元')stale('合同及实收金额均须签认为「元」，不做自动换算');
  const cols={left:fields.left.map(f=>f.key),right:fields.right.map(f=>f.key)};
  bindingHeader(d,p,'master',left,cols.left,null);
  bindingHeader(d,p,'detail',right,cols.right,null);
  return {dir,source:{left,right},cols,relationshipHash:sha(JSON.stringify(r)),confirmedAt:r.confirmedAt};
}

function rowTokens(d:MetricDeps,dir:string,source:{left:PairSource;right:PairSource}) {
  return [source.left,source.right].map(v=>{
    const f=d.storage.rowStorePaths(dir,v.versionId).rows,st=lstatSync(f,{bigint:true,throwIfNoEntry:false});
    if(!st?.isFile()||st.isSymbolicLink()||st.nlink!==1n)stale('封存行数据不可访问、或已移动');
    return [st.dev,st.ino,st.size,st.mtimeNs,st.ctimeNs].map(v=>String(v)).join(':');
  });
}
export function checkPairRatio(d:MetricDeps,p:string,q:PairRatioQuery,guard=ratioDeadline()) {
  const capture=()=>{
    const view=ratioLayout(d,p,q),before=rowTokens(d,view.dir,view.source),
      left=bind(d,p,'master',view.source.left,view.cols.left,null,guard),
      right=bind(d,p,'detail',view.source.right,view.cols.right,null,guard);
    if(left.missing.length||right.missing.length)stale('签认缺失，请先核对字段对应关系');
    const input:PairRatioInput={
      contracts:left.rows.map(([key,amount,day,group],i)=>({key:key!,amount:amount!,day:day!,group:q.group?group!:null,coordinate:left.coordinates[i]!})),
      receipts:right.rows.map(([contractKey,key,amount,day],i)=>({key:key!,contractKey:contractKey!,amount:amount!,day:day!,coordinate:right.coordinates[i]!}))
    };
    const tokens=rowTokens(d,view.dir,view.source);
    if(!matching(before,tokens))stale('采集双表期间封存文件已变化，本次未计算');
    return {view,input,tokens};
  };
  const {view,input,tokens} = d.db.isTransaction?capture():withReadTransaction(d.db,capture);
  // Calculation runs 2 ways on the copied rows, not under a write transaction.
  const result=computePairRatio(input,q,guard);
  guard();
  const base:Omit<PairRatioReport,'fingerprint'>={rule:PAIR_RATIO_RULE,zone:'Asia/Shanghai',projectId:p,query:q,
    source:view.source,relationshipHash:view.relationshipHash,confirmedAt:view.confirmedAt,...result,published:false};
  const json=JSON.stringify(base);
  if(Buffer.byteLength(json)>METRIC_LIMITS.responseBytes-128)reject('双表比率回执超过 6 MiB，不会截断结果');
  return {report:{...base,fingerprint:sha(json)},tokens};
}

/** Caller holds the short write lock; no data scans, no second compute. */
export function recheckPairRatioCommit(d:EtlDeps,p:string,frozen:ReturnType<typeof checkPairRatio>) {
  const {report,tokens}=frozen;
  const read=ratioLayout(d,p,report.query);
  if(read.relationshipHash!==report.relationshipHash||read.confirmedAt!==report.confirmedAt||
    !matching(read.source,report.source)||!matching(rowTokens(d,read.dir,read.source),tokens))
    stale('提交前封存输入或签认已变化，本次未保存。');
}
