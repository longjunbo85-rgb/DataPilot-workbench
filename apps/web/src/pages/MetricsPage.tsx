import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import type { AssetPreviewPage, MetricRepairReceipt } from '@datapilot/contracts';
import { useWorkspace } from '../context/workspace';
import { apiGet, apiPost, toApiClientError } from '../lib/api';
import { Icon } from '../components/Icon';
import { Alert } from '../components/ui/Alert';
import { Badge } from '../components/ui/Badge';
import { Button } from '../components/ui/Button';
import { EmptyState } from '../components/ui/EmptyState';
import { Skeleton } from '../components/ui/Skeleton';
import { Modal } from '../components/ui/Modal';
import { useRead } from './SqlPilotShared';
import type { Dictionary, Field, Relation, Relations } from './knowledgeTypes';
import { MetricsRegistry, MetricSaver } from './MetricsRegistry';
import { MetricRepairAction, MetricRepairOutcome } from './MetricRepair';
import './MetricsPage.css';
import { GroupMetric } from './GroupMetric';
import { MetricCatalog } from './MetricCatalog';
import { RepaymentAnalysis } from './RepaymentAnalysis';
import { TripleRepaymentAnalysis } from './TripleRepaymentAnalysis';
import { PairMetric } from './PairMetric';
import { PairRatio } from './PairRatio';
import { MetricEvidenceButton } from './MetricEvidence';
import { ArchiveDraft } from './ArchivedMetricPanel';

const roles=['subjects','contracts','receipts'] as const;
type Role=typeof roles[number];
const titles={subjects:'主体',contracts:'合同',receipts:'回款'};
type Mode='contract-grain'|'detail-join';
type Chain={first:Relation;last:Relation; base:string};
type Fields=Record<Role,Field[]>;
interface Request {
  relationshipIds:[string,string]; from:string; asOf:string; mode:Mode;
  contractAmount:string; contractDate:string; receiptId:string; receiptDate:string; receiptAmount:string;
  status:'all-effective'|{field:string; activeValue:string};
}
interface Row {
  subjectId:string; contractCount:number; contractAmount:string;
  receiptCount:number; receiptAmount:string; ratePct:string|null;
}
const labels={
  contractCount:'合同数',contractAmount:'合同额（元）',receiptCount:'回款笔数',
  receiptAmount:'回款额（元）',ratePct:'回款率'
};
type Value=keyof typeof labels;
const values=Object.keys(labels) as Value[];
interface Source {
  assetId:string;versionId:string;scannedRows:number;declaredParts:number|null;
  contentHash:string;coordinateHash:string;schemaHash:string;fields:string[];
  inputs:{fieldKey:string;knowledge:{id:string;version:number}|null}[];
}
interface Position {table:Role;recordNumber:number;row?:number;part?:number;id:string}
export interface MetricCheck {
  projectId:string;query:Request;traceTruncated:boolean;sql:string|null;
  mode:Mode;from:string;asOf:string;timezone:string;unit:string; fingerprint:string;
  status:'blocked'|'matched'|'mismatch'|'teaching-only'; verified:boolean;eligibleForReview:boolean;
  rows:Row[];reference:Row[];differenceCount:number;differencesTruncated:boolean;
  source:Record<Role,Source>;relationshipHashes:string[];missingSignatures:{table:Role;field:string}[];
  issueCount:number;issuesTruncated:boolean;issues:{table:Role;row:number;field:string;code:string;id:string}[];
  trace:{subjectId:string;records:Position[];truncated:boolean}[];
}
type Check=MetricCheck;
type Run={query:Request;data:Check;repair?:MetricRepairReceipt};
const eligible=(r:Relation)=>r.status==='confirmed' && !r.report.blocked && !r.window &&
  r.cardinality==='1:N' && r.leftKeys.length===1 && r.rightKeys.length===1;
const follows=(a:Relation,b:Relation)=>a.rightAssetId===b.leftAssetId &&
  a.rightVersionId===b.leftVersionId && a.leftAssetId!==b.rightAssetId;
const yuan=(f:Field)=>f.status==='confirmed' && f.confirmed?.unit==='元';
const pendingMeaning=(f:Field)=>f.status==='candidate' || f.status==='conflict';
function guess(fields:Field[],names:string[]) {
  const hit=fields.filter(f=>names.includes(f.fieldName.toLowerCase()) && !pendingMeaning(f));
  return hit.length===1?hit[0]!.fieldKey:'';
}
function fieldName(fields:Field[],key:string) {
  return fields.find(x=>x.fieldKey===key)?.fieldName??key;
}
function isDay(value:string) {
  const day=new Date(value+'T00:00:00Z');
  return /^[1-9]\d{3}-\d\d-\d\d$/.test(value) && Number.isFinite(day.getTime()) && day.toISOString().slice(0,10)===value;
}

export function MetricsPage() {
  const {currentProject,currentProjectId,currentError}=useWorkspace();
  const [revision,setRevision]=useState(0);
  const [params,setParams]=useSearchParams();
  const grouped=params.get('view')==='group';
  const toggleGroup=()=>{
    const next=new URLSearchParams(params);
    for(const key of ['view','pane','metric','history'])next.delete(key);
    if(!grouped)next.set('view','group');
    setParams(next);
  };
  if (!currentProjectId || currentProject?.id!==currentProjectId) return <div className="page">
    {currentError?<Alert tone="danger" title={currentError.message}/>:<Skeleton lines={4}/>}
  </div>;
  const base='/projects/'+encodeURIComponent(currentProjectId);
  const refresh=()=>setRevision(n=>n+1);
  const historyId=params.get('history');
  const jump=<Button variant="primary" disabled={currentProject.status==='archived'}
    onClick={()=>setParams({view:'catalog'})}>全部指标</Button>;
  const analysis=<Button onClick={()=>setParams({view:'analysis'})}>分析与报告</Button>;
  if(params.get('view')==='analysis')return <div className="page mt-root">
    {params.get('scope')==='triple'?<TripleRepaymentAnalysis key={base} base={base} projectId={currentProjectId}/>:
      <RepaymentAnalysis key={base} base={base} projectId={currentProjectId}/>}
  </div>;
  if(params.get('view')==='catalog')return <div className="page mt-root">
    <div className="page-actions">{analysis}</div>
    {currentProject.status==='archived'?<Alert title="项目已归档，恢复后可查看目录。" tone="warning"/>:
      <MetricCatalog key={base} base={base} projectId={currentProjectId}/>}
  </div>;
  if(params.get('view')==='ratio')return <div className="page mt-root">
    <header className="page-header">
      <div>
        <p className="page-eyebrow"><Icon name="chart" size={15}/> 指标核验</p>
        <h1>双表回款率</h1>
        <p className="page-description">合同额每份只计一次。汇总期间内到账，再由独立台账按合同复算。</p>
      </div>
      <div className="page-actions">{jump}{analysis}
        <Link className="btn btn-secondary btn-md" to={base+'/metrics?view=pair'}>双表主从核对</Link>
        <Link className="mt-link" to={base+'/knowledge'}>知识与关联 <Icon name="arrowRight" size={14}/></Link>
        <Button onClick={refresh} icon={<Icon name="refresh" size={15}/>}>刷新来源</Button>
      </div>
    </header>
    {currentProject.status==='archived'?<Alert title="当前项目已归档，请恢复后再核验。" tone="warning"/>:
      <PairRatio key={base+':ratio:'+revision+':'+(params.get('metric')??'')} base={base} refresh={refresh}
        saved={params.get('pane')==='saved'||params.has('metric')} id={params.get('metric')}
        openTrial={()=>setParams({view:'ratio'})} openSaved={(id)=>{
          if(id)setParams({view:'ratio',pane:'saved',metric:id});
          else if(!params.has('metric'))setParams({view:'ratio',pane:'saved'});
        }}/>}
  </div>;
  if(params.get('view')==='pair')return <div className="page mt-root">
    <header className="page-header">
      <div>
        <p className="page-eyebrow"><Icon name="chart" size={15}/> 数据工程</p>
        <h1>双表主从核对</h1>
        <p className="page-description">区分无明细、金额全空与合计为零。试算后可保存口径，按原口径复算并留档，不发布。</p>
      </div>
      <div className="page-actions">{jump}{analysis}
        <Button onClick={()=>setParams({view:'ratio'})}>双表回款率</Button>
        <Button onClick={()=>setParams({})}>返回回款核验</Button>
        <Link className="mt-link" to={base+'/knowledge'}>知识与关联 <Icon name="arrowRight" size={14}/></Link>
        <Button onClick={refresh} icon={<Icon name="refresh" size={15}/>}>刷新来源</Button>
      </div>
    </header>
    {currentProject.status==='archived'?<Alert title="当前项目已归档，请恢复后再核验。" tone="warning"/>:
      historyId!==null?<ArchiveDraft kind="pair" key={base+':pair:'+historyId+':'+revision} base={base} id={historyId}
        refresh={refresh} render={origin=><PairMetric base={base} refresh={refresh} origin={origin}
          openNew={id=>setParams({view:'pair',pane:'saved',metric:id},{replace:true})}/>}/>:
        <PairMetric key={base+':pair:'+revision+':'+params.get('metric')} base={base} refresh={refresh} initial={params.get('metric')}/>}
  </div>;
  return <div className="page mt-root">
    <header className="page-header">
      <div>
        <p className="page-eyebrow"><Icon name="chart" size={15}/> 数据工程</p>
        <h1>{grouped?'单表分组核验':'回款指标核验'}</h1>
        <Link data-testid="p05-professional-entry" to={base+'/assets/statistics'}>打开无代码统计与报告</Link>
        <p className="page-description">{grouped?'按一列分组，核对记录数、金额合计或成对金额比率。不需要先创建关联关系。':
          '按主体核对合同与回款。每份合同只计一次，再与独立复算逐项比较。'}</p>
      </div>
      <div className="page-actions">{jump}{analysis}
        <Button onClick={()=>setParams({view:'ratio'})}>双表回款率</Button>
        <Button onClick={()=>setParams({view:'pair'})}>双表主从核对</Button>
        <Button onClick={toggleGroup}>{grouped?'返回回款核验':'单表分组核验'}</Button>
        <Link className="mt-link" to={base+'/knowledge'}>知识与关联 <Icon name="arrowRight" size={14}/></Link>
        <Button onClick={refresh} icon={<Icon name="refresh" size={15}/>}>刷新来源</Button>
      </div>
    </header>
    {grouped && <GroupMetric key={base+':group:'+revision+':'+(historyId??'')} base={base} refresh={refresh} archived={currentProject.status==='archived'}/>}
    {currentProject.status==='archived'?(!grouped&&<Alert title="当前项目已归档，请恢复后再核验。" tone="warning"/>):
      <>
        <div className="gm-normal" hidden={grouped}>
          <MetricsRegistry key={base+':'+revision} base={base} initial={grouped?null:params.get('metric')}>
            <Sources base={base} refresh={refresh}/>
          </MetricsRegistry>
        </div>
      </>}
  </div>;
}

// Independent selection of both signed legs, with incremental history across page boundaries.
function Sources({base,refresh}:{base:string;refresh:()=>void}) {
  const [offset,setOffset]=useState(0);
  const [list,setList]=useState<Relation[]>([]);
  const [more,setMore]=useState(false);
  const [busy,setBusy]=useState(true);
  const [error,setError]=useState('');
  const [a,chooseA]=useState('');
  const [b,chooseB]=useState('');
  useEffect(()=>{
    const c=new AbortController();
    setBusy(true);
    void apiGet<Relations>(base+'/relationships?limit=100&offset='+offset,{signal:c.signal,timeoutMs:30000})
      .then(({data})=>{
        if (c.signal.aborted) return;
        setList(old=>[...new Map([...old,...data.items].map(r=>[r.id,r])).values()].filter(eligible));
        setMore(data.hasMore);
      }).catch(e=>{if(!c.signal.aborted)setError(toApiClientError(e).message);})
      .finally(()=>{if(!c.signal.aborted)setBusy(false);});
    return ()=>c.abort();
  },[base,offset]);
  const starts=useMemo(()=>{
    const ends=new Map<string,Set<string>>();
    for(const r of list) {
      const key=r.leftAssetId+':'+r.leftVersionId;
      const targets=ends.get(key)??new Set<string>();
      targets.add(r.rightAssetId);ends.set(key,targets);
    }
    return list.filter(r=>{
      const targets=ends.get(r.rightAssetId+':'+r.rightVersionId);
      return targets && (targets.size>1 || !targets.has(r.leftAssetId));
    });
  },[list]);
  const first=starts.find(r=>r.id===a)??starts[0];
  const ends=first?list.filter(r=>follows(first,r)):[];
  const last=ends.find(r=>r.id===b)??ends[0];
  if (error) return <Alert tone="danger" title="读取签认关系失败" action={<Button onClick={refresh}>重试</Button>}>{error}</Alert>;
  if (!offset && busy) return <Skeleton lines={5}/>;
  const older=more && <Button size="sm" disabled={busy} onClick={()=>setOffset(n=>n+100)}>
    {busy?'读取中…':'加载更早的关系'}</Button>;
  if (!first || !last) return <section className="panel"><EmptyState icon="workflow"
    title="需要两段已签认的一对多关系"
    description="请分别导入主体、合同和回款，以主体编号关联主体与合同，再以合同编号关联合同与回款。两段均用单列键、同一合同版本，不附加日期窗口。请将两个金额字段的单位签认为「元」。"
    action={<div className="mt-actions"><Link className="btn btn-primary btn-md" to={base+'/knowledge'}>前往签认</Link>
      <Link className="btn btn-secondary btn-md" to={base+'/assets'}>查看资产</Link>{older}</div>}/></section>;
  const options=(items:Relation[])=>items.map(r=><option value={r.id} key={r.id}>{r.label} · {r.id.slice(0,6)}</option>);
  return <>
    <section className="panel mt-pair" aria-label="指标来源">
      <div className="mt-bar">
        <div className="mt-actions"><h2 className="panel-title">数据来源</h2><Badge tone="accent">已签认 · 1:N</Badge></div>
        {older}
      </div>
      <div className="mt-legs">
        <label className="field"><span className="field-label">主体 → 合同</span>
          <select className="input" value={first.id} onChange={e=>{chooseA(e.target.value);chooseB('');}}>
            {options(starts)}
          </select>
        </label>
        <label className="field"><span className="field-label">合同 → 回款</span>
          <select className="input" value={last.id} onChange={e=>chooseB(e.target.value)}>{options(ends)}</select>
        </label>
      </div>
      <Connections key={first.id+last.id} first={first} last={last} base={base} refresh={refresh}/>
    </section>
  </>;
}

function Connections(props:Chain & {refresh:()=>void}) {
  const {first,last,base,refresh}=props;
  // Only read the three active dictionaries for this chain, not every project asset.
  const path=base+'/knowledge?assetId=';
  const s=useRead<Dictionary>(path+first.leftAssetId,0);
  const c=useRead<Dictionary>(path+first.rightAssetId,0);
  const r=useRead<Dictionary>(path+last.rightAssetId,0);
  const failure=s?.error || c?.error || r?.error;
  if (failure) return <Alert title="读取字段失败" tone="danger" action={<Button onClick={refresh}>重试</Button>}>{failure}</Alert>;
  if (!s?.data || !c?.data || !r?.data) return <Skeleton lines={4}/>;
  const fields:Fields={subjects:s.data.items,contracts:c.data.items,receipts:r.data.items};
  const targets={
    subjects:[first.leftAssetId,first.leftVersionId],contracts:[first.rightAssetId,first.rightVersionId],
    receipts:[last.rightAssetId,last.rightVersionId]
  };
  const keys={subjects:[first.leftKeys[0]!],contracts:[first.rightKeys[0]!,last.leftKeys[0]!],receipts:[last.rightKeys[0]!]};
  const sizes={subjects:first.report.leftRows,contracts:first.report.rightRows,receipts:last.report.rightRows};
  const stale=roles.some(role=>!fields[role].length ||
    fields[role].some(f=>f.assetId!==targets[role][0] || f.assetVersionId!==targets[role][1]) ||
    keys[role].some(k=>!fields[role].some(f=>f.fieldKey===k)));
  if (stale || first.report.rightRows!==last.report.leftRows) return <Alert tone="warning" title="字段或版本已变化，请刷新来源并重新核验。"/>;
  const missing=['contracts','receipts'].filter(t=>!fields[t as Role].some(yuan));
  const reason=keys.contracts[0]===keys.contracts[1]?'合同编号和主体编号不能是同一列，请重新选择关系。':
    roles.some(role=>sizes[role]>5000)?'有输入表超过 5,000 行，请缩小输入范围。':
    roles.some(role=>fields[role].some(f=>keys[role].includes(f.fieldKey) && pendingMeaning(f)))?'关联键有待签认或冲突口径，请先核实。':
    missing.length?missing.map(t=>titles[t as Role]).join('、')+'缺少已签认为「元」的金额字段。不能用未签认字段或直接换算其他单位。':'';
  return <>
    <div className="mt-chain">
      {roles.map(role=>{
        const row=fields[role][0]!;
        return <div key={role}>
          <div className="mt-actions">
            <Badge tone="neutral">{titles[role]}</Badge>
            <Link className="mt-link" to={base+'/assets/'+row.assetId}>{row.assetName}</Link>
            <span className="mt-hint">{sizes[role].toLocaleString('zh-CN')} 行</span>
          </div>
          <p className="mt-hint">{role==='contracts'?'接入 / 接出':'关联键'} · {keys[role].map(k=>fieldName(fields[role],k)).join(' / ')}</p>
        </div>;
      })}
    </div>
    {reason?<Alert tone="warning" title="来源还不能用于核验"
      action={<Link className="mt-link" to={base+'/knowledge'}>检查签认</Link>}>{reason}</Alert>:
      <Parameters {...props} fields={fields} keys={keys}/>}
  </>;
}

function Parameters({first,last,base,fields,keys,refresh}:Chain & {
  fields:Fields; keys:Record<Role,string[]>;refresh:()=>void;
}) {
  const pool=(t:Role)=>fields[t].filter(f=>!keys[t].includes(f.fieldKey));
  const contracts=pool('contracts'), receipts=pool('receipts');
  const amounts=contracts.filter(yuan), paid=receipts.filter(yuan);
  const today=new Date(Date.now()+8*3600*1000).toISOString().slice(0,10);
  const [from,setFrom]=useState(today.slice(0,4)+'-01-01');
  const [asOf,setAsOf]=useState(today);
  const [contractAmount,setContractAmount]=useState(amounts.length===1?amounts[0]!.fieldKey:'');
  const [receiptAmount,setReceiptAmount]=useState(paid.length===1?paid[0]!.fieldKey:'');
  const [contractDate,setContractDate]=useState(guess(contracts,['start_day','start_date','effective_date','生效日期','合同生效日']));
  const [receiptDate,setReceiptDate]=useState(guess(receipts,['paid_day','paid_date','payment_date','回款日期','到账日期']));
  const [receiptId,setReceiptId]=useState(guess(receipts,['receipt_id','payment_id','回款编号','流水号','流水编号']));
  const [status,setStatus]=useState('');
  const [active,setActive]=useState('');
  const [asserted,setAsserted]=useState(false);
  const [pending,setPending]=useState<Mode|null>(null);
  const [result,setResult]=useState<Run|null>(null);
  const [error,setError]=useState('');
  const flight=useRef<AbortController|null>(null);
  useEffect(()=>()=>flight.current?.abort(),[]);
  const all=status==='all-effective';
  const selected=fields.contracts.find(f=>f.fieldKey===contractAmount);
  const received=fields.receipts.find(f=>f.fieldKey===receiptAmount);
  const statusValid=all?asserted:!!status && !!active && active.length<=128 && active.trim()===active && new TextEncoder().encode(active).length<=160;
  const duplicate=(items:string[])=>new Set(items.filter(Boolean)).size!==items.filter(Boolean).length;
  const reason=!isDay(from) || !isDay(asOf) || from>asOf?'请填写真实日期，起始日不能晚于截止日。':
    duplicate([contractAmount,contractDate,status]) || duplicate([receiptAmount,receiptId,receiptDate])?'同一张表的不同用途须选择不同字段。':
    !selected || !received || !yuan(selected) || !yuan(received)?'请分别选择已签认单位为元的金额字段。':
    !contractDate || !receiptDate || !receiptId?'请选择合同生效日、回款日期和回款编号。':
    (!all && status && [contractAmount,contractDate].includes(status))?'请重新选择生效规则。':
    !statusValid?(all?'仅在确认源表已剔除无效合同后勾选。':!status?'请设置合同生效规则。':'请填写生效状态原值，首尾不留空格，最多 160 字节。'):'';
  function reset() {
    flight.current?.abort(); flight.current=null;
    setResult(null);setError('');setPending(null);
  }
  async function verify(mode:Mode) {
    if(reason || flight.current) return;
    reset();
    const c=new AbortController();flight.current=c;setPending(mode);
    const query:Request={
      relationshipIds:[first.id,last.id],from,asOf,mode,contractAmount,contractDate,receiptAmount,receiptDate,receiptId,
      status:all?'all-effective':{field:status,activeValue:active}
    };
    try {
      const {data}=await apiPost<Check>(base+'/metrics/verify',query,{signal:c.signal,timeoutMs:30000});
      if(c.signal.aborted || flight.current!==c) return;
      validate(data,query,fields,base);
      setResult({query,data});
    } catch (e) {
      if (!c.signal.aborted && flight.current===c) setError(toApiClientError(e).message);
    } finally {
      if (flight.current===c) {flight.current=null;setPending(null);}
    }
  }
  function pick(label:string,items:Field[],value:string,set:(s:string)=>void,money=false) {
    return <label className="field"><span className="field-label">{label}</span>
      <select className="input" aria-label={label} value={value} onChange={e=>{reset();set(e.target.value);}}>
        <option value="">请选择字段</option>
        {items.map(f=><option key={f.fieldKey} value={f.fieldKey} disabled={pendingMeaning(f)}>
          {f.fieldName}{money?' · 元':pendingMeaning(f)?' · 待核实':''}
        </option>)}
      </select>
    </label>;
  }
  return <>
    <fieldset className="mt-settings" disabled={!!pending}>
      <legend className="panel-title">核验口径</legend>
      <div className="mt-fields">
        {pick('合同金额',amounts,contractAmount,setContractAmount,true)}
        {pick('合同生效日',contracts,contractDate,setContractDate)}
        {pick('回款金额',paid,receiptAmount,setReceiptAmount,true)}
        {pick('回款日期',receipts,receiptDate,setReceiptDate)}
        {pick('回款编号',receipts,receiptId,setReceiptId)}
      </div>
      <div className="mt-dates">
        <label className="field"><span className="field-label">起始日（含）</span>
          <input type="date" className="input" value={from} min="1000-01-01" max="9999-12-31"
            onChange={e=>{reset();setFrom(e.target.value);}}/>
        </label>
        <label className="field"><span className="field-label">截止日（含）</span>
          <input type="date" className="input" value={asOf} min="1000-01-01" max="9999-12-31"
            onChange={e=>{reset();setAsOf(e.target.value);}}/>
        </label>
        <label className="field"><span className="field-label">合同生效规则</span>
          <select aria-label="合同生效规则" className="input" value={status} onChange={e=>{
            reset();setStatus(e.target.value);setActive('');setAsserted(false);
          }}>
            <option value="">选择状态字段或说明</option>
            <option value="all-effective">源表仅含生效合同</option>
            {contracts.filter(f=>![contractAmount,contractDate].includes(f.fieldKey)).map(f=>
              <option key={f.fieldKey} value={f.fieldKey} disabled={pendingMeaning(f)}>
                按字段 · {f.fieldName}{pendingMeaning(f)?' · 待核实':''}
              </option>)}
          </select>
        </label>
        {all?<label className="mt-consent">
          <input type="checkbox" checked={asserted} onChange={e=>{reset();setAsserted(e.target.checked);}}/>
          我确认所有合同均已生效且未撤销
        </label>:status?<label className="field"><span className="field-label">生效状态原值</span>
          <input className="input" autoComplete="off" maxLength={128} value={active} placeholder="按原文精确匹配"
            onChange={e=>{reset();setActive(e.target.value);}}/>
        </label>:<p className="mt-hint">按原值筛选；若无状态列，需明确确认所有合同均生效。</p>}
      </div>
    </fieldset>
    <div className="mt-hint">
      <p>上海自然日，含首尾两天。合同生效日和回款日都须在区间内，退款按负数计入。合同额为零时不计算回款率。</p>
      <details>
        <summary>查看已签认的金额口径与限制</summary>
        {[selected,received].map((f,i)=>f?.confirmed && <p key={i}>
          {f.assetName} · {f.fieldName}：{f.confirmed.definition}（元） · 来源：{f.confirmed.sourceRef}
        </p>)}
        <p>按当前版本全表检查，再按日期筛选。每表限 5,000 行、4 MiB 规范化内容。金额最多两位小数，不能含单位或千分位。</p>
        <p>同额的不同合同分别计入。明细错例直接累加每笔回款关联的合同金额，仅用于观察重复计入。</p>
      </details>
    </div>
    {error && <Alert tone="danger" title="未取得可核对的结果" action={<Button size="sm" onClick={refresh}>刷新来源</Button>}>{error}</Alert>}
    <div className="mt-bar mt-submit">
      <span role="status" className={reason?'mt-attention':'mt-hint'}>{reason || (pending?'正在核对三份来源并独立复算…':'只读试算，不生成资产。')}</span>
      <div className="mt-actions">
        {pending && <Button onClick={reset}>停止等待</Button>}
        <Button disabled={!!pending || !!reason} data-testid="mt-teach" onClick={()=>void verify('detail-join')}>
          复现明细错例
        </Button>
        <Button variant="primary" disabled={!!pending || !!reason} data-testid="mt-run" icon={<Icon name="chart" size={15}/>}
          onClick={()=>void verify('contract-grain')}>按合同核验</Button>
      </div>
    </div>
    {result && <Outcome key={result.data.fingerprint} run={result} fields={fields} base={base} repaired={(data,repair)=>{
      const expected:Request={...result.query,mode:'contract-grain'};
      validate(data,expected,fields,base);
      setResult({query:expected,data,repair});
    }}/>}
  </>;
}

// The two row sets must be complete, comparable and tied to the selected revisions.
// Never turn an invalid, missing or duplicated subject into a zero-valued result.
function validate(data:Check,query:Request,fields:Fields,base:string) {
  function mismatch():never {throw Error('核验结果与所选来源、口径或记录数不一致。请刷新来源再试。');}
  if ('/projects/'+data.projectId!==base || data.mode!==query.mode || data.from!==query.from || data.asOf!==query.asOf ||
      data.timezone!=='Asia/Shanghai' || data.unit!=='元' || !/^[a-f0-9]{64}$/.test(data.fingerprint) ||
      (Object.keys(query) as (keyof Request)[]).some(k=>JSON.stringify(data.query[k])!==JSON.stringify(query[k]))) mismatch();
  for (const role of roles) {
    const pin=data.source[role], current=fields[role];
    if (pin.assetId!==current[0]?.assetId || pin.versionId!==current[0]?.assetVersionId ||
        pin.scannedRows>5000 || pin.scannedRows<0 || pin.fields.length!==pin.inputs.length) mismatch();
    for (const key of pin.fields) {
      const field=current.find(f=>f.fieldKey===key);
      const input=pin.inputs.find(x=>x.fieldKey===key);
      if (!field || !input || field.confirmed?.id!==input.knowledge?.id ||
          (input.knowledge && input.knowledge.version!==field.revision)) mismatch();
    }
  }
  if (data.status==='blocked') {
    if (!data.issueCount || data.verified || data.rows.length || data.reference.length) mismatch();
    return;
  }
  const decimal=/^-?\d+\.\d\d$/;
  for (const rows of [data.rows,data.reference]) {
    if (rows.length!==data.source.subjects.scannedRows || !rows.length ||
        new Set(rows.map(r=>r.subjectId)).size!==rows.length || rows.some(r=>!r.subjectId ||
          !Number.isSafeInteger(r.contractCount) || !Number.isSafeInteger(r.receiptCount) ||
          !decimal.test(r.contractAmount) || !decimal.test(r.receiptAmount) ||
          (r.contractAmount==='0.00'? r.ratePct!==null : r.ratePct===null || !decimal.test(r.ratePct)))) mismatch();
  }
  const reference=new Map(data.reference.map(r=>[r.subjectId,r]));
  let differences=0;
  for (const row of data.rows) {
    const ref=reference.get(row.subjectId);
    if (!ref) mismatch();
    differences+=values.filter(k=>row[k]!==ref[k]).length;
  }
  const status=differences?'mismatch':query.mode==='contract-grain'?'matched':'teaching-only';
  if (data.status!==status || data.verified!==(status==='matched') || data.issueCount ||
      data.differenceCount!==differences || data.eligibleForReview!==(data.verified && !data.missingSignatures.length)) mismatch();
}

const issues:Record<string,string>={
  empty_subjects:'没有主体记录',invalid_id:'编号缺失或不规范',duplicate_id:'编号重复',invalid_date:'日期无效',
  invalid_amount:'金额格式不符合要求',negative_contract:'合同金额为负',orphan_subject:'找不到主体',
  orphan_contract:'找不到合同',before_contract:'回款早于合同生效日',missing_status:'状态为空或不规范'
};
const issueFields:Record<string,string>={
  subjectId:'主体编号',contractId:'合同编号',receiptId:'回款编号',amount:'金额',startDay:'生效日',paidDay:'回款日',status:'合同状态'
};
function RecordView({position,source,base,fields,close}:{
  position:Position;source:Source;base:string;fields:Field[];close:()=>void;
}) {
  const url=base+'/assets/'+encodeURIComponent(source.assetId)+'/preview?versionId='+encodeURIComponent(source.versionId)+
    '&offset='+(position.recordNumber-1)+'&limit=1';
  const lookup=useRead<AssetPreviewPage>(url,0);
  const row=lookup?.data?.items[0];
  const ok=row && row.recordNumber===position.recordNumber &&
    (position.part===undefined || (row.sourceRow===position.row && row.partOrdinal+1===position.part &&
      row.values[source.fields[0]!]===position.id));
  return <Modal open title="核对来源记录" description={fields[0]!.assetName+' · 第 '+position.recordNumber+' 条记录'} onClose={close}>
    {!lookup?<Skeleton lines={3}/>:!ok?<Alert tone="warning" title="来源位置不一致，无法显示。">{lookup.error}</Alert>:<>
      <p>分片 {row.partOrdinal+1} · 源行 {row.sourceRow}</p>
      <dl className="mt-record" data-testid="mt-source-record">{source.fields.map(key=><div key={key}>
        <dt>{fieldName(fields,key)}</dt><dd>{row.values[key]===''?<i>空串</i>:row.values[key]??'无值'}</dd>
      </div>)}</dl>
    </>}
  </Modal>;
}

const cents=(value:string)=>BigInt(value.replace('.',''));
function amount(value:bigint) {
  const digits=(value<0n?-value:value).toString().padStart(3,'0');
  return (value<0n?'-':'')+digits.slice(0,-2)+'.'+digits.slice(-2);
}
const show=(value:string|number|null,key:Value)=>value===null?'合同额为零，不计算':String(value)+(key==='ratePct'?'%':'');
function Comparison({data,showSource}:{data:Check;showSource:(position:Position)=>void}) {
  const [search,setSearch]=useState('');
  const [diffOnly,setDiffOnly]=useState(false);
  const [page,setPage]=useState(0);
  const [traceId,setTraceId]=useState('');
  const summary=useMemo(()=>{
    const expected=new Map(data.reference.map(r=>[r.subjectId,r]));
    const pairs=data.rows.map(r=>{
      const ref=expected.get(r.subjectId)!;
      return {row:r,ref,diff:values.some(k=>r[k]!==ref[k])};
    });
    const total=(rows:Row[])=>rows.reduce((n,row)=>n+cents(row.contractAmount),0n);
    const actual=total(data.rows),reference=total(data.reference);
    return {pairs,actual,reference,extra:actual-reference,affected:pairs.filter(p=>p.diff).length};
  },[data]);
  const {pairs,actual,reference,extra,affected}=summary;
  const visible=pairs.filter(p=>(!diffOnly || p.diff) && p.row.subjectId.includes(search.trim()));
  const first=page*25;
  const trace=data.trace.find(t=>t.subjectId===traceId);
  const teaching=data.mode==='detail-join';
  const reset=()=>{setPage(0);setTraceId('');};
  return <>
    <dl className="mt-measures" data-testid="mt-summary">
      <div><dt>{teaching?'明细错例':'按合同核算'} · 合同额（元）</dt><dd>{amount(actual)}</dd></div>
      <div><dt>独立复算 · 合同额（元）</dt><dd>{amount(reference)}</dd></div>
      <div className={extra?'is-alert':''}><dt>合同额差值（元）</dt><dd>{extra>0n?'+':''}{amount(extra)}</dd></div>
      <div><dt>差异主体 / 全部主体</dt><dd>{affected} / {pairs.length}</dd></div>
    </dl>
    {teaching && <p className="mt-attention">{data.differenceCount?
      '直接关联合同与回款，会让分次回款的合同被重复计入。请先按合同汇总回款，不要按金额去重。':
      '本期没有观察到明细放大，但错例不能用作核验结论。'}</p>}
    <div className="mt-bar">
      <div className="mt-actions">
        <input type="search" aria-label="搜索主体编号" className="input mt-search" placeholder="搜索主体编号"
          value={search} onChange={e=>{reset();setSearch(e.target.value);}}/>
        <label className="mt-consent"><input type="checkbox" checked={diffOnly} disabled={!affected}
          onChange={e=>{reset();setDiffOnly(e.target.checked);}}/>只看差异</label>
      </div>
      <span className="mt-hint">每格上行为{teaching?'明细错例':'试算'}，下行为独立复算。共 {data.differenceCount} 项差异。</span>
    </div>
    {visible.length?<div className="data-table-wrap mt-table" tabIndex={0} role="region" aria-label="按主体核对">
      <table className="data-table" data-testid="mt-rows">
        <thead><tr><th scope="col">主体编号</th>{values.map(k=><th scope="col" key={k}>{labels[k]}</th>)}<th scope="col">结果</th></tr></thead>
        <tbody>{visible.slice(first,first+25).map(({row,ref,diff})=><tr key={row.subjectId}>
          <th scope="row">{row.subjectId}</th>
          {values.map(k=><td key={k} className={row[k]!==ref[k]?'is-alert':''}>
            <strong>{show(row[k],k)}</strong><small>{show(ref[k],k)}</small>
          </td>)}
          <td>{!diff?<Badge tone={teaching?'neutral':'success'}>{teaching?'无差异':'一致'}</Badge>:
            data.trace.some(t=>t.subjectId===row.subjectId)?<Button size="sm" onClick={()=>setTraceId(row.subjectId)}
              aria-label={'追溯主体 '+row.subjectId}>追溯差异</Button>:<Badge tone="warning">有差异</Badge>}</td>
        </tr>)}</tbody>
      </table>
    </div>:<p className="mt-hint">没有符合条件的主体。</p>}
    {visible.length>25 && <div className="mt-bar">
      <span className="mt-hint">{first+1}–{Math.min(first+25,visible.length)} / {visible.length}</span>
      <div className="mt-actions">
        <Button size="sm" disabled={!page} onClick={()=>{setTraceId('');setPage(page-1);}}>上一页</Button>
        <Button size="sm" disabled={first+25>=visible.length} onClick={()=>{setTraceId('');setPage(page+1);}}>下一页</Button>
      </div>
    </div>}
    {data.traceTruncated && <p className="mt-hint">表格按全部主体核对；仅提供前 12 个差异主体、每表至多 12 条追溯样本。</p>}
    {trace && <section className="mt-trace" data-testid="mt-trace">
      <div className="mt-bar"><strong>主体 {trace.subjectId} · 参与计算的记录</strong>
        <Button size="sm" variant="ghost" onClick={()=>setTraceId('')}>收起追溯</Button>
      </div>
      {roles.map(role=><div className="mt-actions" key={role}>
        <span className="mt-hint">{titles[role]}</span>
        {trace.records.filter(r=>r.table===role).map(r=><button className="mt-link" key={r.recordNumber}
          onClick={()=>showSource(r)}>{r.id} · 分片 {r.part} / 源行 {r.row}</button>)}
      </div>)}
    </section>}
  </>;
}

function Outcome({run,base,fields,repaired}:{run:Run;base:string;fields:Fields;
  repaired:(data:Check,receipt:MetricRepairReceipt)=>void}) {
  const {data,query}=run;
  const [position,showSource]=useState<Position|null>(null);
  const anchor=useRef<HTMLElement>(null);
  useEffect(()=>{anchor.current?.scrollIntoView({block:'start'});},[]);
  const blocked=data.status==='blocked';
  const teaching=data.mode==='detail-join';
  return <section className="mt-outcome" data-testid="mt-outcome" ref={anchor} aria-label="核验结果">
    <div className="mt-bar">
      <div className="mt-actions" role="status">
        <h2 className="panel-title">{teaching?'明细错例 · 仅供教学':'按合同核验'}</h2>
        <Badge tone={blocked?'danger':data.verified?'success':'warning'} dot>
          {blocked?'输入有误':data.verified?'两路计算一致':data.status==='teaching-only'?'仅作对照':'发现差异'}
        </Badge>
      </div>
      <div className="mt-actions"><span className="mt-hint">{query.from} 至 {query.asOf} · 含首尾日</span>
        <MetricEvidenceButton projectId={data.projectId} target={{kind:'triple',origin:'trial',query:data.query,fingerprint:data.fingerprint}}/>
        {teaching && !blocked && <MetricRepairAction before={data} accept={repaired}/>} 
      </div>
    </div>
    {run.repair && <MetricRepairOutcome data={run.repair}/>}
    {blocked?<div className="mt-stack">
      <Alert tone="danger" title={'发现 '+data.issueCount+' 个输入问题，本次未计算'}>
        全表检查先于日期筛选。请核实来源后再试，不能把异常当作零。{data.issuesTruncated?'这里只列前 100 项。':''}
      </Alert>
      <div className="data-table-wrap mt-issues" tabIndex={0} role="region" aria-label="输入问题">
        <table className="data-table">
          <thead><tr><th>来源</th><th>记录编号</th><th>字段</th><th>原因</th><th>版本内位置</th></tr></thead>
          <tbody>{data.issues.map((item,i)=><tr key={i}>
            <td>{titles[item.table]}</td><td>{item.id || '未识别'}</td><td>{issueFields[item.field]??item.field}</td>
            <td>{issues[item.code]??item.code}</td>
            <td>{item.row>0?<button className="mt-link" onClick={()=>showSource({...item,row:undefined,recordNumber:item.row})}>
              第 {item.row} 条记录
            </button>:'无记录'}</td>
          </tr>)}</tbody>
        </table>
      </div>
    </div>:<Comparison data={data} showSource={showSource}/>}
    <div className="mt-hint mt-proof">
      {data.missingSignatures.length>0 && <p>另有 {data.missingSignatures.length} 个非金额字段未签认。计算结果不能替代业务签认。</p>}
      {roles.some(role=>data.source[role].declaredParts===null) &&
        <p>部分来源未声明分片总数，仅核对当前版本已读记录。</p>}
      <details>
        <summary>核验依据、来源版本与计算方式</summary>
        <p>合同状态：{query.status==='all-effective'?'已明确确认全部生效且未撤销':
          fieldName(fields.contracts,query.status.field)+' 精确等于「'+query.status.activeValue+'」'}。</p>
        <p>SQLite 用整数分累计金额，独立程序按合同逐笔核账。回款率 = 回款额 ÷ 合同额 × 100%，最终保留两位小数；分母为零时无比率。</p>
        {!!data.missingSignatures.length && <p>未签认：{data.missingSignatures.map(x=>titles[x.table]+' · '+fieldName(fields[x.table],x.field)).join('、')}</p>}
        {roles.map(role=><p key={role}>{titles[role]} · {fields[role][0]!.assetName} · {data.source[role].scannedRows} 行 · 版本 <code>{data.source[role].versionId}</code></p>)}
        <p>核验指纹 <code>{data.fingerprint}</code></p>
        {data.sql && <pre>{data.sql}</pre>}
      </details>
    </div>
    {!blocked && <MetricSaver trial={data}/>}
    {position && <RecordView source={data.source[position.table]} position={position} base={base}
      fields={fields[position.table]} close={()=>showSource(null)}/>}
  </section>;
}
