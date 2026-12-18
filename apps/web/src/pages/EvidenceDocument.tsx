import {useEffect, useRef, useState} from 'react';
import {Link} from 'react-router-dom';
import type {CatalogList, DocumentRangePointer, LocalDocumentList, LocalDocumentRange, MetricDocumentLink, MetricDocumentTarget} from '@datapilot/contracts';
import {Alert} from '../components/ui/Alert';
import {Badge} from '../components/ui/Badge';
import {Button} from '../components/ui/Button';
import {Skeleton} from '../components/ui/Skeleton';
import {apiPost, apiUrl, toApiClientError} from '../lib/api';
import {formatDateTime} from '../lib/format';
import {useRead} from './SqlPilotShared';
import {ratioSame} from './PairRatioSchemas';
import './ProjectEvidence.css';

const hash=/^[a-f0-9]{64}$/;
const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const project=(p:string)=>'/projects/'+p;
const sameScope=(d:{projectId:string;usedForExecution:false},p:string)=>project(d.projectId)===p&&d.usedForExecution===false;
export function rangePath(base:string,d:DocumentRangePointer){
  return base+'/knowledge/documents/'+encodeURIComponent(d.id)+'/revisions/'+d.revision+
    '/range?from='+d.fromLine+'&to='+d.toLine+'&sha256='+encodeURIComponent(d.sha256);
}
export function rangeShape(d:DocumentRangePointer){
  return uuid.test(d.id)&&hash.test(d.sha256)&&Number.isSafeInteger(d.revision)&&d.revision>0&&
    Number.isSafeInteger(d.fromLine)&&Number.isSafeInteger(d.toLine)&&d.fromLine>0&&d.toLine<=1200&&
    d.toLine>=d.fromLine&&d.toLine-d.fromLine<12;
}
export const lineRange=(d:DocumentRangePointer)=>'第 '+d.fromLine+(d.toLine===d.fromLine?'':'–'+d.toLine)+' 行';
function verified(d:LocalDocumentRange,base:string,p:DocumentRangePointer){
  return sameScope(d,base)&&d.source==='local-document-library'&&d.document.id===p.id&&
    d.revision.revision===p.revision&&d.revision.sha256===p.sha256&&d.fromLine===p.fromLine&&d.toLine===p.toLine&&
    d.lines.length===p.toLine-p.fromLine+1&&d.lines.every((l,i)=>l.number===p.fromLine+i&&typeof l.text==='string');
}
const current=(d:LocalDocumentRange)=>d.document.state==='active'&&d.revision.revision===d.document.latest.revision;
export function Highlight({text,query=''}:{text:string;query?:string}){
  const terms=[...new Set(query.trim().split(/\s+/u).filter(Boolean))].slice(0,6);
  if(!terms.length)return <>{text}</>;
  const matches=terms.filter(t=>t.length<121).map(t=>t.replace(/[.*+?^$\x7b\x7d()|[\]\\]/g,'\\$&'));
  if(!matches.length)return <>{text}</>;
  return <>{text.split(new RegExp('('+matches.join('|')+')','giu')).map((s,i)=>i%2?<mark key={i}>{s}</mark>:s)}</>;
}
export function ExactExcerpt({base,pointer,query,whenReady,newerLink}:{base:string;pointer:DocumentRangePointer;query?:string;
  whenReady?:(v:LocalDocumentRange)=>void;newerLink?:()=>void}){
  const read=useRead<LocalDocumentRange>(rangeShape(pointer)?rangePath(base,pointer):null,0);
  const d=read?.data;
  const value=d&&verified(d,base,pointer)?d:null;
  useEffect(()=>{if(value)whenReady?.(value);},[value,whenReady]);
  if(!rangeShape(pointer))return <Alert tone="warning" title="引用的版本或行号无效"/>;
  if(!read)return <Skeleton lines={3}/>;
  if(!value)return <Alert tone="warning" title="未能核对原文与指纹">{read.error??'文档版本或范围没有精确匹配。不会打开同名其他版本。'}</Alert>;
  return <section className="ev-stack ev-excerpt" aria-label="精确文档范围" data-testid="exact-doc-range">
    <div className="ev-between"><strong dir="auto">{value.revision.filename}</strong>
      <Badge tone={current(value)?'neutral':'warning'}>{current(value)?'当前文档版本':'历史或已归档版本'}</Badge>
    </div>
    <p className="ev-note">v{pointer.revision} · {lineRange(pointer)} · {formatDateTime(value.revision.importedAt)}</p>
    {!!value.section&&<p className="ev-note">{value.section}</p>}
    {newerLink&&value.document.state==='active'&&value.document.latest.revision>pointer.revision&&
      <p className="ev-note">依据已有新版，以下仍显示原引用。{' '}
        <Link className="ev-link" to={base+'/knowledge?view=documents&doc='+pointer.id+'&revision='+value.document.latest.revision+'&line=1'}
          onClick={newerLink}>另看 v{value.document.latest.revision} 原文</Link>
      </p>}
    <div className="ev-lines" role="region" aria-label="原文行" tabIndex={0}>
      {value.lines.map(l=><div key={l.number} className="ev-line"><span aria-label={'第 '+l.number+' 行'}>{l.number}</span>
        <code dir="auto"><Highlight text={l.text||'\u00a0'} query={query}/></code></div>)}
    </div>
    <details className="ev-detail"><summary>原始文件与 SHA-256</summary>
      <p><code>{pointer.sha256}</code></p>
      <a href={apiUrl(base+'/knowledge/documents/'+pointer.id+'/revisions/'+pointer.revision+'/original')}
        className="ev-link" download>下载原版本</a>
    </details>
  </section>;
}

const kinds={group:'单表分组',pair:'双表主从',ratio:'双表回款率',triple:'三表回款'};
const full=(m:MetricDocumentTarget)=>[m.kind,m.definitionId,m.revision,m.definitionHash].join(':');
type Response={link:MetricDocumentLink;created:boolean;replayed:boolean};
function areSame(a:MetricDocumentTarget,b:MetricDocumentTarget){return full(a)===full(b);}
const labelUrl=(base:string)=>base+'/knowledge/metric-doc-links';

export function EvidenceDocumentLinkForm({base,fixedMetric,metricName,fixedDocument,onSaved}:{
  base:string;fixedMetric?:MetricDocumentTarget;metricName?:string;fixedDocument?:DocumentRangePointer;
  onSaved:(link:MetricDocumentLink)=>void}){
  const [docId,chooseDoc]=useState(''),[mId,chooseMetric]=useState('');
  const [from,setFrom]=useState('1'), [to,setTo]=useState('1'), [reason,describe]=useState('');
  const [picked,review]=useState<DocumentRangePointer|null>(fixedDocument??null);
  const [approved,approve]=useState(false);
  const [checked,confirm]=useState<LocalDocumentRange|null>(null);
  const [rangeEpoch,refreshRange]=useState(0);
  const [busy,setBusy]=useState(false),[error,warn]=useState('');
  const [offset,move]=useState<string[]>(['']);
  const flight=useRef<AbortController|null>(null),nonce=useRef<{value:string;id:string}|null>(null);
  useEffect(()=>()=>flight.current?.abort(),[]);
  const docs=useRead<LocalDocumentList>(fixedDocument?null:base+'/knowledge/documents',0);
  const cursor=offset.at(-1);
  const catalogue=useRead<CatalogList>(fixedMetric?null:base+'/metrics/catalog'+(cursor?'?cursor='+encodeURIComponent(cursor):''),0);
  const catalog=catalogue?.data;
  const docIndex=docs?.data;
  const available=docIndex&&sameScope(docIndex,base)&&!docIndex.readOnly?
    docIndex.documents.filter(x=>x.state==='active'):[];
  const doc=available.find(x=>x.id===docId);
  const metrics=catalog&&catalog.projectId===base.split('/').at(-1)?catalog.items.flatMap(x=>{
    if(x.kind==='history'||x.source!=='valid')return [];
    return [{name:x.name,metric:{kind:x.kind,definitionId:x.id,definitionHash:x.definitionHash,revision:x.revision} satisfies MetricDocumentTarget}];
  }):[];
  const activeMetric=metrics.find(x=>full(x.metric)===mId);
  const metric=fixedMetric??activeMetric?.metric;
  const requested=doc&&/^\d{1,4}$/.test(from)&&/^\d{1,4}$/.test(to)?{id:doc.id,revision:doc.latest.revision,
    sha256:doc.latest.sha256,fromLine:Number(from),toLine:Number(to)}:null;
  const valid=requested&&rangeShape(requested)&&requested.toLine<=(doc?.latest.lineCount??0);
  function clear(){review(null);confirm(null);approve(false);warn('');}
  const sourceOK=!!(checked&&picked&&verified(checked,base,picked)&&current(checked));
  async function persist(){
    const detail=reason.trim();
    if(!metric||!picked||!sourceOK||!approved||!detail||flight.current)return;
    const c=new AbortController();flight.current=c;setBusy(true);warn('');
    const request={metric,document:picked,reason:detail,confirm:true};
    const value=JSON.stringify(request);
    if(nonce.current?.value!==value)nonce.current={value,id:crypto.randomUUID()};
    try{
      const {data}=await apiPost<Response>(labelUrl(base),{...request,requestId:nonce.current.id},
        {signal:c.signal,timeoutMs:30000});
      const l=data.link;
      if(!sameScope(l,base)||!areSame(l.metric,metric)||!ratioSame(l.document,picked)||
        l.reason!==detail||data.created===data.replayed)throw Error('保存响应不属于所选文档或指标版本。');
      if(!c.signal.aborted)onSaved(l);
    }catch(e){if(!c.signal.aborted)warn(toApiClientError(e).message);}
    finally{if(flight.current===c){flight.current=null;setBusy(false);}}
  }

  return <section className="ev-stack ev-attach" aria-label="关联文档段落" data-testid="metric-doc-attach">
    <div><h3>关联文档段落</h3><p className="ev-note">只记录准确版本、行号和说明。不改变计算公式、签认或执行权限。</p></div>
    {fixedMetric?<p className="ev-pin">关联到：<strong>{metricName??kinds[fixedMetric.kind]}</strong> · {fixedMetric.revision===null?'固定口径':'v'+fixedMetric.revision}
      {' · '+fixedMetric.definitionHash.slice(0,12)}</p>:<>
      {!catalogue?<Skeleton lines={2}/>:!catalogue.data?<Alert tone="warning" title="无法读取当前项目的指标目录">{catalogue.error}</Alert>:
        <label className="field"><span className="field-label">选择已存指标</span>
          <select className="input" aria-label="关联到已存指标" value={mId} disabled={busy} onChange={e=>{chooseMetric(e.target.value);approve(false);warn('');}}>
            <option value="">{metrics.length?'选择一个有效定义':'本页没有可关联定义'}</option>
            {metrics.map(x=><option key={full(x.metric)} value={full(x.metric)}>{kinds[x.metric.kind]} · {x.name} · {x.metric.definitionHash.slice(0,8)}</option>)}
          </select>
        </label>}
      {(offset.length>1||catalogue?.data?.nextCursor)&&<nav className="ev-row" aria-label="指标页码">
        <Button size="sm" disabled={busy||offset.length<=1} onClick={()=>{chooseMetric('');approve(false);move(x=>x.slice(0,-1));}}>上一批</Button>
        <Button size="sm" disabled={busy||!catalogue?.data?.nextCursor} onClick={()=>{const n=catalogue?.data?.nextCursor;if(n){chooseMetric('');approve(false);move(x=>[...x,n]);}}}>下一批</Button>
      </nav>}
    </>}
    {!fixedDocument&&<>
      {!docs?<Skeleton lines={2}/>:!docIndex?<Alert tone="warning" title="无法读取文档列表">{docs.error}</Alert>:
        <label className="field"><span className="field-label">选择当前文档</span>
          <select className="input" aria-label="关联文档" value={docId} disabled={busy} onChange={e=>{clear();chooseDoc(e.target.value);setFrom('1');setTo('1');}}>
            <option value="">{available.length?'请选择文档':'没有可关联的当前文档'}</option>
            {available.map(v=><option key={v.id} value={v.id}>{v.latest.filename} · v{v.latest.revision}</option>)}
          </select>
        </label>}
      {doc&&<div className="ev-pick-lines">
        <label className="field"><span className="field-label">起始行</span>
          <input className="input" aria-label="起始行" type="number" min={1} max={doc.latest.lineCount} step={1} value={from} disabled={busy}
            onChange={e=>{clear();setFrom(e.target.value);}}/>
        </label>
        <label className="field"><span className="field-label">结束行</span>
          <input className="input" aria-label="结束行" type="number" min={1} max={doc.latest.lineCount} step={1} value={to} disabled={busy}
            onChange={e=>{clear();setTo(e.target.value);}}/>
        </label>
        <Button size="sm" disabled={busy||!valid} onClick={()=>{if(requested){confirm(null);approve(false);review(requested);refreshRange(n=>n+1);}}}>核对段落原文</Button>
      </div>}
      {doc&&<p className="ev-note">原文共 {doc.latest.lineCount} 行，每次最多关联 12 行。</p>}
    </>}
    {picked&&<ExactExcerpt key={rangePath(base,picked)+':'+rangeEpoch} base={base} pointer={picked} whenReady={confirm}/>}
    {checked&&!sourceOK&&<Alert tone="warning" title="不能新关联旧版本">这段原文仍可回看。要重新关联，请选定并核对当前版本。</Alert>}
    <label className="field"><span className="field-label">关联原因</span>
      <textarea className="input" rows={3} aria-label="关联原因" disabled={busy||!sourceOK} maxLength={240} value={reason}
        placeholder="例如：说明回款统计期间和退款口径" onChange={e=>{describe(e.target.value);warn('');}}/>
    </label>
    <div className="ev-between">
      <label className="ev-check"><input type="checkbox" checked={approved} disabled={busy||!metric||!sourceOK}
        onChange={e=>approve(e.target.checked)}/>我确认所选指标、文档版本与行号</label>
      <Button variant="primary" disabled={busy||!approved||!metric||!sourceOK||!reason.trim()} onClick={()=>void persist()}>
        {busy?'正在保存…':'确认关联'}
      </Button>
    </div>
    {error&&<Alert tone="warning" title="未添加文档引用">{error}</Alert>}
  </section>;
}
