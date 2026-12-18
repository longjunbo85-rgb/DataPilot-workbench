import {useEffect,useLayoutEffect,useRef,useState,type FormEvent} from 'react';
import {Link,useLocation} from 'react-router-dom';
import type {DocumentRangePointer,MetricEvidenceTarget,ProjectSearchItem,ProjectSearchReference,ProjectSearchRef,ProjectSearchResult} from '@datapilot/contracts';
import {Alert} from '../components/ui/Alert';
import {Badge,type BadgeTone} from '../components/ui/Badge';
import {Button} from '../components/ui/Button';
import {EmptyState} from '../components/ui/EmptyState';
import {Icon} from '../components/Icon';
import {Modal} from '../components/ui/Modal';
import {Skeleton} from '../components/ui/Skeleton';
import {apiPost,toApiClientError} from '../lib/api';
import {formatDateTime} from '../lib/format';
import {knowledgeTerms} from '../lib/terminology';
import {useKnowledgeSearchMemory,type SearchFilters} from '../context/knowledgeSearchMemory';
import {EvidenceDocumentLinkForm,ExactExcerpt,Highlight,rangeShape} from './EvidenceDocument';
import {MetricEvidenceButton} from './MetricEvidence';
import {ratioSame} from './PairRatioSchemas';
import './ProjectEvidence.css';

const labels={field:'字段签认',relationship:'签认关系',metric:'指标定义',receipt:'核验回执',document:'文档原文',history:'迁入历史'} as const;
const friendly={field:'已确认的列说明',relationship:'已确认的表格关系',metric:'项目采用的规则',receipt:'某次计算记录',document:'资料原文（不是签认）',history:'迁入的历史记录'} as const;
function actionOf(kind:Kind){return kind==='document'?'查看原文':kind==='receipt'?'查看本次计算':
  kind==='metric'?'查看计算规则':kind==='history'?'查看只读记录':'查看确认依据';}
const states:Record<ProjectSearchItem['state'],{label:string;tone:BadgeTone}>={
  current:{label:'当前',tone:'neutral'},stale:{label:'来源变更',tone:'warning'},conflict:{label:'冲突',tone:'danger'},
  history:{label:'仅历史',tone:'neutral'},unchecked:{label:'待核对',tone:'warning'},unavailable:{label:'不可用',tone:'warning'}
};
type Kind=keyof typeof labels;
const order=Object.keys(labels) as Kind[];
const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const hash=/^[a-f0-9]{64}$/;
const metricKinds=['group','pair','ratio','triple'];
function identity(r:ProjectSearchRef){
  if(r.type==='metric')return [r.type,r.kind,r.definitionId,r.definitionHash,r.revision,r.receiptId,r.fingerprint].join(':');
  if(r.type==='document')return [r.type,r.id,r.revision,r.fromLine,r.toLine,r.sha256].join(':');
  if(r.type==='history')return [r.type,r.projectId,r.id,r.definitionHash,r.receiptId,r.fingerprint].join(':');
  return [r.type,r.id,r.fingerprint].join(':');
}
function refOK(ref:ProjectSearchRef,kind:Kind):boolean{
  switch(ref.type){
    case 'document': return kind==='document'&&rangeShape(ref);
    case 'history': return kind==='history'&&(uuid.test(ref.id)||hash.test(ref.id))&&hash.test(ref.definitionHash);
    case 'metric': return (kind==='metric'||kind==='receipt')&&metricKinds.includes(ref.kind)&&uuid.test(ref.definitionId)&&
      hash.test(ref.definitionHash)&&(ref.revision===null||Number.isSafeInteger(ref.revision)&&ref.revision>0)&&
      (kind==='receipt'?!!ref.receiptId&&uuid.test(ref.receiptId)&&!!ref.fingerprint&&hash.test(ref.fingerprint):!ref.receiptId);
    case 'field':
    case 'relationship': return kind===ref.type&&(uuid.test(ref.id)||hash.test(ref.id))&&hash.test(ref.fingerprint);
  }
  return false;
}
function shape(x:ProjectSearchItem){
  return Object.hasOwn(labels,x.kind)&&Object.hasOwn(states,x.state)&&typeof x.title==='string'&&
    typeof x.snippet==='string'&&Array.isArray(x.actions)&&x.ref&&refOK(x.ref,x.kind);
}
function targetOf(ref:ProjectSearchRef):MetricEvidenceTarget|null{
  if(ref.type!=='metric')return null;
  return ref.receiptId&&ref.fingerprint?
    {kind:ref.kind,origin:'receipt',definitionId:ref.definitionId,receiptId:ref.receiptId,fingerprint:ref.fingerprint}:
    {kind:ref.kind,origin:'definition',definitionId:ref.definitionId,definitionHash:ref.definitionHash,revision:ref.revision};
}
function nextPath(base:string,ref:ProjectSearchRef){
  if(ref.type==='field'||ref.type==='relationship')return base+'/knowledge?view=search&kind='+ref.type+'&ref='+encodeURIComponent(ref.id);
  if(ref.type==='history')return base+'/backups'+(hash.test(ref.id)?
    (ref.receiptId?'?receipt='+encodeURIComponent(ref.receiptId):'')+'#metric-history-'+ref.id:'');
  if(ref.type==='metric')return base+'/metrics?'+(ref.kind==='triple'?'':'view='+ref.kind+'&pane=saved&')+'metric='+ref.definitionId;
  return null;
}

export function ProjectCitation({base,id,reference,query='',close,archived,closeLabel='返回查本项目',choose,light=false,leave}:{
  base:string;id:string;reference:ProjectSearchRef;query?:string;close:()=>void;archived:boolean;closeLabel?:string;
  choose?:(item:ProjectSearchItem)=>void; light?:boolean;leave?:()=>void;
}){
  const [read,result]=useState<{data?:ProjectSearchReference;error?:string}|null>(null);
  const [attach,setAttach]=useState(false);
  const [notice,tell]=useState('');
  const [retry,reload]=useState(0);
  useEffect(()=>{
    const c=new AbortController();
    void apiPost<ProjectSearchReference>(base+'/knowledge/project-search/reference',{reference},
      {signal:c.signal,timeoutMs:30000}).then(({data})=>{
      if(data.usedForExecution!==false||!shape(data.item)||!ratioSame(data.item.ref,reference)||
        data.projectId!==id)throw Error('返回的引用与所选版本不一致。');
      if(!c.signal.aborted)result({data});
    }).catch(e=>{if(!c.signal.aborted)result({error:toApiClientError(e).message});});
    return ()=>c.abort();
  },[reference,base,id,retry]);
  const r=read?.data,item=r?.item;
  const ref=item?.ref,href=ref&&(ref.type!=='metric'||item?.state==='current'&&!archived&&!ref.receiptId)?nextPath(base,ref):null,
    target=ref?targetOf(ref):null;
  const document:DocumentRangePointer|null=ref?.type==='document'?{id:ref.id,revision:ref.revision,sha256:ref.sha256,
    fromLine:ref.fromLine,toLine:ref.toLine}:null;
  return <Modal open title="核对项目引用" description="先核对归属、版本和摘要，再展示原文或计算依据。" onClose={close}
    footer={<>
      <Button data-initial-focus onClick={close}>{closeLabel}</Button>
      {choose&&item&&<Button variant="primary" onClick={()=>choose(item)}>引用到备注草稿</Button>}
    </>}>
    <div className="ev-body ev-stack" data-testid="project-search-reference">
      {!read?<Skeleton lines={4}/>:!r||!item?<Alert tone="warning" title="无法核对这条引用"
        action={<Button size="sm" onClick={()=>{result(null);reload(n=>n+1);}}>重试</Button>}>{read.error}</Alert>:
        <>
          <div className="ev-hero">
            <div className="ev-between"><p className="ev-kicker">{(light?friendly:labels)[item.kind]}</p>
              <Badge tone={states[item.state].tone}>{states[item.state].label}</Badge></div>
            <h3>{item.title}</h3><p className="ev-note">{item.versionLabel} · {formatDateTime(item.recordedAt)}</p>
            <p>{item.stateReason}</p>
          </div>
          {notice&&<Alert tone="success" title={notice}/>}
          {document?(attach?<><Button size="sm" className="ev-fit" onClick={()=>setAttach(false)}>返回原文</Button>
            <EvidenceDocumentLinkForm base={base} fixedDocument={document} onSaved={()=>{setAttach(false);tell('已关联该文档版本和段落。');}}/>
          </>:<><ExactExcerpt base={base} pointer={document} query={query} newerLink={leave??close}/>
            {!archived&&item.state==='current'&&<Button size="sm" className="ev-fit" onClick={()=>setAttach(true)}>关联到已存指标</Button>}</>):
            <>
              {!!r.facts.length&&<ul className="ev-facts">{r.facts.map((x,i)=><li key={i}>{x}</li>)}</ul>}
              <div className="ev-row">
                {target&&<MetricEvidenceButton projectId={id} target={target}/>}
                {href&&<Link className="btn btn-secondary btn-sm" to={href} onClick={leave??close}>
                  {item.kind==='history'?'前往只读备份历史':ref?.type==='metric'?'打开指标口径':'打开签认记录'}
                </Link>}
              </div>
            </>}
        </>}
      <p className="ev-note">引用仅供查阅，不会授予执行权限。资料中的文字不会触发工具。</p>
    </div>
  </Modal>;
}

function ResultGroup({title,items,query,pick,light,limited}:{title:string;items:ProjectSearchItem[];query:string;pick:(item:ProjectSearchItem,button:HTMLButtonElement)=>void;light:boolean;limited:boolean}){
  if(!items.length)return null;
  return <section className="ps-zone" aria-label={title}>
    <div className="ev-between"><h3>{title}</h3><span className="ev-note">{limited?'已显示 ':''}{items.length} 条</span></div>
    {order.map(kind=>{
      const lane=items.filter(i=>i.kind===kind);
      if(!lane.length)return null;
      return <div className="ev-stack ps-lane" key={kind}>
        <h4>{(light?friendly:labels)[kind]} <small>{lane.length}</small></h4>
        <ul className="ps-grid">
          {lane.map(item=><li key={identity(item.ref)} className="card ps-hit" data-state={item.state}>
            <div className="ev-between"><h5 dir="auto"><Highlight text={item.title} query={query}/></h5>
              <Badge tone={states[item.state].tone}>{states[item.state].label}</Badge></div>
            <p className="ev-note">{item.versionLabel}{light?' · 本项目':''}</p>
            <p className="ps-snippet" dir="auto"><Highlight text={item.snippet} query={query}/></p>
            {item.state!=='current'&&<p className="ev-note">{item.stateReason}</p>}
            <Button size="sm" className="ev-fit" data-knowledge-hit={identity(item.ref)}
              aria-label={(light?actionOf(kind):'查看引用')+' '+item.title} onClick={e=>pick(item,e.currentTarget)}>
              {light?actionOf(kind):'查看引用'}
            </Button>
          </li>)}
        </ul>
      </div>;
    })}
  </section>;
}

export function ProjectSearch({base,projectId,archived,light=false}:{base:string;projectId:string;archived:boolean;light?:boolean}){
  const memory=useKnowledgeSearchMemory();
  const location=useLocation();
  // Only fixed workflow labels enter the rendered text, never raw row values or arbitrary URLs.
  const origin=new URLSearchParams(location.search).get('fromWorkflow');
  const originLabel=origin==='P02'?'单表检查':origin==='P03'?'双表核对':origin==='P04'?'月报合并':origin==='P05'?'统计报告':null;
  const held=memory?.current.snapshot;
  const initial=held?.projectId===projectId?held:null;
  const [q,type]=useState(initial?.query??''),[kind,setKind]=useState<Kind|''>(initial?.kind??'');
  const [state,setState]=useState<ProjectSearchItem['state']|''>(initial?.state??'');
  const [history,showHistory]=useState(initial?.includeHistory??!light);
  const [filters,showFilters]=useState(!!(initial?.kind||initial?.state||initial?.includeHistory));
  const [data,store]=useState<ProjectSearchResult|null>(initial?.archived===archived?initial.data:null);
  const [chosen,pick]=useState<ProjectSearchItem|null>(null);
  const [busy,run]=useState(false),[error,warn]=useState('');
  const flight=useRef<AbortController|null>(null);
  const trigger=useRef<HTMLButtonElement|null>(null);
  const root=useRef<HTMLElement>(null);
  const status=useRef(archived);
  useLayoutEffect(()=>{
    if(status.current!==archived){status.current=archived;reset();}
  },[archived]);
  useLayoutEffect(()=>{
    if(memory)memory.current.snapshot={projectId,archived,query:q,kind,state,includeHistory:history,data};
  },[memory,projectId,archived,q,kind,state,history,data]);
  useLayoutEffect(()=>{
    if(!memory||!data)return;
    let frame=0,later=0;
    const cancel=()=>{cancelAnimationFrame(frame);cancelAnimationFrame(later);};
    const key=()=>window.history.state?.key??'default';
    const restore=()=>{
      const target=memory.current.restore;
      if(!target||target.entry!==key())return;
      cancel();
      frame=requestAnimationFrame(()=>{
        later=requestAnimationFrame(()=>{
          const panel=root.current;
          if(!panel?.isConnected||memory.current.restore!==target||target.entry!==key())return;
          const button=Array.from(panel.querySelectorAll<HTMLButtonElement>('[data-knowledge-hit]'))
            .find(x=>x.dataset.knowledgeHit===target.identity);
          const scroll=panel.closest<HTMLElement>('.workspace-scroll');
          if(scroll)scroll.scrollTop=target.top;
          button?.focus({preventScroll:true});
          memory.current.restore=null;
        });
      });
    };
    restore();
    // If the destination is still loading, Back can cancel its transition before
    // this component ever unmounts. Bind the one pending return to its entry.
    window.addEventListener('popstate',restore);
    return ()=>{window.removeEventListener('popstate',restore);cancel();};
  },[memory,data,location.key]);
  function open(item:ProjectSearchItem,button:HTMLButtonElement){trigger.current=button;pick(item);}
  function leave(){
    if(memory&&chosen)memory.current.restore={
      identity:identity(chosen.ref),top:root.current?.closest('.workspace-scroll')?.scrollTop??0,entry:location.key
    };
    pick(null);
  }
  function close(){
    pick(null);
    requestAnimationFrame(()=>{if(trigger.current?.isConnected)trigger.current.focus({preventScroll:true});});
  }
  useEffect(()=>()=>{flight.current?.abort();flight.current=null;},[projectId]);
  function reset(){
    flight.current?.abort();flight.current=null;
    if(memory)memory.current.restore=null;
    warn('');run(false);store(null);pick(null);
  }
  async function find(text:string,selected:SearchFilters={kind,state,includeHistory:history}){
    const query=text.trim();
    if(flight.current||!query)return;
    const c=new AbortController();flight.current=c;run(true);warn('');store(null);
    try{
      const {data:answer}=await apiPost<ProjectSearchResult>(base+'/knowledge/project-search',{
        query,includeHistory:selected.includeHistory,
        ...(selected.kind?{kind:selected.kind}:{}),...(selected.state?{state:selected.state}:{})
      },{signal:c.signal,timeoutMs:30000});
      if(c.signal.aborted || flight.current!==c)return;
      if(answer.projectId!==projectId||answer.query!==query||answer.usedForExecution!==false||
        !Array.isArray(answer.items)||!answer.items.every(it=>shape(it)&&(it.ref.type!=='history'||it.ref.projectId===projectId))||
        !Array.isArray(answer.coverage)||!answer.coverage.every(x=>Object.hasOwn(labels,x.kind)&&
          Number.isSafeInteger(x.checked)&&x.checked>=0&&Number.isSafeInteger(x.matched)&&x.matched>=0&&typeof x.limited==='boolean')||
        (!selected.includeHistory&&answer.items.some(i=>i.state==='history'))||
        (selected.kind&&answer.items.some(i=>i.kind!==selected.kind))||
        (selected.state&&answer.items.some(i=>i.state!==selected.state)))throw Error('结果不属于当前项目或筛选范围。');
      store(answer);
    }catch(e){if(!c.signal.aborted)warn(toApiClientError(e).message);}
    finally{if(flight.current===c){flight.current=null;run(false);}}
  }
  function submit(e:FormEvent){e.preventDefault();void find(q);}
  const covered=data?.coverage??[];
  const limited=!!(data?.limited||covered.some(c=>c.limited));
  const items=data?.items??[];
  const currentDocuments=new Set(items.flatMap(i=>i.kind==='document'&&i.state==='current'&&i.ref.type==='document'?[i.ref.id]:[]));
  const empty=!limited&&!kind&&!state&&!!data&&covered.length===order.length&&covered.every(c=>c.checked===0);
  const noResult=limited?'已检查的来源没有匹配':
    kind||state?'当前筛选没有匹配证据':empty?(history?'项目暂无可检索依据':'项目暂无可检索的当前依据'):'没有找到匹配证据';
  const more=kind||state?'可清除筛选后再试，尚不能说明项目没有这类资料。':empty?
    '可先添加获准的说明文档；如要找字段和规则，先导入表格或询问负责人。':
    limited?'还有来源未完整检查，不把未核对的部分当成空白。':'换一个具体关键词。不从没有依据的条目推断数值。';
  const resultProps={query:data?.query??'',pick:open,light,limited};
  return <section ref={root} className={'ps-root'+(light?' ps-light':'')} aria-label="查本项目" data-testid="project-search">
    <div className="ps-hero card">
      <div className="ev-between"><div>
        <p className="ev-kicker"><Icon name="search" size={14}/> 项目证据</p>
        <h2>{light?'查找依据':'一个入口查来源'}</h2>
        <p className="ev-note">查找字段、关系、规则、计算记录和本地文档。不会读取业务行、查询未索引的个人备注或代你计算。</p>
      </div><Badge tone="neutral">本机检索</Badge></div>
      {originLabel&&<aside className="ev-note" aria-label="工作流与检索的关系" data-testid="workflow-search-scope">
        来自{originLabel}。这里可以找同项目的背景资料；关键词相同并不证明这份资料用于刚才的结果。回看计算依据请返回原流程。
      </aside>}
      <form className={'ps-form'+(light?' ps-form-light':'')} onSubmit={submit}>
        <label className="field ps-query"><span className="field-label">搜索本项目</span>
          <input type="search" className="input" autoComplete="off" maxLength={120} aria-label="搜索本项目"
            placeholder={light?'搜字段、制度、指标或计算记录':'例如：合同额、回款率、subject_id'}
            value={q} onChange={e=>{reset();type(e.target.value);}}/>
        </label>
        {light&&<Button type="submit" variant="primary" disabled={!q.trim()||busy}>{busy?'正在查找…':'查找依据'}</Button>}
        {light&&<Button type="button" size="sm" aria-expanded={filters} className="ps-filter-toggle" onClick={()=>showFilters(x=>!x)}>
          {filters?'收起筛选':'来源与状态筛选'}{(!filters&&(kind||state||history))?' · 已设置':''}
        </Button>}
        <label className="field" hidden={light&&!filters} onFocus={()=>showFilters(true)}><span className="field-label">来源类别</span>
          <select className="input" aria-label="来源类别" value={kind} onChange={e=>{reset();setKind(e.target.value as Kind|'');}}>
            <option value="">全部类别</option>{order.map(k=><option key={k} value={k}>{(light?friendly:labels)[k]}</option>)}
          </select>
        </label>
        <label className="field" hidden={light&&!filters} onFocus={()=>showFilters(true)}><span className="field-label">证据状态</span>
          <select className="input" aria-label="证据状态" value={state} onChange={e=>{
            reset();const v=e.target.value as ProjectSearchItem['state']|'';setState(v);if(v==='history')showHistory(true);
          }}>
            <option value="">全部状态</option>
            {Object.entries(states).map(([key,v])=><option value={key} key={key}>{v.label}</option>)}
          </select>
        </label>
        {!light&&<Button type="submit" variant="primary" disabled={!q.trim()||busy}>{busy?'正在查找…':'查找证据'}</Button>}
      </form>
      <div className="ev-between">
        <div className="ev-row"><span className="ev-note">{light?'例如：回款率、合同金额':'常用：'}</span>{!light&&['合同额','回款率','subject_id'].map(t=>
          <Button key={t} size="sm" variant="ghost" disabled={busy} onClick={()=>{reset();type(t);void find(t);}}>{t}</Button>)}</div>
        <label className="ev-check"><input type="checkbox" checked={history} onChange={e=>{
          reset();showHistory(e.target.checked);if(!e.target.checked&&state==='history')setState('');
        }}/>包含历史引用</label>
      </div>
    </div>
    {busy&&<div role="status" aria-label="正在查找项目依据"><Skeleton lines={4}/></div>}
    {error&&<Alert tone="warning" title="本项目检索未完成"
      action={<Button size="sm" onClick={()=>void find(q)}>重试查找</Button>}>{error}。没有生成检索结果，关键词和筛选已保留。</Alert>}
    {!data&&!busy&&!error&&<EmptyState icon="search" title="从业务词或字段名开始" description="例如：合同金额、退款口径，或字段 subject_id。"/>}
    {data&&<div className="ps-root" data-testid="project-search-results">
      <div className="ev-between"><strong role="status">显示 {items.length} 条证据</strong>
        <span className="ev-note">本次检索 · {formatDateTime(data.checkedAt)} · 打开时重新核对</span></div>
      {limited&&<Alert tone="warning" title="仅检查部分来源">{light?knowledgeTerms.partial.light+'。':''}受来源扫描或匹配条数上限限制。未命中不代表没有记录。</Alert>}
      {currentDocuments.size>1&&<p className="ev-note" role="note">有多份当前资料命中。“当前”只说明文件版本；如果说法不同，请比较原文并核对签认，不根据排列顺序选定数字。</p>}
      <details className="ev-detail ps-stat">
        <summary>本次检查范围</summary>
        <dl className="ev-overview">{covered.map(x=><div key={x.kind}>
          <dt>{labels[x.kind]}</dt><dd>检查 {x.checked} · 命中 {x.matched}{x.limited?' · 受限':''}</dd>
        </div>)}</dl>
      </details>
      {items.length?<>
        <ResultGroup title={light?'当前可查的依据':'当前证据'} items={items.filter(x=>x.state==='current')} {...resultProps}/>
        {items.some(x=>x.state==='conflict')&&<Alert tone="warning" title="口径有冲突">未确定采用哪份依据。先回查原文和签认，不自动选用或重新计算。</Alert>}
        <ResultGroup title="存在冲突" items={items.filter(x=>x.state==='conflict')} {...resultProps}/>
        <ResultGroup title="待复核或不可用" items={items.filter(x=>x.state!=='current'&&x.state!=='history'&&x.state!=='conflict')} {...resultProps}/>
        <ResultGroup title="仅供追溯的历史" items={items.filter(x=>x.state==='history')} {...resultProps}/>
      </>:<EmptyState icon="search" title={noResult} description={more}
        action={!limited&&(kind||state)?<Button size="sm" onClick={()=>{
          reset();setKind('');setState('');void find(q,{kind:'',state:'',includeHistory:history});
        }}>清除筛选再查</Button>:undefined}/>} 
    </div>}
    {chosen&&<ProjectCitation key={identity(chosen.ref)} base={base} id={projectId} reference={chosen.ref} query={data?.query??q}
      archived={archived} close={close} leave={leave} light={light} closeLabel={light?'返回项目检索':undefined}/>}
  </section>;
}
