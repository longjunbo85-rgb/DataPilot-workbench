import {useEffect,useRef,useState} from 'react';
import {base,req,type T} from './types';

type Action='trim'|'dedupe'|'restore';
type Kind='added'|'removed'|'changed'|'exception';
type Sample={kind:Kind;record:number;file:string;sheet:string|null;sourceRow:number;reason:string;cells:{name:string;before:string|null;after:string|null}[]};
type Plan={id:string;expiresAt:string;before:number;after:number;sourceVersion:number;targetVersion:number|null;counts:Record<Kind,number>;samples:Record<Kind,Sample[]>};
type Command={assetId:string;versionId:string;action:Action;field?:string;targetVersion?:string};
const labels:Record<Kind,string>={added:'增加',removed:'减少',changed:'修改',exception:'异常待核'};
const kinds=Object.keys(labels) as Kind[];
const operations:Record<Action,string>={trim:'去掉所选列首尾空白',dedupe:'完全相同的行去重',restore:'恢复上一版本（仍保留此版本）'};
const visible=(v:string|null)=>v===null?'—':v===''?'（空白）':JSON.stringify(v);
export function TransformPanel({table,pid,refresh}:{table:T;pid:string;refresh:(id:string,v:string)=>void}){
 const [action,setAction]=useState<Action|''>(''),[field,setField]=useState(table.fields[0]?.key??''),[work,setWork]=useState<'preview'|'apply'|''>(''),[msg,setMsg]=useState(''),[shown,show]=useState<{plan:Plan;command:Command}|null>(null);
 const pending=useRef<{id:string;url:string}|null>(null),alive=useRef(false),heading=useRef<HTMLHeadingElement>(null),start=useRef<HTMLButtonElement>(null);
 const root=base(pid)+'/data/transform', parent=table.versions.find(v=>v.id===table.versionId)?.parent;
 const discard=(x:{id:string;url:string})=>req(x.url+'/cancel',{id:x.id}).catch(()=>{});
 useEffect(()=>{alive.current=true;return()=>{alive.current=false;if(pending.current){void discard(pending.current);pending.current=null;}};},[]);
 useEffect(()=>{if(shown)heading.current?.focus();},[shown]);
 function clear(){const receipt=pending.current;pending.current=null;show(null);if(receipt)void discard(receipt);}
 function cancel(){clear();setMsg('已取消。未创建版本，数据没有改变。');start.current?.focus();}
 async function preview(){
  if(!action||work)return;
  clear();setMsg('');setWork('preview');
  const command:Command={assetId:table.assetId,versionId:table.versionId,action,...(action==='trim'?{field}:action==='restore'?{targetVersion:parent??undefined}:{})};
  try{
   const plan=await req<Plan>(root+'/preview',command), receipt={id:plan.id,url:root};
   if(!alive.current){void discard(receipt);return;}
   pending.current=receipt;show({plan,command});
  }catch(e){if(alive.current)setMsg(String(e));}
  finally{if(alive.current)setWork('');}
 }
 async function apply(){
  if(!shown||work)return;
  setMsg('');setWork('apply');
  try{
   const result=await req<{versionId:string}>(root,{...shown.command,previewId:shown.plan.id});
   if(alive.current){pending.current=null;show(null);refresh(table.assetId,result.versionId);}
  }catch(e){if(alive.current){clear();setMsg(String(e));start.current?.focus();}}
  finally{if(alive.current)setWork('');}
 }
 return <details onToggle={e=>{if(!e.currentTarget.open&&!work&&shown)cancel();}}><summary>新建清洗版本、指回上版</summary>
  <p className="r3d-muted">清洗作用于当前版本的全表，不受上方筛选影响。先核对变化，再决定是否执行。</p>
  <div className="r3d-line">
   <select aria-label="版本操作" value={action} disabled={!!work} onChange={e=>{clear();setMsg('');setAction(e.target.value as Action|'');}}>
    <option value="">选择操作</option>
    {(['trim','dedupe',...(parent?['restore']:[])] as Action[]).map(a=><option key={a} value={a}>{operations[a]}</option>)}
   </select>
   {action==='trim'&&<select aria-label="清洗列" disabled={!!work} value={field} onChange={e=>{clear();setMsg('');setField(e.target.value);}}>{table.fields.map(f=><option key={f.key} value={f.key}>{f.name}</option>)}</select>}
   <button ref={start} disabled={!action||!!work||!!shown} onClick={()=>void preview()}>{work==='preview'?'正在计算影响…':'预览版本操作'}</button>
  </div>
  {shown&&<section className="r3d-note r3d-transform-preview" aria-labelledby="r3d-transform-preview">
   <h4 id="r3d-transform-preview" ref={heading} tabIndex={-1}>操作预览 · 尚未写入</h4>
   <p>{operations[shown.command.action]}{shown.command.field?' · '+table.fields.find(f=>f.key===shown.command.field)?.name:''} · 当前 v{shown.plan.sourceVersion}{shown.plan.targetVersion!==null?' → v'+shown.plan.targetVersion:''}</p>
   <p><strong>操作前 {shown.plan.before} 行 → 操作后 {shown.plan.after} 行</strong></p>
   <ul className="r3d-transform-counts">{kinds.map(k=><li key={k}>{labels[k]} <strong>{shown.plan.counts[k]} 行</strong></li>)}</ul>
   {kinds.every(k=>shown.plan.counts[k]===0)&&<p>没有记录会发生变化。</p>}
   {kinds.map(k=>shown.plan.samples[k].length>0&&<div className="r3d-transform-examples" key={k}>
    <h5>{labels[k]}样例（最多 3 条）</h5>
    <ul>{shown.plan.samples[k].map((x,i)=><li key={i}><strong>{x.file}{x.sheet?' · '+x.sheet:''} · 物理行 {x.sourceRow}</strong><p>{x.reason}</p>
     {x.cells.map(c=><div key={c.name}><small>{c.name}：</small> <code>{visible(c.before)}</code> → <code>{visible(c.after)}</code></div>)}
    </li>)}</ul>
   </div>)}
   <p className="r3d-muted">预览 10 分钟内有效。更改操作、字段或版本后需重新预览。</p>
   <div className="r3d-line"><button disabled={!!work} onClick={cancel}>取消预览</button><button className="r3d-primary" disabled={!!work} onClick={()=>void apply()}>{work==='apply'?'正在确认…':'确认版本操作'}</button></div>
  </section>}
  <p role="status">{msg}</p>
 </details>;
}
