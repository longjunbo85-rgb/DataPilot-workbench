import {useMemo, useState, type ReactNode} from 'react';
import type {PairLocation, PairRatioQuery, PairRatioReport, PairRatioRow, PairRatioReceipt} from '@datapilot/contracts';
import {Badge} from '../components/ui/Badge';
import {Button} from '../components/ui/Button';
import {formatDateTime} from '../lib/format';
import {saveGroupJson} from './GroupMetricProof';
import {ratioPolicy} from './PairRatioSchemas';
import { MetricEvidenceButton } from './MetricEvidence';
import './PairRatio.css';

const terms={
  empty:'没有本期合同','no-receipts':'无流水','confirmed-zero':'无流水 · 已确认计零',
  'all-missing':'金额全缺',partial:'金额部分缺失',zero:'真实零',offset:'正负相消',positive:'正额',negative:'净退款'
};
const showMoney=(s:string|null)=>s===null?'—':s;
const showRatio=(s:string|null)=>s===null?'—':s+'%';
const coord=(p:PairLocation)=>p.part+' / '+p.row;
export function ratioFocus(node:HTMLElement|null){
  if(!node)return;
  node.focus({preventScroll:true});
  const area=node.closest('.workspace-scroll');
  if(area)area.scrollTop+=node.getBoundingClientRect().top-area.getBoundingClientRect().top-12;
}
function cause(row:PairRatioRow,q:PairRatioQuery):string {
  if(row.contracts===0)return '本期没有符合条件的合同。不能用以前月份的合同金额补作分母。';
  const why:string[]=[];
  if(row.missingContracts)why.push((row.missingContracts===row.contracts?'合同金额全缺 ':'合同金额部分缺失 ')+row.missingContracts+' 笔');
  if(row.missingReceipts)why.push((row.missingReceipts===row.receipts?'流水金额全缺 ':'流水金额部分缺失 ')+row.missingReceipts+' 笔');
  if(row.withoutReceipts)why.push('无流水合同 '+row.withoutReceipts+' 份'+(q.noReceipts==='confirmed-zero'?'（已确认计零）':'（未计零）'));
  if(row.denominatorStatus==='zero')why.push('合同额真实为零');
  if(row.numeratorStatus==='zero')why.push('到账金额真实为零');
  if(row.numeratorStatus==='offset')why.push('到账与退款相消');
  return why.length?why.join(' · ')+'。':'本期合同及对应流水均已覆盖。';
}
function Totals({r}:{r:PairRatioReport}){
  const t=r.total,q=r.query;
  const p=t.percent!==null?t.percent+'%':'不出比率';
  return <div className="pr-hero" data-testid="pr-total" aria-label="全体回款率">
    <div className="pr-hero-primary" data-available={t.percent!==null}>
      <p>全体回款率</p>
      <strong>{p}</strong>
      <small>{t.percent!==null?'先合计，再相除':t.contracts===0?'没有本期合同':!t.coverageComplete?'金额覆盖不完整':'分母为零'}</small>
    </div>
    <dl className="pr-measures">
      <div><dt>到账净额 · 元</dt><dd>{showMoney(t.receiptYuan)}</dd><small>{t.receipts} 笔流水 · {t.refunds} 笔退款</small></div>
      <div><dt>合同额 · 元</dt><dd>{showMoney(t.contractYuan)}</dd><small>{t.contracts} 份合同 · 每份仅计一次</small></div>
    </dl>
    <p className="pr-coverage" data-complete={r.coverageComplete}>{cause(t,q)}
      {!r.coverageComplete&&t.contracts>0&&' 已知小计不代表完整金额。'}</p>
  </div>;
}

const size=25;
function Breakdown({r}:{r:PairRatioReport}){
  const [mode,change]=useState<'group'|'contract'>(r.query.group?'group':'contract');
  const [search,find]=useState('');
  const [pos,page]=useState(0);
  const [columns,compare]=useState(false);
  const traces=useMemo(()=>new Map(r.trace.map(t=>[t.key,t])),[r.trace]);
  const table=mode==='group'?r.groups:r.rows;
  const comp=useMemo(()=>new Map((mode==='group'?r.reference.groups:r.reference.rows).map(x=>[x.key,x])),[r,mode]);
  const shown=table.filter(x=>x.key.toLowerCase().includes(search.trim().toLowerCase()));
  const max=Math.max(0,Math.ceil(shown.length/size)-1),idx=Math.min(pos,max);
  const select=(kind:typeof mode)=>{change(kind);find('');page(0);};
  return <div className="pr-breakdown" data-testid={mode==='group'?'pr-groups':'pr-contracts'}>
    <div className="mt-bar">
      <div className="mt-actions">
        {r.query.group&&<Button size="sm" aria-pressed={mode==='group'} onClick={()=>select('group')}>分组汇总</Button>}
        <Button size="sm" aria-pressed={mode==='contract'} onClick={()=>select('contract')}>逐合同查证</Button>
      </div>
      <div className="mt-actions">
        <label className="pr-mini"><input type="checkbox" checked={columns} onChange={e=>compare(e.target.checked)}/>对照独立复算</label>
        <input type="search" value={search} className="input pr-search" aria-label={mode==='group'?'搜索分组':'搜索合同'}
          placeholder={mode==='group'?'搜索分组':'搜索合同'} onChange={e=>{find(e.target.value);page(0);}}/>
      </div>
    </div>
    {columns&&<p className="mt-hint">每个金额及比率的上行来自 SQLite，下行来自独立 TypeScript 台账。过滤不改变总计。</p>}
    {!shown.length?<p className="pr-empty">{!table.length?'没有本期合同，当前没有可查看明细。':'没有匹配的记录。'}</p>:
      <div className="pr-table">
        <table className="data-table" aria-label={mode==='group'?'各组回款率':'逐合同回款率'}>
          <thead><tr><th scope="col">{mode==='group'?'分组':'合同编号'}</th><th scope="col">合同额（元）</th>
            <th scope="col">到账净额（元）</th><th scope="col">回款率</th><th scope="col">覆盖情况</th></tr></thead>
          <tbody>{shown.slice(idx*size,(idx+1)*size).map(x=>{
            const t=mode==='contract'?traces.get(x.key):undefined,c=comp.get(x.key);
            return <tr key={x.key} data-testid={mode==='group'?'pr-group':'pr-contract'}>
              <th scope="row">
                <strong>{x.key||'空值'}</strong>
                <small>{x.contracts} 份合同 · {x.receipts} 笔流水{x.refunds?' · '+x.refunds+' 笔退款':''}</small>
                {t&&<details className="pr-trace" data-testid="pr-trace"><summary>来源行</summary>
                  {t.group!==null&&<p>分组 {t.group||'空值'}</p>}
                  <p>分片 / 源行</p>
                  <p>合同 <code>{coord(t.contract)}</code></p>
                  {!!t.receipts.length?<ul>{t.receipts.map(v=><li key={v.id}><code>{v.id}</code> · {coord(v.coordinate)}</li>)}</ul>:
                    <p>本期无流水</p>}
                </details>}
              </th>
              <td data-label="合同额（元）"><strong>{showMoney(x.contractYuan)}</strong>{columns&&c&&<small>{showMoney(c.contractYuan)}</small>}</td>
              <td data-label="到账净额（元）"><strong>{showMoney(x.receiptYuan)}</strong>{columns&&c&&<small>{showMoney(c.receiptYuan)}</small>}</td>
              <td data-label="回款率" data-available={x.percent!==null}><strong>{showRatio(x.percent)}</strong>{columns&&c&&<small>{showRatio(c.percent)}</small>}</td>
              <td data-label="覆盖情况" className="pr-row-cause" data-complete={x.coverageComplete}>
                <span>{(!x.coverageComplete||x.withoutReceipts||x.numeratorStatus==='zero'||x.numeratorStatus==='offset'||x.denominatorStatus==='zero')?
                  cause(x,r.query):x.numeratorStatus==='negative'?terms.negative:'完整'}</span>
              </td>
            </tr>;
          })}</tbody>
        </table>
      </div>}
    <div className="mt-bar">
      <p className="mt-hint" role="status">显示 {shown.length} / {table.length} 项。{mode==='group'?'看实际分片和来源行，请选“逐合同查证”。':''}</p>
      {max>0&&<div className="mt-actions">
        <Button size="sm" disabled={idx===0} onClick={()=>page(idx-1)}>上一页</Button>
        <span className="mt-hint">{idx+1} / {max+1}</span>
        <Button size="sm" disabled={idx>=max} onClick={()=>page(idx+1)}>下一页</Button>
      </div>}
    </div>
  </div>;
}

function Evidence({r,receipt}:{r:PairRatioReport;receipt?:PairRatioReceipt}){
  const q=r.query,s=r.source;
  const fields=(side:'left'|'right')=>side==='left'?[q.contractKey,q.contractAmount,q.contractDate,...(q.group?[q.group]:[])]:
    [q.receiptKey,q.receiptId,q.receiptAmount,q.receiptDate];
  return <details className="pr-evidence">
    <summary>看期间排除、来源版本与校验值</summary>
    <div className="pr-evidence-body">
      <p>未计入：非本期合同 {r.excluded.contracts} 份、本期之外的流水 {r.excluded.receiptsOutOfPeriod} 笔、
        本期内但不属于本期合同的流水 {r.excluded.receiptsOutsideCohort} 笔。</p>
      <p>规则 <code>{r.rule}</code> · 上海自然日 · {ratioPolicy(q)}。按分累计；百分比保留两位，半分位远离零。</p>
      {(['left','right'] as const).map(side=><div key={side}>
        <strong>{side==='left'?'合同':'流水'} · 封存 {s[side].scannedRows} 行</strong>
        <p>版次 <code>{s[side].versionId}</code> · 内容 <code>{s[side].contentHash}</code></p>
        <p>坐标 <code>{s[side].coordinateHash}</code> · 签认 {fields(side).map(f=>f.key+' v'+f.revision).join('、')}</p>
      </div>)}
      {receipt&&<p>回执 <code>{receipt.summary.id}</code> · 审计 <code>{receipt.summary.auditId}</code> · {formatDateTime(receipt.summary.createdAt)}</p>}
      <p>核验指纹 <code>{r.fingerprint}</code></p>
      <p>两路一致表示算术与统计口径相符，不代表业务已签认或可发布。</p>
    </div>
  </details>;
}

export function PairRatioProof({report:r,phase,receipt,children,imported=false}:{report:PairRatioReport;
  phase:'trial'|'saved'|'historical';receipt?:PairRatioReceipt;children?:ReactNode;imported?:boolean}){
  return <section className="panel gm-panel mt-pair pr-pane pr-proof" aria-labelledby="pr-proof-title" data-testid="pr-proof">
    <div className="mt-bar">
      <div><div className="mt-actions"><h2 id="pr-proof-title" className="panel-title">{phase==='trial'?'试算结果':phase==='saved'?'复算回执 · 已留档':'历史回执 · 未重新执行'}</h2>
        <Badge tone="neutral">双路计算一致</Badge></div>
        <p className="mt-hint">{r.query.from} 至 {r.query.asOf} · 上海自然日 · {ratioPolicy(r.query)}</p>
      </div>
      <div className="mt-actions">
        {imported?<MetricEvidenceButton projectId={r.projectId} snapshot={{
          title:'迁入的双表回款率',rule:'合同每份只计一次，先合计到账再相除。'+ratioPolicy(r.query)+'。',
          summary:{conclusion:r.total.percent===null?'不出比率':r.total.percent+'%',
            period:r.query.from+' 至 '+r.query.asOf+' · 上海自然日',unit:'元 / %',
            coverage:r.total.contracts+' 份合同 · '+r.total.receipts+' 笔流水。'+(r.coverageComplete?'金额覆盖完整。':'金额覆盖不全。'),
            independent:'SQLite 与独立台账逐合同对照。',next:'只作历史追溯；新项目另建口径，不沿用旧授权。'},
          inputs:[{role:'合同',assetId:r.source.left.assetId,versionId:r.source.left.versionId,contentHash:r.source.left.contentHash,
            fields:[r.query.contractKey.key,r.query.contractAmount.key,r.query.contractDate.key,...(r.query.group?[r.query.group.key]:[])],rows:r.source.left.scannedRows},
            {role:'流水',assetId:r.source.right.assetId,versionId:r.source.right.versionId,contentHash:r.source.right.contentHash,
            fields:[r.query.receiptKey.key,r.query.receiptId.key,r.query.receiptAmount.key,r.query.receiptDate.key],rows:r.source.right.scannedRows}],
          coordinates:r.trace.slice(0,12).map(t=>({role:'合同',assetId:r.source.left.assetId,versionId:r.source.left.versionId,
            ...t.contract,label:t.key})),coordinatesLimited:r.total.receipts>0||r.trace.length>12}}/>:
          <MetricEvidenceButton projectId={r.projectId} target={receipt?{kind:'ratio',origin:'receipt',definitionId:receipt.summary.definitionId,
            receiptId:receipt.summary.id,fingerprint:r.fingerprint}:{kind:'ratio',origin:'trial',query:r.query,fingerprint:r.fingerprint}}/>}
        {!imported&&<Button size="sm" onClick={()=>saveGroupJson('双表回款率-'+(receipt?.summary.id??r.fingerprint).slice(0,12),receipt??r)}>
          {receipt?'下载回执':'下载本次试算'}
        </Button>}{children}
      </div>
    </div>
    <Totals r={r}/>
    <Breakdown key={r.fingerprint} r={r}/>
    <Evidence r={r} receipt={receipt}/>
  </section>;
}
