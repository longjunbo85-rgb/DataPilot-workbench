import { useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { useWorkspace } from '../context/workspace';
import { Icon } from '../components/Icon';
import { Button } from '../components/ui/Button';
import { Badge } from '../components/ui/Badge';
import { Alert } from '../components/ui/Alert';
import { Skeleton } from '../components/ui/Skeleton';
import { formatDateTime } from '../lib/format';
import { useRead } from './SqlPilotShared';
import type { Definition, Listing } from './ProjectAgentModel';
import { available, gateFor, gateReason, titles, useWorkflow, validFlow,
  type Mode, type Workflow, type WorkflowRun, type Gates } from './WorkflowModel';
import { Graph, Receipts, Resources, reasonText, useSampleClock } from './WorkflowViews';
import './WorkflowPage.css';

type Ops=ReturnType<typeof useWorkflow>;
const modes:Mode[]=['draft','saved','runs'];
const labels={draft:'新建流程',saved:'已存流程',runs:'运行记录'};
const prompts={draft:'选择指标版本',saved:'选择已存流程',runs:'选择历史运行'};
const stateNames={ready:'待执行',waiting:'等待资源',blocked:'已阻断',completed:'已完成',stopped:'已停止'};
const defName=(d:Definition)=>d.name+' · v'+d.revision+' · '+(d.query.mode==='contract-grain'?'合同粒度':'明细错例');
const flowName=(w:Workflow)=>'指标 '+w.metric.definitionId.slice(0,7)+' · v'+w.metric.revision+' · '+formatDateTime(w.createdAt);
const runName=(r:WorkflowRun)=>stateNames[r.state]+' · '+formatDateTime(r.createdAt)+' · '+r.id.slice(0,7);

export function WorkflowPage():ReactNode {
  const {currentProject:project,currentProjectId,currentError}=useWorkspace();
  if(!project || project.id!==currentProjectId) return <div className="page">
    {currentError?<Alert title={currentError.message} tone="danger"/>:<Skeleton lines={4}/>}
  </div>;
  const base='/projects/'+encodeURIComponent(project.id);
  return <div className="page wf">
    <header className="page-header">
      <div><p className="page-eyebrow"><Icon name="workflow" size={15}/> 数据工程</p>
        <h1>本地核验工作流</h1>
        <p className="page-description">用已保存的回款指标建立固定三步流程。每一步由你确认，仅在当前项目内只读核对。</p>
      </div>
      <div className="page-actions"><Link to={base+'/metrics'}>前往指标核验 <Icon name="arrowRight" size={14}/></Link></div>
    </header>
    {project.status==='archived'?<Alert tone="warning" title="项目已归档，请先恢复项目。"/>:
      <Workspace key={project.id} projectId={project.id} base={base}/>}
  </div>;
}

function Workspace({projectId,base}:{projectId:string;base:string}) {
  const op=useWorkflow(projectId);
  const [refresh,setRefresh]=useState(0);
  const status=useRead<Gates>(op.base+'/gate',refresh);
  const gates=status?.data;
  const now=useSampleClock(gates);
  const tool=op.run?.nextTool??'project.counts';
  const hold=gateReason(gateFor(gates,tool),now);
  const sample=()=>setRefresh(x=>x+1);
  const locked=op.busy || !!op.pending;
  const {run,flow}=op;
  return <div className="wf-layout">
    <section className="card wf-card wf-main" aria-label="流程配置与执行">
      <div className="wf-between">
        <div className="wf-tabs" role="group" aria-label="流程视图">
          {modes.map(m=><button key={m} type="button" disabled={locked} aria-pressed={m===op.mode}
            onClick={()=>op.mode!==m && op.change(m)}>{labels[m]}</button>)}
        </div>
        <Badge tone="accent" dot>本机只读 · 手动执行</Badge>
      </div>
      <Catalog key={op.mode} op={op} projectId={projectId} base={base} locked={locked}/>
      {op.message && <p className="wf-good" role="status">{op.message}</p>}
      {op.warning && <Alert tone="warning" title={op.warning}>{op.pending && <div className="wf-inline">
        <Button size="sm" disabled={op.busy} onClick={op.lookup}>查询上次回执</Button>
        <Button size="sm" disabled={op.busy || (op.pending.kind==='execute' && !!hold)}
          onClick={()=>op.retry(gates)}>重试原请求</Button>
      </div>}</Alert>}
      <div className="wf-between"><h2>节点依赖</h2>
        <span>{run?'执行进度 '+run.timeline.filter(e=>e.kind==='executed').length+' / 3':'固定模板 · 三步串行'}</span></div>
      <Graph run={run}/>
      {flow && !run && <Expand key={flow.id} op={op} locked={locked}/>}
      {run && <>
        <Execution key={run.id+':'+run.revision} run={run} ops={op} locked={locked}
          gates={gates} hold={hold} sample={sample} base={base} sampling={!status}/>
        <Receipts run={run}/>
      </>}
    </section>
    <Resources data={gates} now={now} tool={tool} busy={!status} error={status?.error} refresh={sample}/>
  </div>;
}

function Catalog({op,projectId,base,locked}:{op:Ops;projectId:string;base:string;locked:boolean}) {
  const {mode,flow,run}=op;
  const [offset,setOffset]=useState(0);
  const [pages,setPages]=useState<number[]>([]);
  const [draft,setDraft]=useState('');
  const [nonce,setNonce]=useState(0);
  const path=mode==='draft'?base+'/metrics/definitions':mode==='saved'?op.base:op.base+'/runs';
  const response=useRead<Listing<Definition|Workflow|WorkflowRun>>(path+'?offset='+offset,nonce+op.token);
  const items=response?.data?.items??[];
  const defs=items.filter((x):x is Definition=>'definitionHash' in x && x.projectId===projectId);
  const chosen=defs.find(d=>d.id===draft);
  const options:{id:string;text:string}[]=[];
  for(const x of items) {
    if(x.projectId!==projectId) continue;
    if(mode==='draft' && 'definitionHash' in x) options.push({id:x.id,text:defName(x)});
    if(mode==='saved' && 'nodes' in x && validFlow(x,projectId)) options.push({id:x.id,text:flowName(x)});
    if(mode==='runs' && 'workflow' in x && validFlow(x.workflow,projectId)) options.push({id:x.id,text:runName(x)});
  }
  const picked=mode==='runs'?run?.id:mode==='saved'?flow?.id:draft;
  if(picked && flow && !options.some(x=>x.id===picked)) options.unshift({id:picked,text:run?runName(run):flowName(flow)});
  const info=useRead<{versions:Definition[];definition:Definition}>(flow?
    base+'/metrics/definitions/'+encodeURIComponent(flow.metric.definitionId):null,op.token);
  const def=chosen??info?.data?.versions.find(d=>d.projectId===projectId && d.id===flow?.metric.definitionId &&
    d.definitionHash===flow.metric.definitionHash && d.revision===flow.metric.revision);
  const next=response?.data?.nextOffset;
  function reload() {
    setNonce(x=>x+1);
    if(picked && mode!=='draft') void op.select(picked);else setDraft('');
  }
  return <div className="wf-picker">
    <div className="wf-form">
      <label><span>{prompts[mode]}</span>
        <select value={picked??''} disabled={locked || !options.length} onChange={e=>{
          if(mode==='draft') setDraft(e.target.value);else void op.select(e.target.value);
        }}>
          <option value="">{options.length?'请选择…':response?'暂无可选记录':'读取中…'}</option>
          {options.map(x=><option key={x.id} value={x.id}>{x.text}</option>)}
        </select>
      </label>
      <div className="wf-inline">
        <Button aria-label="刷新工作流记录" disabled={locked} icon={<Icon name="refresh" size={15}/>} onClick={reload}/>
        {mode==='draft' && <Button variant="primary" disabled={locked || !chosen}
          onClick={()=>chosen && op.create(chosen)}>保存流程</Button>}
      </div>
    </div>
    {response?.error?<p className="wf-warning">无法读取列表，请刷新记录。</p>:null}
    {response?.data && !options.length && (mode==='draft'?
      <p>请先到<Link to={base+'/metrics'}>指标核验</Link>保存一份回款指标定义。</p>:
      <p>{mode==='saved'?'还没有已保存流程。':'还没有运行记录。请在已存流程中展开一次运行。'}</p>)}
    {(offset>0 || next!=null) && <div className="wf-inline">
      <Button size="sm" disabled={locked || !offset} onClick={()=>{
        setDraft('');setOffset(pages.at(-1)??0);setPages(p=>p.slice(0,-1));}}>上一页</Button>
      <span>第 {pages.length+1} 页</span>
      <Button size="sm" disabled={locked || next==null} onClick={()=>{
        setDraft('');setPages(p=>[...p,offset]);setOffset(next??0);}}>下一页</Button>
    </div>}
    {def && <p><strong>{defName(def)}</strong>　{def.query.from} 至 {def.query.asOf}</p>}
    {flow && info?.data?.definition && info.data.definition.definitionHash!==flow.metric.definitionHash &&
      <p className="wf-warning">指标已有新版本，这份流程绑定旧版。历史结果仅供追溯。</p>}
    {flow && <details><summary>指标与模板指纹</summary>
      <p>指标版本 <code>{flow.metric.definitionId} · v{flow.metric.revision}</code></p>
      <p>指标指纹 <code>{flow.metric.definitionHash}</code></p>
      <p>流程指纹 <code>{flow.planHash}</code></p>
    </details>}
  </div>;
}

function Expand({op,locked}:{op:Ops;locked:boolean}) {
  const [checked,setChecked]=useState(false);
  return <div className="wf-actions">
    <label className="wf-consent"><input type="checkbox" checked={checked} disabled={locked}
      onChange={e=>setChecked(e.target.checked)}/>
      <span>我已核对指标版本，允许在本项目展开一次只读运行。展开不会执行任何节点。</span></label>
    <Button variant="primary" disabled={locked || !checked} onClick={()=>op.expand(checked)}>展开运行</Button>
  </div>;
}

function Execution({run,ops,locked,gates,hold,sample,sampling,base}:{
  run:WorkflowRun;ops:Ops;locked:boolean;gates?:Gates;hold:string|null;sample:()=>void;sampling:boolean;base:string;
}) {
  const [stop,setStop]=useState(false);
  const tool=run.nextTool;
  const last=run.timeline.at(-1);
  if(!available(run) || !tool) {
    if(run.state==='completed') return <div className="wf-good" role="status">三步已完成。汇总仅基于本次复算，不会写入指标或数据资产。</div>;
    if(run.state==='stopped') return <p role="status">运行已停止。既有回执保留，不会再执行后续步骤。</p>;
    return <Alert title="运行已阻断" tone="warning">
      {last?.reason?reasonText[last.reason]:'请检查输入。'} <Link to={base+'/metrics'}>查看指标核验</Link>
    </Alert>;
  }
  return <div className="wf-action-box" data-testid="wf-execute">
    {run.state==='waiting' && <Alert tone="warning" title="本次派发正在等待资源">{reasonText.resource}</Alert>}
    {stop?<div className="wf-actions">
      <p>停止后不能继续这次运行，已完成的回执会保留。</p>
      <div className="wf-inline">
        <Button disabled={locked} onClick={()=>setStop(false)}>返回</Button>
        <Button disabled={locked} variant="danger" onClick={ops.stop}>确认停止</Button>
      </div>
    </div>:<div className="wf-actions">
      <div><strong>下一步 · {titles[tool]}</strong>
        <p className={hold?'wf-warning':''}>{sampling?'正在读取资源。':hold?hold+'，暂不派发。':'只执行当前节点，下一步仍需手动确认。'}</p>
      </div>
      <div className="wf-inline">
        <Button variant="ghost" disabled={locked} onClick={()=>setStop(true)}>停止运行</Button>
        {hold && <Button disabled={sampling || locked} onClick={sample}>刷新资源</Button>}
        <Button variant="primary" disabled={locked || !!hold} onClick={()=>ops.execute(gates)}>
          {(run.state==='waiting'?'重试 · ':'执行 · ')+titles[tool]}</Button>
      </div>
    </div>}
  </div>;
}
