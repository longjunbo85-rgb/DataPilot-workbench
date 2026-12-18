import {useEffect,useState} from 'react';
import {Link} from 'react-router-dom';
import {ACTIVITY_GROUPS,PROJECT_ACTIVITY_TYPES,describeProjectActivity,type ProjectActivityRow} from '@datapilot/contracts';
import {apiGet,toApiClientError} from '../lib/api';
import {formatDateTime} from '../lib/format';
import {Button} from './ui/Button';
import {Skeleton} from './ui/Skeleton';
import './ResultCorridor.css';

const maximum=4;
const accepted=new Set(PROJECT_ACTIVITY_TYPES.map(t=>{
  const item=describeProjectActivity(t);
  return item.category+'\0'+item.label;
}));
accepted.add('other\0其他项目操作');
function scopedRows(data:unknown):ProjectActivityRow[]{
  const items=(data as {items?:unknown})?.items;
  if(!Array.isArray(items)||items.length>maximum)throw Error('无法核对项目活动，本次未显示其他记录。');
  let prior=Infinity;
  return items.map((item:ProjectActivityRow)=>{
    if(!item||!Number.isSafeInteger(item.cursor)||item.cursor<1||item.cursor>=prior||
      typeof item.occurredAt!=='string'||!Number.isFinite(Date.parse(item.occurredAt))||
      !Object.hasOwn(ACTIVITY_GROUPS,item.category)||!accepted.has(item.category+'\0'+item.label))
      throw Error('无法核对项目活动，本次未显示其他记录。');
    prior=item.cursor;
    // Deliberately project only the public display fields; never render event payloads.
    return {cursor:item.cursor,occurredAt:item.occurredAt,category:item.category,label:item.label};
  });
}

export function RecentActivity({projectId,archived}:{projectId:string;archived:boolean}){
  const base='/projects/'+encodeURIComponent(projectId);
  const [out,show]=useState<{id:string;rows:ProjectActivityRow[];error:string}|null>(null);
  const [revision,reload]=useState(0);
  useEffect(()=>{
    const c=new AbortController();
    void apiGet<unknown>(base+'/activity?limit='+maximum,{signal:c.signal}).then(({data})=>{
      const rows=scopedRows(data);
      if(!c.signal.aborted)show({id:projectId,rows,error:''});
    }).catch(e=>{
      if(!c.signal.aborted)show({id:projectId,rows:[],error:toApiClientError(e).code==='NETWORK_ERROR'?
        '无法连接本地工作台，请恢复连接后刷新。':'暂时无法核对这个项目的活动。'});
    });
    return ()=>c.abort();
  },[projectId,base,revision]);
  const ready=out?.id===projectId?out:null;
  const update=()=>{show(null);reload(n=>n+1);};
  return <section className="rc-activity" data-testid="recent-project-activity" aria-label="当前项目最近活动" aria-busy={!ready}>
    <div className="rc-activity-head">
      <div><strong>最近活动</strong> <span className="rc-meta">{archived?'已归档，仅回看':'当前项目 · 只读摘要'}</span></div>
      <div className="rc-actions">
        <Button size="sm" variant="ghost" aria-disabled={!ready} onClick={()=>{if(ready)update();}}>刷新摘要</Button>
        <Link to={base+'/activity'} className="rc-history-link">完整时间线</Link>
      </div>
    </div>
    {!ready?<div role="status" aria-label="正在读取项目活动"><Skeleton lines={2}/></div>:
      ready.error?<p role="alert" className="rc-meta">{ready.error}</p>:
      ready.rows.length===0?<p className="rc-meta">当前没有可显示的项目活动。</p>:
      <ol aria-label="最近项目活动记录" className="rc-events">
        {ready.rows.map(row=><li key={row.cursor} data-testid="recent-project-event">
          <span className="rc-dot" aria-hidden="true"/><span>{row.label}</span>
          <time dateTime={row.occurredAt}>{formatDateTime(row.occurredAt)}</time>
        </li>)}
      </ol>}
    <span className="sr-only" role="status">{ready&&!ready.error?'显示 '+ready.rows.length+' 条最近项目活动':''}</span>
  </section>;
}
