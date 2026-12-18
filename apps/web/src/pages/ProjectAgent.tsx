import type { CatalogList } from '@datapilot/contracts';
import { useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { Badge } from '../components/ui/Badge';
import { Button } from '../components/ui/Button';
import { Icon } from '../components/Icon';
import { formatDateTime, formatTimeOnly } from '../lib/format';
import { useRead } from './SqlPilotShared';
import { canStop, useAgentRun, type Definition, type Entry, type Listing, type Run } from './ProjectAgentModel';
import { AgentSelector, GrantCheck, SessionRights } from './ControlSession';
import { OfflineProbe } from './OfflineProbe';
import { useSignedContext } from './SignedContext';
import { PromptPlan } from './PromptPlan';
import { ModelLab } from './ModelLab';
import { A05Rehearsal } from './A05Rehearsal';
import { A05Readiness } from './A05Readiness';
import { ControlEvidence } from './ControlEvidence';
import './ProjectAgent.css';

const tools={'project.counts':'盘点项目','metric.verify':'复算指标'};
const states={paused:'已暂停',planned:'待获取建议',selecting:'正在选步',suggested:'待确认执行',completed:'已完成',blocked:'已阻断',stopped:'已停止'};
const events={paused:'暂停',resumed:'恢复',revoked:'撤回授权',granted:'重新授权',planned:'创建计划',selecting:'请求建议',suggested:'建议',executed:'执行',stopped:'手动停止',blocked:'已阻断'};
const reasons:Record<NonNullable<Entry['reason']>,string>={
  budget:'建议次数已用完，未执行下一步。请新建计划并调高次数上限。',
  provider:'本地选步不可用。请检查服务后新建计划。',
  'invalid-tool':'建议超出工具范围，已拒绝执行。',
  stale:'指标版本、输入或签认已变化。请重新核验并保存定义。',
  unavailable:'暂时无法读取数据，请核对项目和输入版本。',
  mismatch:'逐主体结果不一致，请到指标核验页查看差额。',
  'teaching-only':'这是教学对照，不能作为正式核验。',
  'bad-input':'来源存在问题，请检查指标核验页的异常记录。'
};
const label=(d:Definition)=>d.name+' · v'+d.revision+' · '+(d.query.mode==='contract-grain'?'合同粒度':'明细错例');
type Controls=ReturnType<typeof useAgentRun>;

function Timeline({run}:{run:Run}):ReactNode {
  return <section className="pa-log"><div className="pa-row">
    <h3>操作时间线</h3><span>{formatDateTime(run.createdAt).slice(0,10)} · {run.id.slice(0,8)}</span>
  </div><ol aria-label="操作时间线">
    {run.timeline.map((event,i)=>{
      const v=event.result;
      return <li key={i} data-kind={event.kind}><div className="pa-row">
        <strong>{events[event.kind]}{event.tool && (' · '+tools[event.tool])}
          {event.kind==='suggested' && ['paused','revoked','stopped'].includes(run.timeline[i+1]?.kind??'') &&
            <span className="pa-warn"> · 已作废</span>}</strong>
        <time dateTime={event.at}>{formatTimeOnly(event.at)}</time>
      </div>
      {v && ('assetCount' in v?<><p>可用资产 {v.assetCount} 项 · 指标定义 {v.metricCount} 个</p>
        {v.countsVersion===2?<p>单表 {v.catalog.group} · 双表 {v.catalog.pair} · 三表 {v.catalog.triple}，
          可由助手复算 {v.catalog.assistant} 个。另有 {v.catalog.history} 份只读历史。</p>:<p>旧版盘点，仅统计三表定义。</p>}</>:
        <div data-testid="pa-verification">
          <p>{v.verified?'两路计算一致':'未通过核验'} · {v.subjectCount} 个主体</p>
          <p>差异 {v.differenceCount} 项 · 输入异常 {v.issueCount} 项</p>
          {v.missingSignatures>0 && <p className="pa-warn">还有 {v.missingSignatures} 个字段未签认</p>}
          <p>核验指纹 {v.fingerprint.slice(0,12)}</p>
        </div>)}
      </li>;
    })}
  </ol><p>仅记录当时的执行结果，不替代最新核验。</p></section>;
}

function Draft({actions,projectId}:{actions:Controls;projectId:string}):ReactNode {
  const [choice,setChoice]=useState('');
  const [limit,setLimit]=useState(actions.controlled?4:2);
  const [consent,setConsent]=useState(false);
  const [offset,setOffset]=useState('');
  const [refresh,setRefresh]=useState(0);
  const list=useRead<CatalogList>('/projects/'+projectId+'/metrics/catalog?assistant=yes&limit=25'+
    (offset?'&cursor='+encodeURIComponent(offset):''),refresh);
  const counts=list?.data?.projectId===projectId?list.data.counts:null;
  const defs:Definition[]=(list?.data?.items??[]).flatMap(x=>counts&&x.projectId===projectId&&x.kind==='triple'&&
    x.assistant&&x.revision&&x.period?[{name:x.name,id:x.id,projectId,revision:x.revision,definitionHash:x.definitionHash,query:x.period}]:[]);
  const [languageLock,setLanguageLock]=useState(false);
  const frozen=!!actions.waiting || !!actions.retry || languageLock;
  const selected=defs.find(item=>item.id===choice);
  function page(offset:string) { setConsent(false);setChoice('');setOffset(offset);setRefresh(n=>n+1); }
  return <div className="pa-stack">
    <div className="pa-row"><label htmlFor="pa-field">核对范围</label>
      <Button variant="ghost" size="sm" disabled={frozen} aria-label="刷新指标定义"
        onClick={()=>page('')} icon={<Icon name="refresh" size={14}/>}/></div>
    <select id="pa-field" aria-label="核对范围" value={choice} disabled={frozen}
      onChange={e=>{setConsent(false);setChoice(e.target.value);}}>
      <option value="">仅盘点项目</option>
      {defs.map(item=><option key={item.id} value={item.id}>{'盘点后复算 · '+label(item)}</option>)}
    </select>
    {counts&&<p data-testid="pa-catalog">共 {counts.definitions} 个定义，其中 {counts.assistant} 个可由助手复算。
      单表 {counts.group} · 双表 {counts.pair}{counts.ratio?' · 双表回款率 '+counts.ratio:''} · 三表 {counts.triple} · 只读历史 {counts.history}。
      <Link to={'/projects/'+projectId+'/metrics?view=catalog'}>全部指标</Link></p>}
    {list?.error?<p className="pa-warn">指标列表读取失败，目前仅能盘点。</p>:!list?<p>正在读取指标…</p>:
      !defs.length?<p>还没有可选指标。可先到<Link to={'/projects/'+projectId+'/metrics'}>指标核验</Link>保存定义。</p>:null}
    {!!offset || list?.data?.nextCursor!=null ? <div className="pa-row">
      <Button size="sm" disabled={!offset || frozen} onClick={()=>page('')}>首批指标</Button>
      <Button size="sm" disabled={list?.data?.nextCursor==null || frozen}
        onClick={()=>page(list?.data?.nextCursor??'')}>下一批指标</Button>
    </div>:null}
    <div className="pa-scope">
      <strong>01　盘点项目</strong><p>统计已启用来源的可用资产和指标定义。</p>
      {selected && <><strong>02　复算指标</strong><p>{label(selected)}</p>
        <p>{selected.query.from} 至 {selected.query.asOf}</p></>}
    </div>
    <div className="pa-row"><label htmlFor="pa-limit">建议次数上限</label>
      <select id="pa-limit" value={limit} disabled={frozen} onChange={e=>{setConsent(false);setLimit(Number(e.target.value));}}>
        {Array.from({length:actions.controlled?8:2},(_,i)=><option key={i} value={i+1}>{i+1} 次</option>)}
      </select>
    </div>
    {limit===1 && selected?<p className="pa-warn">两步需要两次建议。此上限只够盘点，复算前会阻断。</p>:
      <p>创建后仅保存计划。每一步先取建议，再由你确认执行。</p>}
    {actions.controlled && <PromptPlan key={projectId} projectId={projectId} metric={selected} limit={limit}
      disabled={!!actions.waiting || !!actions.retry} lock={setLanguageLock} confirm={actions.confirmDraft}/>}
    {actions.controlled && <GrantCheck checked={consent} change={setConsent} disabled={frozen}/>}
    <Button variant="primary" disabled={frozen || (!!choice&&!selected) || (actions.controlled&&!consent)}
      onClick={()=>actions.create(selected,limit,consent)}>{actions.waiting==='plan'?'创建中…':'创建计划'}</Button>
  </div>;
}

function Task({run,actions}:{run:Run;actions:Controls}):ReactNode {
  const ref=run.metric;
  const definitions=useRead<{versions:Definition[]}>(ref?'/projects/'+run.projectId+'/metrics/definitions/'+encodeURIComponent(ref.definitionId):null,run.revision);
  const version=ref && definitions?.data?.versions.find(d=>d.projectId===run.projectId && d.id===ref.definitionId &&
    d.revision===ref.revision && d.definitionHash===ref.definitionHash);
  const b=run.budget;
  const last=run.timeline.at(-1);
  const done=run.timeline.filter(e=>e.kind==='executed').length;
  const tool=run.plan[done];
  const held=run.state==='paused';
  const basis=useSignedContext(run);
  const disabled=basis.blocked || !!actions.waiting || !!actions.retry || (actions.controlled && !run.lease?.canDispatch);
  const pending=run.state==='selecting';
  const isBlocked=run.state==='blocked';
  const highlight=run.state==='suggested';
  const terminal=!canStop(run);
  const text=run.state==='completed'?'已完成只读核对，未签认、未发布。':
    run.state==='stopped'?'已终止后续步骤，保留此前记录。':
    isBlocked?(last?.reason && reasons[last.reason] || '操作已阻断，请核对输入后重建计划。'):
    pending?'上次建议尚无结果。可按原请求取回，不增加新任务。':
    highlight?run.nextTool==='project.counts'?'只统计可用资产和指标数量，不读取明细。':
      '按已保存的指标版本只读复算，与独立计算逐主体比较。':
    !b.remainingCalls?'建议次数已用完。再次请求将记录预算阻断，不会执行工具。':
      '获取建议不会执行工具。确认后只运行这一步。';
  return <div className="pa-stack">
    <div className="pa-row"><strong>{run.metric?'盘点与复算':'项目盘点'}</strong>
      <Badge tone={isBlocked?'warning':run.state==='completed'?'success':terminal?'neutral':'accent'} dot>{held && !run.lease?.granted?'授权已撤回':states[run.state]}</Badge>
    </div>
    <ol className="pa-steps" aria-label="计划步骤">{run.plan.map((t,i)=>
      <li key={t} data-done={i<done} aria-current={!terminal && i===done?'step':undefined}>
        <span>{i<done?<Icon name="check" size={13}/>:i+1}</span>{tools[t]}
      </li>)}</ol>
    {ref && <div><p>{version?label(version):'指标 '+ref.definitionId.slice(0,8)+' · v'+ref.revision}</p>
      <p>{version?version.query.from+' 至 '+version.query.asOf+' · ':''}指纹 {ref.definitionHash.slice(0,10)}</p></div>}
    {basis.view}
    <div className="pa-quota" data-testid="pa-budget"><div className="pa-row">
      <span>已用建议 {b.calls} / {b.callLimit} 次</span><span>剩余 {b.remainingCalls} 次</span>
    </div><progress aria-label="已用建议次数" max={b.callLimit} value={b.calls}/>
      <p>令牌 {b.spentTokens} / {b.tokenLimit} · 预留 {b.reservedTokens} · 本地免费</p></div>
    {run.lease && !terminal && <SessionRights key={run.id+':'+run.lease.generation}
      lease={run.lease} state={run.state} completed={done} waiting={actions.waiting} control={actions.control}/>}
    {held?<Button disabled>获取建议</Button>:<div className={'pa-action'+(isBlocked?' is-blocked':highlight?' is-suggestion':'')} aria-live="polite" data-testid="pa-action">
      {!terminal && tool && <strong>{highlight?'建议执行：':'下一步：'}{tools[tool]}</strong>}
      <p>{text}</p>
      {isBlocked && run.metric && <Link to={'/projects/'+run.projectId+'/metrics'}>前往指标核验</Link>}
      {!terminal && <div className="pa-buttons">
        {highlight?<Button variant="primary" disabled={disabled} onClick={actions.execute}>
          {actions.waiting==='execute'?'执行中…':'确认执行这一步'}</Button>:
          <Button variant={b.remainingCalls || pending?'primary':'secondary'} disabled={disabled} onClick={actions.suggest}>
            {actions.waiting==='suggest'?'正在获取…':pending?'取回原建议':!b.remainingCalls?'检查预算限制':'获取建议'}</Button>}
        {!run.lease && <Button size="sm" variant="ghost" disabled={!!actions.waiting && actions.waiting!=='suggest'} onClick={actions.stop}>停止任务</Button>}
      </div>}
    </div>}
    {run.lease && <ControlEvidence key={run.id} run={run}/>}
    <Timeline run={run}/>
  </div>;
}

export function ProjectAgent({projectId}:{projectId:string}):ReactNode {
  const [controlled,setControlled]=useState(false);
  return <>
    <AgentSelector controlled={controlled} setControlled={setControlled}/>
    <AgentWorkbench key={controlled?'control':'ordinary'} projectId={projectId} controlled={controlled}/>
  </>;
}

function AgentWorkbench({projectId,controlled}:{projectId:string;controlled:boolean}):ReactNode {
  const a=useAgentRun(projectId,controlled);
  const [offset,setOffset]=useState(0);
  const [refresh,setRefresh]=useState(0);
  const list=useRead<Listing<Run>>(a.base+'?offset='+offset,refresh+a.historyKey);
  const choices=(list?.data?.items??[]).filter(item=>item.projectId===projectId && item.provider==='local' && !!item.lease===controlled);
  if(a.run && !choices.some(item=>item.id===a.run?.id)) choices.unshift(a.run);
  const current=a.run?.id??'';
  return <section className="pa" aria-label="项目核对助手" data-testid="project-agent">
    <div className="pa-row"><h3><Icon name="shield" size={15}/>{controlled?'可暂停、撤回授权':'只读核对'}</h3><Badge tone="accent" dot>本地规则</Badge></div>
    <p>{controlled?'授权仅限本任务，切换模式不等于撤权。':'只在本项目内盘点或复算。'}仅保存任务记录，不改数据、不签认、不发布、不外发。</p>
    <div className="pa-history">
      <select aria-label="项目任务记录" value={current} disabled={!!a.waiting}
        onChange={e=>void a.select(e.target.value)}>
        <option value="">新建核对计划</option>
        {choices.map(item=><option key={item.id} value={item.id}>
          {item.state==='paused' && !item.lease?.granted?'授权已撤回':states[item.state]} · {formatDateTime(item.createdAt).slice(5)} · {item.id.slice(0,6)}
        </option>)}
      </select>
      <Button variant="ghost" size="sm" disabled={!!a.waiting} aria-label="刷新任务状态" onClick={()=>{
        setRefresh(x=>x+1);if(current) void a.select(current);
      }} icon={<Icon name="refresh" size={14}/>}/>
    </div>
    {list?.error && <p className="pa-warn">读取任务记录失败，可刷新重试。</p>}
    {(!!offset || list?.data?.nextOffset!=null) && <div className="pa-row">
      <Button size="sm" disabled={!offset || !!a.waiting} onClick={()=>setOffset(Math.max(0,offset-10))}>较新记录</Button>
      <Button size="sm" disabled={list?.data?.nextOffset==null || !!a.waiting}
        onClick={()=>setOffset(list?.data?.nextOffset??0)}>较早记录</Button>
    </div>}
    {a.message && <div className="pa-message" role="status">{a.message}
      {a.retry && <div className="pa-buttons"><Button size="sm" onClick={a.retry}>重试原请求</Button>
        <Button size="sm" variant="ghost" onClick={()=>{setRefresh(x=>x+1);void a.select('');}}>返回记录</Button></div>}</div>}
    {a.waiting==='read'?<p role="status">正在刷新任务…</p>:a.run?<Task run={a.run} actions={a}/>:
      <Draft projectId={projectId} actions={a}/>}
    {!a.run && !a.waiting && !a.retry && !controlled && <>
      <OfflineProbe key={'probe:'+projectId} projectId={projectId}/>
      <ModelLab key={'lab:'+projectId} projectId={projectId}/>
      <A05Readiness key={'a05:'+projectId} projectId={projectId}/>
      <A05Rehearsal key={'a05-rehearsal:'+projectId} projectId={projectId}/>
    </>}
  </section>;
}
