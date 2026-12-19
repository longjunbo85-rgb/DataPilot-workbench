import {useRef,useState} from 'react'
import {save,type Note} from './Studio'
export type Box={noteId?:string,id:string,title:string,x:number,y:number,links:string[]}
export function layout(names:string[]):Box[]{return names.map((title,i)=>({title,id:String(i),x:35+i%3*265,y:50+Math.floor(i/3)*110,links:i+1<names.length?[String(i+1)]:[]}))}
export function Board({notes,open,boxes,set,focus,restore}:{boxes:Box[],set:(boxes:Box[])=>void,focus:string,restore:(note:Note)=>void,notes:Note[],open:(id:string)=>void}){

 const [graph,G]=useState(!focus),[id,I]=useState(focus||boxes[0]?.id||'')
 const drag=useRef<number[]>([]),svg=useRef<SVGSVGElement>(null)

 const list=graph?notes.map((n,i)=>({...n,x:35+i%3*265,y:50+Math.floor(i/3)*110})):boxes
 const node=boxes.find(b=>b.id===id);const linked=notes.find(n=>n.id===node?.noteId)
 function change(p:Partial<Box>){set(boxes.map(b=>b===node?{...b,...p}:b))}
 return <section><div className="tools"><button className={graph?'on':''} onClick={()=>G(true)}>知识关系图</button><button className={!graph?'on':''} onClick={()=>G(false)}>设计流程图</button>
 <button onClick={()=>save('画布.svg',new XMLSerializer().serializeToString(svg.current!))}>下载 SVG</button></div>
 {graph?<p>箭头指向被引用的笔记。点击节点打开笔记。</p>:<div className="tools"><button className="solid" onClick={()=>{const key=crypto.randomUUID();set([...boxes,{id:key,title:'新步骤',links:[],x:35+boxes.length%3*265,y:50+Math.floor(boxes.length/3)*110}]);I(key)}}>添加步骤</button>
 {node&&<><select aria-label="关联知识" value={node.noteId??""} onChange={e=>change({noteId:e.target.value})}><option value="">关联知识或分析</option>{notes.map(n=><option key={n.id} value={n.id}>{n.title}</option>)}</select>{linked&&<button onClick={()=>open(linked.id)}>打开笔记</button>}{linked?.view&&<button onClick={()=>restore(linked)}>回到分析</button>}<input aria-label="步骤名称" value={node.title} onChange={e=>change({title:e.target.value})}/><select aria-label="连线" value="" onChange={e=>change({links:node.links.includes(e.target.value)?node.links.filter(k=>k!==e.target.value):[...node.links,e.target.value]})}><option value="" disabled>连接到 / 取消连线</option>{boxes.filter(b=>b!==node).map(b=><option key={b.id} value={b.id}>{node.links.includes(b.id)?'取消 → ':'连接 → '}{b.title}</option>)}</select><button onClick={()=>{if(confirm('移除此步骤及相关连线？'))set(boxes.filter(b=>b!==node).map(b=>({...b,links:b.links.filter(k=>k!==id)})))}}>移除步骤</button></>}拖动节点布局</div>}
 <div className="scroll paper"><svg ref={svg} width="840" height={Math.max(440,Math.ceil(list.length/3)*110+100,...list.map(b=>b.y+90))}>
 <defs><marker id="tip" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto"><path d="M0 0L8 4L0 8Z" fill="#7666ef"/></marker></defs>
 {list.map(a=>a.links.map(k=>{const b=list.find(z=>z.id===k);if(!b)return null
 const dx=b.x-a.x,dy=b.y-a.y,t=Math.max(0,1-1/Math.max(Math.abs(dx)/94,Math.abs(dy)/27))
 return <line key={k} x1={a.x+94} y1={a.y+27} x2={a.x+94+t*dx} y2={a.y+27+t*dy} markerEnd="url(#tip)" stroke="#7666ef" strokeWidth="2"/>}))}
 {list.map(b=><g key={b.id} transform={'translate('+b.x+' '+b.y+')'} style={{cursor:graph?'pointer':'move',touchAction:'none'}} onPointerDown={e=>{if(graph)return;I(b.id);e.currentTarget.setPointerCapture(e.pointerId);drag.current=[e.clientX-b.x,e.clientY-b.y]}} onPointerMove={e=>{if(!graph&&e.currentTarget.hasPointerCapture(e.pointerId))change({x:Math.max(0,Math.min(650,e.clientX-drag.current[0]!)),y:Math.max(0,e.clientY-drag.current[1]!)})}} onClick={()=>graph&&open(b.id)}>
 <rect width="188" height="54" rx="12" stroke="#8174ed" fill={!graph&&b===node?'#6253dc':'#f2f0ff'}/><text x="94" y="32" fontSize="14" textAnchor="middle" fill={!graph&&b===node?'white':'#3a3284'}>{("noteId" in b&&b.noteId?"● ":"")+b.title.slice(0,12)}</text><title>{b.title}</title></g>)}</svg></div></section>
}


