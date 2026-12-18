import { EtlLineageTrace } from './EtlLineageTrace';
import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { apiPost, toApiClientError } from '../lib/api';
import { formatDateTime } from '../lib/format';
import { Alert } from '../components/ui/Alert';
import { Badge } from '../components/ui/Badge';
import { Button } from '../components/ui/Button';
import { Modal } from '../components/ui/Modal';
import { Skeleton } from '../components/ui/Skeleton';
import { useRead } from './SqlPilotShared';

export const operations = {
  eq:'等于', ne:'不等于', contains:'含有', isEmpty:'是空串', notEmpty:'不是空串'
};
export type FilterOp = keyof typeof operations;
export interface Task {
  id:string; state:'draft'|'published'|'failed'; updatedAt:string; planHash:string;
  plan:{
    projectId:string; inputRows:number; completeness:'unknown'|'complete'|'incomplete';
    contentHash:string;
    inputs:Array<{fieldKey:string;knowledge:{id:string;version:number}|null}>;
    spec:{
      name:string; layer:string; assetId:string; assetVersionId:string;
      columns:Array<{source:string;as:string}>;
      aggregate?:{sum:string};
      filter:{field:string;op:FilterOp;value?:string}|null;
    };
  };
}
export interface Preview {
  mode:'preview'; taskId:string; inputRows:number; outputRows:number; columns:string[];
  rows:string[][]; truncated:boolean; resultHash:string; previewHash:string; expiresAt:string;
}
interface Attempt {
  id:string; taskId:string; status:'succeeded'|'failed'; finishedAt:string;
  inputRows:number|null; outputRows:number|null; resultHash:string|null; errorMessage:string|null;
  artifact:null|{assetId:string;versionId:string;assetName:string;contentHash:string};
  lineage:null|{inputVersionId:string;outputVersionId:string;granularity:'version'};
}
type Attempts = {items:Attempt[];nextOffset:number|null};

export async function getPreview(task:Task,signal:AbortSignal) {
  const url='/projects/'+task.plan.projectId+'/etl/tasks/'+task.id+'/preview';
  const {data}=await apiPost<Preview>(url,{}, {signal,timeoutMs:15000});
  const expected=task.plan.spec.columns.map(c=>c.as);
  if (task.plan.spec.aggregate) expected.push('记录数','金额合计');
  if (data.taskId!==task.id || data.mode!=='preview' || data.inputRows!==task.plan.inputRows ||
      data.outputRows>data.inputRows || data.rows.length>data.outputRows ||
      JSON.stringify(data.columns)!==JSON.stringify(expected) ||
      data.rows.some(r=>r.length!==data.columns.length)) throw new Error('预览与任务不一致，请重新加载');
  return data;
}

function RecordDetails({record,assetPath,projectId}:{record:Attempt;assetPath:string;projectId:string}) {
  const {artifact,lineage}=record;
  return <article className="etl-record">
    <div className="etl-between">
      <div className="etl-inline">
        <Badge tone={record.status==='succeeded'?'success':'danger'}>{artifact?'已生成':'未发布'}</Badge>
        <span className="etl-note">{formatDateTime(record.finishedAt)}</span>
        {artifact && <span>{record.inputRows} 行 → {record.outputRows} 行</span>}
      </div>
      {artifact && <Link className="etl-link" to={assetPath+artifact.assetId}>{artifact.assetName} ↗</Link>}
    </div>
    {!!record.errorMessage && <p className="etl-note">{record.errorMessage}</p>}
    <details>
      <summary>{lineage?'版本血缘与执行回执':'执行回执'}</summary>
      <dl className="etl-meta">
        <dt>执行编号</dt><dd>{record.id}</dd>
        {lineage && artifact && <>
          <dt>输入版本</dt><dd>{lineage.inputVersionId}</dd>
          <dt>产物版本</dt><dd>{lineage.outputVersionId}</dd>
          <dt>结果指纹</dt><dd>{record.resultHash}</dd>
          <dt>资产内容哈希</dt><dd>{artifact.contentHash}</dd>
          <dt>执行链</dt><dd><EtlLineageTrace key={artifact.versionId} projectId={projectId} versionId={artifact.versionId} /></dd>
        </>}
      </dl>
    </details>
  </article>;
}

export function EtlReview({task,initial,onCopy,onRefresh}:{
  task:Task;initial:Preview|null;onCopy:()=>void;onRefresh:()=>void;
}) {
  const {plan}=task;
  const {spec}=plan;
  const [preview,setPreview]=useState(initial);
  const [busy,setBusy]=useState(false);
  const [modal,setModal]=useState(false);
  const [error,setError]=useState('');
  const [complete,setComplete]=useState<Attempt|null>(null);
  const [refresh,setRefresh]=useState(0);
  const [offset,setOffset]=useState(0);
  const pending=useRef<AbortController|null>(null);
  useEffect(()=>()=>pending.current?.abort(),[]);
  const base='/projects/'+plan.projectId;
  const path=base+'/etl/tasks/'+task.id;
  const history=useRead<Attempts>(path+'/attempts?offset='+offset,refresh);
  const filter=spec.filter;
  const pins=plan.inputs.filter(item=>item.knowledge);
  async function perform(run:boolean) {
    if (pending.current || (run && !preview)) return;
    const flight=new AbortController();
    pending.current=flight;
    setBusy(true);
    setError('');
    setComplete(null);
    try {
      if (run && preview) {
        const body={confirm:true,previewHash:preview.previewHash,requestId:crypto.randomUUID()};
        const {data}=await apiPost<Attempt>(path+'/execute',body,{timeoutMs:30000,signal:flight.signal});
        if (flight.signal.aborted) return;
        if (data.taskId!==task.id || data.status!=='succeeded' || !data.artifact ||
            data.lineage?.inputVersionId!==spec.assetVersionId ||
            data.lineage.outputVersionId!==data.artifact.versionId ||
            data.resultHash!==preview.resultHash || data.outputRows!==preview.outputRows) {
          throw new Error('回执与预览不一致，请在执行记录中核对。');
        }
        setComplete(data);
      } else {
        const latest=await getPreview(task,flight.signal);
        if (!flight.signal.aborted) setPreview(latest);
      }
    } catch (e) {
      if (!flight.signal.aborted) {
        setPreview(null);
        setError(toApiClientError(e).message);
      }
    } finally {
      if (!flight.signal.aborted) {
        pending.current=null;
        setBusy(false);
        setModal(false);
        if (run) {
          setPreview(null);
          setOffset(0);
          setRefresh(n=>n+1);
          onRefresh();
        }
      }
    }
  }
  return <>
    <section className="panel etl-spec">
      <div className="etl-between">
        <div className="etl-inline">
          <Badge tone="accent">{spec.layer}</Badge><h2 className="panel-title">{spec.name}</h2>
          <span className="etl-note">{plan.inputRows} 行 · {spec.columns.length+(spec.aggregate?2:0)} 个输出字段</span>
        </div>
        <div className="etl-inline">
          <Button size="sm" onClick={onCopy} disabled={busy}>复制后调整</Button>
          <Button size="sm" variant={preview?'secondary':'primary'} onClick={()=>void perform(false)}
            disabled={busy} data-testid="etl-repreview">{busy&&!modal?'预览中…':preview?'重新预览':'预览任务'}</Button>
        </div>
      </div>
      <div className="etl-note">
        {filter?<><code>{filter.field}</code> {operations[filter.op]} {filter.value!==undefined && <code>{JSON.stringify(filter.value)}</code>}</>:'保留全部记录'}
        {' · '}输入版本 <Link to={base+'/assets/'+spec.assetId} className="etl-link">{spec.assetVersionId.slice(0,8)}</Link>
        {plan.completeness==='unknown' && ' · 未声明分片总数'}
      </div>
      {spec.aggregate && <p className="etl-note">按 {spec.columns.map(c=>c.as).join('、')} 分组，统计每组记录数，精确合计 <code>{spec.aggregate.sum}</code>。空值不累加，全空组的合计留空。</p>}
      <details>
        <summary>查看任务定义与签认口径</summary>
        <dl className="etl-meta">
          {spec.columns.map(c=><div key={c.source}><dt>{c.source}</dt><dd>{c.as}</dd></div>)}
          <dt>输入版本</dt><dd>{spec.assetVersionId}</dd>
          <dt>输入哈希</dt><dd>{plan.contentHash}</dd>
          <dt>任务指纹</dt><dd>{task.planHash}</dd>
          {pins.length?pins.map(k=><div key={k.fieldKey}><dt>{k.fieldKey}</dt><dd>签认版本 {k.knowledge!.version} · {k.knowledge!.id}</dd></div>)
            :<><dt>口径依赖</dt><dd>无已签认的字段口径</dd></>}
        </dl>
      </details>
    </section>
    {error && <Alert tone="danger" title="未取得有效结果">{error} 请先查看下方执行记录，再决定是否重试。</Alert>}
    {complete?.artifact && <Alert tone="success" title={'已生成 '+complete.outputRows+' 行，原资产未修改'}
      action={<Link className="btn btn-secondary btn-sm" data-testid="etl-output"
        to={base+'/assets/'+complete.artifact.assetId}>查看产物</Link>}>{complete.artifact.assetName}</Alert>}
    {preview && <section className="panel" aria-label="加工预览" data-testid="etl-result">
      <div className="etl-between">
        <div className="etl-inline">
          <h2 className="panel-title">预览结果</h2><Badge tone="info">尚未发布</Badge>
          <span className="etl-note">{preview.inputRows} 行 → {preview.outputRows} 行</span>
        </div>
        <Button variant="primary" disabled={busy || !preview.rows.length} data-testid="etl-execute"
          onClick={()=>setModal(true)}>正式执行</Button>
      </div>
      {preview.rows.length?<div className="data-table-wrap etl-sample" role="region" aria-label="加工样例" tabIndex={0}>
        <table className="data-table">
          <thead><tr>{preview.columns.map(c=><th key={c} scope="col">{c}</th>)}</tr></thead>
          <tbody>{preview.rows.map((row,i)=><tr key={i}>{row.map((value,j)=>
            <td key={j}>{value===''?<span className="etl-note">空串</span>:value}</td>)}</tr>)}</tbody>
        </table>
      </div>:<p className="etl-note">{preview.outputRows?'首行超过 64 KiB，无法核对预览。请减少输出列。':'没有符合条件的记录，请调整筛选。'}</p>}
      <p className="etl-note">
        {preview.truncated && '仅显示前 '+preview.rows.length+' 行。'}确认时将重新计算整张输入表。预览有效至 {formatDateTime(preview.expiresAt)}。
      </p>
      <Modal open={modal} busy={busy} title="确认生成新数据资产？" onClose={()=>setModal(false)}
        description={spec.layer+' · '+spec.name}
        footer={<><Button disabled={busy} data-initial-focus onClick={()=>setModal(false)}>返回预览</Button>
          <Button variant="primary" data-testid="etl-confirm" disabled={busy} onClick={()=>void perform(true)}>
            {busy?'正在复核并写入…':'确认生成'}</Button></>}>
        将基于输入版本 {spec.assetVersionId.slice(0,8)} 重新检查 {preview.inputRows} 行，预计生成 {preview.outputRows} 行、
        {preview.columns.length} 列。每次确认都会创建独立的新资产，不会覆盖原表或以往产物。
      </Modal>
    </section>}
    <section className="panel" aria-label="执行记录" data-testid="etl-history">
      <div className="etl-between">
        <h2 className="panel-title">执行记录</h2>
        <Button size="sm" variant="ghost" disabled={busy} onClick={()=>setRefresh(n=>n+1)}>刷新记录</Button>
      </div>
      {!history?<Skeleton lines={2}/>:history.error?<Alert tone="warning" title="无法读取回执">{history.error}</Alert>:
        history.data?.items.length?history.data.items.map(item=>
          <RecordDetails key={item.id} record={item} projectId={plan.projectId} assetPath={base+'/assets/'}/>):
          <p className="etl-note">暂无正式执行。预览不会创建产物或写入血缘。</p>}
      {(offset>0 || history?.data?.nextOffset) ? <div className="etl-inline">
        <Button size="sm" disabled={!offset} onClick={()=>setOffset(offset-50)}>上一页</Button>
        <Button size="sm" disabled={!history?.data?.nextOffset} onClick={()=>setOffset(offset+50)}>下一页</Button>
      </div>:null}
    </section>
  </>;
}
