import {useEffect,useState,useRef} from 'react';
import {apiGet} from '../../lib/api';
import {Icon} from '../../components/Icon';
import {studyUrl,type Context} from './routes';
import {project,type Item} from './Start';
export function Assets({c}:{c:Context}){const [q,Q]=useState(''),[list,L]=useState<Item[]>([]),[total,T]=useState(0),[status,S]=useState(''),[retry,R]=useState(0);const generation=useRef(0);
 async function load(offset:number,ticket:number){S('正在读取资产…');try{const {data}=await apiGet<{items:Item[],total:number}>(project(c.project)+'/assets?'+new URLSearchParams({limit:'15',offset:String(offset),q}));if(ticket!==generation.current)return;L(prev=>offset?[...prev,...data.items]:data.items);T(data.total);S('')}catch(e){if(ticket===generation.current)S(String(e))}}
 useEffect(()=>{const id=++generation.current;L([]);T(0);const timer=setTimeout(()=>void load(0,id),100);return()=>{clearTimeout(timer);generation.current++}},[q,c.project,retry]);
 return <section className="r3-card"><div className="r3-section-title"><div><small>PROJECT LIBRARY</small><h2>项目中的表格</h2></div><label className="r3-search"><Icon name="search"/><input aria-label="搜索全部资产" placeholder="搜索全部资产" value={q} onChange={e=>Q(e.target.value)}/></label></div>{status?<p role="status">{status}{!status.startsWith('正在')&&<button onClick={()=>R(r=>r+1)}>重试</button>}</p>:<p>{total?('共 '+total+' 张符合条件的表格。'):q?'没有匹配的表格。':'还没有表格。打开「表格」导入第一份数据。'}</p>}<ul className="r3-list">{list.map(t=><li key={t.id}><a href={studyUrl({project:c.project,tab:'data',asset:t.id,version:t.activeVersionId||''})}><Icon name="database"/><span>{t.name}</span><span>→</span></a></li>)}</ul>{list.length<total&&<button disabled={!!status} onClick={()=>void load(list.length,++generation.current)}>显示更多资产</button>}</section>}
