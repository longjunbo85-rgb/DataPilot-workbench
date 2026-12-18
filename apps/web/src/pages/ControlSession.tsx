import { useState, type ReactNode } from 'react';
import { Icon } from '../components/Icon';
import { Button } from '../components/ui/Button';
import { allowed, type Control, type Lease } from './ControlLease';
import './ControlSession.css';

export function AgentSelector({controlled,setControlled}:{controlled:boolean;setControlled:(v:boolean)=>void}):ReactNode {
  return <div className="pa-modes" role="group" aria-label="助手模式">
    <button type="button" aria-pressed={!controlled} onClick={()=>setControlled(false)}>普通只读</button>
    <button type="button" aria-pressed={controlled} onClick={()=>setControlled(true)}>受控只读</button>
  </div>;
}

export function GrantCheck({checked,change,disabled,renew=false}:{
  checked:boolean;change:(v:boolean)=>void;disabled:boolean;renew?:boolean;
}):ReactNode {
  return <label className="pa-grant">
    <input type="checkbox" checked={checked} disabled={disabled} onChange={e=>change(e.target.checked)}/>
    <span>我{renew?'重新':''}授权本任务只读核对。每一步仍需我确认。</span>
  </label>;
}

export function SessionRights({lease,state,completed,waiting,control}:{
  lease:Lease;state:string;completed:number;waiting:string|null;control:(kind:Control,consent?:boolean)=>void;
}):ReactNode {
  const [confirmed,setConfirmed]=useState(false);
  const [ending,setEnding]=useState(false);
  const revoked=!lease.granted;
  const suspended=state==='paused';
  const busy=waiting!==null && waiting!=='suggest';
  const note=revoked?'只读权限已撤回。重新授权后仍会暂停，须另行恢复。':
    suspended?'已暂停。恢复后须重新获取建议，不会自动执行。':
    '暂停或撤权会作废待执行的建议，已用次数不退回。';
  return <div className={'pa-rights'+(suspended?' is-held':'')} data-testid="pa-rights">
    <div className="pa-row"><strong><Icon name={suspended?'lock':'shield'} size={14}/>
      {revoked?'已撤回授权':suspended?'已授权 · 暂停中':'只读授权有效'}</strong><small>权限版本 {lease.generation}</small></div>
    <p aria-live="polite">{note}</p>
    {suspended && <p>旧建议已失效，保留 {completed} 个已完成步骤。</p>}
    {allowed(lease,state,'grant') && <GrantCheck checked={confirmed} change={setConfirmed} disabled={busy} renew/>}
    {ending?<><p className="pa-warn">停止后不能恢复。若只想稍后继续，请返回。</p>
      <div className="pa-control-row"><Button size="sm" disabled={busy} onClick={()=>setEnding(false)}>返回</Button>
        <Button size="sm" variant="danger" disabled={busy} onClick={()=>control('stop')}>确认停止</Button></div></>:
      <div className="pa-control-row">
      {allowed(lease,state,'pause') && <Button size="sm" disabled={busy} onClick={()=>control('pause')}>暂停任务</Button>}
      {allowed(lease,state,'grant') && <Button size="sm" disabled={!confirmed || busy}
        onClick={()=>control('grant',confirmed)}>重新授权</Button>}
      {allowed(lease,state,'resume') && <Button size="sm" disabled={busy} onClick={()=>control('resume')}>恢复任务</Button>}
      {allowed(lease,state,'revoke') && <Button size="sm" variant="ghost" disabled={busy}
        onClick={()=>control('revoke')}>撤回授权</Button>}
      <Button size="sm" variant="ghost" className="pa-end" title="停止后只能新建任务" disabled={busy}
        onClick={()=>setEnding(true)}>停止任务</Button>
    </div>}
  </div>;
}
