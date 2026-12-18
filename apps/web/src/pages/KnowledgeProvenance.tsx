import { useEffect,useRef,useState,type FormEvent } from 'react';
import { Link,useSearchParams } from 'react-router-dom';
import {
  KNOWLEDGE_QUERY_LIMIT,KNOWLEDGE_REF_KINDS,KNOWLEDGE_REF_STATES,isKnowledgeRefKind,isKnowledgeRefState,
  type KnowledgeHit,type KnowledgeReference,type KnowledgeRefKind,type KnowledgeRefState,type KnowledgeSearch
} from '@datapilot/contracts';
import { Alert } from '../components/ui/Alert';
import { Badge,type BadgeTone } from '../components/ui/Badge';
import { Button } from '../components/ui/Button';
import { EmptyState } from '../components/ui/EmptyState';
import { Modal } from '../components/ui/Modal';
import { Skeleton } from '../components/ui/Skeleton';
import { apiPost,toApiClientError } from '../lib/api';
import { formatDateTime,shortenId } from '../lib/format';
import { useRead } from './SqlPilotShared';
import './KnowledgeProvenance.css';

const labels={field:'签认字段',relationship:'签认关系',metric:'已验指标'};
const states:Record<KnowledgeRefState,{title:string;tone:BadgeTone}>={
  current:{title:'当前来源',tone:'success'},conflict:{title:'口径冲突',tone:'danger'},stale:{title:'过期或不可用',tone:'warning'}
};
const id=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const fingerprint=/^[0-9a-f]{64}$/;
function label(x:KnowledgeHit) {return states[x.state];}
const paths=(base:string,x:KnowledgeHit)=>base+'/knowledge?view=search&kind='+x.kind+'&ref='+encodeURIComponent(x.id);
function hitShape(x:KnowledgeHit) {
  return isKnowledgeRefKind(x.kind) && isKnowledgeRefState(x.state) && id.test(x.id) && fingerprint.test(x.fingerprint);
}
function SourceSheet({base,projectId,kind,refId,close}:{
  base:string;projectId:string;kind:KnowledgeRefKind;refId:string;close:()=>void
}) {
  const res=useRead<KnowledgeReference>(base+'/knowledge/references/'+kind+'/'+encodeURIComponent(refId),0);
  const d=res?.data;
  const checked=d && d.projectId===projectId && d.source==='local-metadata' && d.usedForExecution===false &&
    d.inspectedRows===false && d.resolved.kind===kind && d.resolved.id===refId && hitShape(d.resolved)?d:null;
  const h=checked?.resolved;
  return <Modal open title={h?'来源引用 · '+labels[h.kind]:'来源引用'} description="本机项目记录；当前状态以打开这一刻的校验为准。"
    onClose={close} footer={<Button data-initial-focus onClick={close}>返回知识检索</Button>}>
    {!res?<Skeleton lines={3}/>:!checked || !h?<Alert tone="warning" title="找不到此项目的引用，或无法核对版本。"/>:
      <div className="kp-source" data-testid="knowledge-reference-source">
        <div className="kd-row kd-between"><h3>{h.title}</h3><Badge tone={label(h).tone}>{label(h).title}</Badge></div>
        <p>{h.stateReason}</p>
        <p className="kd-note">{h.versionLabel} · 记录于 {formatDateTime(h.recordedAt)}</p>
        <dl className="kp-facts">{checked.facts.map((f,i)=><div key={i}><dt>{f.label}</dt><dd>{f.value}</dd></div>)}</dl>
        {checked.inputs.length>0 && <section className="kp-inputs" aria-label="引用版本">
          <strong>引用版本</strong>
          {checked.inputs.map((a,i)=><div className="kd-row kd-between" key={a.versionId+':'+i}>
            {id.test(a.assetId) && id.test(a.versionId)?
              <Link className="kp-link" to={base+'/assets/'+a.assetId}>{a.role} · 打开资产</Link>:<span>{a.role}</span>}
            <code title={a.versionId}>{shortenId(a.versionId)}</code>
          </div>)}
          <small>如打开的是新版本，可在资产历史中按所列版本核对。检索不打开业务行。</small>
        </section>}
        <details className="kp-proof"><summary>引用标识与指纹</summary>
          <p>引用 ID <code>{h.id}</code></p><p>来源指纹 <code>{h.fingerprint}</code></p></details>
      </div>}
  </Modal>;
}

export function KnowledgeProvenance({base,projectId}:{base:string;projectId:string}) {
  const [route,setRoute]=useSearchParams();
  const kind=route.get('kind'),ref=route.get('ref');
  const picked=isKnowledgeRefKind(kind) && ref && id.test(ref)?{kind,ref}:null;
  const [query,setQuery]=useState('');
  const [filter,setFilter]=useState<KnowledgeRefKind|''>('');
  const [state,setState]=useState<KnowledgeRefState|''>('');
  const [data,setData]=useState<KnowledgeSearch|null>(null);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const active=useRef<AbortController|null>(null);
  useEffect(()=>()=>active.current?.abort(),[]);
  function clear() {
    active.current?.abort();active.current=null;
    setBusy(false);setData(null);setError('');
  }
  async function submit(event:FormEvent) {
    event.preventDefault();
    if(active.current) return;
    const c=new AbortController();active.current=c;
    setBusy(true);setData(null);setError('');
    try {
      const {data:answer}=await apiPost<KnowledgeSearch>(base+'/knowledge/search',{
        query:query.trim(),...(filter?{kind:filter}:{}),...(state?{state}:{})
      },{signal:c.signal,timeoutMs:20000});
      if(answer.projectId!==projectId || answer.source!=='local-metadata' || answer.usedForExecution!==false ||
        !Array.isArray(answer.items) || !answer.items.every(hitShape) ||
        (filter && answer.items.some(x=>x.kind!==filter)) || (state && answer.items.some(x=>x.state!==state))) {
        throw Error('project reference mismatch');
      }
      if(!c.signal.aborted) setData(answer);
    } catch(e) {
      if(!c.signal.aborted) {
        const err=toApiClientError(e);
        setError(err.httpStatus===400?err.message:'本机检索未能完成，没有采用上次项目的结果。');
      }
    } finally {
      if(active.current===c) {active.current=null;setBusy(false);}
    }
  }
  const limited=data?.resultLimited || data?.coverage.some(x=>x.limited);
  return <section className="kp-root" aria-label="知识检索" data-testid="knowledge-provenance">
    <div className="card kp-start">
      <div className="kp-hero"><div>
        <p className="kp-kicker">本地来源库</p>
        <h2>找到这条口径的依据</h2>
        <p className="kd-note">搜当前项目的签认字段、关联和独立复算回执。不搜索业务行，不调用模型，也不把结果交给任务执行。</p>
      </div><Badge tone="neutral">只读检索</Badge></div>
      <form className="kp-form" onSubmit={event=>void submit(event)} aria-label="搜索证据">
        <label className="field kp-query"><span className="field-label">检索关键词</span>
          <input className="input" type="search" autoComplete="off" value={query} maxLength={KNOWLEDGE_QUERY_LIMIT}
            placeholder="如：合同 金额；用空格隔开" onChange={e=>{clear();setQuery(e.target.value);}}/>
        </label>
        <label className="field"><span className="field-label">证据类别</span>
          <select className="input" value={filter} onChange={e=>{clear();setFilter(isKnowledgeRefKind(e.target.value)?e.target.value:'');}}>
            <option value="">全部类别</option>{KNOWLEDGE_REF_KINDS.map(k=><option key={k} value={k}>{labels[k]}</option>)}
          </select>
        </label>
        <label className="field"><span className="field-label">来源状态</span>
          <select className="input" value={state} onChange={e=>{clear();setState(isKnowledgeRefState(e.target.value)?e.target.value:'');}}>
            <option value="">全部状态</option>{KNOWLEDGE_REF_STATES.map(k=><option key={k} value={k}>{states[k].title}</option>)}
          </select>
        </label>
        <Button type="submit" variant="primary" disabled={busy}>{busy?'检索中…':'检索知识'}</Button>
      </form>
      <div className="kd-row kd-between"><p className="kd-note">留空可看近期证据。过期和冲突证据只供追溯，正式口径仍由你签认。</p>
        <Link className="kp-link" to={base+'/knowledge?view=project-search'}>查全部项目证据</Link></div>
    </div>
    {error && <Alert tone="danger" title={error}/>}
    {busy && <Skeleton lines={3}/>}
    {!data && !busy && !error && <EmptyState icon="search" title="可以按业务名、字段释义或来源检索"
      description="打开一条引用，就能看到确认时间、版本与证据指纹。"/>}
    {data && <div className="kp-results" data-testid="knowledge-search-results">
      <div className="kd-row kd-between"><strong role="status">显示 {data.items.length} 条证据</strong>
        <span className="kd-note">核对于 {formatDateTime(data.checkedAt)}</span></div>
      {limited && <Alert tone="warning" title="达到本次检索上限">当前仅检查各类的近期记录和有限匹配。没有结果不代表项目中一定没有；可到原页继续查找。</Alert>}
      {!!data.items.length?<ul className="kp-grid" aria-label="本项目引用列表">{data.items.map(hit=><li key={hit.kind+':'+hit.id} className="card kp-hit">
        <div className="kd-row kd-between"><span className="kp-kicker">{labels[hit.kind]}</span>
          <Badge tone={label(hit).tone}>{label(hit).title}</Badge></div>
        <h3>{hit.title}</h3><p>{hit.snippet}</p>
        {hit.state!=='current' && <p className="kp-why">{hit.stateReason}</p>}
        <div className="kd-row kd-between"><span className="kd-note">{hit.versionLabel}</span>
          <Link className="kp-link" to={paths(base,hit)} aria-label={'查阅原始引用 '+hit.title}>查阅原始引用</Link></div>
      </li>)}</ul>:<EmptyState icon="search" title="没有匹配的证据" description="换个关键词，或将类别和状态切换为全部。未确认的说法不会显示为当前来源。"/>}
    </div>}
    {picked && <SourceSheet key={picked.kind+':'+picked.ref} base={base} projectId={projectId}
      kind={picked.kind} refId={picked.ref} close={()=>setRoute({view:'search'},{replace:true})}/>}
  </section>;
}
