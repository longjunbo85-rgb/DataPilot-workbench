import { useEffect, useState, type ReactNode } from 'react';
import { Badge } from '../components/ui/Badge';
import { Button } from '../components/ui/Button';
import { Icon } from '../components/Icon';
import { formatDateTime, formatTimeOnly } from '../lib/format';
import { available, gateFor, gateReason, gateReasons, sequence, titles, type Event, type Gate, type Gates, type Tool,
  type WorkflowRun, type Summary } from './WorkflowModel';

export const reasonText:Record<NonNullable<Event['reason']>,string>={
  resource:'资源未满足，本次未执行。重新采样后可手动重试该节点。',
  stale:'指标、输入或签认已变化，请回到指标核验，保存新定义后新建流程。',
  mismatch:'计算结果与独立复算有差异，后续汇总已阻断。',
  'teaching-only':'教学口径只用于对照，不可作为汇总依据。',
  'bad-input':'来源有误，请先核对指标输入。',
  unavailable:'本次读取失败，未生成有效结果。请检查本地服务后重新展开。'
};
const caption:Record<Tool,string>={
  'project.counts':'统计可用资产与指标定义。',
  'metric.verify':'逐主体核对金额和笔数。',
  'reference.summary':'基于独立结果汇总，不取比率平均。'
};
const tag=(g:Gate|undefined,now:number)=>!g || g.source==='unknown' || g.state==='unknown'?'读数未知':
  g.source==='synthetic'?'合成测试':gateReason(g,now)==='采样已过期'?'采样已过期':'本机真实';
const number=(n:number|null|undefined)=>n==null?'未知':String(n);
const size=(n:number|null|undefined)=>n==null?'未知':n<1024?n+' MiB':(n/1024).toFixed(1)+' GiB';

// Repaint at the expiry boundary without automatically resampling or dispatching.
export function useSampleClock(gates:Gates|undefined) {
  const [tick,refresh]=useState(0);
  useEffect(()=>{
    const now=Date.now();
    const ends=(gates?.gates??[]).map(g=>(g.sampledAt??0)+Math.min(g.ttlMs,15000)).filter(t=>t>now);
    const check=()=>refresh(x=>x+1);
    const timer=ends.length?window.setTimeout(check,Math.max(1,Math.min(...ends)-now)):undefined;
    window.addEventListener('focus',check);
    return ()=>{window.clearTimeout(timer);window.removeEventListener('focus',check);};
  },[gates,tick]);
  return Date.now();
}

export function Resources({data,now,tool,busy,error,refresh}:{
  data?:Gates;now:number;tool:Tool;busy:boolean;error?:string;refresh:()=>void;
}):ReactNode {
  const sample=gateFor(data,tool);
  const reason=gateReason(sample,now);
  const label=tag(sample,now);
  const remotes=data?.capabilities.filter(c=>c.state==='authorization-required')??[];
  return <aside className="card wf-card wf-resource" aria-label="资源检查" data-testid="wf-resources">
    <div className="wf-between"><h2><Icon name="activity" size={16}/> 本机资源</h2>
      <Button size="sm" variant="ghost" disabled={busy} onClick={refresh} icon={<Icon name="refresh" size={14}/>}>
        {busy?'采样中…':'重新采样'}
      </Button>
    </div>
    <div className="wf-between"><Badge dot tone={busy?'neutral':label==='本机真实'?'accent':'warning'}>{busy?'读取中':label}</Badge>
      <span>{sample?.sampledAt!=null?formatTimeOnly(new Date(sample.sampledAt).toISOString()):'暂无采样'}</span>
    </div>
    <dl className="wf-resources">
      <div><dt>并行容量</dt><dd>{number(sample?.parallelism)}</dd></div>
      <div><dt>服务内存</dt><dd>{size(sample?.rssMiB)}</dd></div>
      <div><dt>可用内存</dt><dd>{size(sample?.freeMemoryMiB)}</dd></div>
      <div><dt>可用磁盘</dt><dd>{size(sample?.freeDiskMiB)}</dd></div>
    </dl>
    <p>并行容量不是 CPU 使用率。串行执行，每次只运行一个节点。读数最多有效 15 秒，派发前会重新采样。</p>
    {error && <p className="wf-warning">未能读取本机资源，暂不派发。</p>}
    <ul aria-label="各节点资源门" className="wf-gates">
      {sequence.map(t=>{
        const why=gateReason(gateFor(data,t),now);
        return <li key={t}><span>{titles[t]}</span><strong className={why?'wf-warning':'wf-good'}>{busy?'检查中':why??'可用'}</strong></li>;
      })}
    </ul>
    <details><summary>查看执行门槛</summary>
      {sequence.map(t=>{
        const l=data?.limits[t];
        return l && <p key={t}><strong>{titles[t]}</strong>：并行容量 ≥ {l.minParallelism}，可用内存 ≥ {l.minFreeMemoryMiB} MiB，
          可用磁盘 ≥ {l.minFreeDiskMiB} MiB，服务内存 ≤ {l.maxRssMiB} MiB。</p>;
      })}
      <p>合成测试、未知或过期读数不能用于执行。</p>
    </details>
    <div className="wf-boundary"><div className="wf-inline"><Icon name="lock" size={14}/><strong>外部未授权</strong></div>
      <p>{remotes.length?remotes.map(c=>c.name).join('、')+'。':''}未连接外部系统，没有远端读数。</p>
    </div>
    {reason && sample?.source==='synthetic' && <p className="wf-warning">本次为合成测试，不能代表本机或远程状态。</p>}
  </aside>;
}

function output(e:Event|undefined,t:Tool) {
  const r=e?.result;
  if(!r) return caption[t];
  if('assetCount' in r) return r.assetCount+' 项可用资产 · '+r.metricCount+' 个指标';
  if('verified' in r) return r.subjectCount+' 个主体 · '+r.differenceCount+' 项差异 · '+r.issueCount+' 项异常';
  return '合同 '+r.contractCount+' 份 · 回款 '+r.receiptCount+' 笔';
}
export function Graph({run}:{run:WorkflowRun|null}):ReactNode {
  return <ol className="wf-dag" aria-label="工作流节点依赖" data-testid="wf-dag">
    {sequence.map((tool,i)=>{
      const receipt=run?.timeline.find(e=>e.kind==='executed' && e.tool===tool);
      const latest=run?.timeline.at(-1);
      const current=run?.nextTool===tool;
      const waiting=current && run?.state==='waiting';
      const blocked=run?.state==='blocked' && latest?.tool===tool;
      const status=receipt?'已完成':blocked?'已阻断':waiting?'等待资源':current?'待确认':
        !run?'未展开':!available(run)?'未执行':'等待前置';
      return <li key={tool} data-state={receipt?'done':blocked || waiting?'warning':current?'current':'idle'}
        aria-current={current?'step':undefined}>
        <div className="wf-between"><span className="wf-index">{receipt?<Icon name="check" size={15}/>:('0'+(i+1))}</span>
          <span className="wf-node-state">{status}</span></div>
        <h3>{titles[tool]}</h3>
        <p>{output(receipt??(blocked?latest:undefined),tool)}</p>
        <small>{i?'依赖 0'+i+' 的成功回执':'起点 · 无前置依赖'}</small>
        {i<2 && <span className="wf-edge" aria-hidden="true"><Icon name="arrowRight" size={17}/></span>}
      </li>;
    })}
  </ol>;
}

function Totals({data}:{data:Summary}):ReactNode {
  return <section className="wf-summary" data-testid="wf-summary">
    <div className="wf-between"><h3>独立汇总快照</h3><span>{data.from} 至 {data.asOf} · {data.subjectCount} 个主体</span></div>
    <dl>
      <div><dt>合同额（元）</dt><dd>{data.contractAmount}</dd><small>{data.contractCount} 份合同</small></div>
      <div><dt>回款额（元）</dt><dd>{data.receiptAmount}</dd><small>{data.receiptCount} 笔回款</small></div>
      <div><dt>合计回款率</dt><dd>{data.ratePct===null?'合同总额为零，不计算':data.ratePct+'%'}</dd>
        <small>合同额为零的主体：{data.nullRateSubjects} 个</small></div>
    </dl>
    <p>按合计回款额 ÷ 合计合同额计算，不平均各主体回款率。这是运行时快照，未签认、未发布。</p>
  </section>;
}

const eventLabel={expanded:'展开流程',executed:'已执行',waiting:'等待资源',blocked:'已阻断',stopped:'已停止'};
export function Receipts({run}:{run:WorkflowRun}):ReactNode {
  const events=run.timeline;
  const verify=events.find(e=>e.tool==='metric.verify' && e.result)?.result;
  const final=events.at(-1)?.result;
  return <>
    {!!verify && 'verified' in verify && verify.missingSignatures>0 &&
      <p className="wf-warning">有 {verify.missingSignatures} 个字段未签认，结果仅作算术核对。</p>}
    {run.state==='completed' && final && 'snapshotOnly' in final && <Totals data={final}/>}
    <div className="wf-receipts">
      <div className="wf-between"><h3>执行回执</h3><span>{events.length} 条 · 运行 {run.id.slice(0,8)}</span></div>
      <ol aria-label="执行回执">{[...events].reverse().map(e=>
        <li key={e.revision}><details>
          <summary><strong>{eventLabel[e.kind]}{e.tool && ' · '+titles[e.tool]}</strong>
            <span>{formatDateTime(e.at)} · #{e.cursor}</span></summary>
          {e.reason && <p>{reasonText[e.reason]}</p>}
          {e.result && e.tool && <p>{output(e,e.tool)}</p>}
          {e.gate && <p>当时的资源门：{e.gate.source==='local'?'本机真实':e.gate.source==='synthetic'?'合成测试':'未知'} · {e.gate.allowed?'通过':gateReasons[e.gate.reason??'unknown']}</p>}
          <p>回执指纹 <code>{e.receiptHash}</code></p>
          {e.dependencyHash && <p>前置回执 <code>{e.dependencyHash}</code></p>}
          {e.result && 'fingerprint' in e.result && <p>核验指纹 <code>{e.result.fingerprint}</code></p>}
        </details></li>)}</ol>
    </div>
  </>;
}
