import { useState, type ReactNode } from 'react';
import type { PairLocation, PairQuery, PairReport, PairRow, PairDefinition, PairReceipt, PairReceiptSummary } from '@datapilot/contracts';
import { saveGroupJson } from './GroupMetricProof';
import { Button } from '../components/ui/Button';
import { MetricEvidenceButton } from './MetricEvidence';
import type { Relation } from './knowledgeTypes';

const hash=/^[a-f0-9]{64}$/;
const coordinate=(v:PairLocation)=>Number.isSafeInteger(v?.part)&&Number.isSafeInteger(v?.row)&&v.part>0&&v.row>0;
const validCount=(n:number)=>Number.isSafeInteger(n)&&n>=0&&n<=5000;
const safeMoney=(x:string|null,n:number)=>n===0?x===null:typeof x==='string'&&/^-?(?:0|[1-9]\d{0,39})\.\d\d$/.test(x)&&x!=='-0.00';
function refuse():never{throw new Error('回执内容、复算或版本指纹不一致，请刷新来源并重新核对。');}
type ExpectedRelation=Pick<Relation,'leftAssetId'|'rightAssetId'>&{report:Pick<Relation['report'],'leftRows'|'rightRows'|'leftUnmatched'>};
export async function validatePair(report:PairReport,base:string,q:PairQuery,r:ExpectedRelation) {
  const {auditId,fingerprint,...proof}=report;
  const {rows,reference,trace,totals,source}=proof;
  if(proof.rule!=='left-1n-yuan-v1'||base!=='/projects/'+proof.projectId||proof.published!==false||
    proof.verified!==true||proof.differences!==0||proof.unit!=='元'||!hash.test(proof.relationshipHash)||
    !/^[a-f0-9-]{36}$/.test(auditId)||!hash.test(fingerprint)||!Number.isFinite(Date.parse(proof.confirmedAt))||
    JSON.stringify(proof.query)!==JSON.stringify(q)||source.left.assetId!==r.leftAssetId||source.right.assetId!==r.rightAssetId||
    source.left.versionId!==q.leftVersionId||source.right.versionId!==q.rightVersionId||
    ![source.left,source.right].every(s=>validCount(s.scannedRows)&&s.scannedRows>0&&hash.test(s.contentHash)&&
      hash.test(s.coordinateHash)&&hash.test(s.schemaHash))||
    !Array.isArray(rows)||!Array.isArray(trace)||rows.length!==totals.masters||rows.length!==source.left.scannedRows||
    totals.details!==source.right.scannedRows||totals.details!==r.report.rightRows||rows.length!==r.report.leftRows||
    totals.unmatched!==r.report.leftUnmatched||trace.length!==rows.length||
    JSON.stringify(rows)!==JSON.stringify(reference)||new Set(rows.map(x=>x.key)).size!==rows.length)refuse();
  let n=0,m=0,u=0,c=0n;
  for(const [i,row] of rows.entries()){
    const t=trace[i]!;
    if(typeof row.key!=='string'||!row.key||!validCount(row.count)||!validCount(row.measured)||
       row.measured>row.count||!safeMoney(row.sumYuan,row.measured)||!coordinate(t.master)||
       !Array.isArray(t.details)||t.details.length!==row.count||!t.details.every(coordinate))refuse();
    n+=row.count;m+=row.measured;if(!row.count)u++;
    if(row.sumYuan!==null)c+=BigInt(row.sumYuan.replace('.',''));
  }
  if(n!==totals.details||m!==totals.measured||u!==totals.unmatched||!safeMoney(totals.sumYuan,m)||
    (totals.sumYuan!==null&&BigInt(totals.sumYuan.replace('.',''))!==c))refuse();
  if(await digest(proof)!==fingerprint)refuse();
}

const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
async function digest(value:unknown) {
  const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(value)));
  return Array.from(new Uint8Array(bytes),x=>x.toString(16).padStart(2,'0')).join('');
}
export async function validatePairDefinition(d:PairDefinition,base:string) {
  const {definitionHash,...content}=d;
  if(base!=='/projects/'+d.projectId||d.rule!=='left-1n-yuan-v1'||typeof d.name!=='string'||!d.name.trim()||d.name.length>80||
    !uuid.test(d.id)||!uuid.test(d.query.relationId)||!uuid.test(d.originAuditId)||!hash.test(d.expectedFingerprint)||
    !hash.test(d.relationshipHash)||d.source.left.assetId===d.source.right.assetId||
    d.source.left.versionId!==d.query.leftVersionId||d.source.right.versionId!==d.query.rightVersionId||
    !Number.isFinite(Date.parse(d.createdAt))||!Number.isFinite(Date.parse(d.confirmedAt))||
    ![d.source.left,d.source.right].every(s=>uuid.test(s.assetId)&&uuid.test(s.versionId)&&hash.test(s.contentHash)&&
      hash.test(s.coordinateHash)&&hash.test(s.schemaHash)&&validCount(s.scannedRows)&&s.scannedRows>0)||
    ![d.query.master,d.query.detail,d.query.amount].every(f=>uuid.test(f.knowledgeId)&&typeof f.key==='string'&&
      !!f.key&&Number.isSafeInteger(f.revision)&&f.revision>0)||await digest(content)!==definitionHash)refuse();
}
export async function validatePairSummary(record:PairReceiptSummary,definition:PairDefinition) {
  const {receiptHash,...rest}=record;
  if(!uuid.test(record.id)||!uuid.test(record.auditId)||record.projectId!==definition.projectId||
    record.definitionId!==definition.id||record.definitionHash!==definition.definitionHash||
    record.fingerprint!==definition.expectedFingerprint||!Number.isFinite(Date.parse(record.createdAt))||
    await digest(rest)!==receiptHash)refuse();
}
export async function validatePairReceipt(receipt:PairReceipt,definition:PairDefinition,base:string,expected?:PairReceiptSummary) {
  const {summary,report}=receipt;
  if(JSON.stringify(receipt.definition)!==JSON.stringify(definition)||
    (expected&&JSON.stringify(summary)!==JSON.stringify(expected))||summary.auditId!==report.auditId||
    report.fingerprint!==definition.expectedFingerprint||report.confirmedAt!==definition.confirmedAt||
    report.relationshipHash!==definition.relationshipHash||JSON.stringify(report.source)!==JSON.stringify(definition.source))refuse();
  await validatePairSummary(summary,definition);
  const {left,right}=definition.source;
  await validatePair(report,base,definition.query,{leftAssetId:left.assetId,rightAssetId:right.assetId,
    report:{leftRows:left.scannedRows,rightRows:right.scannedRows,leftUnmatched:report.totals.unmatched}});
}

function display(row:PairRow) {return row.count?row.sumYuan??'金额全空':'无明细';}
const location=(x:PairLocation)=>x.part+' / '+x.row;
export function PairProof({data,name,archive,children,imported}:{imported?:boolean;data:PairReport;name:string;children?:ReactNode;
  archive?:{receipt:PairReceipt;historical:boolean}}) {
  const [filter,setFilter]=useState('');
  const [gaps,setGaps]=useState(false);
  const [page,setPage]=useState(0);
  const {totals,source}=data;
  const matches=data.rows.map((row,i)=>({row,i})).filter(({row})=>row.key.includes(filter)&&
    (!gaps||!row.count||row.count!==row.measured));
  const shown=matches.slice(page*20,page*20+20);
  return <section className="panel mt-pair gm-panel" data-testid="pair-proof" aria-label="主从核对结果">
    <div className="mt-bar">
      <h2 className="panel-title">{archive?(archive.historical?'历史回执 · 未重新执行':'复算一致 · 已留档'):'双表复算一致 · 未发布'}</h2>
      <div className="mt-actions">
        {imported?<MetricEvidenceButton projectId={data.projectId} snapshot={{
          title:'迁入的主从核对',rule:'主键保留，无明细与全空不当作真实零。每笔有效金额只计一次。',
          summary:{conclusion:totals.sumYuan===null?'无有效金额':totals.sumYuan+' 元',
            period:'封存版本全量',unit:'元',coverage:totals.masters+' 条主记录，'+totals.details+' 笔明细',
            independent:'SQLite 与独立台账逐键核对，一致。',next:'原项目的快照不能代替当前来源签认。'},
          inputs:([['主表',source.left,[data.query.master.key]],['明细表',source.right,[data.query.detail.key,data.query.amount.key]]] as const)
            .map(([role,v,keys])=>({role,assetId:v.assetId,versionId:v.versionId,contentHash:v.contentHash,fields:[...keys],rows:v.scannedRows})),
          coordinates:data.trace.slice(0,12).map((t,i)=>({role:'主表',assetId:source.left.assetId,versionId:source.left.versionId,
            ...t.master,label:data.rows[i]!.key})),coordinatesLimited:totals.details>0||data.trace.length>12}}/>:
          <MetricEvidenceButton projectId={data.projectId} target={archive?{kind:'pair',origin:'receipt',
            definitionId:archive.receipt.summary.definitionId,receiptId:archive.receipt.summary.id,fingerprint:data.fingerprint}:
            {kind:'pair',origin:'trial',query:data.query,fingerprint:data.fingerprint}}/>}
        {imported?null:archive?<Button size="sm" onClick={()=>saveGroupJson('双表归档-'+archive.receipt.summary.id.slice(0,12),archive.receipt)}>下载归档回执</Button>:
          <Button size="sm" onClick={()=>saveGroupJson('双表核对-'+data.fingerprint.slice(0,12),data)}>下载双表回执</Button>}
      </div>
    </div>
    <div className="mt-chain">
      <div><span className="mt-hint">按主键保留</span><p><strong>{totals.masters} 条</strong> · 无明细 {totals.unmatched} 条</p></div>
      <div><span className="mt-hint">关联明细</span><p><strong>{totals.details} 笔</strong> · 缺金额 {totals.details-totals.measured} 笔</p></div>
      <div><span className="mt-hint">有效金额合计</span><p><strong>{totals.sumYuan===null?'无有效金额':totals.sumYuan+' 元'}</strong></p></div>
    </div>
    <div className="mt-bar">
      <div className="mt-actions">
        <input type="search" aria-label="搜索主键" className="input gm-filter" placeholder="搜索主键原文" value={filter}
          onChange={e=>{setFilter(e.target.value);setPage(0);}}/>
        <label className="mt-consent"><input type="checkbox" checked={gaps} onChange={e=>{setGaps(e.target.checked);setPage(0);}}/>只看无明细或缺金额</label>
      </div>
      <span className="mt-hint">上行为 SQLite，下行为独立复算。筛选不改变合计。</span>
    </div>
    {!shown.length?<p className="mt-hint">没有符合条件的主键。</p>:
    <div className="data-table-wrap gm-table" role="region" aria-label="逐键核对" tabIndex={0}>
      <table className="data-table">
        <thead><tr><th scope="col">{name} · 主键</th><th scope="col">明细笔数</th><th scope="col">有效金额笔数</th><th scope="col">合计（元）</th></tr></thead>
        <tbody>{shown.map(({row,i})=>{
          const ref=data.reference[i]!,t=data.trace[i]!;
          return <tr key={row.key}>
            <th scope="row"><bdi>{row.key}</bdi>
              <details className="mt-hint"><summary>来源行</summary>
                <p>分片 / 行号</p><p>主表 {location(t.master)}</p>
                <p>明细 {t.details.slice(0,10).map(location).join('、')||'无'}{t.details.length>10?'…完整位置见回执':''}</p>
              </details>
            </th>
            <td data-label="明细笔数"><strong>{row.count}</strong><small>{ref.count}</small></td>
            <td data-label="有效金额笔数"><strong>{row.measured}</strong><small>{ref.measured}</small></td>
            <td data-label="合计（元）"><strong>{display(row)}</strong><small>{display(ref)}</small></td>
          </tr>;
        })}</tbody>
      </table>
    </div>}
    {matches.length>20&&<div className="mt-bar">
      <span className="mt-hint">第 {page*20+1}–{page*20+shown.length} 条，共 {matches.length} 条</span>
      <div className="mt-actions"><Button size="sm" disabled={!page} onClick={()=>setPage(page-1)}>上一页</Button>
        <Button size="sm" disabled={(page+1)*20>=matches.length} onClick={()=>setPage(page+1)}>下一页</Button></div>
    </div>}
    <div className="mt-hint mt-proof">
      {archive?<><p>{imported?'原项目复算时间：':'本次复算时间：'}{new Date(archive.receipt.summary.createdAt).toLocaleString('zh-CN')} · 未发布。回执含主键、金额汇总和来源行，请妥善保管。</p>
        <p>归档编号：<code>{archive.receipt.summary.id}</code></p>
        <p>归档指纹：<code>{archive.receipt.summary.receiptHash}</code></p></>:
        <p>本次试算只记录审计摘要，离开前请下载完整回执。回执含主键、金额汇总与来源行，请仅在本地保管。</p>}
      {(source.left.declaredParts===null||source.right.declaredParts===null)&&<p>未声明分片总数，只能证明已导入版本的行均参与核对。</p>}
      <details><summary>输入版本与核对指纹</summary>
        <p>主表 v{source.left.versionNumber} · {source.left.versionId} · 主键签认 {data.query.master.revision}</p>
        <p>明细 v{source.right.versionNumber} · {source.right.versionId} · 关联键签认 {data.query.detail.revision} · 金额签认 {data.query.amount.revision}</p>
        <p>关系 {data.query.relationId} · 审计 {data.auditId}</p>
        <p>核对内容 SHA-256：<code>{data.fingerprint}</code></p>
      </details>
    </div>
    {children}
  </section>;
}
