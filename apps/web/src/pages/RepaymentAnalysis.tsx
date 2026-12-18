import {useEffect,useLayoutEffect,useRef,useState,type FormEvent} from 'react';
import {Link} from 'react-router-dom';
import type {EvidenceCoordinate,MetricEvidenceRows,PairRatioRow,RepaymentDrill,RepaymentOffers,
  RepaymentPoint,RepaymentReceiptRef,RepaymentReportFile,RepaymentSeries,RepaymentSeriesRequest} from '@datapilot/contracts';
import {Icon} from '../components/Icon';
import {Alert} from '../components/ui/Alert';
import {Badge} from '../components/ui/Badge';
import {Button} from '../components/ui/Button';
import {Modal} from '../components/ui/Modal';
import {Skeleton} from '../components/ui/Skeleton';
import {apiGet,apiPost,toApiClientError} from '../lib/api';
import {formatDateTime} from '../lib/format';
import {ResultEvidenceDialog} from './ResultEvidenceDialog';
import {ratioSame} from './PairRatioSchemas';
import {Quantity,ReceiptTrend} from './ReceiptTrend';
import './RepaymentAnalysis.css';

type Offer=RepaymentOffers['items'][number];
const id=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const digest=/^[0-9a-f]{64}$/;
const plain=/^-?(?:0|[1-9]\d{0,43})\.\d{2}$/u;
const date=/^[1-9]\d{3}-\d{2}-\d{2}$/;
const basisName={aligned:'绑定相符',drift:'依据已变',archived:'项目归档',unavailable:'当前来源不可用'};
const valueName={verified:'独立复算一致',incomplete:'覆盖不足', 'undefined-ratio':'分母为零', 'missing-group':'该期无此分组'};
const valueHint={verified:'取自保存的两路一致回执',incomplete:'已知金额只是小计；不出比率',
  'undefined-ratio':'有封存金额，但不出比率','missing-group':'没有对应组，不补零'};
const groupName=(v:string|null)=>v===null?'全体':v===''?'（空值分组）':v;
const coordName=(c:EvidenceCoordinate)=>c.role+' · '+c.label+' · 分片 '+c.part+' / 行 '+c.row;
const urlOf=(base:string)=>base+'/metrics/analysis/repayment';
function bail():never{throw Error('返回的内容与当前项目、回执或视图不符，未打开其他记录。');}
const refOK=(r:RepaymentReceiptRef)=>r?.kind==='ratio'&&r.revision===null&&id.test(r.definitionId)&&id.test(r.receiptId)&&
  [r.definitionHash,r.receiptHash,r.fingerprint].every(x=>typeof x==='string'&&digest.test(x));
function rowOK(v:PairRatioRow|null) {
  return v===null||!!v&&[v.contractYuan,v.receiptYuan,v.percent].every(x=>x===null||typeof x==='string'&&plain.test(x))&&
    typeof v.key==='string'&&typeof v.coverageComplete==='boolean'&&[v.contracts,v.receipts,v.refunds].every(x=>Number.isSafeInteger(x)&&x>=0)&&
    (v.percent===null||v.coverageComplete);
}
async function assertSeries(data:RepaymentSeries,p:string,q:RepaymentSeriesRequest,cohort:string,members:Offer[]){
  const {viewHash,groups:_choices,groupCount:_count,...body}=data;
  if(data.projectId!==p||data.version!==1||data.kind!=='pair-ratio-trend'||data.comparison!=='cumulative-as-of'||
    data.readOnly!==true||data.snapshotOnly!==true||data.group!==q.group||!digest.test(viewHash)||
    !Array.isArray(data.groups)||data.groups.length>48||data.groups.some(k=>typeof k!=='string')||
    !Number.isSafeInteger(data.groupCount)||data.groupCount<data.groups.length||data.cohort.sha256!==cohort||data.cohort.zone!=='Asia/Shanghai'||data.cohort.moneyUnit!=='元'||data.cohort.ratioUnit!=='%'||
    !Array.isArray(data.points)||data.points.length!==q.receipts.length||data.points.some((x,i)=>
      !refOK(x.ref)||!q.receipts.some(r=>ratioSame(r,x.ref))||!members.some(m=>m.definitionId===x.ref.definitionId&&m.asOf===x.asOf)||
      (i>0&&data.points[i-1]!.asOf>=x.asOf)||!rowOK(x.value)||!ratioSame(x.value,x.reference)||
      !Object.hasOwn(basisName,x.basis)||!Object.hasOwn(valueName,x.valueState)||
      (x.value?.percent!=null)!==(x.valueState==='verified')))bail();
  const key=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(body)));
  if(Array.from(new Uint8Array(key),b=>b.toString(16).padStart(2,'0')).join('')!==viewHash)bail();
}


const offerTitle=(o:Offer)=>o.from+' 起 · '+(o.groupField?'按 '+o.groupField+' 分组':'不分组')+' · '+
  (o.noReceipts==='confirmed-zero'?'无流水计零':'无流水保留缺失')+' · '+o.cohortHash.slice(0,6);

export function RepaymentAnalysis({base,projectId}:{base:string;projectId:string}){
  const endpoint=urlOf(base);
  const [offers,setOffers]=useState<RepaymentOffers|null>(null),[cohort,setCohort]=useState('');
  const [picks,pick]=useState<Record<string,string>>({});
  const [view,render]=useState<RepaymentSeries|null>(null),[rev,refresh]=useState(0);
  const [issue,fail]=useState(''),[pending,busy]=useState(''),[invalidated,invalidate]=useState(false);
  const [drill,showDrill]=useState<RepaymentPoint|null>(null),[exporting,setExporting]=useState(false);
  const [groupMenu,setGroupMenu]=useState('all'),[manual,setManual]=useState('');
  const flight=useRef<AbortController|null>(null),work=useRef<HTMLElement|null>(null),trigger=useRef<HTMLButtonElement|null>(null);
  const focusView=useRef<string|null>(null);
  useLayoutEffect(()=>{
    if(!view||!work.current||focusView.current!==view.viewHash)return;
    focusView.current=null;work.current.focus();
  },[view]);
  useEffect(()=>{
    const ctl=new AbortController();
    void apiGet<RepaymentOffers>(endpoint,{signal:ctl.signal,timeoutMs:30000}).then(({data})=>{
      if(data.projectId!==projectId||data.version!==1||!data.readOnly||!Array.isArray(data.items)||data.items.length>50||
        data.items.some(i=>!id.test(i.definitionId)||!digest.test(i.definitionHash)||!digest.test(i.cohortHash)||
          !date.test(i.from)||!date.test(i.asOf)||!Array.isArray(i.receipts)||i.receipts.length>250||
          i.receipts.some(s=>!refOK(s.ref)||s.ref.definitionId!==i.definitionId||s.ref.definitionHash!==i.definitionHash)))bail();
      if(!ctl.signal.aborted){
        setOffers(data);setCohort(data.items.find(i=>i.receipts.length)?.cohortHash??data.items[0]?.cohortHash??'');
      }
    }).catch(e=>{if(!ctl.signal.aborted)fail(toApiClientError(e).message);});
    return ()=>{ctl.abort();flight.current?.abort();};
  },[endpoint,projectId,rev]);
  const list=offers?.items??[],families=[...new Map(list.map(i=>[i.cohortHash,i])).values()];
  const choices=list.filter(i=>i.cohortHash===cohort);
  const references=choices.flatMap(i=>{const v=i.receipts.find(x=>picks[i.definitionId]===x.ref.receiptId);return v?[v.ref]:[];});
  const selectedDay=(o:Offer)=>choices.some(v=>v.definitionId!==o.definitionId&&v.asOf===o.asOf&&!!picks[v.definitionId]);
  const clear=()=>{focusView.current=null;render(null);invalidate(false);showDrill(null);fail('');setGroupMenu('all');setManual('');};
  function select(o:Offer,r:string){
    clear();pick(prev=>{
      const next={...prev};if(r)next[o.definitionId]=r;else delete next[o.definitionId];return next;
    });
  }
  type Request=RepaymentSeriesRequest;
  async function generate(group:string|null,refs=references,focus=true){
    if(!refs.length||flight.current)return;
    const ctl=new AbortController();flight.current=ctl;busy('读取分析');fail('');
    const body:Request={receipts:refs,group};
    try {
      const {data}=await apiPost<RepaymentSeries>(endpoint+'/series',body,{signal:ctl.signal,timeoutMs:30000});
      await assertSeries(data,projectId,body,cohort,choices);
      if(!ctl.signal.aborted){
        // Run focus after React commits the selected result, not after an assumed next animation frame.
        focusView.current=focus?data.viewHash:null;
        render(data);invalidate(false);
      }
    }catch(e){if(!ctl.signal.aborted){render(null);fail(toApiClientError(e).message);}}
    finally{if(flight.current===ctl){flight.current=null;busy('');}}
  }
  async function download(format:'json'|'html'){
    if(!view||invalidated||flight.current)return;
    const result=view,ctl=new AbortController();flight.current=ctl;busy('核对导出');fail('');
    try {
      const {data}=await apiPost<RepaymentReportFile>(endpoint+'/report',
        {series:{receipts:result.points.map(p=>p.ref),group:result.group},viewHash:result.viewHash,format},
        {signal:ctl.signal,timeoutMs:30000});
      const {groups:_choices,groupCount:_count,...selected}=result;
      if(data.version!==1||data.projectId!==projectId||data.viewHash!==result.viewHash||
        data.format!==format||data.contentType!==(format==='json'?'application/json':'text/html')||
        data.fileName!=='DataPilot-累计回款分析-'+result.viewHash.slice(0,12)+'.'+format||
        typeof data.body!=='string'||data.body.length>512*1024||
        (format==='json'&&!ratioSame(JSON.parse(data.body),selected)))bail();
      if(ctl.signal.aborted)return;
      const address=URL.createObjectURL(new Blob([data.body],{type:data.contentType+';charset=utf-8'}));
      const a=document.createElement('a');a.href=address;a.download=data.fileName;a.click();
      setTimeout(()=>URL.revokeObjectURL(address),5000);
      setExporting(false);
    }catch(e){if(!ctl.signal.aborted){setExporting(false);invalidate(true);fail(toApiClientError(e).message);}}
    finally{if(flight.current===ctl){flight.current=null;busy('');}}
  }
  function changeGroup(e:FormEvent){
    e.preventDefault();if(!view)return;
    const group=groupMenu==='all'?null:groupMenu==='manual'?manual:view.groups[Number(groupMenu)];
    if(group!==undefined)void generate(group,view.points.map(p=>p.ref),false);
  }
  function closeDrill(){
    showDrill(null);requestAnimationFrame(()=>trigger.current?.focus({preventScroll:true}));
  }
  const last=view?.points.at(-1),selectedToday=last?.asOf??'';
  return <>
    <header className="page-header">
      <div><p className="page-eyebrow"><Icon name="chart" size={15}/> 指标核验</p><h1>分析与报告</h1>
        <p className="page-description">用留档的双表回款率回执比较累计进度，回到原口径和来源行。</p></div>
      <div className="page-actions">
        <Link className="btn btn-secondary btn-md" to={base+'/metrics?view=analysis&scope=triple'}>三表累计分析</Link>
        <Link className="btn btn-secondary btn-md" to={base+'/metrics?view=ratio&pane=saved'}>回款率口径</Link>
        <Link className="btn btn-secondary btn-md" to={base+'/metrics?view=catalog'}>全部指标</Link>
      </div>
    </header>
    <section className="panel ra-panel" data-testid="ra-selection" aria-labelledby="ra-choices">
      <div className="ra-head"><div><small>01 / 选择证据</small><h2 id="ra-choices">选择多个截止日</h2></div>
        <Button size="sm" disabled={!!pending} onClick={()=>{clear();setOffers(null);pick({});refresh(v=>v+1);}}>刷新已存回执</Button></div>
      <p className="ra-note">同一来源版本、签认、起日及无流水规则才可比较。每个截止日一份回执，最多八期。</p>
      {!offers&&!issue&&<Skeleton lines={3}/>}
      {offers&&!list.some(i=>i.receipts.length)&&<div className="ra-empty" role="status">
        <strong>还没有比较依据</strong><p>请先在「双表回款率」保存口径，然后手动按原口径复算并留档。试算和迁入历史不会自动进入分析。</p>
        <Link to={base+'/metrics?view=ratio'}>去双表回款率</Link>
      </div>}
      {families.length>0&&<div className="ra-control">
        <label className="field"><span className="field-label">可比口径组</span>
          <select className="input" aria-label="可比口径组" value={cohort} disabled={!!pending} onChange={e=>{
            clear();pick({});setCohort(e.target.value);
          }}>{families.map(o=><option key={o.cohortHash} value={o.cohortHash}>{offerTitle(o)}</option>)}</select></label>
      </div>}
      {!!choices.length&&<div className="ra-choices">
        {choices.map(o=>{
          const used=picks[o.definitionId]??'',first=o.receipts[0];
          return <div className="ra-choice" key={o.definitionId}>
            <label className="ra-check"><input type="checkbox" aria-label={'选择截止日 '+o.asOf+' '+o.name} checked={!!used}
              disabled={!!pending||!first||!used&&(references.length>=8||selectedDay(o))}
              onChange={e=>select(o,e.target.checked?(first?.ref.receiptId??''):'')}/>
              <span><strong>{o.asOf}</strong><small>{o.name}</small></span>
            </label>
            {!first?<span className="ra-faint">未核验 · 无回执</span>:!!used&&
              <label className="field"><span className="field-label">原回执</span><select className="input" aria-label={'原回执 '+o.asOf}
                value={used} disabled={!!pending} onChange={e=>select(o,e.target.value)}>
                {o.receipts.map(s=><option key={s.ref.receiptId} value={s.ref.receiptId}>
                  {formatDateTime(s.recordedAt)} · {s.coverageComplete?'覆盖完整':'覆盖不足'} · {s.ref.receiptId.slice(0,8)}
                </option>)}</select></label>}
          </div>;
        })}
      </div>}
      {!!choices.length&&<div className="ra-actions">
        <Button variant="primary" disabled={!references.length||!!pending}
          onClick={()=>{setGroupMenu('all');setManual('');void generate(null);}}>{pending==='读取分析'?'分析中…':'生成分析'}</Button>
        <span className="ra-note" role="status">已选 {references.length} / 8 期</span>
      </div>}
    </section>
    {issue&&<Alert tone="warning" title="未完成本次操作">{issue}</Alert>}
    {view&&<section ref={work} tabIndex={-1} className="panel ra-panel ra-result" data-testid="ra-result" aria-labelledby="ra-results">
      <div className="ra-head"><div><small>02 / 回执分析</small><h2 id="ra-results">累计回款走势</h2></div>
        <Badge tone="neutral">历史回执 · 未重新执行</Badge></div>
      <div className="ra-hero">
        <div className="ra-kpi"><span>{groupName(view.group)} · 截止 {selectedToday}</span>
          <strong data-testid="ra-last-percent"><Quantity value={last?.value?.percent}/></strong>
          <small>{last?valueHint[last.valueState]:''}</small></div>
        <ReceiptTrend points={view.points}/>
      </div>
      <p className="ra-note">统一起日 {view.cohort.from} · 上海自然日（含首尾）· 先按分累计再算比率。金额单位：元。</p>
      {view.points.some(p=>p.basis!=='aligned')&&<Alert tone="warning" title="至少一份回执的原绑定不再有效">
        原封存结果仍可查看，历史值不能作为当前核验。不会换用新版本。
      </Alert>}
      {view.cohort.groupField&&<form className="ra-group" onSubmit={changeGroup}>
        <label className="field"><span className="field-label">查看范围</span><select className="input" aria-label="查看范围" value={groupMenu}
          disabled={!!pending} onChange={e=>setGroupMenu(e.target.value)}>
          <option value="all">全体</option>{view.groups.map((k,i)=><option key={k} value={String(i)}>{groupName(k)}</option>)}
          <option value="manual">输入精确分组键</option>
        </select></label>
        {groupMenu==='manual'&&<label className="field"><span className="field-label">精确分组键</span>
          <input className="input" maxLength={160} value={manual} disabled={!!pending} onChange={e=>setManual(e.target.value)}/>
        </label>}
        <Button type="submit" size="sm" disabled={!!pending}>应用范围</Button>
        {view.groupCount>view.groups.length&&<span className="ra-note">下拉只列前 {view.groups.length} 项（共 {view.groupCount} 项）。</span>}
      </form>}
      <table className="ra-table" aria-label="累计回款期末结果">
        <thead><tr><th scope="col">截止日</th><th scope="col">合同额</th><th scope="col">净到账</th>
          <th scope="col">回款率</th><th scope="col">覆盖 / 绑定</th><th scope="col">证据</th></tr></thead>
        <tbody>{view.points.map(p=><tr key={p.ref.receiptId} data-testid="ra-point">
          <th scope="row"><time dateTime={p.asOf}>{p.asOf}</time><small>{p.name}</small></th>
          <td data-label="合同额（元）"><Quantity value={p.value?.contractYuan} money/></td>
          <td data-label="净到账（元）"><Quantity value={p.value?.receiptYuan} money/></td>
          <td data-label="回款率"><strong><Quantity value={p.value?.percent}/></strong></td>
          <td data-label="覆盖 / 绑定"><span>{valueName[p.valueState]}</span><small title={p.basisReason??undefined}>{basisName[p.basis]}</small></td>
          <td data-label="证据"><Button size="sm" disabled={!!pending} onClick={e=>{
            trigger.current=e.currentTarget;showDrill(p);
          }}>下钻</Button></td>
        </tr>)}</tbody>
      </table>
      <div className="ra-actions">
        <Button size="sm" disabled={!!pending||invalidated} onClick={()=>setExporting(true)}
          icon={<Icon name="download" size={14}/>}>导出带来源报告</Button>
        <span className="ra-note">仅导出此视图，带回执指纹；不含逐行原值、SQL 或文档原文。</span>
      </div>
      {invalidated&&<Button size="sm" disabled={!!pending} onClick={()=>void generate(view.group,view.points.map(p=>p.ref))}>重新核对视图</Button>}
    </section>}
    {view&&drill&&<Drill key={drill.ref.receiptId} base={base} p={projectId} point={drill} group={view.group} close={closeDrill}/>}
    {view&&exporting&&<Modal open title="导出带来源报告" description="下载之前会重新核对所选回执和视图。"
      busy={!!pending} onClose={()=>setExporting(false)} footer={<>
      <Button onClick={()=>void download('json')} disabled={!!pending}>下载 JSON</Button>
      <Button variant="primary" onClick={()=>void download('html')} disabled={!!pending}>下载可打印 HTML</Button></>}>
      <p>这份报告保留 {view.points.length} 个截止日的回执结果、独立复算和所用输入版本。不重新验证业务，也不把缺失变成零。</p>
    </Modal>}
  </>;
}

function Drill({base,p,point,group,close}:{base:string;p:string;point:RepaymentPoint;group:string|null;close:()=>void}){
  const endpoint=urlOf(base),[offset,page]=useState(0),[result,show]=useState<RepaymentDrill|null>(null);
  const [err,fail]=useState(''),[evidence,read]=useState<MetricEvidenceRows['items'][number]|null>(null);
  const raw=useRef<AbortController|null>(null),[loading,busy]=useState(false);
  const ref=point.ref;
  useEffect(()=>{
    const c=new AbortController();
    void apiPost<RepaymentDrill>(endpoint+'/drill',{receipt:ref,group,offset},{signal:c.signal,timeoutMs:30000}).then(({data})=>{
      if(data.version!==1||data.projectId!==p||!data.readOnly||data.group!==group||!ratioSame(data.receipt,ref)||
        !Array.isArray(data.rows)||data.rows.length>20||data.rows.some(r=>!rowOK(r.value)||!ratioSame(r.value,r.reference)||
          !Array.isArray(r.coordinates)||r.coordinates.length>7||r.coordinateCount<r.coordinates.length))bail();
      if(!c.signal.aborted)show(data);
    }).catch(e=>{if(!c.signal.aborted)fail(toApiClientError(e).message);});
    return ()=>{c.abort();raw.current?.abort();raw.current=null;};
  },[endpoint,p,ref,group,offset]);
  function next(n:number){raw.current?.abort();raw.current=null;busy(false);show(null);read(null);fail('');page(n);}
  async function rawRow(contract:string,coordinate:EvidenceCoordinate){
    if(raw.current)return;
    const c=new AbortController();raw.current=c;busy(true);read(null);fail('');
    try{
      const {data}=await apiPost<MetricEvidenceRows&{receipt:RepaymentReceiptRef;group:string|null;contract:string}>(endpoint+'/rows',
        {receipt:ref,group,contract,selection:[coordinate]},{signal:c.signal,timeoutMs:30000});
      const row=data.items[0];
      if(data.projectId!==p||data.usedForExecution!==false||data.group!==group||data.contract!==contract||
        !ratioSame(data.receipt,ref)||data.items.length!==1||!row||!ratioSame(row.coordinate,coordinate))bail();
      if(!c.signal.aborted)read(row);
    }catch(e){if(!c.signal.aborted)fail(toApiClientError(e).message);}
    finally{if(raw.current===c){raw.current=null;busy(false);}}
  }
  return <ResultEvidenceDialog projectId={p} title={point.asOf+' · '+groupName(group)} description="从这一期原回执查证，不运行新任务。"
    onClose={close} action="查看原回执与口径" closeLabel="关闭查证" target={{origin:'receipt',kind:'ratio',
      definitionId:ref.definitionId,receiptId:ref.receiptId,fingerprint:ref.fingerprint}}>
    {openBasis=><div className="ra-drill" data-testid="ra-drill">
      <div className="ra-actions"><Badge tone="neutral">历史回执</Badge>{openBasis}</div>
      {point.reference&&<p className="ra-note">独立台账：合计合同额 {point.reference.contractYuan??'—'} 元 · 净到账 {point.reference.receiptYuan??'—'} 元 ·
        比率 <Quantity value={point.reference.percent}/>。</p>}
      <p className="ra-note">原回执 <code>{ref.receiptId}</code></p>
      {err&&<Alert tone="warning" title="不能读取证据">{err}</Alert>}
      {!result&&!err&&<Skeleton lines={3}/>}
      {result&&(!result.rows.length?<p>这一期没有符合范围的合同。</p>:<>
        <p className="ra-note">共 {result.total} 份合同。仅在手动选择时读取所列原行。</p>
        {result.rows.map(x=><details key={x.value.key} className="ra-contract" data-testid="ra-contract">
          <summary><strong>{x.value.key}</strong><span>{x.value.receiptYuan??'—'} 元净到账 · <Quantity value={x.value.percent}/></span></summary>
          <div className="ra-contract-body">
            <p>合同额 {x.value.contractYuan??'—'} 元；独立复算净到账 {x.reference.receiptYuan??'—'} 元。</p>
            <p className="ra-note">本合同 {x.coordinateCount} 条原坐标{x.coordinates.length<x.coordinateCount?'；这里只列前 '+x.coordinates.length+' 条':''}。</p>
            <ul>{x.coordinates.map(c=><li key={c.role+':'+c.part+':'+c.row}>
              <button type="button" className="ra-row-button" disabled={loading} onClick={()=>void rawRow(x.value.key,c)}>{coordName(c)}</button>
            </li>)}</ul>
            {evidence&&x.coordinates.some(c=>ratioSame(c,evidence.coordinate))&&<div className="ra-raw" data-testid="ra-raw" role="status">
              <strong>{coordName(evidence.coordinate)}</strong>
              {evidence.status==='unavailable'?<p>{evidence.reason}</p>:<dl>{evidence.values.map(v=><div key={v.field}>
                <dt>{v.field}</dt><dd>{v.raw===''?'（空串）':v.raw}{v.truncated&&'（已截断）'}</dd></div>)}</dl>}
            </div>}
          </div>
        </details>)}
        {(offset>0||result.nextOffset!==null)&&<div className="ra-actions">
          <Button size="sm" disabled={offset===0||loading} onClick={()=>next(offset-20)}>上一页</Button>
          <Button size="sm" disabled={result.nextOffset===null||loading} onClick={()=>{if(result.nextOffset!==null)next(result.nextOffset);}}>下一页</Button>
        </div>}
      </>)}
    </div>}
  </ResultEvidenceDialog>;
}
