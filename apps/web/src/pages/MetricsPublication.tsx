import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { Alert } from '../components/ui/Alert';
import { Badge } from '../components/ui/Badge';
import { Button } from '../components/ui/Button';
import { Modal } from '../components/ui/Modal';
import { Skeleton } from '../components/ui/Skeleton';
import { apiPost, toApiClientError } from '../lib/api';
import { formatDateTime } from '../lib/format';
import { useRead } from './SqlPilotShared';
import './MetricsPublication.css';

type Review={receiptId:string;reviewHash:string;reason:string;fingerprint:string;reviewedAt:string};
type Definition={projectId:string;id:string;revision:number;definitionHash:string;name:string;expectedFingerprint:string};
type Item={subjectId:string;contractCount:number;contractAmount:string;receiptCount:number;receiptAmount:string;ratePct:string|null};
type Report={
  projectId:string;fingerprint:string;mode:string;status:string;verified:boolean;eligibleForReview:boolean;
  from:string;asOf:string;rows:Item[];reference:Item[];issueCount:number;differenceCount:number;missingSignatures:unknown[];
  source:Record<'subjects'|'contracts'|'receipts',{assetId:string;versionId:string;scannedRows:number;declaredParts:number|null}>;
};
type Receipt={
  definition:Definition;report:Report;review:Review|null;id:string;definitionId:string;revision:number;
  current:boolean;reviewCurrent:boolean;fingerprint:string;
};
interface Common {
  id:string;projectId:string;definitionId:string;revision:number;receiptId:string;fingerprint:string;
  reviewHash:string;publishedAt:string;publicationHash:string;scope:'project-local';externalPublished:false;
  localPublished:true;current:boolean;staleReason:string|null;
}
type Summary=Common & {name:string;rowCount:number};
type List={items:Summary[];nextOffset:number|null};
type Full=Common & {
  definitionHash:string;reason:string;archiveHash:string;definition:Definition;review:Review;report:Report;
};
type Result={publication:Full;created:boolean;replayed:boolean};
type Input={requestId:string;confirm:true;expectedFingerprint:string;expectedReviewHash:string;reason:string};
const notice='仅项目内发布，未向外部发送';
const index=(base:string)=>base+'/metrics/publications';
const digest=(value:string)=>/^[a-f0-9]{64}$/.test(value);
const local=(p:Common,base:string)=>p.scope==='project-local' && p.externalPublished===false &&
  p.localPublished===true && '/projects/'+p.projectId===base && !!p.id && !!p.receiptId &&
  digest(p.publicationHash) && digest(p.reviewHash) && digest(p.fingerprint) &&
  p.current===(p.staleReason===null) && Number.isFinite(Date.parse(p.publishedAt));
const reviewed=(r:Receipt)=>r.review && r.review.receiptId===r.id && r.review.fingerprint===r.fingerprint &&
  digest(r.review.reviewHash) && r.definition.id===r.definitionId && r.revision===r.definition.revision &&
  r.report.mode==='contract-grain' && r.report.status==='matched' && r.report.verified && r.report.eligibleForReview &&
  r.report.fingerprint===r.fingerprint && r.definition.expectedFingerprint===r.fingerprint &&
  r.definition.projectId===r.report.projectId && !r.report.issueCount && !r.report.differenceCount &&
  !r.report.missingSignatures.length && r.report.rows.length && r.report.rows.length===r.report.reference.length;
function complete(p:Full,base:string) {
  if (!local(p,base) || !digest(p.archiveHash) || !p.reason || p.definition?.definitionHash!==p.definitionHash ||
      p.review?.reviewHash!==p.reviewHash || p.report?.projectId!==p.projectId || !p.report?.source?.subjects ||
      p.report.source.subjects.scannedRows!==p.report.rows?.length ||
      !reviewed({...p,id:p.receiptId,reviewCurrent:p.current})) return false;
  const refs=new Map(p.report.reference.map(row=>[row.subjectId,row]));
  return refs.size===p.report.rows.length && new Set(p.report.rows.map(r=>r.subjectId)).size===refs.size &&
    p.report.rows.every(row=>{
      const ref=refs.get(row.subjectId);
      return ref && ref.contractCount===row.contractCount && ref.contractAmount===row.contractAmount &&
        ref.receiptAmount===row.receiptAmount && ref.receiptCount===row.receiptCount && ref.ratePct===row.ratePct;
    });
}
const matches=(p:Common,r:Receipt)=>p.definitionId===r.definitionId && p.revision===r.revision &&
  p.receiptId===r.id && p.fingerprint===r.fingerprint && p.reviewHash===r.review?.reviewHash;
const receiptUrl=(base:string,r:Receipt)=>base+'/metrics/definitions/'+encodeURIComponent(r.definitionId)+
    '/receipts/'+encodeURIComponent(r.id);
const Registry=createContext<{base:string;changed:()=>void}|null>(null);

export function ProjectPublications({base,children}:{base:string;children:ReactNode}) {
  const [revision,refresh]=useState(0);
  const [open,setOpen]=useState(false);
  return <Registry.Provider value={{base,changed:()=>refresh(n=>n+1)}}>
    {children}
    <details className="panel mr-archive pu-archive" data-testid="pu-archive"
      open={open} onToggle={e=>setOpen(e.currentTarget.open)}>
      <summary>项目内发布记录</summary>
      {open && <History key={revision} base={base}/>}
    </details>
  </Registry.Provider>;
}

function DateBadge({item}:{item:Common}) {
  return <Badge tone={item.current?'success':'warning'} dot>{item.current?'项目内已发布':'仅历史记录'}</Badge>;
}

// Sign-off is not publication. Always check the separate publication index before offering a write.
export function PublishMetric({receipt:r}:{receipt:Receipt}) {
  const registry=useContext(Registry);
  const [epoch,refresh]=useState(0);
  const [confirm,setConfirm]=useState(false);
  const [saved,setSaved]=useState<Full|null>(null);
  const base=registry?.base;
  const eligible=!!(base && '/projects/'+r.definition.projectId===base && reviewed(r));
  const url=eligible && base?index(base)+'?receiptId='+encodeURIComponent(r.id):null;
  const lookup=useRead<List>(url,epoch);
  if (!eligible || !base || !registry) return null;
  const current=r.current && r.reviewCurrent;
  const retry=<Button size="sm" onClick={()=>{setSaved(null);refresh(n=>n+1);}}>重新核对发布记录</Button>;
  if (!lookup && !saved) return <p className="mt-hint">正在核对项目内发布记录…</p>;
  const items=lookup?.data?.items;
  if (!saved && (!items || items.length>1 || lookup?.data?.nextOffset!==null ||
      items.some(item=>!local(item,base) || !matches(item,r)))) return <Alert title="尚未确认发布状态" tone="warning" action={retry}>
    {lookup?.error??'发布记录与当前回执不一致，暂不能发布。'}
  </Alert>;
  const record=saved??items?.[0];
  return <div className="pu-box" data-testid="pu-panel">
    {record?<div className="mt-bar">
      <div>
        <div className="mt-actions" role="status"><DateBadge item={record}/><span>{formatDateTime(record.publishedAt)}</span></div>
        <p className="mt-hint">{notice}。{record.staleReason??'可在「项目内发布记录」查看原始快照。'}</p>
      </div>
      {retry}
    </div>:!current?<p className="mt-attention">历史签认不能用于新发布，请核对当前定义和来源。</p>:<>
      <div className="mt-bar">
        <div>
          <strong>已签认，尚未发布</strong>
          <p className="mt-hint">发布会在当前项目另存一份不可改写的快照，不创建资产、不写入外部系统。</p>
        </div>
        <Button data-testid="pu-prepare" onClick={()=>setConfirm(true)}>准备项目内发布</Button>
      </div>
      {confirm && <Confirmation base={base} receipt={r}
        close={()=>{setConfirm(false);refresh(n=>n+1);}} success={p=>{setConfirm(false);setSaved(p);registry.changed();}}/>}
    </>}
  </div>;
}

function Confirmation({receipt:r,base,close,success}:{
  receipt:Receipt;base:string;close:()=>void;success:(p:Full)=>void;
}) {
  const [reason,setReason]=useState('');
  const [accepted,accept]=useState(false);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const [unknown,setUnknown]=useState<Input|null>(null);
  const [rejected,reject]=useState(false);
  const pending=useRef<AbortController|null>(null);
  useEffect(()=>()=>pending.current?.abort(),[]);
  const url=receiptUrl(base,r);
  const live=useRead<{receipt:Receipt}>(url,0);
  const now=live?.data?.receipt;
  const valid=!!(now && now.current && now.reviewCurrent && reviewed(now) && now.id===r.id &&
    now.definition.definitionHash===r.definition.definitionHash && now.fingerprint===r.fingerprint &&
    now.review?.reviewHash===r.review?.reviewHash);
  const ready=valid && !busy && !rejected && !!reason.trim() && accepted;
  async function publish() {
    if(!ready || !r.review || pending.current)return;
    const body:Input=unknown??{requestId:crypto.randomUUID(),confirm:true,expectedFingerprint:r.fingerprint,
      expectedReviewHash:r.review.reviewHash,reason:reason.trim()};
    const controller=new AbortController();pending.current=controller;
    setBusy(true);setError('');
    try {
      const {data}=await apiPost<Result>(url+'/publish',body,{signal:controller.signal,timeoutMs:30000});
      if(controller.signal.aborted)return;
      const p=data.publication;
      if(!complete(p,base) || !matches(p,r) || p.reason!==body.reason || p.definitionHash!==r.definition.definitionHash) {
        throw Error('未能核对发布回执');
      }
      success(p);
    }catch(e){
      if(controller.signal.aborted)return;
      const issue=toApiClientError(e);
      if(!issue.httpStatus || issue.httpStatus>=500 || issue.code==='INVALID_RESPONSE'){
        setUnknown(body);
        setError('发布结果尚未确认。可用原请求重试，或关闭后到「项目内发布记录」核查。');
      }else{
        setUnknown(null);reject(true);setError(issue.message);
      }
    }finally{
      if(!controller.signal.aborted){pending.current=null;setBusy(false);}
    }
  }
  return <Modal open title="确认项目内发布" busy={busy} onClose={close}
    description={r.definition.name+' · v'+r.revision+' · '+r.report.rows.length+' 个主体'}
    footer={<>
      <Button variant="ghost" disabled={busy} onClick={close}>关闭</Button>
      <Button variant="primary" data-testid="pu-confirm" disabled={!ready} onClick={()=>void publish()}>
        {busy?'核对并归档中…':unknown?'用原请求重试':'确认项目内发布'}
      </Button>
    </>}>
    <div className="pu-dialog">
      <p>{r.report.from} 至 {r.report.asOf} · 合同粒度 · 元</p>
      <p className="mt-hint">签认依据：{r.review?.reason}</p>
      {!live?<Skeleton lines={2}/>:!valid?<Alert tone="warning" title="签认或来源已失效，不能发布">
        {live.error??'请返回核对当前指标版本、签认和来源。'}
      </Alert>:<>
        <label className="field"><span className="field-label">本次发布依据</span>
          <input className="input" autoComplete="off" maxLength={300} disabled={busy || !!unknown || rejected}
            value={reason} onChange={e=>{setReason(e.target.value);accept(false);}} placeholder="说明为何将该版结果留作项目内依据"/>
        </label>
        <label className="mt-consent">
          <input type="checkbox" checked={accepted} onChange={e=>accept(e.target.checked)} disabled={busy || !!unknown || rejected}/>
          我已核对该版本和签认依据，确认只在本项目发布不可改写的快照，不对外发送。
        </label>
      </>}
      {error && <Alert tone="warning" title={unknown?'请核对发布状态':'未能发布'}>{error}</Alert>}
    </div>
  </Modal>;
}

function History({base}:{base:string}) {
  const [offset,move]=useState(0);
  const [epoch,refresh]=useState(0);
  const [selection,setSelection]=useState('');
  const list=useRead<List>(index(base)+'?offset='+offset,epoch);
  const records=list?.data?.items??[];
  const chosen=records.find(r=>r.id===selection);
  const detail=useRead<{publication:Full}>(chosen?index(base)+'/'+encodeURIComponent(chosen.id):null,epoch);
  const p=detail?.data?.publication;
  const ok=p && chosen && complete(p,base) && p.id===chosen.id && p.publicationHash===chosen.publicationHash &&
    p.receiptId===chosen.receiptId && p.definitionId===chosen.definitionId && p.revision===chosen.revision;
  function page(n:number) {move(n);setSelection('');}
  return <div className="pu-history">
    <div className="mt-bar">
      <p className="mt-hint">{notice}。发布快照不可改写，定义或来源变化后仅作历史记录。</p>
      <Button size="sm" onClick={()=>refresh(n=>n+1)}>刷新发布记录</Button>
    </div>
    {!list?<Skeleton lines={2}/>:!list.data || records.some(r=>!local(r,base))?
      <Alert tone="warning" title="无法核对发布记录">{list.error}</Alert>:
      !records.length?<p className="mt-hint">暂无项目内发布记录。仅签认并不会发布。</p>:
      <div className="mr-versions">
        {records.map(r=><div className="mt-bar" key={r.id}>
          <div>
            <div className="mt-actions"><b>{r.name} · v{r.revision}</b><DateBadge item={r}/></div>
            <p className="mt-hint">{formatDateTime(r.publishedAt)} · {r.rowCount} 个主体 · {r.id.slice(0,8)}</p>
          </div>
          <Button size="sm" onClick={()=>setSelection(r.id===selection?'':r.id)}>
            {r.id===selection?'收起快照':'打开发布快照'}
          </Button>
        </div>)}
      </div>}
    {(offset>0 || list?.data?.nextOffset!=null) && <div className="mt-actions">
      <Button disabled={!offset} size="sm" onClick={()=>page(Math.max(0,offset-5))}>上一批发布</Button>
      <Button disabled={list?.data?.nextOffset==null} size="sm"
        onClick={()=>list?.data?.nextOffset!=null && page(list.data.nextOffset)}>下一批发布</Button>
    </div>}
    {chosen && (!detail?<Skeleton lines={3}/>:ok?<Snapshot key={p.id} value={p}/>:
      <Alert title="无法确认发布快照" tone="warning">{detail.error??'快照与所选记录不一致。'}</Alert>)}
  </div>;
}
function Snapshot({value:p}:{value:Full}) {
  const [start,move]=useState(0);
  const [query,filter]=useState('');
  const anchor=useRef<HTMLElement>(null);
  useEffect(()=>{anchor.current?.scrollIntoView({block:'nearest'});},[]);
  const {report,definition}=p;
  const rows=report.rows.filter(row=>row.subjectId.includes(query.trim()));
  return <section ref={anchor} className="pu-snapshot" data-testid="pu-snapshot">
    <div className="mt-bar">
      <div className="mt-actions"><strong>{definition.name} · v{p.revision}</strong><DateBadge item={p}/></div>
      <span className="mt-hint">{report.from} 至 {report.asOf} · 合同粒度</span>
    </div>
    {!p.current && <Alert title="历史快照，不代表当前指标" tone="warning">{p.staleReason}</Alert>}
    <div className="pu-reasons">
      <div><b>本地签认</b><span>{p.review.reason}</span><span className="mt-hint">{formatDateTime(p.review.reviewedAt)}</span></div>
      <div><b>项目内发布</b><span>{p.reason}</span><span className="mt-hint">{formatDateTime(p.publishedAt)}</span></div>
    </div>
    <div className="mt-bar">
      <input className="input" type="search" aria-label="搜索已发布主体编号" placeholder="搜索已发布主体编号" value={query}
        onChange={e=>{move(0);filter(e.target.value);}}/>
      <span className="mt-hint">发布时已与独立复算逐项核对 · {rows.length} / {report.rows.length} 个主体</span>
    </div>
    {rows.length?<div className="data-table-wrap mt-table mr-table" role="region" tabIndex={0} aria-label="发布快照数据">
      <table className="data-table">
        <thead><tr><th>主体编号</th><th>合同数</th><th>合同额（元）</th><th>回款笔数</th><th>回款额（元）</th><th>回款率</th></tr></thead>
        <tbody>{rows.slice(start,start+25).map(row=><tr key={row.subjectId}>
          <th scope="row">{row.subjectId}</th><td>{row.contractCount}</td><td>{row.contractAmount}</td>
          <td>{row.receiptCount}</td><td>{row.receiptAmount}</td><td>{row.ratePct===null?'合同额为零，不计算':row.ratePct+'%'}</td>
        </tr>)}</tbody>
      </table>
    </div>:<span className="mt-hint">未找到该主体。</span>}
    {rows.length>25 && <div className="mt-actions">
      <Button size="sm" disabled={!start} onClick={()=>move(start-25)}>上一页</Button>
      <span className="mt-hint">{start+1}–{Math.min(start+25,rows.length)} / {rows.length}</span>
      <Button size="sm" disabled={start+25>=rows.length} onClick={()=>move(start+25)}>下一页</Button>
    </div>}
    {Object.values(report.source).some(s=>s.declaredParts===null) &&
      <p className="mt-hint">部分来源未声明总分片数，快照仅覆盖发布时所选版本的已读记录。</p>}
    <details className="mt-hint">
      <summary>发布编号、输入版本与校验指纹</summary>
      <p>发布编号 {p.id} · 回执编号 {p.receiptId}</p>
      <p>主体版本 {report.source.subjects.versionId}</p>
      <p>合同版本 {report.source.contracts.versionId}</p>
      <p>回款版本 {report.source.receipts.versionId}</p>
      <p>核验指纹 {p.fingerprint}</p><p>签认指纹 {p.reviewHash}</p>
      <p>快照指纹 {p.archiveHash}</p><p>发布指纹 {p.publicationHash}</p>
    </details>
  </section>;
}
