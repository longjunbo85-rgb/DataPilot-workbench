import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { Alert } from '../components/ui/Alert';
import { Badge } from '../components/ui/Badge';
import { Button } from '../components/ui/Button';
import { Skeleton } from '../components/ui/Skeleton';
import { apiGet, apiPost, toApiClientError } from '../lib/api';
import { formatDateTime } from '../lib/format';
import { useRead } from './SqlPilotShared';
import { ProjectPublications, PublishMetric } from './MetricsPublication';
import { MetricEvidenceButton } from './MetricEvidence';
import './MetricsRegistry.css';

type Query={
  mode:'contract-grain'|'detail-join'; from:string;asOf:string;
  status:'all-effective'|{field:string;activeValue:string};
  relationshipIds:[string,string];contractAmount:string;receiptAmount:string;
  receiptDate:string;contractDate:string;receiptId:string;
};
type Trial={projectId:string;query:Query;fingerprint:string};
type Def={
  projectId:string;id:string;name:string;revision:number;definitionHash:string;
  query:Query;expectedFingerprint:string;createdAt:string;
};
type State='matched'|'mismatch'|'blocked'|'teaching-only';
type Summary={
  id:string;definitionId:string;revision:number;fingerprint:string;createdAt:string;
  status:State;verified:boolean;eligibleForReview:boolean;
};
type Detail={definition:Def;versions:Def[];receipts:Summary[];nextOffset:number|null};
type Item={subjectId:string;contractAmount:string;receiptAmount:string;ratePct:string|null;contractCount:number;receiptCount:number};
type Report=Trial & {
  status:State;verified:boolean;eligibleForReview:boolean;mode:Query['mode'];from:string;asOf:string;
  rows:Item[];reference:Item[];differenceCount:number;issueCount:number;missingSignatures:unknown[];
  source:Record<'subjects'|'contracts'|'receipts',{
    assetId:string;versionId:string;scannedRows:number;declaredParts:number|null;fields:string[];
    inputs:{fieldKey:string;knowledge:{id:string;version:number}|null}[];
  }>;
};
export type RegistryReceipt=Receipt;
type Receipt=Summary & {
  definition:Def;report:Report;current:boolean;staleReason:string|null;canReview:boolean;
  reviewCurrent:boolean;published:false;
  review:null|{receiptId:string;actorId:string;reason:string;fingerprint:string;reviewedAt:string;reviewHash:string};
};
const verdict:Record<State,string>={matched:'两路计算一致',mismatch:'有差异',blocked:'输入有误','teaching-only':'仅作对照'};
const path=(base:string)=>base+'/metrics/definitions';
const sameQuery=(a:Query,b:Query)=>(Object.keys(a) as (keyof Query)[]).every(k=>JSON.stringify(a[k])===JSON.stringify(b[k]));
const method=(q:Query)=>q.mode==='detail-join'?'明细错例':'合同粒度';
const scope=(d:Def)=>'v'+d.revision+' · '+method(d.query)+' · '+d.query.from+' 至 '+d.query.asOf;
const baseOf=(d:Def)=>'/projects/'+d.projectId;
const taskPath=(d:Def)=>path(baseOf(d))+'/'+encodeURIComponent(d.id);
const invalid=()=>{throw Error('回执与所选项目或定义版本不一致，请刷新记录。');};

export function checkRegistryReceipt(r:Receipt,d:Def,priorId?:string) {
  const report=r.report;
  if (r.definitionId!==d.id || r.revision!==d.revision || r.definition.projectId!==d.projectId ||
      r.definition.definitionHash!==d.definitionHash || (priorId && priorId!==r.id) ||
      report.projectId!==d.projectId || report.fingerprint!==d.expectedFingerprint ||
      r.fingerprint!==d.expectedFingerprint || !sameQuery(d.query,report.query) ||
      report.status!==r.status || report.verified!==r.verified || report.eligibleForReview!==r.eligibleForReview ||
      report.mode!==d.query.mode || report.from!==d.query.from || report.asOf!==d.query.asOf ||
      r.published!==false || r.current!==(r.staleReason===null) || r.reviewCurrent!==(r.current && !!r.review) ||
      (r.review && (r.review.fingerprint!==r.fingerprint || r.review.receiptId!==r.id))) invalid();
  if (r.canReview || r.review) {
    const refs=new Map(report.reference.map(x=>[x.subjectId,x]));
    if (!r.verified || !r.eligibleForReview || r.status!=='matched' || report.mode!=='contract-grain' ||
        report.issueCount || report.differenceCount || report.missingSignatures.length ||
        !report.rows.length || report.rows.length!==report.source.subjects.scannedRows ||
        refs.size!==report.rows.length || report.reference.length!==refs.size ||
        new Set(report.rows.map(row=>row.subjectId)).size!==refs.size ||
        report.rows.some(row=>{
          const other=refs.get(row.subjectId);
          return !other || other.contractAmount!==row.contractAmount || other.receiptAmount!==row.receiptAmount ||
            other.contractCount!==row.contractCount || other.receiptCount!==row.receiptCount || other.ratePct!==row.ratePct;
        }) || Object.values(report.source).some(s=>!s.inputs.length || s.inputs.some(f=>!f.knowledge)) ||
        (r.canReview && (!r.current || r.review))) invalid();
  }
}

// Retrying an ambiguous POST must reuse its exact request ID, body and target.
type Action=(signal:AbortSignal)=>Promise<void>;
function useCommand() {
  const [error,setError]=useState('');
  const [busy,setBusy]=useState(false);
  const [retry,setRetry]=useState<Action|null>(null);
  const pending=useRef<AbortController|null>(null);
  useEffect(()=>()=>pending.current?.abort(),[]);
  async function perform(action:Action,write=true) {
    if(pending.current)return;
    const c=new AbortController();
    pending.current=c;setBusy(true);setError('');setRetry(null);
    try {await action(c.signal);}
    catch (e) {
      if(c.signal.aborted)return;
      const issue=toApiClientError(e);
      if (write && (issue.httpStatus===undefined || issue.httpStatus>=500 || issue.code==='INVALID_RESPONSE')) {
        setRetry(()=>action);
        setError('尚未收到可核对的回执。请先查看记录，或用原请求重试，避免重复保存。');
      } else setError(issue.message);
    } finally {
      if(!c.signal.aborted){pending.current=null;setBusy(false);}
    }
  }
  const message=error && <Alert tone="warning" title="操作尚未确认" action={retry &&
    <Button size="sm" onClick={()=>void perform(retry)}>用原请求重试</Button>}>{error}</Alert>;
  return {perform,busy,locked:busy || !!retry,message,clear:()=>setError('')};
}

interface RegistryScope {base:string;focus:(d:Def)=>void}
const RegistryContext=createContext<RegistryScope|null>(null);
export function MetricsRegistry({base,children,initial}:{base:string;children:ReactNode;initial?:string|null}) {
  const [target,focus]=useState<Def|null>(null);
  const lookup=useRead<Detail>(initial&&!target?path(base)+'/'+encodeURIComponent(initial):null,0);
  const linked=lookup?.data?.definition;
  const selected=target??(linked&&linked.id===initial&&baseOf(linked)===base?linked:null);
  return <RegistryContext.Provider value={{base,focus}}>
    {children}
    <ProjectPublications base={base}>
      {initial&&!target&&lookup&&!selected&&<Alert tone="warning" title="原定义不可用，请返回目录刷新。"/>}
      <Archive key={base+':'+(selected?.definitionHash??'')} base={base} initial={selected}/>
    </ProjectPublications>
  </RegistryContext.Provider>;
}

function Pager({offset,next,move,locked=false}:{offset:number;next:number|null;move:(n:number)=>void;locked?:boolean}) {
  if (!offset && next===null) return null;
  return <div className="mt-actions">
    <Button size="sm" disabled={locked || !offset} onClick={()=>move(Math.max(0,offset-25))}>上一批</Button>
    <span className="mt-hint">第 {offset/25+1} 批</span>
    <Button size="sm" disabled={locked || next===null} onClick={()=>next!==null && move(next)}>下一批</Button>
  </div>;
}

function Picker({base,value,select,save,disabled}:{base:string;value:Def|null;select:(d:Def|null)=>void;save?:boolean;disabled:boolean}) {
  const [offset,move]=useState(0);
  const [epoch,reload]=useState(0);
  const list=useRead<{items:Def[];nextOffset:number|null}>(path(base)+'?offset='+offset,epoch);
  const items=list?.data?.items??[];
  if (!list) return <Skeleton lines={1}/>;
  if (!list.data || items.some(d=>baseOf(d)!==base)) return <Alert tone="warning" title="未取得当前项目的指标定义"
    action={<Button size="sm" disabled={disabled} onClick={()=>reload(n=>n+1)}>重试</Button>}>{list.error}</Alert>;
  return <div className="mr-picker">
    <label className="field"><span className="field-label">{save?'更新已有指标':'查看指标定义'}</span>
      <select className="input" aria-label={save?'更新已有指标':'查看指标定义'} value={value?.id??''} disabled={disabled}
        onChange={e=>select(items.find(d=>d.id===e.target.value)??null)}>
        <option value="">{items.length?'请选择指标':'暂无已保存定义'}</option>
        {value && !items.some(d=>d.id===value.id) && <option value={value.id}>{value.name} · v{value.revision}</option>}
        {items.map(d=><option value={d.id} key={d.id}>{d.name} · v{d.revision} · {d.id.slice(0,6)}</option>)}
      </select>
    </label>
    <Pager offset={offset} next={list.data.nextOffset} locked={disabled} move={n=>{move(n);select(null);}}/>
  </div>;
}

// Save only from an exact, already displayed trial. Saving never executes or signs off.
export function MetricSaver({trial}:{trial:Trial}) {
  const registry=useContext(RegistryContext);
  const [name,setName]=useState('主体回款率');
  const [prior,setPrior]=useState<Def|null>(null);
  const [append,setAppend]=useState(false);
  const [saved,setSaved]=useState<Def|null>(null);
  const {busy,locked,perform,message,clear}=useCommand();
  if (!registry || registry.base!=='/projects/'+trial.projectId)return null;
  const {base,focus}=registry;
  const ready=!!name.trim() && (!append || !!prior);
  function save() {
    if (!ready || locked || saved)return;
    const body={name:name.trim(),requestId:crypto.randomUUID(),query:trial.query,expectedFingerprint:trial.fingerprint,
      expectedRevision:prior?.revision??0,...(prior && {definitionId:prior.id})};
    void perform(async signal=>{
      const {data:{definition:d}}=await apiPost<{definition:Def}>(path(base),body,{signal,timeoutMs:30000});
      if(signal.aborted)return;
      if(baseOf(d)!==base || d.name!==body.name || d.expectedFingerprint!==trial.fingerprint ||
         !sameQuery(d.query,trial.query) || (prior && d.id!==prior.id) || d.revision!==body.expectedRevision+1) invalid();
      setSaved(d);
      focus(d);
    });
  }
  return <div className="mr-save" data-testid="mr-save">
    {saved?<p role="status" className="mt-hint">已保存 {saved.name} · v{saved.revision}。执行与签认需分别操作。</p>:<>
      <div className="mr-edit">
        <label className="field"><span className="field-label">保存方式</span>
          <select className="input" disabled={locked} value={append?'append':'new'}
            onChange={e=>{clear();setAppend(e.target.value==='append');setPrior(null);}}>
            <option value="new">新建本地指标</option>
            <option value="append">追加一个版本</option>
          </select>
        </label>
        {append && <Picker base={base} save value={prior} disabled={locked}
          select={d=>{clear();setPrior(d);if(d)setName(d.name);}}/>}
        <label className="field"><span className="field-label">指标名称</span>
          <input className="input" autoComplete="off" value={name} disabled={locked} maxLength={80}
            onChange={e=>{clear();setName(e.target.value);}}/>
        </label>
        <Button disabled={!ready || locked} onClick={save} data-testid="mr-submit">
          {busy?'核对中…':append?'保存为新版':'保存指标定义'}
        </Button>
      </div>
      <p className="mt-hint">仅保存本次核验的口径、参数和来源指纹，不发布。{append?'历史版本保留，原有签认不再适用于新版。':''}</p>
      {message}
    </>}
  </div>;
}

function Archive({base,initial}:{base:string;initial:Def|null}) {
  const [expanded,expand]=useState(!!initial);
  const [selected,select]=useState(initial);
  const [epoch,reload]=useState(0);
  const top=useRef<HTMLDetailsElement>(null);
  useEffect(()=>{if(initial)top.current?.scrollIntoView({block:'nearest'});},[initial]);
  return <details ref={top} open={expanded} onToggle={e=>expand(e.currentTarget.open)}
    className="panel mr-archive" data-testid="mr-archive">
    <summary>指标定义与本地签认</summary>
    {expanded && <div className="mr-stack">
      <div className="mt-bar">
        <p className="mt-hint">执行后保存本地核验快照。打开回执时重新核对来源和签认口径，不向外部系统发布。</p>
        <Button size="sm" onClick={()=>reload(n=>n+1)}>刷新定义</Button>
      </div>
      <Picker key={epoch} base={base} value={selected} select={select} disabled={false}/>
      {selected && <Versions key={selected.id+':'+epoch} selected={selected}/>}
    </div>}
  </details>;
}

function Versions({selected}:{selected:Def}) {
  const [offset,move]=useState(0);
  const [epoch,reload]=useState(0);
  const [receipt,show]=useState<Receipt|null>(null);
  const cmd=useCommand();
  const history=useRead<Detail>(taskPath(selected)+'?offset='+offset,epoch);
  const top=useRef<HTMLDivElement>(null);
  useEffect(()=>{if(receipt)top.current?.scrollIntoView({block:'nearest'});},[receipt]);
  async function display(d:Def,prior?:Summary) {
    if(cmd.locked)return;
    show(null);
    const base=taskPath(d);
    const opts={requestId:crypto.randomUUID(),revision:d.revision,definitionHash:d.definitionHash};
    await cmd.perform(async signal=>{
      const data=prior?
        await apiGet<{receipt:Receipt}>(base+'/receipts/'+encodeURIComponent(prior.id),{signal,timeoutMs:30000}):
        await apiPost<{receipt:Receipt}>(base+'/execute',opts,{signal,timeoutMs:30000});
      if(signal.aborted)return;
      checkRegistryReceipt(data.data.receipt,d,prior?.id);
      show(data.data.receipt);
      if(!prior)reload(n=>n+1);
    },!prior);
  }
  const info=history?.data;
  const valid=info && info.definition.id===selected.id && info.definition.projectId===selected.projectId &&
    info.versions.every(d=>d.projectId===selected.projectId && d.id===selected.id) &&
    info.receipts.every(r=>r.definitionId===selected.id && info.versions.some(v=>v.revision===r.revision &&
      r.fingerprint===v.expectedFingerprint));
  return <div className="mr-stack">
    {!history?<Skeleton lines={2}/>:!valid?<Alert tone="warning" title="未能核对指标版本">{history.error}</Alert>:<>
      <div className="mt-bar">
        <strong>{info.definition.name} · 最新 v{info.definition.revision}</strong>
        <Pager offset={offset} next={info.nextOffset} locked={cmd.locked}
          move={n=>{show(null);move(n);cmd.clear();}}/>
      </div>
      <div className="mr-versions" aria-label="定义版本">
        {info.versions.map(d=>{
          const stored=info.receipts.find(r=>r.revision===d.revision);
          const current=d.revision===info.definition.revision;
          return <div key={d.revision} className="mt-bar" data-testid={'mr-v'+d.revision}>
            <div>
              <div className="mt-actions"><b>{scope(d)}</b><Badge tone="neutral">
                {stored?'快照 · '+verdict[stored.status]:'尚未执行'}
              </Badge></div>
              <p className="mt-hint">{d.name} · {formatDateTime(d.createdAt)} · {d.query.status==='all-effective'?
                '声明全部生效':d.query.status.field+' = '+d.query.status.activeValue}</p>
            </div>
            {stored?<Button size="sm" disabled={cmd.locked} onClick={()=>void display(d,stored)}>核对并打开回执</Button>:
              current?<Button disabled={cmd.locked} onClick={()=>void display(d)} data-testid="mr-execute">
                执行并保存回执
              </Button>:<span className="mt-hint">历史版本未留回执</span>}
          </div>;
        })}
      </div>
    </>}
    {cmd.busy && <p role="status" className="mt-hint">正在复查定义与来源版本…</p>}
    {cmd.message}
    {receipt && <div ref={top}>
      <Inspection key={receipt.id} receipt={receipt} show={show} refresh={()=>{
        void display(receipt.definition,receipt);
      }}/>
    </div>}
  </div>;
}

export function SnapshotTable({report,receipt}:{report:Report;receipt?:Receipt}) {
  const [page,setPage]=useState(0);
  const offset=25*page;
  const ref=new Map(report.reference.map(row=>[row.subjectId,row]));
  const evidence=receipt?<MetricEvidenceButton projectId={report.projectId} target={{kind:'triple',origin:'receipt',
    definitionId:receipt.definitionId,receiptId:receipt.id,fingerprint:receipt.fingerprint}}/>:null;
  if(report.issueCount)return <div className="mt-bar"><p className="mt-attention">原核验因 {report.issueCount} 项输入问题被阻断，没有数值结果。</p>{evidence}</div>;
  const rate=(row:Item)=>row.ratePct===null?'合同额为零，不计算':row.ratePct+'%';
  return <>
    <div className="mt-bar">
      <p className="mt-hint">{report.rows.length} 个主体 · {report.differenceCount} 项差异。每格上行是试算，下行是独立复算。</p>
      <div className="mt-actions">{evidence}<Pager offset={offset} next={offset+25<report.rows.length?offset+25:null} move={n=>setPage(n/25)}/></div>
    </div>
    <div className="data-table-wrap mt-table mr-table" tabIndex={0} role="region" aria-label="回执数值">
      <table className="data-table">
        <thead><tr><th>主体编号</th><th>合同数</th><th>合同额（元）</th><th>回款笔数</th><th>回款额（元）</th><th>回款率</th></tr></thead>
        <tbody>{report.rows.slice(offset,offset+25).map(r=>{
          const other=ref.get(r.subjectId);
          return <tr key={r.subjectId}>
            <th scope="row">{r.subjectId}</th>
            {(['contractCount','contractAmount','receiptCount','receiptAmount','ratePct'] as const).map(k=>
              <td key={k} className={other?.[k]===r[k]?'':'is-alert'}>
                <strong>{k==='ratePct'?rate(r):r[k]}</strong>
                <small>{!other?'无对应主体':k==='ratePct'?rate(other):other[k]}</small>
              </td>)}
          </tr>;
        })}</tbody>
      </table>
    </div>
  </>;
}

function Inspection({receipt:r,show,refresh}:{receipt:Receipt;show:(r:Receipt)=>void;refresh:()=>void}) {
  const cmd=useCommand();
  const [reason,setReason]=useState('');
  const [agree,setAgree]=useState(false);
  const {definition:d,report}=r;
  const ready=!!reason.trim() && agree && r.current && r.canReview && !r.review && !cmd.locked;
  function review() {
    if (!ready)return;
    const input={requestId:crypto.randomUUID(),confirm:true,reason:reason.trim(),expectedFingerprint:r.fingerprint};
    void cmd.perform(async signal=>{
      const {data}=await apiPost<{receipt:Receipt}>(
        taskPath(d)+'/receipts/'+encodeURIComponent(r.id)+'/review',input,{signal,timeoutMs:30000});
      if(signal.aborted)return;
      checkRegistryReceipt(data.receipt,d,r.id);
      if (data.receipt.review?.reason!==input.reason) invalid();
      show(data.receipt);
    });
  }
  const sources=[['subjects','主体'],['contracts','合同'],['receipts','回款']] as const;
  return <section className="mr-snapshot mr-stack" data-testid="mr-receipt">
    <div className="mt-bar">
      <div className="mt-actions">
        <h3>{d.name} · {scope(d)}</h3>
        <Badge tone={r.current?'accent':'warning'}>{r.current?'已核对当前版本':'仅历史快照'}</Badge>
      </div>
      <Button size="sm" disabled={cmd.locked} onClick={refresh}>重新核对来源</Button>
    </div>
    {r.staleReason && <Alert tone="warning" title="回执已失效">{r.staleReason}</Alert>}
    <SnapshotTable report={report} receipt={r}/>
    <details className="mt-hint">
      <summary>回执编号、字段与来源版本</summary>
      <p>回执 {r.id} · {formatDateTime(r.createdAt)}</p>
      <p>定义指纹 {d.definitionHash}</p>
      <p>核验指纹 {r.fingerprint}</p>
      {sources.map(([key,title])=>{
        const s=report.source[key];
        return <p key={key}><Link className="mt-link" to={baseOf(d)+'/assets/'+encodeURIComponent(s.assetId)}>
          {title} · {s.scannedRows} 行 · 版本 {s.versionId}
        </Link>核验字段：{s.fields.join('、')}</p>;
      })}
    </details>
    {sources.some(([key])=>report.source[key].declaredParts===null) &&
      <p className="mt-hint">部分来源未声明分片总数，核验仅覆盖当前版本已读记录。</p>}
    {r.review?<Alert tone={r.reviewCurrent?'success':'warning'} title={r.reviewCurrent?'已完成本地签认':'历史签认，不代表当前口径'}>
      {r.review.reason} · {formatDateTime(r.review.reviewedAt)} · 签认与项目内发布相互独立
    </Alert>:!r.canReview?<p className="mt-attention" role="status">
      {!r.current?'失效回执不能签认。':report.mode==='detail-join'?'教学错例不能签认。':
        report.missingSignatures.length?'还有 '+report.missingSignatures.length+' 个参与字段未签认。请补齐口径、重新试算并保存新版。':
        '核验未通过，不能签认。'}
    </p>:<div className="mr-review">
      <label className="field"><span className="field-label">本地签认依据</span>
        <input className="input" value={reason} disabled={cmd.locked} maxLength={300} autoComplete="off"
          placeholder="说明核对过的来源、合同状态与计算口径" onChange={e=>{setReason(e.target.value);setAgree(false);}}/>
      </label>
      <label className="mt-consent"><input type="checkbox" disabled={cmd.locked} checked={agree}
        onChange={e=>setAgree(e.target.checked)}/>我已核对本版结果。签认依据不可改写，不对外发布。</label>
      <Button variant="primary" disabled={!ready} data-testid="mr-review" onClick={review}>
        {cmd.busy?'核对中…':'确认本地签认'}
      </Button>
    </div>}
    {cmd.message}
    {r.review && <PublishMetric key={r.id} receipt={r}/>}
  </section>;
}
