import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Link, useParams } from 'react-router-dom';
import { ACTIVITY_GROUPS, type ActivityGroup, type ProjectActivityPage } from '@datapilot/contracts';
import { useWorkspace } from '../context/workspace';
import { apiGet, toApiClientError } from '../lib/api';
import { formatDateTime } from '../lib/format';
import { Alert } from '../components/ui/Alert';
import { Badge } from '../components/ui/Badge';
import { Button } from '../components/ui/Button';
import { EmptyState } from '../components/ui/EmptyState';
import { Skeleton } from '../components/ui/Skeleton';
import './ProjectActivityPage.css';

type Filter={category:ActivityGroup|'';from:string;until:string};
const empty:Filter={category:'',from:'',until:''};
const initial:ProjectActivityPage={items:[],nextCursor:null};
function boundary(day:string,end:boolean){
  if(!day)return '';
  if(!/^\d{4}-\d{2}-\d{2}$/.test(day))throw Error('请输入有效日期');
  const [year,month,date]=day.split('-').map(Number);
  const result=new Date(0);
  result.setHours(0,0,0,0);
  result.setFullYear(year!,month!-1,date);
  if(year!<1000||year!>9998||result.getFullYear()!==year||result.getMonth()!==month!-1||result.getDate()!==date)
    throw Error('请输入有效日期');
  if(end)result.setDate(result.getDate()+1);
  return result.toISOString();
}
function ActivityList({projectId}:{projectId:string}):ReactNode {
  const [draft,edit]=useState<Filter>(empty);
  const [applied,setApplied]=useState<Filter>(empty);
  const [data,setData]=useState<ProjectActivityPage>(initial);
  const [waiting,setWaiting]=useState<null|'first'|'more'>('first');
  const [formError,setFormError]=useState('');
  const [error,setError]=useState('');
  const ref=useRef<AbortController|null>(null);
  function fetchPage(filter:Filter,cursor?:string) {
    ref.current?.abort();
    const controller=new AbortController();ref.current=controller;
    setError('');setWaiting(cursor?'more':'first');
    if(!cursor)setData(initial);
    const qs=new URLSearchParams({limit:'20'});
    if(filter.category)qs.set('category',filter.category);
    if(filter.from)qs.set('from',filter.from);
    if(filter.until)qs.set('until',filter.until);
    if(cursor)qs.set('cursor',cursor);
    void apiGet<ProjectActivityPage>('/projects/'+encodeURIComponent(projectId)+'/activity?'+qs,
      {signal:controller.signal}).then(({data:next})=>{
        if(!controller.signal.aborted)setData(prev=>cursor?{items:[...prev.items,...next.items],nextCursor:next.nextCursor}:next);
      }).catch((e:unknown)=>{
        if(!controller.signal.aborted)setError(toApiClientError(e).message);
      }).finally(()=>{
        if(ref.current===controller){ref.current=null;setWaiting(null);}
      });
  }
  useEffect(()=>{
    fetchPage(empty);
    return ()=>{const c=ref.current;ref.current=null;c?.abort();};
  // Mounted with projectId as the key; navigation aborts the old request.
  },[projectId]);
  function apply(event:FormEvent<HTMLFormElement>){
    event.preventDefault();
    try{const next={category:draft.category,from:boundary(draft.from,false),until:boundary(draft.until,true)};
      if(next.from&&next.until&&next.from>=next.until)throw Error('开始日期不能晚于结束日期');
      setFormError('');setApplied(next);fetchPage(next);
    }catch(e){setFormError(e instanceof Error?e.message:'请检查日期范围');}
  }
  return <section className="card activity-history" aria-labelledby="activity-history-title">
    <div className="card-header">
      <div className="card-title-group"><h2 id="activity-history-title">活动时间线</h2><Badge tone="neutral">只读</Badge></div>
      <Button variant="secondary" icon={<span aria-hidden="true">↻</span>} onClick={()=>fetchPage(applied)}>刷新活动</Button>
    </div>
    <div className="card-body">
      <form className="activity-filter" onSubmit={apply} aria-label="活动筛选">
        <label><span>活动类别</span><select value={draft.category}
          onChange={e=>edit({...draft,category:e.target.value as Filter['category']})}>
          <option value="">全部类别</option>
          {Object.entries(ACTIVITY_GROUPS).map(([id,label])=><option key={id} value={id}>{label}</option>)}
        </select></label>
        <label><span>开始日期</span><input type="date" value={draft.from} onChange={e=>edit({...draft,from:e.target.value})}/></label>
        <label><span>结束日期</span><input type="date" value={draft.until} onChange={e=>edit({...draft,until:e.target.value})}/></label>
        <div className="activity-actions">
          <Button type="submit" variant="primary">应用筛选</Button>
          <Button variant="ghost" onClick={()=>{edit(empty);setApplied(empty);setFormError('');fetchPage(empty);}}>清除筛选</Button>
        </div>
      </form>
      <p className="body-text">按时间从新到旧显示，日期按本机时区计算，包含所选结束日。翻页时，新事件会等到刷新后再显示。</p>
      {formError&&<p role="alert">{formError}</p>}
      <div role="status" aria-live="polite" className="activity-status">
        {waiting==='first'?'正在读取活动…':waiting==='more'?'正在加载更早活动…':'已显示 '+data.items.length+' 条活动'}
      </div>
      {error&&<Alert tone="warning" title="活动读取失败"><p>{error}</p>
        <Button variant="secondary" onClick={()=>fetchPage(applied,data.nextCursor??undefined)}>重试</Button>
      </Alert>}
      {waiting==='first'?<Skeleton lines={5}/>:data.items.length===0&&!error?
        <EmptyState icon="activity" title="没有符合条件的活动" description="试试清除筛选，或刷新查看最近的活动。"/>:
        <ol className="event-list activity-list" aria-label="活动记录">
          {data.items.map(item=><li className="event-row" key={item.cursor} data-cursor={item.cursor}>
            <span className="event-dot" aria-hidden="true"/>
            <span className="event-main">
              <span className="event-label">{item.label}</span>
              <time className="event-time" dateTime={item.occurredAt}>{formatDateTime(item.occurredAt)}</time>
            </span>
            <span className="activity-category">{ACTIVITY_GROUPS[item.category]}</span>
          </li>)}
        </ol>}
      {data.items.length>0&&<div className="activity-footer">
        <Button variant="secondary" aria-disabled={!data.nextCursor||waiting!==null}
          onClick={()=>{if(data.nextCursor&&!waiting&&!ref.current)fetchPage(applied,data.nextCursor);}}>
          {waiting==='more'?'加载中…':data.nextCursor?'加载更早活动':'已显示全部匹配活动'}
        </Button>
      </div>}
    </div>
  </section>;
}
export function ProjectActivityPage():ReactNode {
  const {projectId}=useParams();
  const {currentProject,currentError}=useWorkspace();
  if(currentError)return <main className="page"><Alert title="项目无法打开" tone="warning"><p>{currentError.message}</p></Alert></main>;
  if(!projectId||currentProject?.id!==projectId)return <div className="page" role="status" aria-label="正在加载项目"><Skeleton lines={3}/></div>;
  return <div className="page">
    <header className="page-header">
      <div><p className="eyebrow">项目 / {currentProject.name}</p><h1>项目活动</h1></div>
      <Link className="btn btn-secondary" to={'/projects/'+projectId}>返回概览</Link>
    </header>
    <ActivityList key={projectId} projectId={projectId}/>
  </div>;
}
