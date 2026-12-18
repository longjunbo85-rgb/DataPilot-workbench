
import { Link } from 'react-router-dom';
import type { A08Group, A08Run, A08Source, A08Task } from '@datapilot/contracts';
import { Badge } from '../components/ui/Badge';
import { Alert } from '../components/ui/Alert';
import { Icon } from '../components/Icon';
import { Button } from '../components/ui/Button';
import { Modal } from '../components/ui/Modal';
import { apiUrl } from '../lib/api';
import { formatDateTime } from '../lib/format';
import { a08GroupCode, a08Root } from './A08Model';

export type A08Focus={group:number;taskId?:string};
export const metricNames={count:'计数',amount:'金额'};
export function integerText(n:string|number) {
  return String(n).replace(/\B(?=(?:\d{3})+$)/g,',');
}
export const metricNumber=(n:string|number,kind:keyof typeof metricNames)=>integerText(n)+(kind==='count'?' 行':' 分');
export function TaskBadge({state}:{state:A08Task['status']}) {
  return <Badge dot tone={state==='passed'?'success':state==='failed'?'danger':'neutral'}>
    {state==='passed'?'通过':state==='failed'?'未通过':'待核验'}
  </Badge>;
}

export function EvidenceDownload({run}: {run:A08Run}) {
  return <a className="btn btn-secondary btn-md a08-evidence-link" data-testid="a08-evidence-download"
    download href={apiUrl(a08Root+'/'+encodeURIComponent(run.id)+'/evidence/download')}>
    <Icon name="download" size={15}/>下载运行证据 JSON
  </a>;
}

export function A08EvidenceDialog({run,focus,close}:{run:A08Run;focus:A08Focus;close:()=>void}) {
  const group=run.groups.find(g=>g.group===focus.group);
  const tasks=run.tasks.filter(t=>t.group===focus.group && (!focus.taskId || t.id===focus.taskId));
  const title=a08GroupCode(focus.group)+(focus.taskId && tasks[0]?' · '+metricNames[tasks[0].metric]+'指标':' · 分组证据');
  return <Modal open title={title} description={'固定案例 · 原保存结果 · 修订 '+run.revision} onClose={close}
    footer={<><EvidenceDownload run={run}/><Button variant="primary" onClick={close}>返回验收</Button></>}>
    <div className="a08-receipt" data-testid="a08-group-proof">
      {group?.diagnostic?<Diagnostic group={group}/>:group?.reason?<Alert tone="warning" title={group.reason}/>:null}
      {tasks.map(task=><MetricProof task={task} key={task.id}/>)}
      {group && (group.fact || group.dimension)?<section>
        <h3>封存输入</h3>
        <p className="a08-note">核对固定版本和分片摘要，打开资产后请按所列版本查看。</p>
        {group.dimension && <Source projectId={run.projectId} source={group.dimension} label="维表"/>}
        {group.fact && <Source projectId={run.projectId} source={group.fact} label="事实表"/>}
        {group.relationshipId?<p className="a08-note">签认关系 <code>{group.relationshipId}</code></p>:null}
        {group.fixtureDigest?<p className="a08-note">材料摘要 <code>{group.fixtureDigest}</code></p>:null}
      </section>:null}
    </div>
  </Modal>;
}

function MetricProof({task}:{task:A08Task}) {
  const {receipt}=task;
  return <section data-testid={'a08-proof-'+task.id}>
    <div className="a08-headrow">
      <h3>{metricNames[task.metric]}指标 <code>{task.id}</code></h3>
      <TaskBadge state={task.status}/>
    </div>
    {receipt?<><dl className="a08-columns">
      <div><dt>实际</dt><dd>{metricNumber(receipt.result.value,task.metric)}</dd></div>
      <div><dt>独立预期</dt><dd>{metricNumber(receipt.expected.value,task.metric)}</dd></div>
    </dl>
    <table aria-label={metricNames[task.metric]+'按类核对'}>
      <thead><tr><th scope="col">类别</th><th scope="col">实际（{receipt.result.unit}）</th><th scope="col">预期（{receipt.result.unit}）</th></tr></thead>
      <tbody>{Array.from(new Set([...receipt.expected.byCategory,...receipt.result.byCategory].map(x=>x.key))).map(key=>{
        const actual=receipt.result.byCategory.find(x=>x.key===key)?.value;
        const expected=receipt.expected.byCategory.find(x=>x.key===key)?.value;
        return <tr key={key}>
          <th scope="row">{key}</th><td data-wrong={actual!==expected}>{actual===undefined?'无记录':integerText(actual)}</td>
          <td>{expected===undefined?'无预期':integerText(expected)}</td>
        </tr>;
      })}</tbody>
    </table>
    <details>
      <summary>规则、实际扫描和行位摘要</summary>
      <div className="a08-pin">
        <span>方式：SQLite 核算、逐行复核与独立公式对照</span>
        <span>规则 <code>{receipt.native.rule}</code> · 扫描 <code>{receipt.scanId}</code></span>
        <span>参与行：主记录 {integerText(receipt.trace.masterCount)} · 明细记录 {integerText(receipt.trace.detailCount)} · 已核对 {integerText(receipt.trace.matchedPositions)} 个行位</span>
        <span>结果指纹 <code>{receipt.result.fingerprint}</code></span>
        <span>扫描指纹 <code>{receipt.scanFingerprint}</code></span>
        <span>行位摘要 <code>{receipt.traceDigest}</code></span>
        <span>回执 SHA-256 <code>{receipt.receiptHash}</code></span>
        <span>核验时间 {formatDateTime(task.finishedAt)}</span>
      </div>
      <div><h4>实际输入版本与扫描范围</h4>
        <pre tabIndex={0} aria-label="实际输入版本与扫描范围">{JSON.stringify({
          versionPins:receipt.native.versionPins,scannedRows:receipt.native.scannedRows,physicalParts:receipt.trace.physicalParts,
          matchedPositions:receipt.trace.matchedPositions,
        },null,2)}</pre></div>
    </details></>:<div className="a08-pin">
      <strong>{task.reason??'尚无实际核验回执。'}</strong><span>未执行或未通过的组不填作 0，不计入通过结果。</span>
    </div>}
  </section>;
}
function Diagnostic({group}:{group:A08Group}) {
  const d=group.diagnostic!;
  const a=d.assessment;
  return <Alert title={group.reason??'本组未通过，未产生成功回执。'} tone="warning">
    <section>
      <p>检查阶段 <code>{d.stage}</code> · 来源 <code>{d.nativeCheck}</code> · 判定 <code>{d.nativeCode}</code></p>
      {a && <><dl className="a08-columns">
        <div><dt>定位到的实际行数</dt><dd>{integerText(a.actualRows)} 行</dd></div>
        <div><dt>定位到的实际总额</dt><dd>{a.actualAmountFen===null?'无有效金额':integerText(a.actualAmountFen)+' 分'}</dd></div>
      </dl>
      <p>{a.positionMismatches} 条行位未匹配；{a.mismatchedCategories.length?'差异类别：'+a.mismatchedCategories.join('、'):'未记录类别差异'}。</p>
      <p>总数或总额相同也不算通过，须逐类别和来源共同一致。这些数字仅用于定位异常。</p></>}
    </section>
  </Alert>;
}
function Source({source,projectId,label}:{source:A08Source;projectId:string;label:string}) {
  return <details>
    <summary>{label}{source.parts?.length?' · '+source.parts.length+' 分片':''}</summary>
    <div className="a08-pin">
      {source.table?<span>表 <code>{source.table}</code>{source.rows!==undefined?' · '+integerText(source.rows)+' 行':''}</span>:null}
      <span>资产 <code>{source.assetId}</code></span>
      <span>版本 <code>{source.versionId}</code></span>
      <span>入库批次 <code>{source.batchId}</code></span>
      {source.contentHash && <span>内容 SHA-256 <code>{source.contentHash}</code></span>}
      {source.schemaHash && <span>字段结构 SHA-256 <code>{source.schemaHash}</code></span>}
      {source.parts?.map(p=><span key={p.ordinal}>分片 {p.ordinal}{p.period?' · '+p.period:''} · {p.rows} 行 · {p.name} · <code>{p.sha256}</code></span>)}
      <Link className="a08-input-links" to={'/projects/'+encodeURIComponent(projectId)+'/assets/'+encodeURIComponent(source.assetId)}>打开本组资产与原始数据</Link>
    </div>
  </details>;
}
