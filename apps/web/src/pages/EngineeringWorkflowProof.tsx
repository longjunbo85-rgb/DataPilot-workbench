
import {useState} from 'react';
import {Link} from 'react-router-dom';
import {Icon} from '../components/Icon';
import {Button} from '../components/ui/Button';
import {Badge} from '../components/ui/Badge';
import {Modal} from '../components/ui/Modal';
import {Alert} from '../components/ui/Alert';
import {a08GroupCode,a08Groups} from './A08Model';
import {metricNames,metricNumber,TaskBadge,integerText} from './A08Evidence';
import {awfGroupState,type Awf,type AwfMetric} from './EngineeringWorkflowModel';

export function GroupGrid({w,refreshing,choose,selection,show}:{w:Awf;refreshing:boolean;selection:number[];
  choose:(group:number,on:boolean)=>void;show:(g:number)=>void}) {
  return <div className="awf-group-grid">{a08Groups.map(k=>{
    const g=w.groups.find(v=>v.group===k),code=a08GroupCode(k);
    const x=g?.attempts.at(-1);
    return <article className="awf-group-card" key={k} data-selected={!!g} data-state={g?.state??'excluded'}
      data-testid={'awf-group-'+k}>
      <div className="awf-edge">
        <h3>{code} · {k===6?'时间分片组':'维表 × 事实表'}</h3>
        {g?<Badge tone={g.state==='blocked'?'danger':g.state==='stale'?'warning':g.state==='current'?'success':'neutral'}>
          {awfGroupState[g.state]}</Badge>:<Badge>未选择</Badge>}
      </div>
      {!g?<p className="awf-note">不进入此工作流，不调用计算。</p>:<>
        {!!g.heldBy?.length&&<p className="awf-note">等待上游 {g.heldBy.map(a08GroupCode).join('、')} 通过，本组暂不计入。</p>}
        <ul className="awf-metric-list">{g.metrics.map(m=>{
          const r=x?.metrics.find(t=>t.kind===m),historical=!!r?.receipt&&(g.state==='stale'||g.state==='blocked'||!!g.heldBy?.length);
          return <li key={m} data-testid={'awf-result-'+code+'-'+m}>
            <strong>{metricNames[m]} <code>{'A08-'+code+'-'+m.toUpperCase()}</code></strong>
            {historical?<Badge tone="warning">旧回执</Badge>:r?<TaskBadge state={r.status}/>:<Badge>未核验</Badge>}
            <p className="awf-note">{r?.receipt?(historical?'原结果 ':'实际 ')+metricNumber(r.receipt.result.value,m)+
              (historical?' · 不代表当前结果':' · 预期 '+metricNumber(r.receipt.expected.value,m)):
              r?.reason??'没有实际回执'}</p>
          </li>;
        })}</ul>
        {g.reason?<p className="awf-note">{g.reason}</p>:null}
        {x&&<Button size="sm" variant="ghost" aria-label={'查看 '+code+' 依赖和回执'}
          onClick={()=>show(k)} icon={<Icon name="search" size={14}/>}>查看依赖和回执</Button>}
        {g.state==='stale'&&<label className="awf-check">
          <input type="checkbox" data-testid={'awf-rebind-'+code} disabled={refreshing}
            checked={selection.includes(k)} onChange={e=>choose(k,e.target.checked)}/>
          将 {code} 加入重跑预检
        </label>}
        {g.state==='blocked'&&<Link className="btn btn-secondary btn-sm" to={'/projects/'+encodeURIComponent(w.projectId)+'/knowledge'}>
          核对本组合成签认</Link>}
      </>}
    </article>;
  })}</div>;
}
export function GroupProof({w,number,close}:{w:Awf;number:number;close:()=>void}) {
  const g=w.groups.find(n=>n.group===number);
  const last=g?.attempts.at(-1)?.number;
  const [chosen,setChosen]=useState(last??0);
  const view=g?.attempts.find(x=>x.number===chosen);
  const historical=!!g&&(chosen!==last||g.state==='stale'||g.state==='blocked'||!!g.heldBy?.length);
  return <Modal open title={a08GroupCode(number)+' · 依赖和独立回执'} onClose={close}
    description="读取此工作流保存的版本，不会运行指标。"
    footer={<Button onClick={close} variant="primary">返回工作流</Button>}>
    <div className="awf-proof" data-testid="awf-group-proof">
      {historical?<Alert tone="warning" title="这份回执仅解释当时结果，不代表当前依赖已通过。">{g?.reason}</Alert>:null}
      {!g||!view?<p className="awf-note">没有可核对的保存记录。</p>:<>
        <label className="field"><span className="field-label">选择尝试版本</span>
          <select className="input" value={chosen} onChange={e=>setChosen(Number(e.target.value))}>
            {[...g.attempts].reverse().map(a=><option key={a.number} value={a.number}>第 {a.number} 次{a.number===last?' · 最新保存':' · 历史回看'}</option>)}
          </select></label>
        <div className="awf-pin">
          <strong>{view.prepared?'已封存本组输入':'未封存输入'} · {view.approved?'已人工确认':'未人工确认'}</strong>
          <span>输入指纹 <code>{view.fingerprint??'无可用输入'}</code></span>
          {view.prepared && <>
            <span>维表版本 <code>{view.prepared.dimension.versionId}</code></span>
            <span>事实表版本 <code>{view.prepared.fact.versionId}</code></span>
            <span>关系 <code>{view.prepared.query.relationId}</code></span>
          </>}
        </div>
        {view.metrics.map(t=><MetricProof key={t.kind} task={t} historical={historical}/>)}
      </>}
    </div>
  </Modal>;
}
function MetricProof({task,historical}:{task:AwfMetric;historical:boolean}) {
  const r=task.receipt;
  return <section className="awf-stack" data-testid={'awf-proof-'+task.kind}>
    <div className="awf-edge"><h3>{metricNames[task.kind]} · 独立回执</h3>
      {historical&&r?<Badge tone="warning">历史当时结果</Badge>:<TaskBadge state={task.status}/>}</div>
    {r?<>
      <dl className="awf-compare">
        <div className="awf-pin"><dt>{historical?'当时结果':'实际'}</dt><dd>{metricNumber(r.result.value,task.kind)}</dd></div>
        <div className="awf-pin"><dt>独立预期</dt><dd>{metricNumber(r.expected.value,task.kind)}</dd></div>
      </dl>
      <div className="awf-pin"><span>原回执 SHA-256 <code>{r.receiptHash}</code></span>
        <span>实际扫描指纹 <code>{r.scanFingerprint}</code></span>
        <span>维表 {integerText(r.trace.masterCount)} 行 · 事实表 {integerText(r.trace.detailCount)} 行 · 行位摘要 <code>{r.traceDigest}</code></span>
      </div>
      <details><summary>按类别和来源核对</summary><div className="awf-stack">
        <ul className="awf-metric-list">{r.expected.byCategory.map(c=>{
          const actual=r.result.byCategory.find(a=>a.key===c.key);
          return <li key={c.key}><strong>{c.key}</strong><span>{actual?metricNumber(actual.value,task.kind):'无数据'}</span>
            <p className="awf-note">独立预期：{metricNumber(c.value,task.kind)}</p></li>;
        })}</ul>
        <pre tabIndex={0} aria-label="原始输入版本及分片">{JSON.stringify({versionPins:r.native.versionPins,physicalParts:r.trace.physicalParts},null,2)}</pre>
      </div></details>
    </>:<p className="awf-note">{task.reason??'该指标尚无回执。'}</p>}
  </section>;
}
