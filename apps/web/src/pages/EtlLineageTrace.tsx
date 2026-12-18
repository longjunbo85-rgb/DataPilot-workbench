import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Alert } from '../components/ui/Alert';
import { Badge } from '../components/ui/Badge';
import { Button } from '../components/ui/Button';
import { apiGet, toApiClientError } from '../lib/api';

type Step = {
  assetId:string; versionId:string; name:string; version:number; isCurrent:boolean;
  madeBy:{
    kind:'single'|'join'; inputVersionIds:string[]; taskId:string; attemptId:string;
    layer:string; outputRows:number;
  }|null;
};
type Trace = {
  projectId:string; targetVersionId:string; stopsAtPriorNonEtlVersion:boolean;
  granularity:'version'; branched:boolean; rootVersionIds:string[]; steps:Step[];
  edges:{
    inputVersionId:string; outputVersionId:string; side:'input'|'left'|'right';
    taskId:string; attemptId:string; granularity:'version';
  }[];
};

// Never present a partial, reordered or stale pair as an ordinary one-parent step.
function verified(data:Trace, projectId:string, versionId:string) {
  if (data.projectId!==projectId || data.targetVersionId!==versionId ||
      data.steps.at(-1)?.versionId!==versionId || data.granularity!=='version') return false;
  const seen=new Set<string>();
  let index=0;
  for (const step of data.steps) {
    if (seen.has(step.versionId)) return false;
    const run=step.madeBy;
    if (run) {
      const labels=run.kind==='join'?['left','right']:['input'];
      if (run.inputVersionIds.length!==labels.length) return false;
      for (const [n,label] of labels.entries()) {
        const edge=data.edges[index++];
        if (!edge || edge.side!==label || edge.inputVersionId!==run.inputVersionIds[n] ||
            !seen.has(edge.inputVersionId) || edge.outputVersionId!==step.versionId ||
            edge.taskId!==run.taskId || edge.attemptId!==run.attemptId || edge.granularity!=='version') return false;
      }
    }
    seen.add(step.versionId);
  }
  return index===data.edges.length;
}

function VersionGraph({trace}:{trace:Trace}) {
  const byId=new Map(trace.steps.map((step,index)=>[step.versionId,{step,n:index+1}]));
  function assetLink(step:Step, prefix='') {
    const to='/projects/'+encodeURIComponent(trace.projectId)+'/assets/'+encodeURIComponent(step.assetId);
    return <Link className="etl-link" data-version-id={step.versionId} to={to}
      title={'查看资产 · 执行版本 '+step.versionId}>{prefix}{step.name} · v{step.version}</Link>;
  }
  return <div style={{minWidth:0,overflowWrap:'anywhere'}}>
    <p className="etl-note" style={{marginBlock:'10px 6px'}}>
      实际执行血缘：版本级，不代表每一行的传播。
      {trace.branched && <span> 共 {trace.steps.length} 个版本、{trace.edges.length} 条输入关系，共用版本只列一次。</span>}
      {trace.stopsAtPriorNonEtlVersion && <span> 上游起点还存在非 ETL 的版本前身。</span>}
    </p>
    {trace.steps.some(s=>!s.isCurrent) && <p className="etl-note">
      部分输入已更新。链接打开资产页，请按下方版本号切换到执行时的版本。
    </p>}
    <ol aria-label="执行版本链" style={{display:'grid',gap:9,padding:0,margin:0,listStyle:'none'}}>
      {trace.steps.map((step,index)=>{
        const run=step.madeBy;
        const parents=run?.inputVersionIds.map(id=>byId.get(id)!) ?? [];
        return <li key={step.versionId} style={{minWidth:0}}>
          <div className="etl-inline" style={{display:'flex',alignItems:'center',gap:7,flexWrap:'wrap'}}>
            {trace.branched && <span className="etl-note">#{index+1}</span>}
            <Badge tone={run?.kind==='join'?'accent':'neutral'}>{run?.layer??'最早输入'}</Badge>
            {assetLink(step)}
            {!step.isCurrent && <Badge tone="warning">历史版本</Badge>}
            {run && <span className="etl-note">{run.outputRows} 行</span>}
            {trace.branched && run?.kind==='single' && <span className="etl-note">来自 #{parents[0]!.n}</span>}
          </div>
          {run?.kind==='join' && <div data-testid="etl-lineage-parents"
            style={{display:'grid',gap:3,paddingInlineStart:10,borderInlineStart:'2px solid var(--accent-text)',marginTop:5}}>
            {parents.map(({step:parent,n},i)=><div key={parent.versionId}>
              <span className="etl-note">#{n} → </span>{assetLink(parent,i===0?'左表 · ':'右表 · ')}
            </div>)}
          </div>}
        </li>;
      })}
    </ol>
  </div>;
}

export function EtlLineageTrace({projectId,versionId}:{projectId:string;versionId:string}) {
  const [data,setData]=useState<Trace|null>(null);
  const [error,setError]=useState('');
  const [busy,setBusy]=useState(false);
  const pending=useRef<AbortController|null>(null);
  useEffect(()=>{
    setData(null);setBusy(false);setError('');
    return ()=>pending.current?.abort();
  },[projectId,versionId]);
  async function load() {
    pending.current?.abort();
    const run=new AbortController();
    pending.current=run;setBusy(true);setError('');
    try {
      const base='/projects/'+encodeURIComponent(projectId)+'/etl/lineage/';
      const {data}=await apiGet<Trace>(base+encodeURIComponent(versionId),{signal:run.signal});
      if (run.signal.aborted) return;
      if (!verified(data,projectId,versionId)) throw Error('血缘与当前产物版本不一致');
      setData(data);
    } catch (e) {
      if (!run.signal.aborted) {setData(null);setError(toApiClientError(e).message);}
    } finally { if (!run.signal.aborted) setBusy(false); }
  }
  return <div data-testid="etl-lineage-chain">
    <Button size="sm" disabled={busy} onClick={()=>void load()}>{busy?'核对血缘中…':data?'刷新上游版本':'查看完整上游'}</Button>
    {error && <Alert tone="warning" title="未获取上游版本">{error}</Alert>}
    {data && data.projectId===projectId && data.targetVersionId===versionId && <VersionGraph trace={data}/>}
  </div>;
}
