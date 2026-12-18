
import {useEffect,useRef,useState,type FormEvent} from 'react';
import {Link,useLocation,useSearchParams} from 'react-router-dom';
import {inspectA08Links,type A08Link,type A08Metric,type A08Mode} from '@datapilot/contracts';
import {Icon} from '../components/Icon';
import {Alert} from '../components/ui/Alert';
import {Badge} from '../components/ui/Badge';
import {Button} from '../components/ui/Button';
import {Skeleton} from '../components/ui/Skeleton';
import {apiUrl} from '../lib/api';
import {formatDateTime} from '../lib/format';
import {a08GroupCode,a08Groups,a08Modes,a08Path,a08Uuid} from './A08Model';
import {metricNames} from './A08Evidence';
import {useRead} from './SqlPilotShared';
import {Actions,RebindPreview} from './EngineeringWorkflowControl';
import {GroupGrid,GroupProof} from './EngineeringWorkflowProof';
import {awfCount,awfHref,awfPath,awfRoot,awfState,useEngineeringWorkflow,
  type Awf,type AwfList,type AwfSelection} from './EngineeringWorkflowModel';
import './EngineeringWorkflow.css';
import {FrozenGraph,GraphEditor,graphDraft} from './EngineeringGraph';

export function EngineeringWorkflowPage(){
  const [query]=useSearchParams(),id=query.get('run'),head=useRef<HTMLHeadingElement>(null);
  useEffect(()=>{
    head.current?.closest('main')?.scrollTo(0,0);
    head.current?.focus({preventScroll:true});
  },[id]);
  return <div className="page awf">
    <header className="page-header awf-page-head"><div>
      <p className="page-eyebrow"><Icon name="workflow" size={15}/> 0.9.5 · 固定模板与自定义连线</p>
      <h1 ref={head} tabIndex={-1}>A08 固定工作流</h1>
      <p className="page-description">选择指标，按固定顺序或自定义连线逐步核验。只在新建的本机合成项目中操作。</p>
    </div>
    <Link to={a08Path(null)} className="btn btn-secondary btn-md"><Icon name="chevronLeft" size={15}/>返回原 A08 工程验收</Link>
    </header>
    {id&&!a08Uuid(id)?<Alert title="工作流编号无效" tone="warning"
      action={<Link className="btn btn-secondary btn-sm" to={awfPath}>返回列表</Link>}/>:
      <Workspace id={id} key={id??'draft'}/>}
  </div>;
}
function Workspace({id}:{id:string|null}){
  const op=useEngineeringWorkflow(id);
  const [preview,setPreview]=useState<number[]|null>(null);
  const [picked,setPicked]=useState<number[]>([]);
  const [proof,setProof]=useState<number|null>(null);
  const w=op.workflow;
  const locked=!!op.pending||!!op.busy||op.reading||!!op.readError;
  const mayRebind=w?.authority==='granted'&&w.state!=='paused'&&w.state!=='interrupted';
  const available=(w?.groups??[]).filter(g=>g.state==='stale').map(g=>g.group);
  const want=picked.filter(k=>available.includes(k)).sort((a,b)=>a-b);
  useEffect(()=>{setPicked(existing=>existing.filter(n=>w?.groups.some(g=>g.group===n&&g.state==='stale')));},[w]);
  return <>
    {op.pending&&!op.busy?<Alert tone="warning" title={op.warning||'上次请求尚未核对，请先读保存点。'}>
      <div className="awf-row"><Button size="sm" onClick={op.recover}>查询原请求</Button>
        <Button size="sm" onClick={op.replay}>按原请求取回</Button></div>
    </Alert>:op.warning?<Alert tone="warning" title={op.warning}/>:null}
    {op.notice && <Alert tone="info" title={op.notice}/>}
    {!id?<>
      <section className="card awf-lead"><div className="awf-small-stack">
        <p className="awf-overline">本地合成 · 无后台调度</p>
        <h2>按已选指标核验，不重跑无关组</h2>
        <p className="awf-body">每组先准备再核对输入。签认有变化时，原回执仍可查看，重跑只针对你重新确认的组。</p>
      </div><dl className="awf-meters">
        <div><dt>可选合成组</dt><dd>6 组</dd></div><div><dt>可选指标</dt><dd>12 项</dd></div>
        <div><dt>访问外部</dt><dd>0 次</dd></div>
      </dl></section>
      <div className="awf-head-grid"><Scope locked={locked} creating={!!op.busy} create={op.create}/><PastRuns/></div>
    </>:<>
      {op.readError&&<Alert title="无法核对工作流的保存状态" tone="warning" action={<div className="awf-row">
        <Button size="sm" onClick={op.refresh}>重新读取</Button><Link className="btn btn-secondary btn-sm" to={awfPath}>返回列表</Link>
      </div>}>{op.readError}</Alert>}
      {!w&&!op.readError?<Skeleton lines={6}/>:w&&<>
        <div className="awf-head-grid"><Summary w={w} locked={locked} refresh={op.refresh}/>
          <Actions key={w.id+':'+w.revision} w={w} disabled={locked} change={op.change}/></div>
        <FrozenGraph w={w}/>
        <section className="card awf-card" aria-label="依赖检查与部分重跑">
          <div className="awf-edge">
            <div><p className="awf-overline">依赖检查 · 保留原回执</p><h2>所选指标与来源状态</h2></div>
            <div className="awf-row">
              <a className="btn btn-secondary btn-md" data-testid="awf-evidence" download
                href={apiUrl(awfRoot+'/'+encodeURIComponent(w.id)+'/evidence/download')}><Icon name="download" size={15}/>下载工作流证据</a>
              <Button data-testid="awf-rebind-preview" variant={want.length?'primary':'secondary'} disabled={locked||!want.length||!mayRebind}
                onClick={()=>setPreview(want)}>预检{want.length?' '+want.length+' 组':'所选组'}</Button>
            </div>
          </div>
          <p className="awf-note">只有当前依赖有效的结果计为可用。需重跑的组可勾选预检，阻断的组请先核实签认。</p>
          <GroupGrid w={w} refreshing={locked||!mayRebind} selection={want} show={setProof} choose={(g,ok)=>setPicked(s=>ok?Array.from(new Set([...s,g])):s.filter(k=>k!==g))}/>
        </section>
        <div className="awf-row">
          <Link className="btn btn-secondary btn-sm" to={awfPath}>返回工作流列表</Link>
          <Link className="btn btn-secondary btn-sm" to={'/projects/'+encodeURIComponent(w.projectId)}>打开本合成项目</Link>
          <Link className="btn btn-secondary btn-sm" to={'/projects/'+encodeURIComponent(w.projectId)+'/knowledge'}>查看字段与关系签认</Link>
        </div>
        {proof!==null&&<GroupProof key={proof} w={w} number={proof} close={()=>setProof(null)}/>}
        {preview&&<RebindPreview key={w.revision+':'+preview.join(',')} w={w} groups={preview} disabled={locked||!mayRebind}
          close={()=>setPreview(null)} apply={p=>{if(p.token){setPreview(null);op.change('rebind',{groups:preview,token:p.token});}}}/>}
      </>}
    </>}
  </>;
}
const kinds=['count','amount'] as const;
function Scope({locked,creating,create}:{locked:boolean;creating:boolean;create:(items:AwfSelection[],mode:A08Mode,links?:A08Link[])=>void}){
  const all=()=>a08Groups.map(group=>({group,metrics:[...kinds]}));
  const [draft]=useState(graphDraft(useLocation().state));
  const [chosen,setChosen]=useState<AwfSelection[]>(draft?.selection??all);
  const [mode,setMode]=useState<A08Mode>(draft?.mode??'batch');
  const [linked,link]=useState(!!draft),[links,connect]=useState<A08Link[]>(draft?.links??[]);
  const members=chosen.map(s=>s.group);
  const graph=linked?inspectA08Links(members,links).graph:null;
  const allowed=!!members.length&&(!linked||!!graph);
  const [confirmed,confirm]=useState(false);
  function toggle(group:number,m:A08Metric,on:boolean){
    if(!on&&chosen.find(x=>x.group===group)?.metrics.length===1)connect(list=>list.filter(e=>e.from!==group&&e.to!==group));
    setChosen(old=>{
      const existing=old.find(s=>s.group===group)?.metrics??[];
      const next=kinds.filter(x=>x===m?on:existing.includes(x));
      return [...old.filter(x=>x.group!==group),...(next.length?[{group,metrics:next}]:[])].sort((a,b)=>a.group-b.group);
    });
    confirm(false);
  }
  function save(e:FormEvent){e.preventDefault();if(!locked&&confirmed&&allowed)create(chosen,mode,graph?.links);}
  return <form className="card awf-card" onSubmit={save}>
    <div className="awf-edge"><div><p className="awf-overline">新建 · 先锁定范围</p><h2>选择组与指标</h2></div>
      <Badge tone="accent">{chosen.length} 组 · {awfCount(chosen)} 项</Badge></div>
    {draft&&<p className="awf-note">这是新草稿。保存时另建合成项目，不带原授权或历史。</p>}
    <fieldset className="awf-fieldset" disabled={locked}><legend>执行方式</legend>
      <div className="awf-mode-pick">{(['batch','individual'] as const).map(k=><label key={k} className="awf-choice">
        <input type="radio" name="awf-mode" checked={mode===k} onChange={()=>{setMode(k);confirm(false);}}/>
        <span><b>{a08Modes[k]}</b><small>{k==='batch'?'选中两项时可共享扫描。':'只运行当前已确认的一项。'}</small></span>
      </label>)}</div>
    </fieldset>
    <div className="awf-row">
      <Button size="sm" disabled={locked||awfCount(chosen)===12} onClick={()=>{setChosen(all());confirm(false);}}>选中全部</Button>
      <Button size="sm" disabled={locked||!chosen.length} data-testid="awf-clear" onClick={()=>{setChosen([]);connect([]);confirm(false);}}>清空选择</Button>
    </div>
    <div className="awf-group-pick">{a08Groups.map(g=>{
      const label=a08GroupCode(g),checked=chosen.find(x=>x.group===g)?.metrics??[];
      return <fieldset className="awf-pin awf-fieldset" disabled={locked} key={g}>
        <legend>{label}{g===6?' · 时间分片':''}</legend>
        {kinds.map(m=><label className="awf-check" key={m}><input type="checkbox"
          data-testid={'awf-scope-'+label+'-'+m} checked={checked.includes(m)} onChange={e=>toggle(g,m,e.target.checked)}/>{metricNames[m]}指标</label>)}
      </fieldset>;
    })}</div>
    <label className="awf-choice"><input type="checkbox" data-testid="graph-enable" disabled={locked} checked={linked}
      onChange={e=>{link(e.target.checked);confirm(false);}}/><span><b>自定义连线</b><small>按组设置先后顺序，支持分支和汇合。不选时沿用固定模板。</small></span></label>
    {linked&&<GraphEditor key={members.join(',')} members={members} links={links} locked={locked} onChange={next=>{connect(next);confirm(false);}}/>}
    <label className="awf-check"><input type="checkbox" data-testid="awf-create-check" checked={confirmed}
      disabled={locked||!allowed} onChange={e=>confirm(e.target.checked)}/>我确认只新建一个合成项目，并冻结所选范围{linked?'与连线':''}</label>
    <p className="awf-note">保存后仍需要单独授权。未选择的指标不会生成执行节点。</p>
    <div className="awf-row"><Button type="submit" variant="primary" disabled={locked||!confirmed||!allowed}
      data-testid="awf-create" icon={<Icon name="plus" size={15}/>}>{creating?'正在保存…':'保存为新工作流'}</Button></div>
  </form>;
}
function PastRuns(){
  const [tick,refresh]=useState(0);
  const list=useRead<AwfList>(awfRoot,tick);
  const items=list?.data?.synthetic===true?list.data.items.filter(w=>a08Uuid(w.id)&&Object.hasOwn(awfState,w.state)):[];
  return <section className="card awf-card" aria-label="已存固定工作流">
    <div className="awf-edge"><h2>已保存工作流</h2><Button size="sm" aria-label="刷新工作流列表" onClick={()=>refresh(n=>n+1)}
      icon={<Icon name="refresh" size={14}/>}/></div>
    {!list?<Skeleton lines={3}/>:list.error?<p className="awf-note" role="alert">暂时无法读取，仍可重新查询。</p>:
      !items.length?<p className="awf-note">暂无保存记录。创建后可从这里回到同一进度，恢复不会自动执行。</p>:
      <ul className="awf-scroll-list">{items.map(w=><li key={w.id}><Link to={awfHref(w.id)}>
        <strong>{w.graph?'连线 · ':''}{a08Modes[w.mode]} · {w.id.slice(0,8)}</strong><State w={w}/>
        <small>{w.selection.length} 组 · {awfCount(w.selection)} 项 · {formatDateTime(w.updatedAt)}</small>
      </Link></li>)}</ul>}
    {list?.data?.limited&&<p className="awf-note">目前显示最近的记录；较早记录请保留工作流链接。</p>}
  </section>;
}
function State({w}:{w:Awf}){
  const revoked=w.authority==='revoked'&&w.state!=='waiting-authorization';
  const tone=revoked||w.state==='paused'||w.state==='interrupted'||w.state==='completed-with-issues'?'warning':
    w.state==='completed'?'success':w.state==='ready'?'accent':'neutral';
  return <Badge tone={tone} dot>{revoked?'授权已撤回':awfState[w.state]}</Badge>;
}
function Summary({w,locked,refresh}:{w:Awf;locked:boolean;refresh:()=>void}){
  const total=awfCount(w.selection);
  return <section className="card awf-card" aria-label="固定工作流进度">
    <div className="awf-edge"><div><p className="awf-overline">冻结范围 · {a08Modes[w.mode]}</p><h2>{w.graph?'连线 · ':''}{w.selection.length} 组 · {total} 项 <State w={w}/></h2></div>
      <Button size="sm" onClick={refresh} disabled={locked} data-testid="awf-refresh" icon={<Icon name="refresh" size={14}/>}>更新依赖状态</Button></div>
    <div role="status" data-testid="awf-progress" className="awf-stack">
      <dl className="awf-meters">
        <div><dt>依赖有效且通过</dt><dd>{w.passed} / {total}</dd></div>
        <div><dt>依赖异常（组） / 未通过（项）</dt><dd data-tone={w.failed?'danger':w.stale?'warning':undefined}>{w.stale} / {w.failed}</dd></div>
        <div><dt>实际扫描</dt><dd>{w.scans} 次</dd></div>
      </dl>
      <div className="awf-track" aria-hidden="true">{w.groups.flatMap(g=>g.metrics.map(m=>{
        const last=g.attempts.at(-1)?.metrics.find(t=>t.kind===m);
        return <span key={g.group+':'+m} data-state={g.state==='stale'||g.state==='blocked'||g.heldBy?.length?'stale':last?.status??'pending'}/>;
      }))}</div>
      <p className="awf-note">待核验 {w.pending} 项 · 保存版本 {w.revision} · 工作流 <code>{w.id.slice(0,8)}</code></p>
    </div>
  </section>;
}
