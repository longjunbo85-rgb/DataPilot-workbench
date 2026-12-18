import {useEffect,useMemo,useRef,useState,type FormEvent} from 'react';
import {Link} from 'react-router-dom';
import type {RepaymentReportFile,TripleRepaymentDetail,TripleRepaymentOffer,TripleRepaymentOffers,TripleRepaymentPoint,
  TripleRepaymentRef,TripleRepaymentSeries,TripleRepaymentSeriesInput,TripleRepaymentValue} from '@datapilot/contracts';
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

const digest=/^[0-9a-f]{64}$/;
const uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const day=/^[1-9]\d{3}-\d\d-\d\d$/;
const decimal=/^-?(?:0|[1-9]\d{0,43})\.\d{2}$/;
const basisName={aligned:'绑定相符',drift:'依据已变',unavailable:'来源不可用',archived:'项目归档'};
const statusName={eligible:'可对照原回执',unrun:'未核验 · 无回执',unverified:'原回执未通过或签认不足',
  'not-contract-grain':'教学口径 · 不可比较','missing-audit':'缺原执行审计 · 不可比较'};
const valueName={verified:'已独立复算','undefined-ratio':'零分母 · 不出比率','choose-subject':'先选择主体','missing-subject':'原回执无此主体'};
const label={subjects:'主体表',contracts:'合同表',receipts:'回款表'};
const root=(base:string)=>base+'/metrics/analysis/triple-repayment';
function bad():never{throw Error('未能确认项目、定义修订或原回执。没有替代依据。');}
const names=(r:TripleRepaymentRef)=>r.definitionId+':'+r.revision;
const key=(x:TripleRepaymentOffer)=>x.definitionId+':'+x.revision;
function refOK(x:TripleRepaymentRef){
  return x?.kind==='triple'&&[x.definitionId,x.receiptId].every(v=>typeof v==='string'&&uuid.test(v))&&
    [x.definitionHash,x.fingerprint,x.evidenceHash].every(v=>typeof v==='string'&&digest.test(v))&&
    Number.isSafeInteger(x.revision)&&x.revision>0;
}
function valueOK(v:TripleRepaymentValue|null,q:string|null){
  return v===null||!!v&&typeof v.subjectId==='string'&&v.subjectId===q&&
    [v.contractYuan,v.receiptYuan].every(x=>typeof x==='string'&&decimal.test(x))&&
    [v.contracts,v.receipts].every(n=>Number.isSafeInteger(n)&&n>=0&&n<=5000)&&
    (v.contractYuan==='0.00'?v.percent===null:typeof v.percent==='string'&&decimal.test(v.percent));
}
function samePoint(p:TripleRepaymentPoint,r:TripleRepaymentRef,subject:string|null){
  return refOK(p.ref)&&ratioSame(p.ref,r)&&valueOK(p.value,subject)&&ratioSame(p.value,p.reference)&&
    (p.value?.percent!=null)===(p.valueState==='verified')&&Object.hasOwn(basisName,p.basis)&&Object.hasOwn(valueName,p.valueState);
}
async function assertSeries(p:string,out:TripleRepaymentSeries,q:TripleRepaymentSeriesInput,selected:TripleRepaymentOffer[]){
  const {viewHash,subjects,subjectCount,...body}=out;
  if(out.projectId!==p||out.version!==1||out.kind!=='triple-repayment-trend'||out.comparison!=='cumulative-as-of'||
    !out.readOnly||!out.snapshotOnly||out.subjectId!==q.subjectId||!digest.test(viewHash)||
    !Array.isArray(subjects)||subjects.length>48||subjects.some(k=>typeof k!=='string')||!Number.isSafeInteger(subjectCount)||
    subjectCount<subjects.length||out.cohort.zone!=='Asia/Shanghai'||out.cohort.moneyUnit!=='元'||out.cohort.ratioUnit!=='%'||
    out.cohort.query.mode!=='contract-grain'||!digest.test(out.cohort.sha256)||!Array.isArray(out.points)||
    out.points.length!==q.receipts.length||out.points.some((p,i)=>{
      const r=q.receipts.find(r=>r.receiptId===p.ref.receiptId),c=selected.find(o=>key(o)===names(p.ref));
      return !r||!c||c.asOf!==p.asOf||!samePoint(p,r,q.subjectId)||(i>0&&out.points[i-1]!.asOf>=p.asOf);
    }))bad();
  const h=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(body)));
  if(Array.from(new Uint8Array(h),x=>x.toString(16).padStart(2,'0')).join('')!==viewHash)bad();
}

export function TripleRepaymentAnalysis({base,projectId}:{base:string;projectId:string}){
  const url=root(base);
  const [offers,found]=useState<TripleRepaymentOffers|null>(null),[counter,reload]=useState(0);
  const [family,selectFamily]=useState(''),[picked,pick]=useState<string[]>([]);
  const [view,draw]=useState<TripleRepaymentSeries|null>(null),[scope,scopeTo]=useState(''),[manual,setManual]=useState('');
  const [problem,warn]=useState(''),[busy,pending]=useState(false),[expired,expire]=useState(false);
  const [exported,offerExport]=useState(false),[point,setPoint]=useState<TripleRepaymentPoint|null>(null);
  const controller=useRef<AbortController|null>(null),viewFocus=useRef<HTMLElement|null>(null),trigger=useRef<HTMLButtonElement|null>(null);
  const choices=useMemo(()=>offers?.items.filter(o=>o.candidatePolicyHash===family)??[],[offers,family]);
  const families=useMemo(()=>[...new Map(offers?.items.map(o=>[o.candidatePolicyHash,o])??[]).values()],[offers]);
  const selected=choices.filter(o=>picked.includes(key(o))&&o.receipt!==null);
  const refs=selected.flatMap(o=>o.receipt?[o.receipt.ref]:[]);
  useEffect(()=>{
    const c=new AbortController();
    void apiGet<TripleRepaymentOffers>(url,{signal:c.signal,timeoutMs:30000}).then(({data})=>{
      if(data.version!==1||data.projectId!==projectId||data.readOnly!==true||!Array.isArray(data.items)||data.items.length>80||
        data.items.some(o=>!uuid.test(o.definitionId)||!digest.test(o.definitionHash)||!digest.test(o.candidatePolicyHash)||
          !day.test(o.asOf)||!day.test(o.from)||!Object.hasOwn(statusName,o.state)||(o.state==='eligible')!==!!o.receipt||
          o.receipt&&(!refOK(o.receipt.ref)||names(o.receipt.ref)!==key(o)||o.receipt.ref.definitionHash!==o.definitionHash)))bad();
      if(!c.signal.aborted){found(data);selectFamily(data.items.find(o=>o.receipt)?.candidatePolicyHash??data.items[0]?.candidatePolicyHash??'');}
    }).catch(e=>{if(!c.signal.aborted)warn(toApiClientError(e).message);});
    return ()=>{c.abort();controller.current?.abort();};
  },[url,projectId,counter]);
  function clear(){draw(null);scopeTo('');setManual('');warn('');expire(false);}
  async function load(subjectId:string|null,keep=false){
    if(!refs.length||controller.current)return;
    const c=new AbortController();controller.current=c;pending(true);warn('');
    try{
      const q={receipts:refs,subjectId}, {data}=await apiPost<TripleRepaymentSeries>(url+'/series',q,{signal:c.signal,timeoutMs:30000});
      await assertSeries(projectId,data,q,selected);
      if(!c.signal.aborted){draw(data);expire(false);if(!keep)requestAnimationFrame(()=>viewFocus.current?.focus());}
    }catch(e){if(!c.signal.aborted){expire(true);warn(toApiClientError(e).message);}}
    finally{if(controller.current===c){controller.current=null;pending(false);}}
  }
  function apply(e:FormEvent){
    e.preventDefault();
    const s=scope==='manual'?manual:view?.subjects[Number(scope)];
    if(s)void load(s,true);
  }
  async function save(format:'json'|'html'){
    if(!view?.subjectId||expired||controller.current)return;
    const chosen=view,c=new AbortController();controller.current=c;pending(true);warn('');
    const {subjects:_choices,subjectCount:_n,...snap}=chosen;
    try{
      const {data}=await apiPost<RepaymentReportFile>(url+'/report',{series:{receipts:chosen.points.map(p=>p.ref),subjectId:chosen.subjectId},
        viewHash:chosen.viewHash,format},{signal:c.signal,timeoutMs:30000});
      if(data.version!==1||data.projectId!==projectId||data.viewHash!==chosen.viewHash||data.format!==format||
        data.fileName!=='DataPilot-三表回款分析-'+chosen.viewHash.slice(0,12)+'.'+format||
        data.contentType!==(format==='json'?'application/json':'text/html')||typeof data.body!=='string'||data.body.length>512*1024||
        format==='json'&&!ratioSame(JSON.parse(data.body),snap))bad();
      if(!c.signal.aborted){
        const address=URL.createObjectURL(new Blob([data.body],{type:data.contentType+';charset=utf-8'}));
        const a=document.createElement('a');a.href=address;a.download=data.fileName;a.click();
        setTimeout(()=>URL.revokeObjectURL(address),5000);offerExport(false);
      }
    }catch(e){if(!c.signal.aborted){offerExport(false);expire(true);warn(toApiClientError(e).message);}}
    finally{if(controller.current===c){controller.current=null;pending(false);}}
  }
  const last=view?.points.at(-1),scopeValue=scope==='manual'?manual:view?.subjects[Number(scope)];
  return <>
    <header className="page-header"><div><p className="page-eyebrow"><Icon name="chart" size={15}/> 指标核验</p>
      <h1>三表累计回款分析</h1><p className="page-description">从已核验的主体、合同与回款回执出发，逐个主体查看同一口径的累计走势。</p></div>
      <div className="page-actions"><Link to={base+'/metrics?view=analysis'} className="btn btn-secondary btn-md">双表分析与报告</Link>
        <Link to={base+'/metrics'} className="btn btn-secondary btn-md">回款指标核验</Link></div></header>
    <section className="panel ra-panel" data-testid="ta-selection" aria-labelledby="ta-choices">
      <div className="ra-head"><div><small>01 / 选择回执</small><h2 id="ta-choices">选一个口径，比较多期</h2></div>
        <Button size="sm" disabled={busy} onClick={()=>{clear();pick([]);found(null);reload(i=>i+1);}}>刷新已存回执</Button></div>
      <p className="ra-note">这里只比较完整签认的合同粒度结果。生成时还会核对封存版本、两条关系和金额单位，最多八期。</p>
      {!offers&&!problem&&<Skeleton lines={3}/>}
      {offers&&!offers.items.some(x=>x.receipt)&&<div className="ra-empty"><strong>还没有可比较的三表回执</strong>
        <p>请先手动复算、留档，并确认参与计算的所有字段。不会用试算或教学错例代替。</p></div>}
      {offers?.limited&&<p className="ra-note">只列最近 80 个定义修订；更早的定义仍可在指标核验查看原件。</p>}
      {!!families.length&&<div className="ra-control"><label className="field"><span className="field-label">三表口径候选组</span>
        <select className="input" value={family} disabled={busy} onChange={e=>{clear();pick([]);selectFamily(e.target.value);}}>
          {families.map(o=><option key={o.candidatePolicyHash} value={o.candidatePolicyHash}>{o.from} 起 · {o.name} · {o.candidatePolicyHash.slice(0,6)}</option>)}
        </select></label></div>}
      {!!choices.length&&<div className="ra-choices">{choices.map(o=>{
        const chosen=picked.includes(key(o));
        return <div className="ra-choice" key={key(o)}>
          <label className="ra-check"><input type="checkbox" aria-label={'选择三表截止日 '+o.asOf+' v'+o.revision+' '+o.name} checked={chosen}
            disabled={busy||!o.receipt||!chosen&&(refs.length>=8||selected.some(p=>p.asOf===o.asOf))}
            onChange={e=>{clear();pick(prev=>e.target.checked?[...prev,key(o)]:prev.filter(x=>x!==key(o)));}}/>
            <span><strong>{o.asOf} · v{o.revision}</strong><small>{o.name}</small></span>
          </label>
          <span className="ra-faint">{o.receipt?formatDateTime(o.receipt.recordedAt)+' · '+o.receipt.ref.receiptId.slice(0,8):statusName[o.state]}</span>
        </div>;
      })}</div>}
      {!!choices.length&&<div className="ra-actions">
        <Button variant="primary" disabled={busy||!refs.length} onClick={()=>{scopeTo('');setManual('');void load(null);}}>核对口径并选主体</Button>
        <span className="ra-note" role="status">已选 {refs.length} / 8 期</span></div>}
    </section>
    {problem&&<Alert tone="warning" title="未完成本次分析">{problem}</Alert>}
    {view&&<section ref={viewFocus} tabIndex={-1} className="panel ra-panel ra-result" data-testid="ta-result" aria-labelledby="ta-result-title">
      <div className="ra-head"><div><small>02 / 主体分析</small><h2 id="ta-result-title">三表累计走势</h2></div>
        <Badge tone="neutral">历史回执 · 未重新执行</Badge></div>
      <form className="ra-group" onSubmit={apply}><label className="field"><span className="field-label">查看主体</span>
        <select className="input" aria-label="查看主体" value={scope} disabled={busy} onChange={e=>scopeTo(e.target.value)}>
          <option value="">选择具体主体</option>{view.subjects.map((k,i)=><option key={k} value={i}>{k}</option>)}
          <option value="manual">输入精确主体编号</option>
        </select></label>
        {scope==='manual'&&<label className="field"><span className="field-label">精确主体编号</span><input className="input" disabled={busy}
          maxLength={160} value={manual} onChange={e=>setManual(e.target.value)}/></label>}
        <Button type="submit" size="sm" disabled={busy||!scope||!scopeValue}>应用主体</Button>
        {view.subjectCount>view.subjects.length&&<p className="ra-note">只列前 {view.subjects.length} 个编号（共 {view.subjectCount} 个）。</p>}
      </form>
      {view.subjectId===null?<div className="ra-empty" role="status">先选择主体。三表回执不含全体汇总，分析不补造总数。</div>:<>
        <div className="ra-hero">
          <div className="ra-kpi"><span>{view.subjectId} · 截止 {last?.asOf}</span>
            <strong data-testid="ta-last-percent"><Quantity value={last?.value?.percent}/></strong>
            <small>{last?valueName[last.valueState]:''}</small></div>
          <ReceiptTrend points={view.points}/>
        </div>
        <p className="ra-note">统一起日 {view.cohort.from} · 上海自然日 · 合同粒度 · 元。不比较相邻期间增量。</p>
        {view.points.some(p=>p.basis!=='aligned')&&<Alert tone="warning" title="原签认已变化或当前来源不可用">
          只显示原历史值，不会替换输入。
        </Alert>}
        <table className="ra-table" aria-label="三表累计回款期末结果">
          <thead><tr><th scope="col">截止日</th><th scope="col">合同额</th><th scope="col">回款额</th><th scope="col">回款率</th>
            <th scope="col">覆盖 / 绑定</th><th scope="col">证据</th></tr></thead>
          <tbody>{view.points.map(p=><tr key={p.ref.receiptId} data-testid="ta-point">
            <th scope="row"><time dateTime={p.asOf}>{p.asOf}</time><small>{p.supersededRevision?'旧修订 · ':''}v{p.ref.revision} · {p.name}</small></th>
            <td data-label="合同额（元）"><Quantity value={p.value?.contractYuan} money/></td>
            <td data-label="回款额（元）"><Quantity value={p.value?.receiptYuan} money/></td>
            <td data-label="回款率"><strong><Quantity value={p.value?.percent}/></strong></td>
            <td data-label="覆盖 / 绑定">{valueName[p.valueState]}<small title={p.basisReason??undefined}>{basisName[p.basis]}</small></td>
            <td data-label="证据"><Button size="sm" disabled={busy||expired||!p.value}
              onClick={e=>{trigger.current=e.currentTarget;setPoint(p);}}>主体下钻</Button></td>
          </tr>)}</tbody>
        </table>
        <div className="ra-actions"><Button size="sm" disabled={busy||expired} icon={<Icon name="download" size={14}/>}
          onClick={()=>offerExport(true)}>导出三表分析报告</Button>
          <span className="ra-note">不含未选主体、SQL 或业务原行。旧修订不等于当前结果。</span></div>
        {expired&&<Button size="sm" disabled={busy} onClick={()=>void load(view.subjectId,true)}>重新核对三表视图</Button>}
      </>}
    </section>}
    {view?.subjectId&&point&&<Detail base={base} p={projectId} point={point} subject={view.subjectId} close={()=>{
      setPoint(null);requestAnimationFrame(()=>trigger.current?.focus({preventScroll:true}));
    }}/>}
    {view?.subjectId&&exported&&<Modal open title="导出三表分析报告" description={'只包含所选主体 '+view.subjectId+' 的原回执与封存来源。'}
      onClose={()=>offerExport(false)} busy={busy} footer={<>
        <Button disabled={busy} onClick={()=>void save('json')}>下载 JSON</Button>
        <Button variant="primary" disabled={busy} onClick={()=>void save('html')}>下载可打印 HTML</Button></>}>
      <p>先重新校验视图指纹。导出不会复算、签认或发布，不含其他主体和逐行数据。</p>
    </Modal>}
  </>;
}

function Detail({base,p,point,subject,close}:{base:string;p:string;point:TripleRepaymentPoint;subject:string;close:()=>void}){
  const [detail,show]=useState<TripleRepaymentDetail|null>(null),[err,fail]=useState('');
  const ref=point.ref;
  useEffect(()=>{
    const c=new AbortController();
    void apiPost<TripleRepaymentDetail>(root(base)+'/detail',{receipt:ref,subjectId:subject},{signal:c.signal,timeoutMs:30000}).then(({data})=>{
      if(data.version!==1||data.projectId!==p||!data.readOnly||data.subjectId!==subject||!samePoint(data.point,ref,subject)||
        !ratioSame(data.point.value,point.value)||data.rowProvenance?.status!=='no-certified-coordinates'||data.sources.length!==3)bad();
      if(!c.signal.aborted)show(data);
    }).catch(e=>{if(!c.signal.aborted)fail(toApiClientError(e).message);});
    return ()=>c.abort();
  },[base,p,point,ref,subject]);
  return <ResultEvidenceDialog projectId={p} title={point.asOf+' · 主体 '+subject} description="原回执中的逐主体计算与封存口径，非新的核验任务。"
    onClose={close} action="查看业务与原回执依据" closeLabel="关闭主体下钻" target={{origin:'receipt',kind:'triple',
      definitionId:ref.definitionId,receiptId:ref.receiptId,fingerprint:ref.fingerprint}}>
    {openBasis=><div className="ra-drill" data-testid="ta-detail">
      {err&&<Alert tone="warning" title="原回执当前不可读取">{err}</Alert>}
      {!detail&&!err&&<Skeleton lines={3}/>}
      {detail&&<>
        <div className="ra-actions"><Badge tone="neutral">历史 · v{ref.revision} · {basisName[detail.point.basis]}</Badge>{openBasis}</div>
        <h3>独立复算对照</h3>
        <dl className="ra-dual">{([['SQLite 合同预汇总',detail.point.value],['TypeScript 逐合同台账',detail.point.reference]] as const).map(([name,x])=>
          <div key={name}><dt>{name}</dt><dd>{x?.contracts??'—'} 份合同 · {x?.contractYuan??'—'} 元</dd>
            <dd>{x?.receipts??'—'} 笔回款 · {x?.receiptYuan??'—'} 元</dd><dd><Quantity value={x?.percent}/></dd></div>)}</dl>
        <h3>源版本与字段依据</h3><p className="ra-note" data-testid="ta-provenance">{detail.rowProvenance.reason}</p>
        {detail.sources.map(s=><details className="ra-contract" key={s.role}><summary>{label[s.role]} · 封存 {s.scannedRows} 行</summary>
          <div className="ra-contract-body"><p>版本 <code>{s.versionId}</code></p><p>内容摘要 <code>{s.contentHash}</code></p>
            <p>字段签认：{s.fields.map(f=>f.fieldKey+' v'+f.revision).join('、')}</p></div>
        </details>)}
        <p className="ra-note">原回执 <code>{ref.receiptId}</code></p>
      </>}
    </div>}
  </ResultEvidenceDialog>;
}
