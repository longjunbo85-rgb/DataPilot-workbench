import {useEffect,useRef,useState,type ReactNode} from 'react';
import {Link,useSearchParams} from 'react-router-dom';
import {WIKI_NOTE_LIMITS} from '@datapilot/contracts';
import type {ProjectSearchItem,ProjectSearchRef,ProjectSearchResult,ProjectWiki as Wiki,WikiCitation,WikiHistoryEntry,WikiPage} from '@datapilot/contracts';
import {Alert} from '../components/ui/Alert';
import {Badge,type BadgeTone} from '../components/ui/Badge';
import {Button} from '../components/ui/Button';
import {EmptyState} from '../components/ui/EmptyState';
import {Icon} from '../components/Icon';
import {Skeleton} from '../components/ui/Skeleton';
import {apiPost,toApiClientError} from '../lib/api';
import {formatDateTime} from '../lib/format';
import {navigateTabs} from '../lib/tabNavigation';
import {useRead} from './SqlPilotShared';
import {ProjectCitation} from './ProjectSearch';
import {WikiPortableButton,WikiPortableHistory} from './WikiPortable';
import {h64,impactPath,refKey,refLabel,wikiLabels,wikiSection,wikiSections,wikiUrl,type UiWikiSection} from './wikiUx';
import './ProjectWiki.css';

const maxNote=WIKI_NOTE_LIMITS.characters,maxRefs=WIKI_NOTE_LIMITS.references;
const status:Record<string,{text:string;tone:BadgeTone}>={
  current:{text:'当前',tone:'neutral'},stale:{text:'待复核',tone:'warning'},conflict:{text:'有冲突',tone:'danger'},
  history:{text:'仅历史',tone:'neutral'},unchecked:{text:'未复核',tone:'warning'},unavailable:{text:'不可用',tone:'warning'}
};
const citeState={available:'可核对',historical:'原版本',missing:'引用缺失'} as const;
type Draft={text:string;refs:ProjectSearchRef[];revision:number};
type History={projectId:string;items:WikiHistoryEntry[];limited:boolean;nextBeforeRevision:number|null;usedForExecution:false};
type Mutated={page:WikiPage;replayed:boolean;usedForExecution:false};
const draftOf=(p:WikiPage):Draft=>({text:p.note.text,refs:p.note.references.map(v=>v.reference),revision:p.revision});
const stateOf=(v:string)=>status[v]??status.unavailable!;
const version=(v:number)=>v?'v'+v:'尚未记录';

function WikiRefs({items,view,remove}:{items:WikiCitation[];view:(r:ProjectSearchRef,el:HTMLButtonElement)=>void;remove?:(r:ProjectSearchRef)=>void}){
  if(!items.length)return null;
  return <ul className="wk-ref-list">
    {items.map(c=><li key={refKey(c.reference)}>
      <div className="wk-between">
        <strong>{refLabel(c.reference)}</strong>
        <Badge tone={c.status==='missing'?'warning':'neutral'}>{citeState[c.status]}</Badge>
      </div>
      {c.reason&&<p className="wk-note">{c.reason}</p>}
      {c.reference.type==='document'&&<details className="wk-detail">
        <summary>核对文档标识、摘要与行号</summary>
        <p className="wk-note">按这组坐标核对，不用同名资料或相同版本号代替。</p>
        <dl>
          <dt>引用所属项目</dt><dd style={{overflowWrap:'anywhere'}}><code>{c.projectId}</code></dd>
          <dt>文档标识</dt><dd style={{overflowWrap:'anywhere'}}><code>{c.reference.id}</code></dd>
          <dt>文档版本与行号</dt><dd>{refLabel(c.reference)}</dd>
          <dt>SHA-256</dt><dd style={{overflowWrap:'anywhere'}}><code>{c.reference.sha256}</code></dd>
        </dl>
      </details>}
      <div className="wk-row">
        {c.status!=='missing'&&<Button size="sm" onClick={e=>view(c.reference,e.currentTarget)}>核对原引用</Button>}
        {remove&&<Button variant="ghost" size="sm" onClick={()=>remove(c.reference)}>从草稿移除</Button>}
      </div>
    </li>)}
  </ul>;
}
function RefPicker({base,id,add}:{base:string;id:string;add:(r:ProjectSearchRef,el:HTMLButtonElement)=>void}){
  const [q,type]=useState(''),[data,setData]=useState<ProjectSearchResult|null>(null),[busy,run]=useState(false),[err,warn]=useState('');
  const flight=useRef<AbortController|null>(null);
  useEffect(()=>()=>flight.current?.abort(),[]);
  async function find(){
    if(!q.trim()||flight.current)return;
    const ctl=new AbortController();flight.current=ctl;run(true);setData(null);warn('');
    try{
      const {data:r}=await apiPost<ProjectSearchResult>(base+'/knowledge/project-search',{query:q.trim(),includeHistory:true},{signal:ctl.signal});
      if(r.projectId!==id||r.usedForExecution!==false||!Array.isArray(r.items))throw Error('返回的引用列表不属于此项目。');
      if(!ctl.signal.aborted)setData(r);
    }catch(e){if(!ctl.signal.aborted)warn(toApiClientError(e).message);}
    finally{if(flight.current===ctl){flight.current=null;run(false);}}
  }
  return <details className="wk-detail">
    <summary>查找可引用的来源</summary>
    <div className="wk-stack wk-inner">
      <div className="wk-form-line">
        <label className="field"><span className="field-label">搜索引用</span><input aria-label="搜索备注引用" type="search"
          autoComplete="off" className="input" maxLength={120} value={q} onChange={e=>{
            type(e.target.value);flight.current?.abort();flight.current=null;setData(null);warn('');run(false);
          }} onKeyDown={e=>{if(e.key==='Enter'&&!e.nativeEvent.isComposing){e.preventDefault();void find();}}}/></label>
        <Button size="sm" disabled={busy||!q.trim()} onClick={()=>void find()}>{busy?'检索中…':'搜索引用'}</Button>
      </div>
      {err&&<Alert tone="warning" title="无法查找引用">{err}</Alert>}
      {data&&<><p className="wk-note">显示前 {Math.min(6,data.items.length)} 条{data.limited?' · 检索范围受限':''}。先预览核对，加入草稿后仍需保存。</p>
        {data.items.length?<ul className="wk-ref-list">{data.items.slice(0,6).map(x=><li key={refKey(x.ref)}>
          <div className="wk-between"><strong>{x.title}</strong><Badge tone={stateOf(x.state).tone}>{stateOf(x.state).text}</Badge></div>
          <p className="wk-note">{x.versionLabel}</p>
          <Button size="sm" className="wk-fit" onClick={e=>add(x.ref,e.currentTarget)}>预览此引用</Button>
        </li>)}</ul>:<p className="wk-note">没有匹配。可用业务名、字段名或文档原文缩小范围。</p>}</>}
    </div>
  </details>;
}

function HistoryPanel({base,id,section,epoch,view}:{base:string;id:string;section:UiWikiSection;epoch:number;
  view:(r:ProjectSearchRef,el:HTMLButtonElement)=>void}){
  const [open,show]=useState(false);
  const [cursors,move]=useState<number[]>([]);
  const cursor=cursors.at(-1);
  const read=useRead<History>(open?wikiUrl(base)+'/history?section='+section+(cursor?'&beforeRevision='+cursor:''):null,epoch);
  const d=read?.data;
  const history=d?.projectId===id&&d.usedForExecution===false?d:null;
  return <details className="card wk-card wk-detail" onToggle={e=>show(e.currentTarget.open)} data-testid="wiki-history">
    <summary>本页版本历史</summary>
    {open&&<div className="wk-stack wk-inner">
      <p className="wk-note">保留当时备注和引用，不把旧数字显示成当前事实。</p>
      {!read?<Skeleton lines={2}/>:!history?<Alert tone="warning" title="无法核对本页历史">{read.error}</Alert>:
        <>
          {history.limited&&<p className="wk-note">每页最多 18 条。需要更早的记录可翻页。</p>}
          {!history.items.length?<p className="wk-note">还没有保存过这个页面。</p>:
            history.items.filter(x=>x.section===section).map(x=><details key={x.revision} className="wk-detail wk-pin">
              <summary>历史 v{x.revision} · {formatDateTime(x.at)}</summary>
              <div className="wk-stack wk-inner">
                <p className="wk-pre">{x.note.text||'当时未填写备注。'}</p>
                <p className="wk-note">记录指纹 <code>{x.fingerprint??'未生成'}</code> · {x.reason==='note'?'人工备注':x.reason==='import'?'迁入':'事实记录'}</p>
                <WikiRefs items={x.note.references} view={view}/>
                {!!x.references.length&&<details className="wk-detail"><summary>当时的生成引用</summary><WikiRefs items={x.references} view={view}/></details>}
              </div>
            </details>)}
          {(cursors.length>0||history.nextBeforeRevision)&&<div className="wk-row">
            <Button size="sm" disabled={!cursors.length} onClick={()=>move(v=>v.slice(0,-1))}>返回较新修订</Button>
            <Button size="sm" disabled={!history.nextBeforeRevision} onClick={()=>{if(history.nextBeforeRevision)move(v=>[...v,history.nextBeforeRevision!]);}}>查看更早修订</Button>
          </div>}
        </>}
    </div>}
  </details>;
}

function Facts({page,base,view}:{page:WikiPage;base:string;view:(r:ProjectSearchRef,el:HTMLButtonElement)=>void}){
  return <section className="card wk-card wk-stack" aria-label="当前项目事实" data-testid="wiki-facts">
    <div className="wk-between"><div><p className="wk-kicker">即时事实</p><h2>{wikiLabels[page.section]}</h2></div>
      <Badge tone={page.needsRefresh?'warning':'neutral'}>{page.needsRefresh&&page.savedFingerprint?'来源已更新':'由本地来源生成'}</Badge></div>
    <p className="wk-note">下面只汇总项目实际来源。保存备注或记录版本不改输入、口径或指标；发现依据变化时先回查原引用，再由你决定是否复算。</p>
    {page.limited&&<Alert tone="warning" title="仅检查部分来源">这个页面只显示有界的来源摘要；未列出的记录不能当成不存在。</Alert>}
    {!page.facts.length?<EmptyState icon="book" title="这个页面还没有可生成的事实"
      description="导入资产、签认口径并明确复算后，即时事实会出现在这里。"/>:
      <ul className="wk-facts">
        {page.facts.map(f=>{
          const c=stateOf(f.state);
          return <li key={f.id} className="wk-fact">
            <div className="wk-between"><strong>{f.label}</strong><Badge tone={c.tone}>{c.text}</Badge></div>
            <p className="wk-value" data-current={f.state==='current'}>{f.value??'暂无已核对值'}</p>
            <p className="wk-note">{f.detail}</p>
            {f.location&&!f.reference&&f.location.type==='asset'&&<Link className="ev-link"
              to={base+'/assets/'+encodeURIComponent(f.location.assetId)}>打开资产</Link>}
            {f.reference&&<div className="wk-row">
              <Button size="sm" aria-label={'核对依据 '+f.label} onClick={e=>view(f.reference!,e.currentTarget)}>核对依据</Button>
              {(f.reference.type==='metric'||f.reference.type==='history')&&<Link className="ev-link" to={impactPath(base,f.reference)}>上游来源</Link>}
            </div>}
          </li>;
        })}
      </ul>}
    <details className="wk-detail"><summary>核对本页生成指纹</summary>
      <div className="wk-stack wk-inner">
        <p className="wk-note">即时事实 <code>{page.fingerprint}</code></p>
        <p className="wk-note">上次记录 <code>{page.savedFingerprint??'尚未记录'}</code></p>
      </div>
    </details>
  </section>;
}

export function ProjectWiki({base,id,archived}:{base:string;id:string;archived:boolean}):ReactNode{
  const [route,setRoute]=useSearchParams();
  const section=wikiSection(route.get('section'));
  const [epoch,reload]=useState(0),[drafts,draft]=useState<Partial<Record<UiWikiSection,Draft>>>({});
  const [notice,tell]=useState(''),[error,warn]=useState(''),[busy,run]=useState<'notes'|'refresh'|null>(null);
  const [quote,consult]=useState<{ref:ProjectSearchRef;add:boolean}|null>(null);
  const last=useRef<HTMLButtonElement|null>(null);
  const work=useRef<AbortController|null>(null),intent=useRef<{key:string;id:string}|null>(null);
  useEffect(()=>()=>work.current?.abort(),[]);
  const result=useRead<Wiki>(wikiUrl(base),epoch);
  const raw=result?.data;
  const wiki=raw?.projectId===id&&raw.usedForExecution===false&&raw.pages.length===wikiSections.length&&
    new Set(raw.pages.map(p=>p.section)).size===wikiSections.length&&raw.pages.every(v=>h64.test(v.fingerprint))?raw:null;
  const page=wiki?.pages.find(v=>v.section===section);
  const local=drafts[section],next=local??(page?draftOf(page):null);
  const conflict=!!local&&page?.revision!==local.revision;
  const readonly=archived||!!wiki?.readOnly;
  const refsChanged=!!(local&&page&&local.refs.map(refKey).join('|')!==page.note.references.map(x=>refKey(x.reference)).join('|'));
  const dirty=!!(local&&page&&(local.text!==page.note.text||refsChanged));
  function change(next:Draft){draft(old=>({...old,[section]:next}));tell('');warn('');}
  function clear(){draft(old=>{const copy={...old};delete copy[section];return copy;});}
  function switchTo(s:UiWikiSection){if(s!==section&&!busy){setRoute({view:'wiki',section:s});tell('');warn('');}}
  function view(r:ProjectSearchRef,el:HTMLButtonElement,add=false){last.current=el;consult({ref:r,add});}
  function close(){
    consult(null);
    requestAnimationFrame(()=>{if(last.current?.isConnected)last.current.focus({preventScroll:true});});
  }
  async function commit(mode:'notes'|'refresh'){
    if(work.current||!page||!next||readonly||conflict||mode==='notes'&&!dirty)return;
    const c=new AbortController();work.current=c;run(mode);tell('');warn('');
    const payload={section,expectedRevision:page.revision,...(mode==='notes'?{text:next.text,...(refsChanged?{references:next.refs}:{})}:{})};
    const key=mode+':'+JSON.stringify(payload);
    if(intent.current?.key!==key)intent.current={key,id:crypto.randomUUID()};
    try{
      const {data}=await apiPost<Mutated>(wikiUrl(base)+'/'+mode,{...payload,requestId:intent.current.id},{signal:c.signal,timeoutMs:30000});
      if(data.usedForExecution!==false||data.page.section!==section||data.page.revision<page.revision||
        !h64.test(data.page.fingerprint))throw Error('保存结果不是当前页的版本。');
      if(c.signal.aborted)return;
      if(mode==='notes')clear();
      else if(local)draft(old=>old[section]?{...old,[section]:{...old[section],revision:data.page.revision}}:old);
      intent.current=null;
      tell(mode==='notes'?'备注已保存。':'已记录当前事实版本，备注没有改变。');
      reload(n=>n+1);
    }catch(e){
      if(!c.signal.aborted){
        const err=toApiClientError(e);
        if(err.httpStatus===409){warn(err.message+' 草稿已保留，请核对服务器版本。');reload(n=>n+1);}
        else warn(err.message);
      }
    }finally{if(work.current===c){work.current=null;run(null);}}
  }
  const displayRefs=next?.refs.map(r=>page?.note.references.find(x=>refKey(x.reference)===refKey(r))??{
    reference:r,projectId:id,status:'available' as const,reason:'草稿引用，尚未保存。'
  })??[];
  return <div className="page wk-page" data-testid="project-wiki">
    <header className="page-header">
      <div><p className="page-eyebrow"><Icon name="book" size={15}/> 项目知识</p>
        <h1>项目 Wiki</h1>
        <p className="page-description">把本项目的资产、关系和指标连到原证据。即时事实随来源更新，人工备注单独保留。</p>
      </div>
      <div className="page-actions">
        <Link className="btn btn-secondary btn-md" to={base+'/knowledge'}>知识与关联</Link>
        <Link className="btn btn-secondary btn-md" to={base+'/knowledge?view=project-search'}>返回项目检索</Link>
        <Link className="btn btn-secondary btn-md" to={impactPath(base)}>影响分析</Link>
        <Button disabled={!!busy} onClick={()=>{reload(n=>n+1);tell('');warn('');}} icon={<Icon name="refresh" size={14}/>}>重新读取</Button>
        {!readonly&&<WikiPortableButton base={base} id={id} pages={wiki?.pages}/>}
      </div>
    </header>
    <div role="tablist" aria-label="Wiki 页面" className="tabs wk-tabs" onKeyDown={navigateTabs}>
      {wikiSections.map(s=><button type="button" key={s} id={'wk-'+s} role="tab" aria-selected={section===s}
        aria-controls={'wk-pane-'+s} tabIndex={section===s?0:-1} className={'tab'+(s===section?' is-active':'')}
        disabled={!!busy&&s!==section} onClick={()=>switchTo(s)}>{wikiLabels[s]}</button>)}
    </div>
    {readonly&&<Alert tone="warning" title="当前项目归档为只读，仍可查原事实和备注。"/>}
    {!!notice&&<Alert tone="success" title={notice}/>}
    {!!error&&<Alert tone="warning" title="本次未能保存 Wiki">{error}</Alert>}
    {!result?<Skeleton lines={4}/>:!page||!wiki||!next?<Alert tone="warning" title="本项目 Wiki 无法读取"
      action={<Button size="sm" onClick={()=>reload(n=>n+1)}>重试</Button>}>{result.error}</Alert>:
      <div id={'wk-pane-'+section} role="tabpanel" aria-labelledby={'wk-'+section} className="wk-layout">
        <Facts page={page} base={base} view={view}/>
        <aside className="wk-stack wk-side" aria-label="本页人工记录">
          <section className="card wk-card wk-stack" data-testid="wiki-note">
            <div className="wk-between"><div><p className="wk-kicker">人工记录</p><h2>本页备注</h2></div>
              <Badge tone={dirty?'accent':'neutral'}>{dirty?'有未保存改动':version(page.revision)}</Badge></div>
            {page.updatedAt&&<p className="wk-note">记录于 {formatDateTime(page.updatedAt)}</p>}
            {page.note.importedFrom&&<p className="wk-note">迁入备注 · 原 v{page.note.importedFrom.revision} · 原项目
              {' '}<code>{page.note.importedFrom.projectId.slice(0,8)}</code></p>}
            {conflict&&<Alert tone="warning" title="服务器已有较新的页面版本">
              <p>草稿未覆盖。先查看上一版，再选择如何继续。</p>
              <details className="wk-detail"><summary>核对服务器已保存备注</summary><pre className="wk-pre">{page.note.text||'无备注'}</pre></details>
              <div className="wk-row">
                <Button size="sm" onClick={clear}>采用服务器版本</Button>
                <Button size="sm" onClick={()=>change({...next,revision:page.revision})}>保留草稿并采用新修订号</Button>
              </div>
            </Alert>}
            {readonly?<p className="wk-pre">{page.note.text||'未填写备注。'}</p>:
              <label className="field"><span className="field-label">备注内容</span>
                <textarea className="input" aria-label="备注内容" rows={6} maxLength={maxNote} value={next.text} disabled={!!busy}
                  placeholder="记录业务约定、待办或验收意见。这里的文字不会改计算公式。"
                  onChange={e=>change({...next,text:e.target.value})}/>
              </label>}
            <WikiRefs items={displayRefs} view={view} remove={readonly||busy?undefined:r=>
              change({...next,refs:next.refs.filter(x=>refKey(x)!==refKey(r))})}/>
            {!readonly&&<>
              {next.refs.length>=maxRefs?<p className="wk-note">本页备注已选 {maxRefs} 个引用。</p>:
                <RefPicker key={section} base={base} id={id} add={(r,el)=>view(r,el,true)}/>}
              <Button variant="primary" disabled={!!busy||conflict||!dirty} onClick={()=>void commit('notes')}>
                {busy==='notes'?'保存中…':'保存备注'}
              </Button>
            </>}
          </section>
          <section className="card wk-card wk-stack" aria-label="记录事实版本">
            <h2>事实版本</h2>
            <p className="wk-note">{page.needsRefresh?'来源指纹与上次记录不同。':'当前来源暂未发现变化。'} 记录只保存生成指纹与引用，不会重写备注或运行指标。</p>
            {!readonly&&<Button disabled={!!busy||conflict} onClick={()=>void commit('refresh')}>
              {busy==='refresh'?'正在记录…':'记录当前事实版本'}
            </Button>}
          </section>
          <HistoryPanel key={section} base={base} id={id} section={section} epoch={epoch} view={view}/>
        </aside>
        {section==='history'&&<WikiPortableHistory base={base} id={id}/>}
      </div>}
    {quote&&<ProjectCitation key={refKey(quote.ref)} base={base} id={id} reference={quote.ref} archived={archived}
      close={close} closeLabel="返回 Wiki" choose={quote.add&&!readonly&&!busy&&next?(item:ProjectSearchItem)=>{
        if(!next.refs.some(r=>refKey(r)===refKey(item.ref))&&next.refs.length<maxRefs)
          change({...next,refs:[...next.refs,item.ref]});
        close();
      }:undefined}/>}
  </div>;
}
