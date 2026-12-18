import { useEffect, useState } from 'react';
import { Button } from '../components/ui/Button';
import { formatDateTime } from '../lib/format';
import { useRead } from './SqlPilotShared';
import type { Entry, Run } from './ProjectAgentModel';

type Role='subjects'|'contracts'|'receipts'|'inventory';
type Proof={status:'checked'|'stale'|'unavailable'|'timeout'|'invalid-output';elapsedMs:number;
  scope:null|{total:number;digest:string;versions:{assetId:string;versionId:string;version:number;role:Role}[]}};
type Item=Entry & {actor:'local-user'|'local-rules';auditId:string;cursor:number;command:string;proof:Proof|null;legacy:boolean};
type Evidence={record:{format:string;source:string;projectId:string;runId:string;revision:number;entries:Item[];
  tools:{tool:string;name:string;risk:string;timeoutMs:number}[]};digest:string};

const roles={subjects:'主体',contracts:'合同',receipts:'回款',inventory:'资产'};
const stages={planned:'授权建立',paused:'暂停',resumed:'恢复',granted:'重新授权',revoked:'撤回授权',stopped:'终止',
  selecting:'请求建议',suggested:'建议生成',executed:'确认执行',blocked:'操作阻断'};
const reasons={stale:'版本或口径变化',budget:'建议额度已用完',provider:'本地规则不可用','invalid-tool':'工具越界',
  unavailable:'输入暂不可读',mismatch:'复算差异','bad-input':'输入异常','teaching-only':'教学错例'};
const failure={timeout:'执行超过时限，未采纳结果','invalid-output':'结果格式无效，未采纳结果',
  unavailable:'工具不可用',stale:'输入版本变化，未采纳结果'};
const short=(s:string)=>s.replace(/-/g,'').slice(0,10);
async function valid(data:Evidence,run:Run) {
  const {record:r,digest}=data;
  if(r.format!=='datapilot.control-evidence.v1' || r.source!=='local-rules' || r.projectId!==run.projectId ||
    r.runId!==run.id || r.revision!==run.revision || r.entries.length!==run.timeline.length ||
    !r.entries.every((e,i)=>e.revision===i+1 && e.kind===run.timeline[i]?.kind && e.tool===run.timeline[i]?.tool) ||
    !r.tools.every((t,i)=>t.tool===run.plan[i]) || r.tools.length!==run.plan.length) return false;
  const hash=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(r)));
  return Array.from(new Uint8Array(hash),b=>b.toString(16).padStart(2,'0')).join('')===digest;
}

function download(value:Evidence) {
  const file=new Blob([JSON.stringify(value,null,2)+'\n'],{type:'application/json'});
  const url=URL.createObjectURL(file);
  const a=document.createElement('a');
  a.href=url;a.download='DataPilot-核对回执-'+value.record.runId+'-r'+value.record.revision+'.json';
  a.click();window.setTimeout(()=>URL.revokeObjectURL(url),1000);
}

function ReceiptBody({run}:{run:Run}) {
  const [refresh,setRefresh]=useState(0);
  const result=useRead<Evidence>('/projects/'+encodeURIComponent(run.projectId)+'/agent/control-runs/'+encodeURIComponent(run.id)+'/evidence',refresh);
  const data=result?.data;
  const [checked,setChecked]=useState<{value:Evidence;ok:boolean}|null>(null);
  useEffect(()=>{
    if(!data) return;
    let live=true;
    void valid(data,run).catch(()=>false).then(ok=>{if(live) setChecked({value:data,ok});});
    return ()=>{live=false;};
  },[data,run]);
  if(result?.error || (data && checked?.value===data && !checked.ok)) return <div className="pa-probe-body">
    <p role="alert" className="pa-warn">回执与当前任务无法核对，请刷新任务状态后再试。</p>
    <Button size="sm" onClick={()=>setRefresh(x=>x+1)}>重新读取回执</Button></div>;
  if(!data || checked?.value!==data || !checked.ok) return <p role="status">正在核对事件与审计记录…</p>;
  const r=data.record;
  const visible=r.entries.filter(x=>x.kind!=='selecting' && x.kind!=='suggested');
  return <div className="pa-probe-body" data-testid="pa-evidence-body">
    <div className="pa-row"><strong>已核对 {r.entries.length} 条事件</strong>
      <Button size="sm" onClick={()=>download(data)}>导出回执 JSON</Button></div>
    <p>本地单用户 · 非实名签章。仅列授权、执行与阻断；导出含完整事件、版本标识和汇总，不含行值和原始问题。</p>
    {visible.map(e=>{
      const x=e.proof,s=x?.scope;
      const tool=r.tools.find(t=>t.tool===e.tool);
      return <div key={e.revision} className="pa-evidence-entry">
        <div className="pa-row"><strong>{stages[e.kind]}{tool?' · '+tool.name:''}</strong>
          <span>授权代次 {e.generation}</span></div>
        <p>{formatDateTime(e.at)} · {e.actor==='local-user'?'本机用户':'本地规则'}</p>
        {e.reason && <p className="pa-warn">{x && x.status!=='checked'?failure[x.status]:reasons[e.reason]}</p>}
        {x && tool && <p>{tool.risk} <span className="pa-evidence-time">{x.elapsedMs} ms / {tool.timeoutMs/1000} s</span></p>}
        {s && <><p>输入 {s.total} 项 · 指纹 {short(s.digest)}</p>
          {s.versions.map(v=><div className="pa-evidence-version" key={v.assetId}>
            <span>{roles[v.role]} · v{v.version}</span><code title={v.versionId}>{short(v.versionId)}</code></div>)}
          {s.total>s.versions.length && <p>仅列前 {s.versions.length} 项，指纹覆盖全部版本。</p>}</>}
        {e.result&&'assetCount' in e.result&&e.result.countsVersion===2&&<p>目录盘点 v2 · {e.result.metricCount} 个定义，
          {e.result.catalog.assistant} 个可由助手复算，历史 {e.result.catalog.history} 份。</p>}
        {e.legacy && <p>旧版执行记录未保留输入版本快照。</p>}
        <p>事件 #{e.cursor} · 审计 {short(e.auditId)}</p>
      </div>;
    })}
    <p>本次回执 SHA-256 · {data.digest.slice(0,16)}</p>
  </div>;
}

export function ControlEvidence({run}:{run:Run}) {
  const [open,setOpen]=useState(false);
  return <details className="pa-plan" data-testid="pa-evidence" onToggle={e=>setOpen(e.currentTarget.open)}>
    <summary>查看核对回执<span>权限与版本</span></summary>
    {open && <ReceiptBody key={run.id+':'+run.revision} run={run}/>}
  </details>;
}
