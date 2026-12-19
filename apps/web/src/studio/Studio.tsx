import {useState,useEffect,useRef} from 'react'
import {Icon,type IconName} from '../components/Icon'
import './studio.css'
import {apiGet,apiPost} from '../lib/api'
import {useSave,type State} from './Workspace'
import {Board,layout,type Box} from './Board'

type Sheet={id?:string,version?:string,name:string,heads:string[],rows:string[][]}
export type Note={view?:{asset:string,version:string,group:number,field:number,op:string,filter:number,value:string,part:number,bar:boolean},id:string,title:string,body:string,links:string[],source:string}
const sample:Sheet={name:'高等数学 · 单元测评',heads:['周次','班级','学号','成绩','知识点','掌握程度'],rows:Array.from({length:720},(_,i)=>{
 const w=Math.floor(i/90), n=i%90, c=Math.floor(n/30)
 const score=Math.min(100,[71,76,74,81,79,85,83,89][w]!+((n*17+w*7)%31)-15+c*2-2)
 return ['第'+(w+1)+'周',['一班','二班','三班'][c]!,'S'+String(n+1).padStart(3,'0'),String(score),'集合 极限 连续 导数 微分 积分 级数 综合'.split(' ')[w]!,score>=90?'优秀':score>=80?'良好':score>=60?'达标':'待巩固']
})}
export function save(name:string,data:string){
 const a=document.createElement('a');a.href=URL.createObjectURL(new Blob([data],{type:'text/plain;charset=utf-8'}));a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(a.href),3000)
}
function csv(rows:string[][]){return '\ufeff'+rows.map(r=>r.map(s=>'"'+(/^[\s]*[=+@-]/.test(s)&&num(s)===null?"'":'')+s.replaceAll('"','""')+'"').join(',')).join('\r\n')}
function num(s:string){return /^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(s.trim())&&Number.isFinite(+s)?+s:null}
const fmt=(n:number|null)=>n===null||!Number.isFinite(n)?'—':n.toLocaleString('zh-CN',{maximumFractionDigits:2})
const pages=['学习概览','数据表格','可视分析','知识库','流程画布']
const icons:IconName[]=['home','database','chart','book','workflow']
const colors=['#6457e8','#25b8a1','#ffb455','#f37981','#689bdc','#a667d5']
const initial:Note[]=[{id:'limits',title:'极限与连续',links:[],body:'函数在一点连续，需要函数值与该点的极限相等。',source:'示例笔记'},{id:'derive',title:'导数的定义',body:'导数是差商的极限。复习时可以先回顾极限。',links:['limits'],source:'示例笔记'}]
export function Desk({pid,state,projects,create,error}:{pid:string,state:State,projects:State['items'],create:()=>void,error:string}){
 const root='/projects/'+pid
 const [catalog,C]=useState(state.items),[focusBox,K]=useState('')
 const [boxes,X]=useState<Box[]>(state.doc?.boxes??layout(['整理测评表','按班级分析','编写课程小结']))

 const assetKey='studio.last.'+pid
 const link=new URLSearchParams(location.search)

 const [page,P]=useState(0),[tables,T]=useState([sample]),[idx,I]=useState(0),[err,E]=useState(''),[busy,B]=useState(false)
 const {name,heads:h,rows}=tables[idx]!
 const [group,G]=useState(0),[field,F]=useState(3),[op,O]=useState('平均值'),[filter,L]=useState(1),[value,V]=useState(''),[part,D]=useState(5)
 const [bar,A]=useState(false),[query,Q]=useState(''),[offset,R]=useState(0),[sort,S]=useState(0),[focus,H]=useState<string|null>(null)
 const [notes,N]=useState<Note[]>(state.doc?.notes??initial)
 const status=useSave(pid,state,notes,boxes)
 const [search,J]=useState('')
 const [active,U]=useState(notes[0]?.id), note=notes.find(n=>n.id===active)
 const file=useRef<HTMLInputElement>(null)
 async function load(id:string,view?:Note['view']){
 B(true);E('')
 try{
 const t=id?(await apiGet<Sheet>(root+'/studio/'+id)).data:sample
 if(view&&Math.max(view.part,view.field,view.filter,view.group)>=t.heads.length){E("字段结构已变化，请重新选择列");return}
 if(view&&view.version!==(t.version??'')){E('来源版本已变化。保留原笔记，请打开当前表重新分析。');return}
 T(id?[sample,t]:[sample]);select(t,id?1:0);localStorage.setItem(assetKey,id);history.replaceState(null,'','/studio?project='+pid+(id?'&asset='+id:''))
 if(view){G(view.group);F(view.field);O(view.op);L(view.filter);V(view.value);D(view.part);A(view.bar);P(2)}
 }catch(e){E(String(e))}finally{B(false)}
 }
 useEffect(()=>{
 const id=link.get('asset')??localStorage.getItem(assetKey)??state.items[0]?.id
 if(id&&!link.get('notes')&&!link.get('board'))void load(id)
 if(link.get('notes')){U(notes.find(n=>n.id===link.get('notes'))?.id??notes[0]?.id);P(3)}
 if(link.get('board')){K(boxes.find(b=>b.id===link.get('board'))?.id??boxes[0]?.id??'');P(4)}
 },[])
 function restore(n:Note){if(n.view)void load(n.view.asset,n.view)}
 function attach(n:Note){
 const id=crypto.randomUUID()
 X([...boxes,{id,title:n.title,links:[],x:35+boxes.length%3*265,y:50+Math.floor(boxes.length/3)*110,noteId:n.id}]);K(id);P(4)
 }
 function reset(){R(0);H(null);Q('');S(0)}
 function select(t:Sheet,id:number){
 const j=t.heads.findIndex((_,k)=>t.rows.some(r=>num(r[k]!)!==null)&&!/(编号|学号|^id$)/i.test(t.heads[k]!))
 I(id);A(!!id);G(0);F(id?Math.max(j,0):3);O(id&&j<0?'记录数':'平均值');L(id?0:1);V('');D(id?0:t.heads.length-1);reset();P(0)
 }
 async function read(files:File[]){
 B(true);E('')
 try{
 let t:Sheet|undefined
 for(const f of files){
 if(f.size>3145728||! /\.(csv|xlsx)$/i.test(f.name))throw Error('请选择 3 MiB 以内的 CSV 或 XLSX。')
 const res=await fetch('/api/v1/studio/read/'+f.name.split('.').pop()!.toLowerCase(),{method:'POST',headers:{'Content-Type':'application/octet-stream'},body:f})
 const data=await res.json()
 if(!res.ok||!Array.isArray(data.rows))throw Error(data.message||data.error||'无法导入')
 if(!t)t={...data,name:f.name} as Sheet
 else{if(JSON.stringify(t.heads)!==JSON.stringify(data.heads))throw Error('合并时每张表的列名和顺序需一致。');t.rows.push(...data.rows);t.name=files[0]!.name+' 等 '+files.length+' 张表'}
 if(t.rows.length>5000)throw Error('合并后最多 5000 行。')
 }
 if(t){
 const {data}=await apiPost<{assetId:string,rowCount:number,rejectedRows:number}>(root+'/studio/import',t,{timeoutMs:30000})
 if(data.rejectedRows||data.rowCount!==t.rows.length)throw Error('导入结果与输入行数不一致，请到专业工作台检查')
 C((await apiGet<State>(root+'/studio')).data.items)
 await load(data.assetId)
 }
 }catch(e){E(String(e))}finally{B(false)}
 }
 const filtered=rows.filter(r=>!value||r[filter]===value)
 const map=new Map<string,string[][]>(),dist=new Map<string,number>()
 for(const r of filtered){const k=r[group]!,d=r[part]!;if(!map.has(k))map.set(k,[]);map.get(k)!.push(r);dist.set(d,(dist.get(d)??0)+1)}
 function calc(rs:string[][]){
 const ns=rs.map(r=>num(r[field]!)).filter((x):x is number=>x!==null)
 const sum=ns.reduce((a,b)=>a+b,0)
 return {n:ns.length,v:op==='记录数'?rs.length:!ns.length?null:op==='求和'?sum:op==='最大值'?Math.max(...ns):op==='最小值'?Math.min(...ns):sum/ns.length}
 }
 const all=calc(filtered),stats=Array.from(map,([key,rs])=>({key,...calc(rs),count:rs.length})),shown=stats.slice(0,16)
 const vs=shown.flatMap(s=>s.v===null?[]:[s.v]),low=Math.min(...vs,bar?0:Infinity),high=Math.max(...vs,bar?0:-Infinity)
 const y=(v:number)=>12+145*(high-v)/(high-low||1),x=(i:number)=>((i+.5)/shown.length)*560
 const valid=stats.filter(s=>s.v!==null).sort((a,b)=>b.v!-a.v!)
 const peak=valid[0],bottom=valid.at(-1)
 const line=shown.map(({v},i)=>v===null?'':(i&&shown[i-1]?.v!=null?'L':'M')+x(i)+' '+y(v)).join(' ')
 const slices=Array.from(dist).sort((a,b)=>b[1]-a[1]);if(slices.length>6)slices.push(['其余分组',slices.splice(5).reduce((a,b)=>a+b[1],0)])
 let cursor=0
 const ring=slices.map(([,n],i)=>colors[i]+' '+cursor+'% '+(cursor+=100*n/filtered.length)+'%').join(',')
 const result=filtered.filter(r=>(focus===null||r[group]===focus)&&r.some(s=>s.toLowerCase().includes(query.toLowerCase())))
 if(sort){const k=Math.abs(sort)-1;result.sort((a,b)=>Math.sign(sort)*a[k]!.localeCompare(b[k]!,'zh',{numeric:true}))}
 const title=(op==='记录数'?'记录数':h[field]+op)
 const related=notes.filter(n=>n.view?.asset===(tables[idx]!.id??''))
 const source=name+' · '+(value?h[filter]+'='+value:'全部')+' · 按'+h[group]+'统计'+title+' · '+filtered.length+' 行'
 function add(snapshot:boolean,flow=false){
 const id=crypto.randomUUID()
 const next:Note={id,...(snapshot?{view:{asset:tables[idx]!.id??'',version:tables[idx]!.version??'',group,field,op,filter,value,part,bar}}:{}),title:snapshot?h[group]+' · '+title:'新笔记',body:snapshot?stats.map(s=>(s.key||'（空白）')+'　'+fmt(s.v)+'　('+s.count+' 行)').join('\n'):'',source:snapshot?source:'手写笔记',links:[]};N([next,...notes]);J("");U(id);if(flow)attach(next);else P(3)
 }
 function patch(p:Partial<Note>){N(notes.map(n=>n===note?{...n,...p}:n))}
 const col=(label:string,k:number,set:(k:number)=>void)=><label>{label}<select value={k} onChange={e=>{reset();set(+e.target.value)}}>{h.map((s,i)=><option key={i} value={i}>{s}</option>)}</select></label>
 const btn=(icon:IconName,label:string,fn:()=>void,primary=false)=><button className={primary?'solid':''} onClick={fn}><Icon name={icon}/>{label}</button>
 return <div className="study">
 <aside><strong><i><Icon name="layers" size={24}/></i>DataPilot</strong>
 <small>学习空间</small>{pages.map((s,i)=><button className={page===i?'on':''} key={s} onClick={()=>{reset();K("");P(i)}}><Icon name={icons[i]!} size={19}/>{s}</button>)}
 <footer><b>本机演示</b><p>仅用合成数据。导入表和专业版共享。笔记与流程图按项目保存。</p></footer></aside>
 <main><header><div className="tools"><select aria-label="当前项目" value={pid} onChange={e=>location.assign('/studio?project='+e.target.value)}>{projects.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</select><button onClick={create}>新建项目</button><small role="status">{status}</small></div><a href={root} target="_blank" rel="noopener" onClick={()=>localStorage.setItem('datapilot.workspaceMode','professional')}><Icon name="terminal"/>专业工作台 ↗</a></header>
 <article><div className="row"><h1>{pages[page]}</h1><div className="tools">{page<3?<>{btn('download','打印当前页',()=>window.print())}{btn('upload',busy?'读取中…':'导入表格',()=>file.current?.click(),true)}<input hidden ref={file} disabled={busy} type="file" multiple accept=".csv,.xlsx" onChange={e=>{void read(Array.from(e.target.files??[]));e.target.value=''}}/></>:page===3?<>{btn('download','下载笔记与流程',()=>save('知识与流程.json',JSON.stringify({notes,boxes},null,2)))}{btn('plus','新建笔记',()=>add(false),true)}</>:null}</div></div>
 {(error||status.includes('未保存'))&&<div role="alert">{error||status}{btn('download','备份当前内容',()=>save('项目笔记与流程.json',JSON.stringify({notes,boxes})))}</div>}
 {busy&&<p role="status">正在读取项目数据…</p>}
 {err&&<button role="alert" onClick={()=>E('')}>{err} ×</button>}
 {page<3&&<>
 <div className="tools"><select disabled={busy} aria-label="数据表" value={tables[idx]!.id??''} onChange={e=>void load(e.target.value)}><option value="">{sample.name}（合成示例）</option>{catalog.map(t=><option key={t.id} value={t.id}>{t.name}</option>)}</select>
 {idx>0&&<a href={root+'/assets/'+tables[idx]!.id} target="_blank" rel="noopener" onClick={()=>localStorage.setItem('datapilot.workspaceMode','professional')}>专业版查看原表 ↗</a>}
 {btn('refresh','更新表格',async()=>{try{C((await apiGet<State>(root+'/studio')).data.items);await load(tables[idx]!.id??'')}catch(e){E(String(e))}})}
 {col('筛选',filter,k=>{L(k);V('')})}<select aria-label="筛选值" value={value} onChange={e=>{V(e.target.value);reset()}}><option value="">全部{h[filter]}</option>{[...new Set(rows.map(r=>r[filter]!))].filter(Boolean).map(s=><option key={s}>{s}</option>)}</select>
 <small>导入即保存 · 同表头多选可合并</small><small className="mobiletip">仅限合成数据 · 导入后保存在当前项目</small></div>
 {page!==1&&<>
 <div className="metrics">{['记录总数',title,'分组数量',idx?'数据列数':'学生人数'].map((s,i)=><section key={i}><i style={{color:colors[i],background:colors[i]+'18'}}><Icon name={(['database','activity','layers','projects'] as const)[i]!} size={21}/></i><div><small>{s}</small><b>{[filtered.length,fmt(all.v),stats.length,idx?h.length:new Set(filtered.map(r=>r[2])).size][i]}</b></div></section>)}</div>
 {page===2&&<section className="tools">{col('按什么分组',group,G)}{col('数值列',field,F)}<select aria-label="计算方式" value={op} onChange={e=>O(e.target.value)}>{['平均值','求和','记录数','最大值','最小值'].map(s=><option key={s}>{s}</option>)}</select>{btn('download','导出汇总',()=>save('汇总.csv',csv([[h[group]!,title,'记录数'],...stats.map(s=>[s.key,String(s.v??''),String(s.count)])])))}</section>}
 <div className="plots"><section><div className="row"><h2>{title} · 按{h[group]}</h2><div className="tabs">{['折线','柱状'].map((s,i)=><button key={s} className={+bar===i?'on':''} onClick={()=>A(!!i)}>{s}</button>)}</div></div>
 <div className="graph">{vs.length?<><svg viewBox="0 0 560 175" preserveAspectRatio="none"><defs><linearGradient id="wash" x2="0" y2="1"><stop stopColor="#7863fa" stopOpacity=".24"/><stop offset="100%" stopColor="#7863fa" stopOpacity=".01"/></linearGradient></defs>
 {[12,48,84,120,157].map(v=><path key={v} d={'M0 '+v+'H560'} stroke="#e5e8f2" strokeDasharray="4 4"/>)}
 {!bar&&<>{vs.length===shown.length&&<path d={line+'L'+x(shown.length-1)+' 170 L'+x(0)+' 170Z'} fill="url(#wash)"/>}<path d={line} stroke="#6957eb" strokeWidth="3" fill="none"/></>}
 {shown.map(({v},i)=>v===null?null:bar?<rect key={i} x={x(i)-130/shown.length} y={Math.min(y(v),y(0))} width={260/shown.length} height={Math.max(1,Math.abs(y(v)-y(0)))} fill="#7465ec" rx="4"/>:<circle key={i} cx={x(i)} cy={y(v)} r="4" fill="white" stroke="#6957eb" strokeWidth="2"/>)}</svg>
 {shown.map(({key,v})=><button key={key} title={key+' '+fmt(v)} onClick={()=>{H(key);Q('');R(0);P(1)}}><b style={{top:(v===null?50:y(v)/1.75)+'%'}}>{fmt(v)}</b><span>{key||'空白'}</span></button>)}</>:<p>没有可计算的数字，请在可视分析里换列或选记录数。</p>}</div>
 <small>点击图中分组查看原始行{stats.length>16?' · 图示前 16 组':''}{op!=='记录数'?' · 排除空白或非数字 '+(filtered.length-all.n)+' 行':''}</small></section>
 <section><div className="row"><h2>分布</h2>{col('',part,D)}</div><div className="ring" style={{background:'conic-gradient('+ring+')'}}><b>{filtered.length}<small>条记录</small></b></div>
 {slices.map(([s,n],i)=><div key={i} className="legend"><em style={{background:colors[i]}}/>{s||'空白'}<strong>{n}　{fmt(n/filtered.length*100)}%</strong></div>)}</section></div>
  <div className="row"><div className="insight">{peak&&bottom&&peak.v!==bottom.v?<><Icon name="activity"/> {title}最高组 <b>{peak.key||'空白'} · {fmt(peak.v)}</b>，最低组 <b>{bottom.key||'空白'} · {fmt(bottom.v)}</b></>:source}</div>
 <div className="tools">{page===0&&btn('chart','分组分析',()=>P(2))}{btn('book','存入知识库',()=>add(true))}{btn('workflow','保存为流程节点',()=>add(true,true))}</div></div>{page===2&&<section><h2>分组汇总 · {stats.length} 组</h2><div className='scroll breakdown'><table><thead><tr><th>{h[group]}</th><th>记录数</th><th>参与计算</th><th>{title}</th></tr></thead><tbody>{stats.map(s=><tr key={s.key}><td><button onClick={()=>{reset();H(s.key);P(1)}}>{s.key||'空白'}</button></td><td>{s.count}</td><td>{op==='记录数'?s.count:s.n}</td><td>{fmt(s.v)}</td></tr>)}</tbody></table></div></section>}</>}
 {related.length>0&&<section className="saved-views"><div className="row"><h2>这张表的分析记录</h2><small>恢复分组、筛选和图表</small></div>{related.map(n=><div className="tools" key={n.id}><b>{n.title}</b><small>{n.source}</small><button onClick={()=>restore(n)}>恢复分析</button><button onClick={()=>{U(n.id);J('');P(3)}}>笔记</button>{boxes.filter(b=>b.noteId===n.id).map(b=><button key={b.id} onClick={()=>{K(b.id);P(4)}}>步骤 · {b.title}</button>)}</div>)}</section>}
 <section><div className="row"><h2>数据明细 · {result.length}</h2><div className="tools">{focus!==null&&btn('close',focus||'空白',reset)}<input placeholder="搜索当前表格" value={query} onChange={e=>{Q(e.target.value);R(0)}}/>{btn('download','导出明细',()=>save('明细.csv',csv([h,...result])))}</div></div>
 <div className="scroll"><table><thead><tr>{h.map((s,i)=><th key={i}><button onClick={()=>{S(sort===i+1?-i-1:i+1);R(0)}}>{s} {Math.abs(sort)===i+1?sort>0?'↑':'↓':'↕'}</button></th>)}</tr></thead><tbody>{result.slice(offset,offset+12).map((r,i)=><tr key={i}>{r.map((v,j)=><td key={j}>{v}</td>)}</tr>)}</tbody></table></div>
 <div className="tools"><button disabled={!offset} onClick={()=>R(offset-12)}>上一页</button>{1+offset/12} / {Math.max(1,Math.ceil(result.length/12))}<button disabled={offset+12>=result.length} onClick={()=>R(offset+12)}>下一页</button></div></section></>}
 {page===3&&<div className="notes"><section><input placeholder="查找知识" value={search} onChange={e=>J(e.target.value)}/>{notes.filter(n=>(n.title+n.body).includes(search)).map(n=><button key={n.id} className={n===note?'on':''} onClick={()=>U(n.id)}>{n.title||'未命名'}</button>)}</section>
 {note&&<section><input aria-label="标题" value={note.title} onChange={e=>patch({title:e.target.value})}/><p>{note.source}</p><div className="tools">{note.view&&btn('chart','恢复分析',()=>restore(note))}{btn('plus','加入流程图',()=>attach(note))}{boxes.filter(b=>b.noteId===note.id).map(b=><button key={b.id} onClick={()=>{K(b.id);P(4)}}>定位步骤 · {b.title}</button>)}</div><textarea placeholder="记录你的发现…" value={note.body} onChange={e=>patch({body:e.target.value})}/>
 <h2>关联笔记</h2>{notes.filter(n=>n!==note).map(n=><div className="tools" key={n.id}><input type="checkbox" checked={note.links.includes(n.id)} onChange={e=>patch({links:e.target.checked?[...note.links,n.id]:note.links.filter(id=>id!==n.id)})}/><button onClick={()=>U(n.id)}>{n.title}</button>{n.links.includes(note.id)&&'引用了本页'}</div>)}{btn('workflow','查看知识关系图',()=>{K('');P(4)})}</section>}</div>}
 {page===4&&<Board boxes={boxes} set={X} focus={focusBox} restore={restore} notes={notes} open={id=>{J("");U(id);P(3)}}/>}
 </article></main></div>
}




