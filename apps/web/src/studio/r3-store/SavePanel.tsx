import './panels.css';
import {useCallback,useEffect,useRef,useState} from 'react';
import {localJson,objectBase,readObject,saveObject,R3Error,type R3Object,type R3Summary} from './client';
type Draft={id:string;title:string;text:string;base:number;op:string;at:number};
const tab=()=>{try{const k='r3.editor.tab';let v=sessionStorage.getItem(k);if(!v){v=crypto.randomUUID();sessionStorage.setItem(k,v)}return v}catch{return crypto.randomUUID()}};
export function SavePanel({projectId,objectId}:{projectId:string;objectId?:string}){
 return <Notes key={projectId+'-'+(objectId||'')} pid={projectId} initial={objectId}/>;
}
function Notes({pid,initial}:{pid:string;initial?:string}){
 const [session]=useState(tab),scope='r3.draft:'+encodeURIComponent(pid)+':',prefix=scope+session+':';
 const [list,L]=useState<R3Summary[]>([]),[more,M]=useState(false),[id,I]=useState(initial??''),[epoch,refresh]=useState(0);
 const [listError,Q]=useState('');useEffect(()=>{let active=true;const work=async()=>{const r=await localJson<{items:R3Summary[];hasMore:boolean}>(objectBase(pid)+'?kind=note&limit=50');if(active){L(r.items);M(r.hasMore);Q('')}};work().catch(e=>{if(active)Q(String(e))});return ()=>{active=false}},[pid,epoch]);
 const recovered=()=>{try{return Object.keys(localStorage).filter(k=>k.startsWith(scope)).flatMap(k=>{try{const d=JSON.parse(localStorage.getItem(k)!) as Draft;return d&&typeof d.id==='string'&&typeof d.text==='string'?[{d,k}]:[]}catch{return []}}).sort((a,b)=>b.d.at-a.d.at)}catch{return []}};
 const waiting=recovered();function recover(d:Draft,k:string){if(k.startsWith(prefix)){I(d.id);return}const copied={...d,id:crypto.randomUUID(),op:crypto.randomUUID(),base:0,title:(d.title||'记录')+'（恢复草稿）'};try{localStorage.setItem(prefix+copied.id,JSON.stringify(copied));I(copied.id)}catch{Q('无法恢复到这个浏览器。可在原窗口下载草稿。')}}
 return <section className="r3-store-panel" aria-label="项目保存与恢复"><header><small>项目笔记 · 版本记录</small><h2>记录与草稿</h2><p>草稿先留在此浏览器，保存成功后才能在另一窗口或专业版中查看。</p></header>
 <button type="button" onClick={()=>I(crypto.randomUUID())}>新建工作记录</button>{listError&&<p role="alert">{listError}</p>}
 <nav aria-label="已保存的工作记录">{list.map(l=><button type="button" key={l.id} aria-pressed={id===l.id} onClick={()=>I(l.id)}>{l.title} · v{l.revision}</button>)}
 {more&&<button onClick={()=>{void localJson<{items:R3Summary[];hasMore:boolean}>(objectBase(pid)+'?kind=note&limit=50&offset='+list.length).then(r=>{L([...list,...r.items]);M(r.hasMore)}).catch(e=>Q(String(e)))}}>更多记录</button>}</nav>
 {waiting.filter(x=>x.d.id!==id||!x.k.startsWith(prefix)).map(({d,k})=><button key={k} onClick={()=>recover(d,k)}>{k.startsWith(prefix)?'恢复本窗口草稿：':'复制其他窗口的草稿：'}{d.title||'未命名'}</button>)}
 {id&&<Editor key={id} pid={pid} id={id} prefix={prefix} changeId={I} saved={()=>refresh(n=>n+1)}/>}</section>
}
function Editor({pid,id,prefix,changeId,saved}:{pid:string;id:string;prefix:string;changeId:(id:string)=>void;saved:()=>void}){
 const key=prefix+id,alive=useRef(true),busy=useRef(false),timer=useRef<ReturnType<typeof setTimeout>|undefined>(undefined);
 const cur=useRef<Draft>({id,title:'我的工作记录',text:'',base:0,op:crypto.randomUUID(),at:0});
 const latest=useRef<R3Object|undefined>(undefined),blocked=useRef(false);
 const [draft,D]=useState(cur.current),[status,S]=useState('正在读取…'),[ready,Y]=useState(false),[conflict,C]=useState<R3Object>(),[hist,H]=useState<R3Summary[]>([]),[preview,V]=useState<R3Object>();
 const persisted=useRef(false);
 const keep=(d:Draft)=>{cur.current=d;D({...d});try{localStorage.setItem(key,JSON.stringify(d));persisted.current=true;return true}catch{persisted.current=false;return false}};
 const signalDirty=useRef(false);
 const flushRef=useRef<()=>void>(()=>{});
 const flush=useCallback(async()=>{
  if(busy.current||blocked.current||!signalDirty.current||!alive.current)return;
  const sending={...cur.current};busy.current=true;S('正在保存到项目…');
  try{
   const prior=latest.current;
   const out=await saveObject(pid,id,{kind:'note',title:sending.title,expectedRevision:sending.base,operationId:sending.op,body:{...(prior?.body??{}),text:sending.text},refs:prior?.refs??[]});
   if(!alive.current)return;latest.current=out;saved();
   if(cur.current.op===sending.op){signalDirty.current=false;localStorage.removeItem(key);cur.current={...sending,base:out.revision};D({...cur.current});S('已保存至项目 · v'+out.revision)}
   else{keep({...cur.current,base:out.revision});S('还有更新待保存');timer.current=setTimeout(()=>flushRef.current(),0)}
  } catch(e){if(!alive.current)return;if(e instanceof R3Error&&e.code==='REVISION_CONFLICT'&&e.current){blocked.current=true;C(e.current);S('版本冲突：两个版本都已保留')}else S((persisted.current?'本地草稿已保留。':'本地存储不可用，请先下载草稿。')+' 保存失败，可继续编辑或重试。'+(e instanceof Error?e.message:''))}
  finally{busy.current=false}
 },[pid,id,key,saved]);flushRef.current=()=>{void flush()};
 useEffect(()=>{alive.current=true;let cache:Draft|undefined;try{const raw=localStorage.getItem(key);if(raw){cache=JSON.parse(raw) as Draft;if(cache?.id!==id)cache=undefined}}catch{/* not a valid draft */}
 if(cache){cur.current=cache;D(cache);persisted.current=true;signalDirty.current=true}
 async function load(){let found:R3Object|undefined;let offline=false;try{found=await readObject(pid,id)}catch(e){if(!(e instanceof R3Error&&e.status===404)){offline=true;if(!cache&&alive.current){S('暂时无法读取项目内容，请重新打开以免覆盖。');return}}}
 if(!alive.current)return;latest.current=found;Y(true);
 if(cache){if(found&&found.revision!==cache.base){C(found);blocked.current=true;S('发现本地草稿与项目新版本，请比较')}else S(offline?'服务离线：正在编辑本地草稿':'已恢复本地草稿；可继续编辑或重试')}
 else if(found){if(found.kind!=='note'){Y(false);S('此记录不是可编辑的笔记。');return}const d={...cur.current,title:found.title,text:String(found.body.text??found.body.body??''),base:found.revision};cur.current=d;D(d);S('已保存至项目 · v'+found.revision)}
 else S('新记录 · 尚未写入项目');
 }void load();
 const guard=(e:BeforeUnloadEvent)=>{if(signalDirty.current&&!persisted.current){e.preventDefault();e.returnValue=''}};
 window.addEventListener('beforeunload',guard);
 return ()=>{alive.current=false;clearTimeout(timer.current);window.removeEventListener('beforeunload',guard)}
 },[key,pid,id]);
 function edit(p:Partial<Draft>){const d={...cur.current,...p,op:crypto.randomUUID(),at:Date.now()};signalDirty.current=true;const ok=keep(d);S(ok?(blocked.current?'冲突中的本地草稿已保留':'本地草稿已保留，等待保存…'):'本地存储空间不足；请下载草稿');clearTimeout(timer.current);if(!blocked.current)timer.current=setTimeout(()=>flushRef.current(),650)}
 function download(){const u=URL.createObjectURL(new Blob([JSON.stringify(cur.current,null,2)],{type:'application/json'})),a=document.createElement('a');a.href=u;a.download='DataPilot-工作记录草稿.json';a.click();setTimeout(()=>URL.revokeObjectURL(u),1000)}
 async function fork(){const target=crypto.randomUUID();const d=cur.current;try{const out=await saveObject(pid,target,{title:(d.title||'记录')+'（本地副本）',kind:'note',body:{text:d.text},refs:[],expectedRevision:0,operationId:crypto.randomUUID()});if(!alive.current)return;localStorage.removeItem(key);signalDirty.current=false;saved();changeId(out.id)}catch(e){S('另存失败，原草稿保留：'+String(e))}}
 return <div className="r3-store-editor"><p role="status" aria-live="polite">{status}</p><label>记录标题<input disabled={!ready} value={draft.title} onChange={e=>edit({title:e.target.value})}/></label>
 <label>记录内容<textarea disabled={!ready} value={draft.text} onChange={e=>edit({text:e.target.value})}/></label>
 <div className="r3-controls"><button disabled={!ready||blocked.current} onClick={()=>{void flush()}}>重试保存</button><button onClick={download}>下载本地草稿</button></div>
 {conflict&&<section className="r3-comparison" aria-label="比较两个版本"><h3>比较修改</h3><p>本地基于 v{draft.base}；项目已到 v{conflict.revision}。不会自动覆盖。</p><b>项目中的内容</b><pre>{String(conflict.body.text??'')}</pre><b>当前草稿</b><pre>{draft.text}</pre><button onClick={()=>{void fork()}}>保留双方，另存本地副本</button><button onClick={()=>{latest.current=conflict;blocked.current=false;C(undefined);edit({base:conflict.revision})}}>以当前草稿生成新版本</button></section>}
 <button onClick={()=>void localJson<{items:R3Summary[]}>(objectBase(pid)+'/'+encodeURIComponent(id)+'/history').then(x=>H(x.items)).catch(e=>S(String(e)))}>查看版本记录</button>
 {hist.map(v=><button key={v.revision} onClick={()=>void readObject(pid,id,v.revision).then(V).catch(e=>S(String(e)))}>查看 v{v.revision}</button>)}
 {preview&&<div><h3>{preview.title} · v{preview.revision}</h3><pre>{String(preview.body.text??'')}</pre><button onClick={()=>edit({text:String(preview.body.text??''),title:preview.title})}>以此版本建立新草稿</button></div>}</div>
}
