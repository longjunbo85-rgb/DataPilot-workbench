import { useMemo, useState } from 'react';
import type { GroupMetricDefinition, GroupMetricQuery, GroupMetricReceipt, GroupMetricReport, GroupMetricRow } from '@datapilot/contracts';
import { GROUP_RATIO_RULE, validRatioRow } from '@datapilot/contracts';
import { Badge } from '../components/ui/Badge';
import { Button } from '../components/ui/Button';
import { MetricEvidenceButton } from './MetricEvidence';

const moneyValue=/^-?\d+\.\d\d$/;
const digest=/^[0-9a-f]{64}$/;
function validRow(row:GroupMetricRow,money:boolean) {
  if(typeof row.key!=='string'||!Number.isSafeInteger(row.count)||row.count<1) return false;
  if(!money) return row.measured===null && row.sumYuan===null;
  return row.measured!==null && Number.isSafeInteger(row.measured) && row.measured>=0 && row.measured<=row.count &&
    (row.measured===0?row.sumYuan===null:typeof row.sumYuan==='string' && moneyValue.test(row.sumYuan));
}
function validBinding(q:GroupMetricQuery,fields:GroupMetricReport['source']['bindings']) {
  const pins=q.amount?[q.group,q.amount]:[q.group];
  if(q.ratio!==undefined) {
    if(!q.ratio||!q.amount||q.ratio.rule!==GROUP_RATIO_RULE||!q.ratio.denominator) return false;
    pins.push(q.ratio.denominator);
  }
  return fields.length===pins.length&&new Set(pins.map(p=>p.key)).size===pins.length&&
    pins.every((p,i)=>p.key===fields[i]!.key&&p.revision===fields[i]!.revision&&
      (i===0||fields[i]!.unit==='元')&&(!q.ratio||!!fields[i]!.knowledgeId&&p.revision>0));
}
async function digestOf(x:unknown){
  const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(x)));
  return Array.from(new Uint8Array(bytes),v=>v.toString(16).padStart(2,'0')).join('');
}
export async function validateGroup(report:GroupMetricReport,base:string,query:GroupMetricQuery,fields:GroupMetricReport['source']['bindings']) {
  const {fingerprint,...rest}=report;
  const {source,rows,reference}=report;
  const bad=()=>{throw Error('分组回执与输入或两路结果不一致，请刷新来源后重试。');};
  if (base!=='/projects/'+report.projectId || report.scope!=='sealed-version' || report.version!=='group-check-v1' ||
    report.method!=='sqlite-and-ledger' || report.published!==false || JSON.stringify(query)!==JSON.stringify(report.query) ||
    !digest.test(fingerprint) || !digest.test(source.contentHash) || !digest.test(source.schemaHash) ||
    !Number.isSafeInteger(source.inputRows) || source.inputRows<1 || source.inputRows>5000 ||
    !validBinding(query,source.bindings) || source.bindings.length!==fields.length || fields.some((field,i)=>{
      const pin=source.bindings[i];
      return pin?.key!==field.key || pin.name!==field.name || pin.revision!==field.revision ||
        pin.knowledgeId!==field.knowledgeId || pin.unit!==field.unit;
    })) bad();
  if(await digestOf(rest)!==fingerprint) bad();
  if(report.verified!==true || report.differences!==0) throw Error('两路复算有差异，不能作为核验通过的结果。');
  for (const set of [rows,reference]) {
    if(!set.length || new Set(set.map(x=>x.key)).size!==set.length ||
       set.some(row=>!validRow(row,!!query.amount)||!validRatioRow(row,!!query.ratio)) || set.reduce((n,x)=>n+x.count,0)!==source.inputRows) bad();
  }
  const ledger=new Map(reference.map(row=>[row.key,row]));
  if(rows.length!==reference.length || rows.some(row=>{
    const ref=ledger.get(row.key);
    return !ref || ref.count!==row.count || ref.measured!==row.measured || ref.sumYuan!==row.sumYuan ||
      ref.ratio?.percent!==row.ratio?.percent || ref.ratio?.denominatorYuan!==row.ratio?.denominatorYuan || ref.ratio?.status!==row.ratio?.status;
  })) bad();
}
export function saveGroupJson(name:string,value:unknown) {
  const url=URL.createObjectURL(new Blob([JSON.stringify(value,null,2)+'\n'],{type:'application/json'}));
  const a=document.createElement('a');
  a.href=url;a.download=name+'.json';
  a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
}

export async function validateSavedDefinition(def:GroupMetricDefinition,base:string) {
  const {definitionHash,...content}=def;
  if(base!=='/projects/'+def.projectId||!digest.test(def.expectedFingerprint)||
      !Number.isInteger(def.revision)||def.revision<1||def.revision>50||
      !validBinding(def.query,def.source.bindings)||def.source.bindings.some(b=>!b.knowledgeId)||
      await digestOf(content)!==definitionHash)
    throw Error('已存定义的范围、口径或指纹不一致。');
}
export async function validateGroupReceipt(r:GroupMetricReceipt,base:string,definitionId:string,receiptId?:string,rev?:number) {
  const def=r.definition;
  await validateSavedDefinition(def,base);
  if(r.definitionId!==definitionId||def.id!==definitionId||def.revision!==r.revision||
      (receiptId&&r.id!==receiptId)||(rev&&r.revision!==rev)||r.published!==false||
      r.fingerprint!==def.expectedFingerprint||r.report.fingerprint!==r.fingerprint||
      JSON.stringify(r.report.source)!==JSON.stringify(def.source))
    throw Error('回执与指标定义或版本不一致。');
  await validateGroup(r.report,base,def.query,def.source.bindings);
}
function percentage(row:GroupMetricRow) {
  const r=row.ratio!;
  return r.status==='no-pairs'?'无成对记录':r.status==='zero-denominator'?'分母为零':r.percent+'%';
}
export function GroupResult({data,stored=false,receipt,imported=false}:{data:GroupMetricReport;stored?:boolean;
  receipt?:GroupMetricReceipt;imported?:boolean}) {
  const [page,setPage]=useState(0);
  const [filter,setFilter]=useState('');
  const ratio=!!data.query.ratio;
  const money=!!data.query.amount&&!ratio;
  const total=data.source.inputRows;
  const names=data.source.bindings;
  const matching=data.rows.filter(row=>row.key.includes(filter));
  const shown=matching.slice(page*20,page*20+20);
  const ledger=useMemo(()=>new Map(data.reference.map(row=>[row.key,row])),[data]);
  const valid=data.rows.reduce((n,r)=>n+(r.measured??0),0);
  return <section className="mt-outcome" data-testid="gm-result" aria-label="分组核验结果">
    <div className="mt-bar">
      <div className="mt-actions" role="status">
        <Badge tone="success" dot>逐组复算一致</Badge>
        <strong>{total} 条记录 · {data.rows.length} 组</strong>
        {ratio&&<span className="mt-hint">{valid} 笔成对 · {total-valid} 笔缺值未计入比率</span>}
        {money && <span className="mt-hint">{valid} 笔有金额 · {total-valid} 笔空值</span>}
      </div>
      <div className="mt-actions">
        {imported?<MetricEvidenceButton projectId={data.projectId} snapshot={{
          title:'迁入的分组核验',rule:ratio?'同组仅以成对金额合计后相除。':money?'逐组合计有效金额。':'按分组逐笔计数。',
          summary:{conclusion:'分组复算一致',period:'封存版本全量',unit:ratio?'元 / %':money?'元':'条',
            coverage:total+' 条记录 · '+data.rows.length+' 组',independent:'逐组对照 SQLite 与独立台账。',
            next:'此历史不恢复签认和执行权；需验证当前项目时，请先确认来源和口径。'},
          inputs:[{role:'分组表',assetId:data.query.assetId,versionId:data.query.versionId,contentHash:data.source.contentHash,
            fields:data.source.bindings.map(b=>b.key),rows:total}],coordinates:[],coordinatesLimited:false}}/>:
          <MetricEvidenceButton projectId={data.projectId} target={receipt?{kind:'group',origin:'receipt',
            definitionId:receipt.definitionId,receiptId:receipt.id,fingerprint:receipt.fingerprint}:
            {kind:'group',origin:'trial',query:data.query,fingerprint:data.fingerprint}}/>}
        {!stored&&<Button size="sm" onClick={()=>saveGroupJson('分组核验-'+data.fingerprint.slice(0,12),data)}>下载分组回执</Button>}
      </div>
    </div>
    {ratio&&<p className="mt-hint gm-formula">每组仅计成对金额：{names[1]!.name} 合计 ÷ {names[2]!.name} 合计 × 100%，百分比保留两位小数。</p>}
    <div className="mt-bar">
      <input type="search" aria-label="筛选分组" className="input gm-filter" placeholder="按分组原文筛选"
        value={filter} onChange={event=>{setFilter(event.target.value);setPage(0);}}/>
      <span className="mt-hint">只筛选显示，不改变计算。上行为 SQLite，下行为独立复算。</span>
    </div>
    {!shown.length?<p className="mt-hint">没有符合条件的分组。</p>:
      <div className={'data-table-wrap gm-table'+(ratio?' gm-ratio':'')} role="region" aria-label="逐组核对" tabIndex={0}>
        <table className="data-table">
          <thead><tr><th scope="col">{names[0]!.name} · 原文</th><th scope="col">{ratio?'成对 / 总数':'记录数'}</th>
            {ratio&&<><th scope="col">分子合计（元）</th><th scope="col">分母合计（元）</th><th scope="col">比率</th></>}
            {money&&<><th scope="col">有效金额笔数</th><th scope="col">{names[1]!.name} 合计（元）</th></>}
          </tr></thead>
          <tbody>{shown.map(row=>{
            const ref=ledger.get(row.key)!;
            return <tr key={row.key}>
              <th scope="row"><bdi>{JSON.stringify(row.key)}</bdi></th>
              {ratio?<><td data-label="成对 / 总数"><strong>{row.measured} / {row.count}</strong><small>{ref.measured} / {ref.count}</small></td>
                <td data-label="分子合计（元）"><strong>{row.sumYuan??'无金额'}</strong><small>{ref.sumYuan??'无金额'}</small></td>
                <td data-label="分母合计（元）"><strong>{row.ratio!.denominatorYuan??'无金额'}</strong><small>{ref.ratio!.denominatorYuan??'无金额'}</small></td>
                <td data-label="比率"><strong>{percentage(row)}</strong><small>{percentage(ref)}</small></td>
              </>:<td data-label="记录数"><strong>{row.count}</strong><small>{ref.count}</small></td>}
              {money&&<><td data-label="有效笔数"><strong>{row.measured}</strong><small>{ref.measured}</small></td>
                <td data-label="合计（元）"><strong>{row.sumYuan??'无金额'}</strong><small>{ref.sumYuan??'无金额'}</small></td></>}
            </tr>;
          })}</tbody>
        </table>
      </div>}
    {matching.length>20&&<div className="mt-bar">
      <span className="mt-hint">第 {page*20+1}–{page*20+shown.length} 组，共 {matching.length} 组</span>
      <div className="mt-actions">
        <Button size="sm" disabled={!page} onClick={()=>setPage(page-1)}>上一页</Button>
        <Button size="sm" disabled={(page+1)*20>=matching.length} onClick={()=>setPage(page+1)}>下一页</Button>
      </div>
    </div>}
    <div className="mt-hint mt-proof">
      {data.source.declaredParts===null&&<p>未声明分片总数，只能证明已导入版本的行均参与核验。</p>}
      <p>只核对算术结果，不替代业务签认。{stored?'下载文件含分组原文和汇总值，请仅在本地保管。':'试算不自动存档，切换页面前请下载所需回执。'}</p>
      <details><summary>来源与版本指纹</summary>
        <p>封存版本 {data.query.versionId} · {data.source.parts} 个分片</p>
        {names.map(n=><p key={n.key}>{n.name} · {n.knowledgeId?'签认版本 '+n.revision:'未签认，按原文分组'}</p>)}
        <p>内容 SHA-256：<code>{data.source.contentHash}</code></p>
        <p>回执 SHA-256：<code>{data.fingerprint}</code></p>
      </details>
    </div>
  </section>;
}
