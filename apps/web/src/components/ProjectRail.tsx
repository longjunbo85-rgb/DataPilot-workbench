import {useEffect,useState} from 'react'
import {Link,useLocation} from 'react-router-dom'
import {apiGet} from '../lib/api'
import type {State} from '../studio/Workspace'
import {Icon,type IconName} from './Icon'
const areas:[IconName,string,string[][]][]=[
 ['database','数据准备',[['assets','资产'],['assets/import','导入'],['assets/merge','合并'],['assets/compare','比对'],['quality','质检']]],
 ['code','加工与查询',[['sql','查询'],['etl','加工'],['workflows','工作流']]],
 ['chart','分析与核验',[['assets/statistics','统计'],['metrics','指标'],['knowledge','知识'],['training','实训']]],
 ['settings','项目管理',[['settings','设置'],['activity','活动记录'],['backups','备份']]]
]
export function ProjectRail({pid}:{pid:string}){
 const root='/projects/'+pid
 const path=useLocation().pathname.slice(root.length+1)
 const [state,S]=useState<State>(),[error,E]=useState(false),[opened,O]=useState(false)
 const area=areas.find(a=>a[2].some(t=>t[0]===path))??(path.startsWith('assets/')?areas[0]:undefined)
 const studio='/studio?project='+pid
 useEffect(()=>{
 if(!area)return
 const controller=new AbortController()
 function read(){apiGet<State>(root+'/studio',{signal:controller.signal}).then(r=>{S(r.data);E(false)}).catch(()=>{if(!controller.signal.aborted)E(true)})}
 read();window.addEventListener('focus',read)
 return ()=>{controller.abort();window.removeEventListener('focus',read)}
 },[root,area,path,opened])
 if(!area)return null
 const notes=state?.doc?.notes??[],boxes=state?.doc?.boxes??[]
 const asset=path.match(/^assets\/([0-9a-f-]{36})$/)?.[1]
 return <div className={'pr-rail pr-'+area[0]}>
 <nav aria-label="相关工具"><Link to={root}><Icon name={area[0]}/>{area[1]}</Link>
 {area[2].map(([url,label])=><Link key={url} aria-current={path===url?'page':undefined} to={root+'/'+url}>{label}</Link>)}
 <button onClick={()=>O(!opened)} aria-expanded={opened}><Icon name="layers"/>项目资料{state?' · '+state.total+' 张表':''}<Icon name="chevronDown"/></button>
 {asset&&<a href={studio+'&asset='+asset} target="_blank" rel="noopener">图表分析 ↗</a>}
 {path==='knowledge'&&<a href={studio+'&notes=1'} target="_blank" rel="noopener">学习笔记 ↗</a>}
 {path==='workflows'&&<a href={studio+'&board=1'} target="_blank" rel="noopener">流程画布 ↗</a>}</nav>
 {opened&&(error?<p>资料暂不可用，请检查项目是否已归档。</p>:state?<div className="pr-files">
 <section><b>项目表格</b>{state.items.map(a=><Link key={a.id} to={root+'/assets/'+a.id}>{a.name}</Link>)}{!state.total&&'暂无表格'}{state.total>state.items.length&&<Link to={root+'/assets'}>查看所有表格</Link>}</section>
 <section><b>笔记与分析</b>{notes.map(n=><a key={n.id} href={studio+'&notes='+n.id} target="_blank" rel="noopener">{n.title} ↗</a>)}{!notes.length&&'暂无保存的笔记'}</section>
 <section><b>设计步骤 · 不执行任务</b>{boxes.map(b=><a key={b.id} href={studio+'&board='+b.id} target="_blank" rel="noopener">{b.title} ↗</a>)}{!boxes.length&&'暂无保存的流程'}</section>
 </div>:<p>正在加载…</p>)}
 {path==='backups'&&<small>项目 ZIP 不包含学习笔记与流程图。请在学习空间另行下载。</small>}
 </div>
}
export function ToolRail(){
 const path=useLocation().pathname
 const lab=[['/training/a07','科研实训'],['/engineering/a08','工程验收'],['/engineering/a08/workflow','工程工作流']]
 const admin=[['/system','诊断'],['/connector-lab','连接预演'],['/design','设计基线']]
 const links=lab.some(([p])=>p===path)?lab:admin
 if(!links.some(([p])=>p===path))return null
 return <div className="pr-rail"><nav aria-label="工作区工具"><Link to="/professional"><Icon name="home"/>工作台</Link>{links.map(([p,label])=><Link key={p} to={p!} aria-current={path===p?'page':undefined}>{label}</Link>)}</nav></div>
}
