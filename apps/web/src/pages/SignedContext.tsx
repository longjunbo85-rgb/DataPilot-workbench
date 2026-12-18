import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Button } from '../components/ui/Button';
import { formatDateTime } from '../lib/format';
import { useRead } from './SqlPilotShared';
import type { Run } from './ProjectAgentModel';

type Source={id:string;kind:'field'|'relationship';role:string;title:string;summary:string;
  unit:string;version:string;at:string;fingerprint:string};
export type Context={v:2;projectId:string;definitionId:string;definitionHash:string;
  inputScope:string;totalFields:number;items:Source[]};
type Response={projectId:string;runId:string;scopeHash:string;state:'current'|'unbound'|'stale';context:Context|null};
const hash=/^[a-f0-9]{64}$/;
const uuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;

export async function matchesContext(ctx:Context|null,p:string,m:Run['metric'],scope:string) {
  if(!ctx || !m || ctx.v!==2 || ctx.projectId!==p || ctx.definitionId!==m.definitionId ||
    ctx.definitionHash!==m.definitionHash || !hash.test(ctx.inputScope) || !hash.test(scope) ||
    !Number.isSafeInteger(ctx.totalFields) || ctx.totalFields<9 || ctx.totalFields>10 ||
    !Array.isArray(ctx.items) || ctx.items.length<4 || ctx.items.length>ctx.totalFields+2 ||
    !ctx.items.every(x=>uuid.test(x.id) && hash.test(x.fingerprint) && ['field','relationship'].includes(x.kind) &&
      [x.title,x.role,x.summary,x.version,x.unit,x.at].every(t=>typeof t==='string')) ||
    ctx.items.filter(x=>x.kind==='relationship').length!==2 ||
    new Set(ctx.items.map(x=>x.kind+':'+x.id)).size!==ctx.items.length) return false;
  const dig=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(ctx)));
  return Array.from(new Uint8Array(dig),v=>v.toString(16).padStart(2,'0')).join('')===scope;
}

// Reconstruct signed references only when opening a metric task created from
// a language draft. Never reuse another run's response or the document index.
export function useSignedContext(run:Run) {
  const enabled=!!(run.lease && run.metric && run.draftScope);
  const url=enabled?'/projects/'+encodeURIComponent(run.projectId)+'/agent/control-runs/'+encodeURIComponent(run.id)+'/signed-context':null;
  const [tick,setTick]=useState(0);
  const result=useRead<Response>(url,run.revision+tick*1000);
  const [proof,setProof]=useState<{data:Response;ok:boolean}|null>(null);
  const data=result?.data;
  const valid=data && data.projectId===run.projectId && data.runId===run.id && data.scopeHash===run.draftScope;
  useEffect(()=>{
    if(!data || !valid || data.state!=='current') return;
    let pending=true;
    void matchesContext(data.context,run.projectId,run.metric,data.scopeHash).catch(()=>false)
      .then(ok=>{if(pending)setProof({data,ok});});
    return ()=>{pending=false;};
  },[data,run,valid]);
  const refresh=()=>setTick(n=>n+1);
  if(!enabled) return {blocked:false,view:null};
  if(valid && data.state==='unbound' && data.context===null) {
    return {blocked:false,view:<p>旧版任务未记录签认引用，仍按原计划校验。</p>};
  }
  if(valid && data.state==='current' && data.context && proof?.data===data && proof.ok) {
    return {blocked:false,view:<SignedContext key={run.id} value={data.context} refresh={refresh}/>};
  }
  if(!result || (valid && data.state==='current' && proof?.data!==data)) {
    return {blocked:true,view:<p role="status">正在复核签认依据…</p>};
  }
  const stale=valid && data.state==='stale';
  return {blocked:true,view:<div data-testid="pa-basis-stale">
    <p className="pa-warn" role="alert">{stale?'数据范围、签认或指标版本已变化。原任务保留，请重新生成草案。':
      '无法核对签认依据，已暂停新的读操作。'}</p>
    <Button size="sm" variant="ghost" onClick={refresh}>重新核对依据</Button>
  </div>};
}

export function SignedContext({value,refresh}:{value:Context;refresh?:()=>void}) {
  const [open,setOpen]=useState(false);
  const n=value.items.length-2;
  return <section className="pa-basis" data-testid="pa-basis" aria-label="核对依据">
    <button type="button" className="pa-basis-toggle" aria-expanded={open} onClick={()=>setOpen(!open)}>
      <span>签认依据 · {n} 个字段 / 2 条关系</span><span aria-hidden>{open?'收起':'展开'}</span>
    </button>
    <p>直接输入共 {value.totalFields} 个字段。{value.totalFields===n?'全部已签认。':'其余 '+(value.totalFields-n)+' 个未签认，不作正式口径。'}</p>
    {open && <>
      <div className="pa-basis-items">{value.items.map(x=><div className="pa-basis-item" key={x.kind+x.id}>
        <div className="pa-row"><strong>{x.role}{x.unit?' · '+x.unit:''}</strong>
          <Link target="_blank" rel="noopener noreferrer"
            aria-label={'查阅'+x.role+'签认来源：'+x.title+'（新标签页）'}
            to={'/projects/'+encodeURIComponent(value.projectId)+'/knowledge?view=search&kind='+x.kind+'&ref='+x.id}>
            查来源 ↗</Link></div>
        <p>{x.title}</p><p>{x.summary}</p>
        <small>{x.version} · {formatDateTime(x.at)}</small>
      </div>)}</div>
      <p>仅核对所选指标的直接字段与关系。来源在新标签页打开；不引用文档，不向模型发送内容。</p>
      {refresh && <Button size="sm" variant="ghost" onClick={refresh}>重新核对依据</Button>}
    </>}
  </section>;
}
