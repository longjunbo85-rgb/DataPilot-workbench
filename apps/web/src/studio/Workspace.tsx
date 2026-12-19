import {useState,useEffect,useRef} from 'react'
import {apiGet,apiPost} from '../lib/api'
import {Desk,type Note} from './Studio'
import type {Box} from './Board'
type Item={id:string,name:string}
type Doc={notes:Note[],boxes:Box[]}
export type State={doc:Doc|null,revision:number,items:Item[],total:number}
const params=new URLSearchParams(location.search)
export function Studio(){
 const [projects,set]=useState<Item[]>([]),[state,S]=useState<State>(),[error,E]=useState(''),[ready,R]=useState(false)
 const pid=params.get('project')||localStorage.getItem('studio.project')||''
 useEffect(()=>{let live=true
 async function load(){
 const list=(await apiGet<{items:Item[]}>('/projects?status=active&sort=recent&limit=100')).data.items
 if(!live)return
 set(list)
 if(!list.some(i=>i.id===pid)){R(true);if(pid)E('此项目不在最近 100 个进行中项目内，请重新选择。');return}
 const data=(await apiGet<State>('/projects/'+pid+'/studio')).data
 if(live){S(data);localStorage.setItem('studio.project',pid)}
 }
 load().catch(e=>{if(live)E(e.message)})
 return ()=>{live=false}
 },[pid])
 async function create(){
 const name=prompt('为学习空间起个项目名','我的学习项目')
 if(!name?.trim())return
 try{const r=await apiPost<Item>('/projects',{name:name.trim(),templateId:'blank'},{headers:{'idempotency-key':crypto.randomUUID()}})
 location.assign('/studio?project='+r.data.id)}catch(e){E(String(e))}
 }
 if(!state)return <div className="study start"><section><b>DataPilot　/　学习空间</b><h1>{ready?'选择本机项目':'正在打开项目'}</h1>
 {ready&&<><p>表格、笔记和画布将保存在这个项目里。专业工作台也能打开同一份表。请仅使用合成数据。</p>
 {projects.map(p=><a key={p.id} href={'/studio?project='+p.id}>{p.name}　→</a>)}
 <button className="solid" onClick={create}>新建学习项目</button></>}
 {error&&<p role="alert">{error}</p>}<a href="/" onClick={()=>localStorage.setItem('datapilot.workspaceMode','professional')}>进入专业工作台</a></section></div>
 return <Desk pid={pid} state={state} projects={projects} create={create} error={error}/>
}
export function useSave(pid:string,state:State,notes:Note[],boxes:Box[]){
 const [label,L]=useState('已连接本机项目')
 const ref=useRef({rev:state.revision,busy:false,blocked:false,latest:'',saved:JSON.stringify({notes,boxes})})
 useEffect(()=>{
 const s=ref.current
 const warn=(e:BeforeUnloadEvent)=>{if(s.busy||s.latest!==s.saved){e.preventDefault();e.returnValue=true}}
 window.addEventListener('beforeunload',warn)
 return ()=>window.removeEventListener('beforeunload',warn)
 },[])
 useEffect(()=>{
 const s=ref.current
 s.latest=JSON.stringify({notes,boxes})
 if(s.blocked||s.busy||s.saved===s.latest)return
 L('正在保存…')
 async function flush(){
 s.busy=true
 try{while(s.saved!==s.latest){
 const next=s.latest
 const result=await apiPost<{revision:number}>('/projects/'+pid+'/studio',{revision:s.rev,doc:JSON.parse(next)})
 s.rev=result.data.revision;s.saved=next
 }
 L('已保存到本机')
 }catch(e){s.blocked=true;L('未保存 · '+String(e)+'，请下载备份并刷新')}finally{s.busy=false}
 }
 const timer=setTimeout(flush,180)
 return ()=>clearTimeout(timer)
 },[pid,notes,boxes])
 return label
}

