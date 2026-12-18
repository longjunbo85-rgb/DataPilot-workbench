
import {useState} from 'react';
import {Link} from 'react-router-dom';
import {Alert} from '../components/ui/Alert';
import {Badge} from '../components/ui/Badge';
import {Button} from '../components/ui/Button';
import {Modal} from '../components/ui/Modal';
import {Skeleton} from '../components/ui/Skeleton';
import {a08GroupCode} from './A08Model';
import {metricNames} from './A08Evidence';
import {useRead} from './SqlPilotShared';
import {awfGroupState,awfRoot,sha,verifiedPreview,type Awf,type AwfCommand,type AwfPreview} from './EngineeringWorkflowModel';

export function Actions({w,disabled,change}:{w:Awf;disabled:boolean;
  change:ReturnType<typeof import('./EngineeringWorkflowModel').useEngineeringWorkflow>['change']}) {
  const {next,state}=w;
  const paused=state==='paused',interrupted=state==='interrupted';
  const needsAuth=state==='waiting-authorization'||w.authority==='revoked';
  const done=state==='completed'||state==='completed-with-issues';
  const [checked,check]=useState(false);
  const [dialog,setDialog]=useState<'revoke'|'recover'|null>(null);
  const pin=w.groups.find(g=>g.group===next?.group)?.attempts.at(-1)?.prepared;
  const actionText=next?.action==='prepare'?'准备合成输入':next?.action==='verify'?
    next.metrics.map(k=>metricNames[k]).join(' / ')+'核验':next?.action==='approve'?'人工确认封存输入':'未安排下一步';
  return <section className="card awf-card" aria-label="当前工作流控制">
    <div><p className="awf-overline">第 {w.revision} 个保存版本</p><h2>下一步由你确认</h2></div>
    <div className="awf-next" data-hold={needsAuth||paused||interrupted}>
      <strong>{next?a08GroupCode(next.group)+' · '+actionText:actionText}</strong>
      <p>{interrupted?'已发生中断，先只核对已存状态，再由你决定是否推进。':
        needsAuth?'当前没有执行授权。授权本身不运行任何指标。':
        paused?'当前已暂停。继续只回到保存点，不执行下一步。':
        done&&w.graph&&w.state==='completed-with-issues'?'已暂停受影响的分支。请检查上游签认、失败原因与可重跑项。':
        done?'没有待执行项。若依赖发生变化，可选择受影响组预检。':
        '准备、确认和每次核验均为独立操作。刷新或重启只还原已存状态。'}</p>
    </div>
    {interrupted?<Button variant="primary" data-testid="awf-recover-open" disabled={disabled}
      onClick={()=>setDialog('recover')}>核对中断</Button>:
      needsAuth && !done?<div className="awf-stack">
        <label className="awf-check"><input type="checkbox" data-testid="awf-authorize-check" checked={checked}
          onChange={e=>check(e.target.checked)} disabled={disabled}/>只授权当前合成项目内已选组及指标{w.graph?'，按已冻结连线推进':''}，不运行其它项目</label>
        <Button variant="primary" data-testid="awf-authorize" disabled={disabled||!checked} onClick={()=>change('authorize')}>{w.authority==='revoked'&&w.revision>1?'重新授权':'授权已选范围'}</Button>
      </div>:paused?<Button variant="primary" data-testid="awf-continue" disabled={disabled} onClick={()=>change('continue')}>从保存点继续</Button>:
      state==='ready' && next?.action==='approve'?<div className="awf-stack">
        {pin&&<div className="awf-pin" data-testid="awf-approval-scope">
          <strong>已封存的表与签认关系</strong>
          <span>维表 <code>{pin.dimension.table??pin.dimension.assetId}</code> · 版本 <code>{pin.dimension.versionId}</code></span>
          <span>事实表 <code>{pin.fact.table??pin.fact.assetId}</code> · 版本 <code>{pin.fact.versionId}</code></span>
          <span>关系 <code>{pin.query.relationId}</code></span>
        </div>}
        <label className="awf-check"><input type="checkbox" data-testid="awf-approve-check"
          checked={checked} onChange={e=>check(e.target.checked)} disabled={disabled}/>
          我已核对 {a08GroupCode(next.group)} 的固定输入与口径，只批准这个保存点</label>
        <Button variant="primary" data-testid="awf-approve" disabled={disabled||!checked||!sha(next.checkpoint)}
          onClick={()=>next.checkpoint&&change('approve',{checkpoint:next.checkpoint})}>确认本组输入</Button>
        <details><summary>查看本次确认指纹</summary><div className="awf-pin"><code>{next.checkpoint}</code></div></details>
      </div>:state==='ready'&&next?<Button variant="primary" data-testid="awf-advance"
        disabled={disabled} onClick={()=>change('advance')}>{next.action==='prepare'?'准备本组输入':'执行这一步核验'}</Button>:null}
    {w.authority==='granted'&&!interrupted && <div className="awf-row">
      {state==='ready'&&<Button data-testid="awf-pause" disabled={disabled} onClick={()=>change('pause')}>暂停推进</Button>}
      {<Button variant="ghost" data-testid="awf-revoke"
        disabled={disabled} onClick={()=>setDialog('revoke')}>撤回本轮授权</Button>}
    </div>}
    {dialog&&<ControlConfirm w={w} action={dialog} disabled={disabled} close={()=>setDialog(null)}
      accept={()=>{const operation:AwfCommand=dialog;setDialog(null);change(operation);}}/>}
  </section>;
}
function ControlConfirm({w,action,disabled,close,accept}:{w:Awf;action:'revoke'|'recover';disabled:boolean;close:()=>void;accept:()=>void}) {
  const [checked,check]=useState(false);
  const revoke=action==='revoke';
  return <Modal open title={revoke?'撤回本轮授权':'核对已中断步骤'} onClose={close} footer={<>
    <Button onClick={close}>暂不操作</Button>
    <Button data-testid={'awf-'+action+'-confirm'} variant={revoke?'danger':'primary'}
      disabled={disabled||!checked} onClick={accept}>{revoke?'确认撤权':'确认只恢复保存点'}</Button>
  </>} description={revoke?'保留已完成回执。撤权后，必须重新明确授权，才可以推进。':'请先确认原进程已结束。只核对留存，不会自动执行下一步。'}>
    <div className="awf-proof">
      <p className="awf-note">当前工作流 <code>{w.id}</code> · 保存版本 {w.revision}</p>
      <label className="awf-check"><input type="checkbox" data-testid={'awf-'+action+'-check'}
        onChange={e=>check(e.target.checked)} checked={checked}/>
        {revoke?'我确认撤回本工作流的执行授权。':'我确认原进程已退出，只核对和恢复已存状态。'}</label>
    </div>
  </Modal>;
}
export function RebindPreview({w,groups,close,apply,disabled}:{w:Awf;groups:number[];close:()=>void;apply:(p:AwfPreview)=>void;disabled:boolean}) {
  const path=awfRoot+'/'+encodeURIComponent(w.id)+'/rebind-preview?groups='+groups.join(',');
  const [checked,check]=useState(false);
  const [tick,reload]=useState(0);
  const read=useRead<AwfPreview>(path,tick);
  let p:AwfPreview|null=null,error=read?.error??'';
  if(read?.data){
    try{p=verifiedPreview(read.data,w,groups);}
    catch{error='范围或状态已变化。请关闭窗口，重新读取工作流后再检查。';}
  }
  const ready=p&&!!p.token&&p.groups.every(g=>g.state==='stale'&&!!g.candidateFingerprint);
  return <Modal open title="本次只为所选组建立新尝试" onClose={close}
    description="旧回执保留为历史。不碰未选组。这里不执行核验。"
    footer={<><Button onClick={close}>返回保留现状</Button>
      <Button variant="primary" data-testid="awf-rebind" disabled={disabled||!ready||!checked}
        onClick={()=>p&&apply(p)}>确认准备所选组</Button></>}>
    <div className="awf-proof" data-testid="awf-rebind-summary">
      {!read?<Skeleton lines={4}/>:error?<Alert tone="warning" title={error}
        action={<Button size="sm" onClick={()=>{check(false);reload(n=>n+1);}}>重新预检</Button>}/>:p&&<>
        <p className="awf-note">范围：{p.groups.map(g=>a08GroupCode(g.group)).join('、')} · 保存版本 {p.revision}。</p>
        {p.groups.map(g=><section className="awf-pin" key={g.group}>
          <div className="awf-edge"><h3>{a08GroupCode(g.group)}</h3>
            <Badge tone={g.state==='stale'&&ready?'accent':'warning'}>{ready?'可建立新尝试':
              awfGroupState[g.state as keyof typeof awfGroupState]??'不可用'}</Badge></div>
          <p>{g.reason??'身份和封存输入只按服务端预检对应。'}</p>
          <dl className="awf-compare">
            <div><dt>旧冻结指纹</dt><dd><code>{g.priorFingerprint??'无可用依据'}</code></dd></div>
            <div><dt>候选输入指纹</dt><dd><code>{g.candidateFingerprint??'不可用'}</code></dd></div>
          </dl>
        </section>)}
        {!ready?<Alert tone="warning" title="未通过预检，没有合适的同源绑定。">
          <p>请先核实签认字段与原版本。不会用同名表或金额单位换算替代。</p>
          <Link className="btn btn-secondary btn-sm" to={'/projects/'+encodeURIComponent(w.projectId)+'/knowledge'}>打开本合成项目的字段签认</Link>
        </Alert>:<label className="awf-check"><input type="checkbox" data-testid="awf-rebind-check" checked={checked}
          onChange={e=>check(e.target.checked)} disabled={disabled}/>只为以上组建立新尝试，旧回执保留，不影响其他组</label>}
      </>}
    </div>
  </Modal>;
}
