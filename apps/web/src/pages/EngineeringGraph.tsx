import {useId,useRef,useState} from 'react';
import {inspectA08Links,type A08Graph,type A08Link,type A08Mode,type A08Workflow,type A08WorkflowSelection} from '@datapilot/contracts';
import {Link} from 'react-router-dom';
import {Button} from '../components/ui/Button';
import {a08GroupCode as code} from './A08Model';
import {awfPath} from './EngineeringWorkflowModel';
import './EngineeringGraph.css';

type Draft={selection:A08WorkflowSelection;mode:A08Mode;links:A08Link[]};
export function graphDraft(source:unknown):Draft|null{
  const row=(source as {graphDraft?:Draft}|null)?.graphDraft;
  if(!row||!Array.isArray(row.selection)||!['batch','individual'].includes(row.mode)||
    !row.selection.every(g=>g&&Array.isArray(g.metrics)&&g.metrics.length&&new Set(g.metrics).size===g.metrics.length&&
      g.metrics.every(k=>k==='amount'||k==='count')))return null;
  const graph=inspectA08Links(row.selection.map(g=>g.group),row.links).graph;
  return graph?{selection:row.selection,mode:row.mode,links:graph.links}:null;
}
const pair=(e:A08Link)=>code(e.from)+' → '+code(e.to);
const status=(w:A08Workflow|undefined,k:number)=>{
  const g=w?.groups.find(x=>x.group===k);
  if(!g)return '';
  if(g.state==='blocked'||g.state==='stale')return '需复核';
  if(g.heldBy?.length)return '等上游';
  if(g.attempts.at(-1)?.metrics.some(m=>m.status==='failed'))return '未通过';
  if(g.attempts.at(-1)?.metrics.every(m=>m.status==='passed'))return '已通过';
  return w?.next?.group===k?'当前':'待核验';
};
function GraphView({graph,w}:{graph:A08Graph;w?:A08Workflow}){
  const marker='awf-arrow-'+useId().replace(/[^a-z0-9_-]/gi,'');
  const {links,layers,order}=graph;
  const rows=Math.max(...layers.map(layer=>layer.length));
  const height=Math.max(110,rows*52+24),width=layers.length<=3?Math.max(215,layers.length*85+9):layers.length*105+20;
  const point=(k:number)=>{
    const i=layers.findIndex(r=>r.includes(k)),layer=layers[i]!;
    return {x:38+i*(width-76)/(layers.length-1),y:height/2+(layer.indexOf(k)-(layer.length-1)/2)*52,i};
  };
  return <div className="awf-flow" data-testid="graph-view">
    <div className="awf-canvas" role="region" aria-label="有向依赖图，可横向滚动" tabIndex={0}>
      <svg className={layers.length<=3?'awf-fit':undefined} width={width} height={height} viewBox={'0 0 '+width+' '+height} role="img" aria-label={'组间连线：'+links.map(pair).join('，')}>
        <defs><marker id={marker} markerWidth="6" markerHeight="6" refX="5" refY="3" orient="auto">
          <path fill="var(--accent-text)" d="M0,0L6,3L0,6Z"/></marker></defs>
        {links.map(e=>{
          const p=point(e.from),q=point(e.to);
          const x=p.x+31,X=q.x-34;
          // Long edges pass above the intermediate layer to avoid hiding a node label.
          const line=q.i===p.i+1?'M'+x+','+p.y+' C'+(x+17)+','+p.y+' '+(X-17)+','+q.y+' '+X+','+q.y:
            'M'+x+','+p.y+' Q'+(x+11)+','+p.y+' '+(x+15)+',9 L'+(X-12)+',9 Q'+(X-10)+','+q.y+' '+X+','+q.y;
          return <path key={pair(e)} d={line} markerEnd={'url(#'+marker+')'} stroke="var(--accent-text)"
            strokeWidth="1.5" opacity=".84" strokeLinejoin="round" fill="none"/>;
        })}
        {order.map(k=>{
          const p=point(k),label=status(w,k);
          return <g key={k} transform={'translate('+p.x+' '+p.y+')'} data-state={label}>
            <rect x="-31" y={w?-21:-15} width="62" height={w?42:30} rx="8"/>
            <text y={w?-3:4}>{code(k)}</text>{w&&<text className="awf-node-state" y="12">{label}</text>}
          </g>;
        })}
      </svg>
    </div>
    <p className="awf-note" data-testid="graph-order">推进顺序：{order.map(code).join(' → ')}。同层按组号，未就绪的分支暂缓。</p>
  </div>;
}
type EditorProps={members:number[];links:A08Link[];onChange:(links:A08Link[])=>void;locked:boolean};
export function GraphEditor({members,links,onChange,locked}:EditorProps){
  const [from,pickFrom]=useState(members[0]??0),[to,pickTo]=useState(members[1]??0);
  const [notice,say]=useState(''),[error,warn]=useState('');
  const start=useRef<HTMLSelectElement>(null);
  const {graph}=inspectA08Links(members,links);
  function append(list:A08Link[]){
    const result=inspectA08Links(members,list);
    if(!result.graph){warn(result.error);say('');onChange(links);return;}
    warn('');say('已加入 '+pair(list.at(-1)!)+'。');onChange(result.graph.links);
  }
  const options=members.map(n=><option key={n} value={n}>{code(n)}</option>);
  return <fieldset className="awf-fieldset awf-editor" disabled={locked} data-testid="graph-editor">
    <legend>设置组间顺序</legend>
    <p className="awf-note">上游所选指标全部通过，才可准备下游。连线不传递数据，也不改变计算口径。</p>
    {members.length<2?<p role="status" className="awf-note">请选择至少两组指标，再设置连线。</p>:<>
      <div className="awf-pair-select">
        <label>上游<select className="input" ref={start} data-testid="graph-from" value={from}
          onChange={e=>{pickFrom(Number(e.target.value));warn('');say('');}}>{options}</select></label>
        <span aria-hidden="true">→</span>
        <label>下游<select className="input" data-testid="graph-to" value={to}
          onChange={e=>{pickTo(Number(e.target.value));warn('');say('');}}>{options}</select></label>
        <Button size="sm" data-testid="graph-add" onClick={()=>append([...links,{from,to}])}>添加连线</Button>
      </div>
      {error?<p role="alert" className="awf-link-error">{error}</p>:<p className="awf-note" role="status">{notice||'先选择两端，再添加连线。未连接的组独立运行。'}</p>}
      {graph&&<GraphView graph={graph}/>}
      <div className="awf-row awf-links">{links.map(e=><Button key={pair(e)} size="sm" aria-label={'移除 '+pair(e)}
        data-testid={'graph-remove-'+e.from+'-'+e.to}
        onClick={()=>{onChange(links.filter(x=>x!==e));say('已移除 '+pair(e)+'。');warn('');start.current?.focus();}}>
        {pair(e)} <span aria-hidden="true">×</span></Button>)}</div>
      {links.length>0?<div className="awf-row">
        <Button size="sm" variant="ghost" data-testid="graph-reset" onClick={()=>{onChange([]);warn('');say('已清空连线。');start.current?.focus();}}>清空连线</Button>
      </div>:members.length===4&&<div className="awf-row">
        <Button size="sm" data-testid="graph-example" onClick={()=>{
          const [end,l,r,s]=members as [number,number,number,number];
          const next=inspectA08Links(members,[{from:s,to:l},{from:s,to:r},{from:l,to:end},{from:r,to:end}]);
          if(next.graph){onChange(next.graph.links);warn('');say('已示范先分支、再汇合。可逐条移除。');}
        }}>试用分支与汇合</Button></div>}
    </>}
  </fieldset>;
}
export function FrozenGraph({w}:{w:A08Workflow}){
  if(!w.graph)return null;
  const draft:Draft={selection:w.selection,mode:w.mode,links:w.graph.links};
  return <section className="card awf-card awf-frozen" aria-label="已冻结的连线" data-testid="graph-frozen">
    <div className="awf-edge"><div><p className="awf-overline">组间放行条件 · 已冻结</p>
      <h2>{w.graph.order.length} 个节点 · {w.graph.links.length} 条连线</h2></div>
      <Link to={awfPath} className="btn btn-secondary btn-sm" state={{graphDraft:draft}} data-testid="graph-fork">复制为新草稿</Link></div>
    <div className="awf-frozen-grid"><GraphView graph={w.graph} w={w}/>
      <div className="awf-small-stack"><p className="awf-body">上游全部通过，才可推进下游</p>
        <p className="awf-note">{w.graph.links.map(pair).join('　')}</p>
        {w.groups.filter(g=>g.heldBy?.length).map(g=><p key={g.group} className="awf-note" data-testid={'graph-hold-'+g.group}>
          {code(g.group)} 等待 {g.heldBy!.map(code).join('、')}</p>)}
        <p className="awf-note">连线控制顺序，不传递数据。上游异常时，下游回执暂不计入；恢复后仅复用自身来源仍有效的结果。</p>
        <p className="awf-note">修改会另建流程，不继承授权、输入或回执。</p>
      </div></div>
  </section>;
}
