import { useEffect, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { Alert } from '../components/ui/Alert';
import { Badge } from '../components/ui/Badge';
import { Button } from '../components/ui/Button';
import { Skeleton } from '../components/ui/Skeleton';
import { apiGet, toApiClientError } from '../lib/api';
import { formatDateTime } from '../lib/format';
import { EtlLineageTrace } from './EtlLineageTrace';

type Summary = {id:string;name:string;layer:string;state:string;updatedAt:string;outputRows:number;inputVersionIds:string[]};
type Page<T> = {items:T[]; nextOffset:number|null};
type Attempt = {
  id:string; taskId:string; status:'succeeded'|'failed'; finishedAt:string;
  artifact:null|{assetId:string; versionId:string; assetName:string};
  outputRows:number|null; errorMessage:string|null; acceptedImpact:boolean;
};
type AttemptPage = Page<Attempt>&{task:{id:string;plan:{projectId:string}}};
const state: Record<string,string>={draft:'已预览',published:'已生成',failed:'失败'};
function useHistory<T>(url:string|null,change:number) {
  const token=url+'#'+change;
  const [value,setValue]=useState<{token:string;data?:T;error?:string}|null>(null);
  useEffect(()=>{
    if (!url) return;
    const c=new AbortController();
    void apiGet<T>(url,{signal:c.signal}).then(({data})=>{
      if(!c.signal.aborted)setValue({token,data});
    }).catch((err:unknown)=>{
      if(!c.signal.aborted)setValue({token,error:toApiClientError(err).message});
    });
    return()=>c.abort();
  },[url,token]);
  return value?.token===token?value:null;
}
export function JoinEtlHistory({projectId}:{projectId:string}):ReactNode {
  const [open,setOpen]=useState(false);
  const [selected,setSelected]=useState('');
  const [page,setPage]=useState(0);
  const [attemptPage,setAttemptPage]=useState(0);
  const [change,setChange]=useState(0);
  const prefix='/projects/'+encodeURIComponent(projectId);
  const base=prefix+'/etl/join-tasks';
  const listing=useHistory<Page<Summary>>(open?base+'?offset='+page:null,change);
  const runs=useHistory<AttemptPage>(open&&selected?base+'/'+encodeURIComponent(selected)+'/attempts?offset='+attemptPage:null,change);
  const items=listing?.data?.items??[];
  const chosen=items.find(x=>x.id===selected);
  const verified=runs?.data?.task.id===selected && runs.data.task.plan.projectId===projectId &&
    runs.data.items.every(x=>x.taskId===selected);
  const turn=(n:number)=>{setSelected('');setAttemptPage(0);setPage(n);};
  const reload=()=>setChange(n=>n+1);
  return <details data-testid="join-etl-history" className="panel etl-note"
    onToggle={e=>setOpen(e.currentTarget.open)}>
    <summary>双表加工记录</summary>
    {open&&<>
      <div className="etl-between">
        <p>这里只展示已保存的双表任务和实际执行回执；重新计算请从 SQL 试算重新核对当前版本。</p>
        <Button size="sm" onClick={reload}>刷新双表记录</Button>
      </div>
      {!listing?<Skeleton lines={2}/>:listing.error?<Alert title="无法读取双表记录" tone="warning">{listing.error}</Alert>:
        !items.length?<p>没有双表加工记录。</p>:<>
          <label className="field"><span className="field-label">选择双表任务</span>
            <select className="input" value={selected} onChange={e=>{setSelected(e.target.value);setAttemptPage(0);}}>
              <option value="">请选择</option>
              {items.map(x=><option key={x.id} value={x.id}>{x.name} · {x.layer} · {state[x.state]??x.state}</option>)}
            </select>
          </label>
          {(page>0||listing.data?.nextOffset!=null)&&<div className="etl-inline">
            <Button size="sm" disabled={!page} onClick={()=>turn(page-50)}>上一批双表任务</Button>
            <Button size="sm" disabled={listing.data?.nextOffset==null}
              onClick={()=>turn(listing.data?.nextOffset??0)}>下一批双表任务</Button>
          </div>}
        </>}
      {chosen&&<div data-testid="join-etl-saved-detail">
        <p>{chosen.name} · {chosen.outputRows} 行 · 两份输入版本 · {formatDateTime(chosen.updatedAt)}</p>
        <ul>{chosen.inputVersionIds.map(id=><li key={id}><code>{id}</code></li>)}</ul>
        {!runs?<Skeleton lines={2}/>:runs.error?<Alert title="无法读取执行回执" tone="warning">{runs.error}</Alert>:
          !verified?<Alert title="回执与当前项目或任务不一致" tone="warning"/>:
          !runs.data?.items.length?<p>暂无正式执行。预览不发布资产。</p>:
          runs.data.items.map(x=><article className="etl-record" key={x.id}>
            <div className="etl-between">
              <Badge tone={x.artifact?'success':'danger'}>{x.artifact?'已生成':'未发布'}</Badge>
              <span>{formatDateTime(x.finishedAt)}</span>
            </div>
            {x.errorMessage&&<p role="status">{x.errorMessage}</p>}
            {x.artifact&&<>
              <p><Link className="etl-link" to={prefix+'/assets/'+x.artifact.assetId}>{x.artifact.assetName} ↗</Link>
                {' · '}{x.outputRows} 行{x.acceptedImpact?' · 已确认关联影响':''}</p>
              <EtlLineageTrace projectId={projectId} versionId={x.artifact.versionId}/>
            </>}
          </article>)}
        {(attemptPage>0||runs?.data?.nextOffset!=null)&&<div className="etl-inline">
          <Button size="sm" disabled={!attemptPage} onClick={()=>setAttemptPage(attemptPage-50)}>上一批执行</Button>
          <Button size="sm" disabled={runs?.data?.nextOffset==null}
            onClick={()=>setAttemptPage(runs?.data?.nextOffset??0)}>下一批执行</Button>
        </div>}
      </div>}
    </>}
  </details>;
}
