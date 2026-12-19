import {Continue} from './Continue';
import {useEffect,useState,useRef} from 'react';
import {apiGet,apiPost} from '../../lib/api';
import {Icon} from '../../components/Icon';
import {storage,studyUrl} from './routes';
export type Item={id:string,name:string,status?:string,updatedAt?:string,openedAt?:string,description?:string,activeVersionId?:string};
export const project=(id:string)=>'/projects/'+encodeURIComponent(id);
export function ActionLink({href,title,primary=false}:{href:string,title:string,primary?:boolean}){return <a className={'r3-button'+(primary?' primary':'')} href={href}>{title}</a>}
export function ErrorCard({message,retry}:{message:string,retry?:()=>void}){return <section className="r3-card" role="alert"><p>{message}</p>{retry&&<button onClick={retry}>重新读取</button>} <ActionLink href="/" title="返回项目首页"/></section>}
const FAVORITES='r3.favoriteProjects';
type ProjectView='active'|'favorites'|'archived';
function readFavorites():string[]{try{const value:unknown=JSON.parse(localStorage.getItem(FAVORITES)||'[]');return Array.isArray(value)?value.filter((x):x is string=>typeof x==='string'&&/^[a-f0-9-]{36}$/i.test(x)):[]}catch{return []}}
export function Projects({tab='overview'}:{tab?:'overview'|'data'}){
 const [q,Q]=useState(''),[items,S]=useState<Item[]>([]),[cursor,C]=useState(''),[phase,P]=useState('读取中'),[retry,R]=useState(0),[view,V]=useState<ProjectView>('active'),[favorites,F]=useState(readFavorites),[notice,N]=useState('');const latest=useRef(0);
 async function fetchPage(after='',ticket=++latest.current){
  P('读取中');const keyword=q.trim();try{
   if(view==='favorites'){
    const batch=12,start=Number(after)||0;const current=after?[...items]:[];let offset=start;let failed=false;
    while(offset<favorites.length&&current.length<(after?items.length:0)+batch){
     const window=favorites.slice(offset,offset+batch);
     const results=await Promise.allSettled(window.map(id=>apiGet<Item>(project(id))));
     if(ticket!==latest.current)return;
     for(const r of results){if(r.status==='rejected'){if(r.reason?.httpStatus!==404)failed=true;continue}const it=r.value.data;if(it.status==='active'&&(!keyword||(it.name+' '+(it.description||'')).toLocaleLowerCase().includes(keyword.toLocaleLowerCase())))current.push(it)}
     offset+=window.length;
    }
    if(ticket!==latest.current)return;S(current);C(offset<favorites.length?String(offset):'');P(failed?'部分收藏暂时无法读取，请重试。':'');return;
   }
   const qs=new URLSearchParams({status:view,sort:'recent',limit:'12'});if(keyword)qs.set('q',keyword);if(after)qs.set('cursor',after);
   const {data}=await apiGet<{items:Item[],nextCursor?:string}>('/projects?'+qs);if(ticket!==latest.current)return;S(old=>after?[...old,...data.items]:data.items);C(data.nextCursor||'');P('');
  }catch(e){if(ticket===latest.current){P(String(e));C('')}}
 }
 useEffect(()=>{const ticket=++latest.current;S([]);C('');P('读取中');const timer=setTimeout(()=>{void fetchPage('',ticket)},100);return()=>{clearTimeout(timer);latest.current++}},[q,retry,view,view==='favorites'?favorites:null]);
 function toggle(id:string){const next=favorites.includes(id)?favorites.filter(item=>item!==id):[id,...favorites];try{localStorage.setItem(FAVORITES,JSON.stringify(next));F(next);N(next.includes(id)?'已收藏到此浏览器':'已取消收藏')}catch{N('此浏览器无法保存收藏。未修改项目。')}}
 return <section className="r3-card"><div className="r3-section-title"><div><small>PROJECTS</small><h2>本机项目</h2></div><label className="r3-search"><Icon name="search"/> <input type="search" aria-label="搜索全部项目" placeholder={view==='favorites'?'搜索收藏':view==='archived'?'搜索已归档项目':'搜索全部项目'} value={q} onChange={e=>Q(e.target.value)}/></label></div><div className="r3-project-filters" role="group" aria-label="项目列表筛选">{([['active','最近项目'],['favorites','收藏'],['archived','已归档']] as const).map(([key,label])=><button key={key} type="button" aria-pressed={view===key} onClick={()=>{if(view!==key){S([]);C('');P('读取中');V(key)}}}>{label}</button>)}</div><span className="r3-sr" role="status">{notice}</span>{phase&&<p role="status">{phase}{phase!=='读取中'&&<button onClick={()=>R(v=>v+1)}>重试</button>}</p>}{!phase&&!items.length&&<p>{q?'没有找到匹配的项目。':view==='archived'?'没有已归档项目。':view==='favorites'?'没有可用的收藏。在最近项目旁点击星标。':'这里还没有项目。创建后就能在这里继续上次的工作。'}</p>}<ul className="r3-list r3-project-list">{items.map(i=><li key={i.id}>{view==='archived'?<><span className="r3-archived-project"><Icon name="projects"/>{i.name}</span><a className="r3-manage-project" href={project(i.id)+'/settings'} aria-label={'恢复项目 '+i.name}>恢复项目</a></>:<><a className="r3-open-project" href={studyUrl({project:i.id,tab})}><Icon name="projects"/><span>{i.name}</span><span aria-hidden>→</span></a><button type="button" className="r3-favorite" aria-label={'收藏 '+i.name} aria-pressed={favorites.includes(i.id)} title={favorites.includes(i.id)?'取消收藏':'收藏项目'} onClick={()=>toggle(i.id)}>{favorites.includes(i.id)?'★':'☆'}</button><a className="r3-manage-project" href={project(i.id)+'/settings'} aria-label={'管理项目 '+i.name} title="改名、归档与恢复">管理项目</a></>}</li>)}</ul>{cursor&&<button disabled={phase==='读取中'} onClick={()=>void fetchPage(cursor)}>显示更多项目</button>}</section>
}
export function Start({reason=''}:{reason?:string}){const [form,F]=useState<''|'overview'|'data'>(''),[name,N]=useState(''),[busy,B]=useState(false),[err,E]=useState(''),[guide,G]=useState(storage.get('r3.guide')!=='off');const dlg=useRef<HTMLDialogElement>(null),key=useRef(''),lock=useRef(false);useEffect(()=>{if(form)dlg.current?.showModal();else dlg.current?.close()},[form]);
 function begin(action:'overview'|'data'){key.current=crypto.randomUUID();N(storage.get('r3.newProjectDraft'));E('');F(action)}
 async function create(e:React.FormEvent){e.preventDefault();if(lock.current||!form)return;const title=name.trim();if(!title){E('请输入项目名称');return}lock.current=true;B(true);E('');try{const {data}=await apiPost<Item>('/projects',{name:title,templateId:'blank'},{headers:{'idempotency-key':key.current}});storage.set('r3.newProjectDraft','');location.assign(studyUrl({project:data.id,tab:form}))}catch(e){E(String(e));lock.current=false;B(false)}}
 return <><Continue/><section className="r3-hero"><div className="r3-kicker"><span/> 数智清源　/　本地工作台</div><h1>从一张表，<br/>找到答案。</h1><p>把表格、分析和笔记放在同一个项目。读结论时可以回到原始记录，所有数据留在本机。</p><div className="r3-actions"><button className="primary" onClick={()=>begin('data')}><Icon name="upload"/>导入表格</button><ActionLink href="/demo" title="体验课堂示例"/><button onClick={()=>begin('overview')}>创建空白项目</button></div></section>{reason&&<ErrorCard message={reason}/>}<Projects/>{guide?<section className="r3-card r3-guide"><div><small>第一次使用</small><h2>为什么要建项目？</h2><p>项目把一份报告和它用到的表格放在一起。可先打开示例，看出勤人数如何从原始记录算出。</p></div><button onClick={()=>{G(false);storage.set('r3.guide','off')}}>跳过指引</button></section>:<button onClick={()=>{G(true);storage.set('r3.guide','on')}}>显示使用指引</button>}
 <dialog ref={dlg} aria-labelledby="new-title" onCancel={e=>{if(busy)e.preventDefault();else F('')}} onClose={()=>F('')}><form onSubmit={create}><small>本机项目</small><h2 id="new-title">{form==='data'?'先给这次导入起个项目名':'创建空白项目'}</h2><p>表格和成果只保存到这个项目。创建空白项目不会添加样例、笔记或任务。</p><label>项目名称<input autoFocus required maxLength={80} value={name} onChange={e=>{N(e.target.value);storage.set('r3.newProjectDraft',e.target.value)}} placeholder="例如：课堂练习分析"/></label>{err&&<p role="alert">{err}</p>}<div className="r3-actions"><button type="submit" className="primary" disabled={busy}>{busy?'创建中…':form==='data'?'创建并进入表格':'创建项目'}</button><button type="button" disabled={busy} onClick={()=>{storage.set('r3.newProjectDraft','');F('')}}>取消</button></div></form></dialog></>}
