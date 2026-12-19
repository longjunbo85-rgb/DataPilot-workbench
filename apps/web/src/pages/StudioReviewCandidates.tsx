import {useEffect,useState} from 'react';
import {apiGet} from '../lib/api';
import {studyUrl} from '../studio/r3-shell/routes';
type Item={id:string;title:string;kind:string;revision:number;candidate:boolean;archived:boolean};
export function StudioReviewCandidates({projectId}:{projectId:string}){
 const [open,setOpen]=useState(false),[retry,again]=useState(0),[items,setItems]=useState<Item[]|null>(null),[error,setError]=useState('');
 useEffect(()=>{if(!open)return;const c=new AbortController();setItems(null);setError('');
   (async()=>{const found:Item[]=[];let offset=0;for(;;){
     const {data}=await apiGet<{items:Item[];hasMore:boolean}>('/projects/'+encodeURIComponent(projectId)+'/r3/knowledge/catalog?limit=200&offset='+offset,{signal:c.signal});
     if(c.signal.aborted)return;
     if(!Array.isArray(data.items)||data.hasMore&&!data.items.length)throw Error('目录分页不完整，请重试。');
     found.push(...data.items.filter(i=>i.candidate===true&&!i.archived&&['note','material'].includes(i.kind)&&Number.isSafeInteger(i.revision)&&i.revision>0));offset+=data.items.length;if(!data.hasMore)break;
   }if(!c.signal.aborted)setItems(found);})().catch(e=>{if(!c.signal.aborted)setError(String(e?.message??e))});return()=>c.abort();
 },[open,projectId,retry]);
 return <details className="panel" data-testid="r08-candidates" onToggle={e=>setOpen(e.currentTarget.open)}><summary style={{cursor:'pointer'}}>来自学习空间的候选依据</summary>
 {open&&<><p>这些材料待复核，未签认。打开固定修订核对原文，再按专业流程签认；阅读不会授信。</p>{error?<p role="alert">{error} <button onClick={()=>again(x=>x+1)}>重新读取</button></p>:!items?<p role="status">读取项目候选…</p>:!items.length?<p>目前没有待复核的学习材料。</p>:<ul>{items.map(i=><li key={i.id}><a href={studyUrl({project:projectId,tab:'knowledge',object:i.id})+'&revision='+i.revision}>{i.title} · 修订 {i.revision}</a> <span>待复核，未签认</span></li>)}</ul>}</>}
 </details>;
}