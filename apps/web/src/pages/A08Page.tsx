
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import type { A08Run, A08Task } from '@datapilot/contracts';
import { Badge } from '../components/ui/Badge';
import { Alert } from '../components/ui/Alert';
import { Button } from '../components/ui/Button';
import { Modal } from '../components/ui/Modal';
import { Skeleton } from '../components/ui/Skeleton';
import { Icon } from '../components/Icon';
import { formatBytes, formatDateTime } from '../lib/format';
import { apiUrl } from '../lib/api';
import { useRead } from './SqlPilotShared';
import { a08Faults,a08GroupCode,a08Groups,a08Modes,a08Path,a08Root,a08States,a08Uuid,useA08,
  type A08FaultKind,type A08GroupNumber,type A08Mode,type A08RunList } from './A08Model';
import { A08EvidenceDialog,EvidenceDownload,metricNames,metricNumber,TaskBadge,type A08Focus } from './A08Evidence';
import './A08Page.css';

export function A08Page({projectId,readOnly}:{projectId:string|null;readOnly:boolean}) {
  const [query]=useSearchParams();
  const wanted=projectId?query.get('run'):null;
  const heading=useRef<HTMLHeadingElement>(null);
  useEffect(()=>{
    const el=heading.current;
    el?.closest('main')?.scrollTo(0,0);
    el?.focus({preventScroll:true});
  },[wanted]);
  return <div className="page a08 a08-stack">
    <header className="page-header a08-page-head"><div>
      <p className="page-eyebrow"><Icon name="layers" size={15}/> A08 · 专业数据工程</p>
      <h1 tabIndex={-1} ref={heading}>A08 工程验收</h1>
      <p className="page-description">六组维表与事实表，每组独立核验计数和金额。全程本地，无模型调用。</p>
    </div>
      <div className="a08-actions">
        <Link className="btn btn-secondary btn-md" to={projectId?'/projects/'+encodeURIComponent(projectId)+'/training':'/'}><Icon name="chevronLeft" size={15}/>{projectId?'返回 A03 实训':'返回工作台'}</Link>
        <Link className="btn btn-secondary btn-md" to="/engineering/a08/workflow"><Icon name="workflow" size={15}/>A08 固定工作流</Link>
      </div>
    </header>
    {wanted && !a08Uuid(wanted)?<Alert tone="warning" title="运行编号无效。没有读取任何运行。"
      action={<Link to={a08Path(projectId)} className="btn btn-secondary btn-sm">返回运行列表</Link>}/>:
      <A08Bench key={wanted??'new'} id={wanted} projectId={projectId} readOnly={readOnly}/>}
  </div>;
}

function A08Bench({projectId,id,readOnly}:{projectId:string|null;id:string|null;readOnly:boolean}) {
  const task=useA08(projectId,id);
  const [reload,setReload]=useState(0);
  const list=useRead<A08RunList>(id?null:a08Root,reload);
  const [focus,setFocus]=useState<A08Focus|null>(null);
  const [reauthorize,setReauthorize]=useState(false);
  const {run,reading,readError,notice,pending,busy,queued}=task;
  const uncertain=!!pending && !busy;
  return <>
    {uncertain && <Alert tone="warning" title={notice||'上次请求尚未核对，请先检查已保存状态。'}>
      <div className="a08-actions"><Button size="sm" onClick={task.resolve}>查询上次请求</Button>
        <Button size="sm" onClick={task.replay} disabled={readOnly}>按原请求重试</Button></div>
    </Alert>}
    {notice && !uncertain && <Alert title={notice} tone="info"/>}
    {!id?<><Overview/><div className="a08-overview">
      <Launch disabled={readOnly||!!busy||!!pending} readOnly={readOnly} inProject={!!projectId} creating={busy==='write'}
        save={task.create}/>
      <div className="a08-stack"><RunList snapshot={list} refresh={()=>setReload(n=>n+1)}/><FixtureMaterials/></div>
    </div></>:<>
      {readError && <Alert tone="warning" title="无法读取本项目下的这次验收。未读取替代结果。"
        action={<div className="a08-actions"><Button size="sm" onClick={task.refresh}>重新读取</Button>
          <Link className="btn btn-secondary btn-sm" to={a08Path(projectId)}>返回运行列表</Link></div>}>
        <p>{readError}</p>
      </Alert>}
      {!run && !readError?<Skeleton lines={6}/>:run && <>
        <div className="a08-run-top">
          <RunProgress run={run} busy={!!busy} queued={queued}
            refresh={task.refresh} refreshing={reading} readOnly={readOnly}/>
          <RunActions run={run} disabled={readOnly||reading||!!readError||!!pending||!!busy}
            queued={queued} series={busy==='series'} readOnly={readOnly}
            advance={()=>task.move('advance')} runAll={task.series} cancel={()=>task.stop('cancel')}
            revoke={()=>task.stop('revoke')} resume={()=>run.authority==='revoked'||run.interrupted?setReauthorize(true):task.move('resume')}/>
        </div>
        <div className="a08-headrow">
          <div><p className="a08-eyebrow">逐指标验收</p><h2>六组验收凭据</h2></div>
          <EvidenceDownload run={run}/>
        </div>
        <div className="a08-units">{a08Groups.map(n=><GroupCard key={n} run={run} n={n} open={setFocus}/>)}</div>
        <FixtureMaterials/>
        <div className="a08-actions"><Link className="btn btn-secondary btn-md" to={a08Path(projectId)}>回到 A08 运行列表</Link>
          <Link className="btn btn-secondary btn-md" to={'/projects/'+encodeURIComponent(run.projectId)+'/assets'}>查看本次合成资产</Link></div>
        {focus && <A08EvidenceDialog key={focus.taskId??focus.group} run={run} focus={focus} close={()=>setFocus(null)}/>}
        {reauthorize && <Reauthorize run={run} pending={!!busy||!!pending||reading}
          close={()=>setReauthorize(false)} submit={()=>{setReauthorize(false);task.move('resume',true);}}/>}
      </>}
    </>}
  </>;
}
function Overview() {
  return <section className="card a08-lead" aria-labelledby="a08-overview-title">
    <div className="a08-lead-copy">
      <p className="a08-eyebrow">固定案例 / 工作区隔离</p>
      <h2 id="a08-overview-title">对账，不止核对总数</h2>
      <p className="a08-note">每个类别单独核验。总额一致但归类有误，也会拦截；通过的组仍可查看原回执。</p>
    </div>
    <dl className="a08-numbers">
      <div><dt>合成数据表</dt><dd>12 张</dd></div>
      <div><dt>独立指标</dt><dd>12 项</dd></div>
      <div><dt>基准事实行</dt><dd>6,000 行</dd></div>
    </dl>
  </section>;
}
function Launch({disabled,readOnly,inProject,creating,save}:{disabled:boolean;readOnly:boolean;inProject:boolean;creating:boolean;save:ReturnType<typeof useA08>['create']}) {
  const [mode,setMode]=useState<A08Mode>('batch');
  const [fault,setFault]=useState<A08FaultKind|''>('');
  const [group,setGroup]=useState<A08GroupNumber>(6);
  const [confirm,setConfirm]=useState(false);
  function submit(e:FormEvent) {e.preventDefault();if(confirm&&!disabled) save(mode,fault?{kind:fault,group}:undefined);}
  return <form className="card a08-card" onSubmit={submit}>
    <div><p className="a08-eyebrow">新一轮验收</p><h2>配置合成项目</h2></div>
    <fieldset className="a08-fieldset" disabled={disabled}>
      <legend>执行方式</legend>
      <div className="a08-options">
        {(['batch','individual'] as const).map(k=><label className="a08-option" key={k}>
          <input type="radio" name="a08-mode" value={k} checked={mode===k} onChange={()=>setMode(k)}/>
          <span><b>{a08Modes[k]}</b><small>{k==='batch'?'每组共用一次扫描，各自验收。':'计数和金额分开执行，各自留档。'}</small></span>
        </label>)}
      </div>
    </fieldset>
    <fieldset className="a08-fieldset" disabled={disabled}>
      <legend>可选：故障演练</legend>
      <div className="a08-plan-fields">
        <label className="a08-select"><span>演练情形</span><select aria-label="演练情形" value={fault} onChange={e=>{
          const v=e.target.value;
          if(v===''||Object.hasOwn(a08Faults,v)) {
            setFault(v as A08FaultKind|'');
            setGroup(v==='missing-shard'?6:1);
            setConfirm(false);
          }
        }}>
          <option value="">不注入故障</option>
          {Object.entries(a08Faults).map(([k,v])=><option key={k} value={k}>{v.name}</option>)}
        </select></label>
        {!!fault && <label className="a08-select"><span>受影响组</span><select aria-label="受影响组" value={group} disabled={fault==='missing-shard'} onChange={e=>{
          const k=Number(e.target.value) as A08GroupNumber;
          if(a08Groups.includes(k)){setGroup(k);setConfirm(false);}
        }}>{a08Groups.map(i=><option value={i} key={i}>{a08GroupCode(i)}{i===6?' · 按时间分片':''}</option>)}</select></label>}
      </div>
      {fault?<p className="a08-note">{a08Faults[fault].description}{fault==='missing-shard'?'仅 G06 含时间分片。':''}</p>:null}
    </fieldset>
    <label className="a08-confirm"><input type="checkbox" data-testid="a08-confirm-create" checked={confirm}
      onChange={e=>setConfirm(e.target.checked)} disabled={disabled}/>{inProject?'我确认新建独立的合成项目，不写入当前项目':'我确认新建独立的合成项目，不写入其他项目'}</label>
    {readOnly && <p className="a08-note">当前项目已归档。可回看现有验收，不能从此发起新的执行。</p>}
    <div className="a08-headrow">
      <p className="a08-note"><Icon name="lock" size={13}/> 只使用内置合成数据</p>
      <Button type="submit" variant="primary" disabled={disabled||!confirm} data-testid="a08-create"
        icon={<Icon name="plus" size={15}/>}>{creating?'正在保存…':'新建合成项目'}</Button>
    </div>
  </form>;
}
function RunList({snapshot,refresh}:{snapshot:ReturnType<typeof useRead<A08RunList>>;refresh:()=>void}) {
  const items=(snapshot?.data?.items??[]).filter(x=>x && a08Uuid(x.id) && a08Uuid(x.projectId) &&
    Object.hasOwn(a08States,x.state) && Object.hasOwn(a08Modes,x.mode));
  return <section className="card a08-card" aria-label="A08 运行列表">
    <div className="a08-headrow"><h2>已保存运行</h2><Button size="sm" aria-label="刷新 A08 运行列表" onClick={refresh}
      icon={<Icon name="refresh" size={14}/>}/></div>
    {!snapshot?<Skeleton lines={3}/>:snapshot.error?<p className="a08-note" role="alert">无法读取列表。可以刷新重试。</p>:
      !items.length?<p className="a08-note">还没有合成项目。开始新一轮后，从这里回到同一个保存点。</p>:
      <ul className="a08-history a08-run-list">{items.map(item=><li key={item.id}>
        <Link to={a08Path(item.projectId,item.id)}>
          <strong>{a08Modes[item.mode]} · {item.id.slice(0,8)}</strong><RunBadge run={item}/>
          <small>{item.fault && Object.hasOwn(a08Faults,item.fault.kind)?'演练 '+a08Faults[item.fault.kind].name+' · ':''}
            {formatDateTime(item.createdAt)}</small>
        </Link>
      </li>)}</ul>}
    {snapshot?.data?.limited && <p className="a08-note">仅显示最近的运行。请保留本次验收链接，以后可直接打开。</p>}
  </section>;
}
function RunBadge({run}:{run:Pick<A08Run,'state'> & Partial<Pick<A08Run,'authority'|'interrupted'>>}) {
  const tone=run.interrupted || run.authority==='revoked' || run.state==='cancelled' || run.state==='completed-with-issues'?
    'warning':run.state==='completed'?'success':'accent';
  const label=run.interrupted?'待核对中断':run.authority==='revoked'?'授权已撤回':a08States[run.state];
  return <Badge dot tone={tone}>{label}</Badge>;
}
function RunProgress({run,busy,queued,refresh,refreshing,readOnly}:{run:A08Run;busy:boolean;queued:boolean;
  refresh:()=>void;refreshing:boolean;readOnly:boolean}) {
  return <section className="card a08-card" aria-labelledby="a08-run-title">
    <div className="a08-headrow"><h2 id="a08-run-title">{a08Modes[run.mode]} <RunBadge run={run}/></h2>
      <Button size="sm" variant="ghost" onClick={refresh} data-testid="a08-refresh" disabled={refreshing||busy}
        icon={<Icon name="refresh" size={14}/>}>读取已保存状态</Button></div>
    <div className="a08-note">运行 <code>{run.id.slice(0,8)}</code> · 修订 {run.revision} · 实际扫描 {run.scans} 次{readOnly?' · 归档只读':''}</div>
    <div data-testid="a08-progress" className="a08-stack" role="status">
      <dl className="a08-progress-tiles">
        <div><dt>已通过</dt><dd>{run.passed} / 12</dd></div>
        <div><dt>未通过</dt><dd>{run.failed}</dd></div>
        <div><dt>待核验</dt><dd>{run.pending}</dd></div>
      </dl>
      <div className="a08-segments" aria-hidden="true">{run.tasks.map(t=>{
        const next=run.next?.group===t.group && run.next.metrics.includes(t.metric);
        return <span key={t.id} data-state={t.status==='pending' && next?'next':t.status}/>;
      })}</div>
      {queued?<p className="a08-note">已请求停止。等当前一步保存后，不再提交下一步。</p>:null}
    </div>
    {run.fault && <p className="a08-note">合成故障：{a08GroupCode(run.fault.group)} · {a08Faults[run.fault.kind].name}</p>}
  </section>;
}
function RunActions({run,disabled,queued,series,readOnly,advance,runAll,cancel,revoke,resume}:
  {run:A08Run;disabled:boolean;queued:boolean;series:boolean;readOnly:boolean;advance:()=>void;runAll:()=>void;
    cancel:()=>void;revoke:()=>void;resume:()=>void}) {
  const next=run.next;
  const paused=run.state==='cancelled' || run.interrupted || run.authority==='revoked';
  const final=run.state==='completed'||run.state==='completed-with-issues';
  return <section className="card a08-card" aria-label="A08 控制台">
    <div><p className="a08-eyebrow">运行控制</p><h2>按保存点推进</h2></div>
    <div className="a08-next">
      {final?<strong>本轮已结束。{run.failed?'有项目未通过，请查看对应组的原因。':'12 项各自有独立回执。'}</strong>:
        <strong>{next?a08GroupCode(next.group)+' · '+(next.action==='prepare'?'准备封存输入':next.metrics.map(m=>metricNames[m]).join(' / ')+'核验'):'无可自动推进的步骤'}</strong>}
      <span>{run.interrupted?'上次运行中断。须手动确认恢复；已保存步骤不会从头执行。':
        paused?'已保存的结果对当前动作只读。先恢复，再手动推进。':'每一步独立保存。刷新、重启或查看凭据都不会自动执行。'}</span>
    </div>
    {!readOnly&&!final && <div className="a08-actions">
      {paused?<Button variant="primary" onClick={resume} disabled={disabled} data-testid="a08-resume">
        {run.authority==='revoked'?'重新授权并恢复':run.interrupted?'核对中断并恢复':'恢复本轮'}</Button>:<>
        <Button variant="primary" disabled={disabled||!next} onClick={advance} data-testid="a08-advance">推进下一步</Button>
        <Button disabled={disabled||!next} onClick={runAll} data-testid="a08-run-series">连续推进本轮</Button>
        <Button disabled={(disabled&&!series)||queued} onClick={cancel} data-testid="a08-cancel">停止在保存点</Button>
      </>}
      {run.authority!=='revoked' && !run.interrupted && <Button variant="ghost" disabled={(disabled&&!series)||queued}
        onClick={revoke} data-testid="a08-revoke">撤回本轮授权</Button>}
    </div>}
  </section>;
}
function Reauthorize({run,pending,close,submit}:{run:A08Run;pending:boolean;close:()=>void;submit:()=>void}) {
  const [ok,setOk]=useState(false);
  const interrupted=run.interrupted;
  return <Modal open title={interrupted?'核对已中断的 A08':'重新授权本轮 A08'} onClose={close}
    description={interrupted?'只核对此次未保存操作。若准备中断，未验证的局部输入不会使用；不会自动执行下一步。':'只恢复当前合成案例，不执行下一步。'}
    footer={<><Button disabled={pending} onClick={close}>暂不恢复</Button>
      <Button variant="primary" disabled={!ok||pending} onClick={submit}>{interrupted?'确认核对并恢复':'确认重新授权'}</Button></>}>
    <div className="a08-receipt">
      <p>运行 <code>{run.id}</code> · 当前修订 {run.revision}</p>
      <label className="a08-confirm"><input type="checkbox" checked={ok} onChange={e=>setOk(e.target.checked)}/>
        {interrupted?'我确认原进程已退出，只核对本轮中断记录。':'我确认只恢复此合成项目的固定验收权限。'}</label>
    </div>
  </Modal>;
}
function GroupCard({n,run,open}:{n:A08GroupNumber;run:A08Run;open:(focus:A08Focus)=>void}) {
  const g=run.groups.find(x=>x.group===n);
  const tasks=run.tasks.filter(t=>t.group===n);
  const failure=tasks.some(x=>x.status==='failed')||g?.status==='failed';
  const passing=tasks.filter(x=>x.status==='passed').length;
  const next=run.next?.group===n;
  const state=failure?'failed':passing===2?'passed':next?'next':'pending';
  return <article className="card a08-group" data-testid={'a08-group-'+n} data-state={state}>
    <div className="a08-headrow">
      <h3><span className="a08-tag">{a08GroupCode(n)}</span>{n===6?'时间分片组':'维表 × 事实表'}</h3>
      <Badge tone={failure?'danger':passing===2?'success':next?'accent':'neutral'}>
        {failure?'需查看':passing===2?'2 项通过':next?'当前组':g?.status==='prepared'?'输入已封存':'等待准备'}
      </Badge>
    </div>
    <ul className="a08-tasklist">{tasks.map(t=><TaskRow key={t.id} task={t} open={()=>open({group:n,taskId:t.id})}/>)}</ul>
    {failure && g?.reason && <p className="a08-note">{g.reason}</p>}
    <Button size="sm" variant="ghost" disabled={!tasks.some(t=>t.status!=='pending')&&g?.status!=='prepared'}
      onClick={()=>open({group:n})} aria-label={'查看 '+a08GroupCode(n)+' 分组证据'}
      icon={<Icon name="search" size={14}/>}>查看分组证据</Button>
  </article>;
}
function TaskRow({task,open}:{task:A08Task;open:()=>void}) {
  const receipt=task.receipt;
  const value=<>
    <span><b>{metricNames[task.metric]}指标</b> <code>{task.id}</code></span>
    <TaskBadge state={task.status}/>
    <span className="a08-value" data-compared={receipt?task.status==='passed':undefined}>
      {receipt?<><b>{metricNumber(receipt.result.value,task.metric)}</b> · 预期 {metricNumber(receipt.expected.value,task.metric)}</>:
        task.status==='failed'?'没有成功回执 · 查看原因':'尚无实际结果'}
    </span>
  </>;
  return <li data-testid={'a08-task-'+task.id} data-status={task.status}>
    {task.status==='pending'?<div className="a08-task" data-state={task.status}>{value}</div>:
      <button type="button" className="a08-task a08-task-open" data-state={task.status} onClick={open}
        aria-label={'查看 '+task.id+' 核验结果'}>{value}</button>}
    </li>;
}
const materialLabels={manifest:'材料清单',expected:'独立公式与预期',ddl:'DDL 定义',rules:'治理规则',mapping:'字段映射',rowIndex:'源行坐标清单'} as const;
type MaterialKey=keyof typeof materialLabels;
type FixtureList={synthetic:true;items:{key:MaterialKey;name:string;sizeBytes:number;sha256:string}[]};
const materialPath='/engineering/a08/materials';
function FixtureMaterials() {
  const [refresh,setRefresh]=useState(0);
  const snapshot=useRead<FixtureList>(materialPath,refresh);
  const files=snapshot?.data?.synthetic===true?snapshot.data.items.filter(f=>
    Object.hasOwn(materialLabels,f.key) && /^[a-f0-9]{64}$/.test(f.sha256) && f.sizeBytes>0):[];
  return <section className="card a08-card" aria-label="合成材料与独立口径">
    <div><p className="a08-eyebrow">验收依据</p><h2>合成材料与独立口径</h2></div>
    <p className="a08-note">组号 k = 1 至 6，每组 1,000 笔，按四类均分。行金额为 100i + k 分。独立基准：总计 6,000 行、300,321,000 分。</p>
    {!snapshot?<Skeleton lines={2}/>:!files.length?<div className="a08-headrow">
      <p className="a08-note" role="alert">暂时无法校验原始材料。</p><Button size="sm" onClick={()=>setRefresh(n=>n+1)}>重查材料</Button>
    </div>:<details data-testid="a08-materials"><summary>原始文件 · DDL、规则、映射与预期</summary>
      <ul className="a08-history">
        {files.map(f=><li key={f.key}><a href={apiUrl(materialPath+'/'+encodeURIComponent(f.key))} download
          aria-label={'下载'+materialLabels[f.key]}><strong>{materialLabels[f.key]} · <code>{f.name}</code></strong>
          <span>{formatBytes(f.sizeBytes)}</span><small>SHA-256 <code>{f.sha256}</code></small></a></li>)}
      </ul>
    </details>}
    <details><summary>查看分组预期与异常规则</summary>
      <div className="a08-note">每类 250 行；第 j 类的独立金额为 12,450,000 + 25,000j + 250k 分。G06 使用两份时间分片。</div>
      <ul className="a08-faults">{Object.values(a08Faults).map(f=><li key={f.name}><strong>{f.name}</strong>：{f.description}</li>)}</ul>
    </details>
  </section>;
}
