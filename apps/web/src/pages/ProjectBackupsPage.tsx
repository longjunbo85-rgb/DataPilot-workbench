import { useEffect, useRef, useState, type ChangeEvent, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { ASSET_TYPE_LABELS, RULE_KIND_LABELS, type QualityRuleKind, type QualityRuleArgs } from '@datapilot/contracts';
import type {
  ProjectBackup,
  MetricArtifactPreflight,
  ProjectRestorePreview,
  ProjectRestoreResult
} from '@datapilot/contracts';
import { useWorkspace } from '../context/workspace';
import { ApiClientError, apiGet, apiPost, apiUpload, apiUrl, isAborted, toApiClientError } from '../lib/api';
import { formatBytes, formatDateTime, shortenId } from '../lib/format';
import { Icon } from '../components/Icon';
import { Alert } from '../components/ui/Alert';
import { Badge } from '../components/ui/Badge';
import { Button } from '../components/ui/Button';
import { EmptyState } from '../components/ui/EmptyState';
import { Modal } from '../components/ui/Modal';
import { Skeleton } from '../components/ui/Skeleton';
import { ArchivedMetricPanel, BackupCapacity, RestoreMetricSummary } from './ArchivedMetricPanel';
import { WikiPortableButton, WikiRestoreSummary } from './WikiPortable';
import { localMaterialsBackup } from '../lib/localMaterialsBackup';

const MAX_BACKUP_BYTES = 64 * 1024 * 1024;
type HistoricalPublication = {id:string;sourceProjectId:string;sourcePublicationId:string;
  name:string;publishedAt:string;revision:number;publicationHash:string;rowCount:number};

function HistoricalPublications({projectId}:{projectId:string}):ReactNode {
  const [items,setItems]=useState<HistoricalPublication[]|null>(null);
  const [error,setError]=useState<string|null>(null);
  const [revision,reload]=useState(0);
  useEffect(()=>{
    const controller=new AbortController();
    setItems(null);
    setError(null);
    void apiGet<{items:HistoricalPublication[]}>(
      '/projects/'+encodeURIComponent(projectId)+'/backup-history',{signal:controller.signal})
      .then(r=>{if(!controller.signal.aborted)setItems(r.data.items);})
      .catch((e:unknown)=>{if(!controller.signal.aborted)setError(toApiClientError(e).message);});
    return ()=>controller.abort();
  },[projectId,revision]);
  if(error) return <Alert title="无法读取历史指标归档" tone="danger">
    <p>{error}</p><Button variant="secondary" onClick={()=>reload(r=>r+1)}>重试</Button>
  </Alert>;
  if(!items?.length) return null;
  return <section className="card" aria-labelledby="backup-history-title" data-testid="backup-publication-history">
    <div className="card-header"><div className="card-title-group">
      <h2 id="backup-history-title">恢复的指标发布历史</h2><Badge tone="neutral">只读</Badge>
    </div></div>
    <div className="card-body">
      <p className="body-text">保留原项目、计算结果和校验值。导入记录不是本项目的有效签认或发布；摘要不能替代发布者身份验证。</p>
      <ul className="list">
      {items.map(item=><li key={item.id}>
        <strong>{item.name}</strong> · v{item.revision} · {formatDateTime(item.publishedAt)} · {item.rowCount} 条结果{' '}
        <span className="mono" title={item.sourceProjectId}>源项目 {shortenId(item.sourceProjectId,8)}</span>{' '}
        <a className="btn btn-ghost btn-sm" download href={apiUrl('/projects/'+encodeURIComponent(projectId)+
          '/backup-history/'+encodeURIComponent(item.id)+'/download')}>下载原始证据 JSON</a>
      </li>)}
      </ul>
    </div>
  </section>;
}

type LineagePin={assetId:string;versionId:string;contentHash:string;schemaHash:string};
type HistoricalEtl={original:{projectId:string;taskId:string;artifactId:string;kind:'single'|'join';layer:string;
  completedAt:string;outputRows:number;inputs:LineagePin[];output:LineagePin};
  sha256:string;mapped:{inputs:LineagePin[];output:LineagePin}};
function HistoricalEtlLineage({projectId}:{projectId:string}):ReactNode {
  const [items,setItems]=useState<HistoricalEtl[]>([]);
  const [error,setError]=useState<string|null>(null);
  const [retry,setRetry]=useState(0);
  useEffect(()=>{
    const controller=new AbortController();
    setError(null);
    void apiGet<{items:HistoricalEtl[]}>('/projects/'+encodeURIComponent(projectId)+'/backup-etl-lineage',
      {signal:controller.signal}).then(r=>{if(!controller.signal.aborted)setItems(r.data.items);})
      .catch((e:unknown)=>{if(!controller.signal.aborted)setError(toApiClientError(e).message);});
    return ()=>controller.abort();
  },[projectId,retry]);
  if(error)return <Alert tone="danger" title="无法读取 ETL 历史">
    <p>{error}</p><Button variant="secondary" onClick={()=>setRetry(n=>n+1)}>重试</Button>
  </Alert>;
  if(!items.length)return null;
  const group=(label:string,old:LineagePin,local:LineagePin)=><li key={label}>
    <strong>{label}</strong> · <span className="mono" title={old.versionId}>{shortenId(old.versionId,8)}</span>
    {' → '}<span className="mono" title={local.versionId}>{shortenId(local.versionId,8)}</span>{' '}
    <Link to={'/projects/'+encodeURIComponent(projectId)+'/assets/'+encodeURIComponent(local.assetId)}>打开资产</Link>
  </li>;
  return <section className="card" aria-labelledby="backup-etl-title" data-testid="backup-etl-history">
    <div className="card-header"><div className="card-title-group">
      <h2 id="backup-etl-title">恢复的 ETL 血缘</h2><Badge tone="neutral">只读</Badge>
    </div></div>
    <div className="card-body">
      <p className="body-text">箭头左侧是原项目的版本，右侧是恢复后的版本。这里不会重新执行加工任务。</p>
      {items.map(({original,mapped,sha256})=><details key={sha256}>
        <summary>{original.layer} · {original.kind==='join'?'双表关联':'单表加工'} · {original.outputRows} 条结果</summary>
        <p className="body-text" title={sha256}>原项目 {shortenId(original.projectId,8)} · {formatDateTime(original.completedAt)}</p>
        <ul className="list">
          {original.inputs.map((input,i)=>group(original.kind==='single'?'输入版本':i===0?'左表版本':'右表版本',
              input,mapped.inputs[i]!))}
          {group('输出版本',original.output,mapped.output)}
        </ul>
      </details>)}
    </div>
  </section>;
}

type HistoricalCheck = {scanned:number;rejected:number;affected:number|null;issues:number|null;stored:number;blocking:number|null};
type HistoricalQuality = {
  original:{projectId:string;id:string;completedAt:string;sourceHash:string;input:LineagePin}&(
    {kind:'check';report:HistoricalCheck}|{kind:'clean';output:LineagePin;afterReport:HistoricalCheck;canConclude:boolean|null});
  sha256:string;mapped:{input:LineagePin;output:LineagePin|null}
};
function HistoricalQualityArchive({projectId}:{projectId:string}):ReactNode {
  const [items,setItems]=useState<HistoricalQuality[]>([]);
  const [error,setError]=useState<string|null>(null);
  const [retry,setRetry]=useState(0);
  useEffect(()=>{
    const ctl=new AbortController();
    setError(null);
    void apiGet<{items:HistoricalQuality[]}>('/projects/'+encodeURIComponent(projectId)+'/backup-quality-history',
      {signal:ctl.signal}).then(({data})=>{if(!ctl.signal.aborted)setItems(data.items);})
      .catch((e:unknown)=>{if(!ctl.signal.aborted)setError(toApiClientError(e).message);});
    return ()=>ctl.abort();
  },[projectId,retry]);
  if(error)return <Alert title="无法读取质检与清洗历史" tone="danger"><p>{error}</p>
    <Button variant="secondary" onClick={()=>setRetry(n=>n+1)}>重试</Button></Alert>;
  if(!items.length)return null;
  const version=(label:string,source:LineagePin,local:LineagePin)=><li>
    {label}：<span className="mono" title={source.versionId}>{shortenId(source.versionId,8)}</span>
    {' → '}<span className="mono" title={local.versionId}>{shortenId(local.versionId,8)}</span>{' '}
    <Link to={'/projects/'+encodeURIComponent(projectId)+'/assets/'+encodeURIComponent(local.assetId)}>打开资产</Link>
  </li>;
  return <section className="card" aria-labelledby="backup-quality-title" data-testid="backup-quality-history">
    <div className="card-header"><div className="card-title-group">
      <h2 id="backup-quality-title">恢复的质检与清洗历史</h2><Badge tone="neutral">只读</Badge>
    </div></div>
    <div className="card-body">
      <p className="body-text">每次备份纳入本地最近各 25 条已完成质检和清洗，以及先前恢复的记录。只保留摘要，不含原始问题明细，不代表当前质检或签认。</p>
      {[...items].sort((a,b)=>b.original.completedAt.localeCompare(a.original.completedAt)).map(({original,mapped,sha256})=>{
        const r=original.kind==='check'?original.report:original.afterReport;
        return <details key={sha256}>
          <summary>{original.kind==='check'?'质检批次':'清洗回执'} · {formatDateTime(original.completedAt)} · {r.issues===null?'问题总数不可用':r.issues+' 项问题'}</summary>
          <p className="body-text">扫描 {r.scanned} 行 · 解析拒绝 {r.rejected} 行{r.issues===null?'。':' · 涉及 '+r.affected+' 行 · 阻断 '+r.blocking+' 项。'}</p>
          {r.issues===null?<p className="body-text">旧版未保留全量计数。仅知留存 {r.stored} 项明细，不能判断实际问题或阻断数。</p>
            :r.stored<r.issues&&<p className="body-text">原质检仅留存 {r.stored}/{r.issues} 项明细，不是完整问题清单。</p>}
          {original.kind==='clean'&&original.canConclude!==true&&<p className="body-text">原复检未能完整对账，不能据此认定清洗结果已核验通过。</p>}
          <p className="body-text" title={original.projectId}>原项目 {shortenId(original.projectId,8)} · 原记录 {shortenId(original.id,8)}</p>
          <ul className="list">
            {version('输入版本',original.input,mapped.input)}
            {original.kind==='clean'&&mapped.output&&version('清洗输出版本',original.output,mapped.output)}
          </ul>
          <p className="body-text" title={original.sourceHash}>原数据摘要 <code>{shortenId(original.sourceHash,12)}</code>{' '}
          <span title={sha256}>归档摘要 <code>{shortenId(sha256,12)}</code></span></p>
        </details>;
      })}
    </div>
  </section>;
}

type ArchivedTraining={
  projectId:string;sessionId:string;id:string;at:string;attemptCount:number;
  lessonHash:string;receiptHash:string;evidenceHash:string;finalHash:string
};
function HistoricalTrainingArchive({projectId}:{projectId:string}):ReactNode {
  const [items,setItems]=useState<ArchivedTraining[]>([]);
  const [error,setError]=useState<string|null>(null);
  const [retry,setRetry]=useState(0);
  useEffect(()=>{
    const ctl=new AbortController();
    setError(null);
    void apiGet<{items:ArchivedTraining[]}>('/projects/'+encodeURIComponent(projectId)+'/backup-training-history',
      {signal:ctl.signal}).then(({data})=>{if(!ctl.signal.aborted)setItems(data.items);})
      .catch((e:unknown)=>{if(!ctl.signal.aborted)setError(toApiClientError(e).message);});
    return ()=>ctl.abort();
  },[projectId,retry]);
  if(error)return <Alert title="无法读取实训完成回执" tone="danger"><p>{error}</p>
    <Button variant="secondary" onClick={()=>setRetry(n=>n+1)}>重试</Button></Alert>;
  if(!items.length)return null;
  return <section className="card" aria-labelledby="backup-training-title" data-testid="backup-training-history">
    <div className="card-header"><div className="card-title-group">
      <h2 id="backup-training-title">恢复的实训完成回执</h2><Badge tone="neutral">只读</Badge>
    </div></div>
    <div className="card-body">
      <p className="body-text">仅保留 A03 合成实训的已完成记录。没有答题明细、未完成进度或正式成绩，不能从这里继续答题。</p>
      {[...items].sort((a,b)=>b.at.localeCompare(a.at)).map(item=><details key={item.id}>
        <summary>A03 · {formatDateTime(item.at)} · 提交 {item.attemptCount} 次</summary>
        <p className="body-text" title={item.projectId}>原项目 {shortenId(item.projectId,8)} · 原练习 {shortenId(item.sessionId,8)}</p>
        <p className="body-text">原回执校验值<br/><code style={{overflowWrap:'anywhere'}}>{item.receiptHash}</code></p>
        <p className="body-text">教材版本校验值<br/><code style={{overflowWrap:'anywhere'}}>{item.lessonHash}</code></p>
        <p className="body-text">原复核证据校验值<br/><code style={{overflowWrap:'anywhere'}}>{item.evidenceHash}</code></p>
      </details>)}
    </div>
  </section>;
}

type ArchivedWorkflow={archiveHash:string;original:{projectId:string;workflowId:string;runId:string;completedAt:string;
  planHash:string;metric:{revision:number;definitionHash:string};subjectCount:number;
  nodes:{tool:'project.counts'|'metric.verify'|'reference.summary';at:string;receiptHash:string;resultHash:string}[]}};
const workflowNames={'project.counts':'项目盘点','metric.verify':'指标复算','reference.summary':'独立汇总'};
function HistoricalWorkflowArchive({projectId}:{projectId:string}):ReactNode {
  const [items,setItems]=useState<ArchivedWorkflow[]>([]);
  const [error,setError]=useState<string|null>(null);
  const [retry,setRetry]=useState(0);
  useEffect(()=>{
    const ctl=new AbortController();
    setError(null);
    void apiGet<{items:ArchivedWorkflow[]}>('/projects/'+encodeURIComponent(projectId)+'/backup-workflow-history',
      {signal:ctl.signal}).then(({data})=>{if(!ctl.signal.aborted)setItems(data.items);})
      .catch((e:unknown)=>{if(!ctl.signal.aborted)setError(toApiClientError(e).message);});
    return ()=>ctl.abort();
  },[projectId,retry]);
  if(error)return <Alert title="无法读取工作流完成回执" tone="danger"><p>{error}</p>
    <Button variant="secondary" onClick={()=>setRetry(n=>n+1)}>重试</Button></Alert>;
  if(!items.length)return null;
  return <section className="card" aria-labelledby="backup-workflow-title" data-testid="backup-workflow-history">
    <div className="card-header"><div className="card-title-group">
      <h2 id="backup-workflow-title">恢复的工作流完成回执</h2><Badge tone="neutral">只读</Badge>
    </div></div>
    <div className="card-body">
      <p className="body-text">仅保存原本机成功完成的核验记录与摘要。这里不能重跑、恢复调度或作为新项目的复算与签认。</p>
      {[...items].sort((a,b)=>b.original.completedAt.localeCompare(a.original.completedAt)).map(({archiveHash,original:o})=><details key={archiveHash}>
        <summary>本机三节点复核 · {formatDateTime(o.completedAt)} · {o.subjectCount} 个主体</summary>
        <p className="body-text" title={o.projectId}>原项目 {shortenId(o.projectId,8)} · 原运行 {shortenId(o.runId,8)} · 指标 v{o.metric.revision}</p>
        <ul className="list">{o.nodes.map(n=><li key={n.tool}>
          <strong>{workflowNames[n.tool]}</strong> · {formatDateTime(n.at)}<br/>
          <span>原节点回执 </span><code style={{overflowWrap:'anywhere'}}>{n.receiptHash}</code>
        </li>)}</ul>
        <p className="body-text">原计划校验值<br/><code style={{overflowWrap:'anywhere'}}>{o.planHash}</code></p>
        <p className="body-text">归档校验值<br/><code style={{overflowWrap:'anywhere'}}>{archiveHash}</code></p>
      </details>)}
    </div>
  </section>;
}

type ArchivedDraft={original:{taskId:string;savedAt:string;input:LineagePin;design:{
  columns:string[];layer:string|null;sum:string|null;filter:{field:string;op:'isEmpty'|'notEmpty'|'eq'|'ne'|'contains'}|null}};
  mapped:{input:LineagePin}};
const draftOp={'isEmpty':'为空',notEmpty:'非空',eq:'等于',ne:'不等于',contains:'包含'};
function HistoricalDraftArchive({projectId}:{projectId:string}):ReactNode {
  const [items,setItems]=useState<ArchivedDraft[]>([]);
  const [error,setError]=useState<string|null>(null);
  const [retry,setRetry]=useState(0);
  useEffect(()=>{
    const ctl=new AbortController();
    setError(null);
    void apiGet<{items:ArchivedDraft[]}>('/projects/'+encodeURIComponent(projectId)+'/backup-etl-drafts',
      {signal:ctl.signal}).then(({data})=>{if(!ctl.signal.aborted)setItems(data.items);})
      .catch((e:unknown)=>{if(!ctl.signal.aborted)setError(toApiClientError(e).message);});
    return ()=>ctl.abort();
  },[projectId,retry]);
  if(error)return <Alert title="无法读取加工草稿归档" tone="danger"><p>{error}</p>
    <Button variant="secondary" onClick={()=>setRetry(n=>n+1)}>重试</Button></Alert>;
  if(!items.length)return null;
  return <section className="card" aria-labelledby="backup-draft-title" data-testid="backup-etl-drafts">
    <div className="card-header"><div className="card-title-group">
      <h2 id="backup-draft-title">恢复的加工草稿设计</h2><Badge tone="neutral">只读</Badge>
    </div></div>
    <div className="card-body">
      <p className="body-text">可按原设计手工新建加工任务。归档不是当前预览，不恢复筛选值、任务名称或执行确认。</p>
      {items.map(({original:o,mapped})=><details key={o.taskId}>
        <summary>{o.design.sum?'分组求和':'字段选取'} · {o.design.layer??'自定义分层未迁移'} · {formatDateTime(o.savedAt)}</summary>
        <p className="body-text" style={{overflowWrap:'anywhere'}}>输入字段：{o.design.columns.join('、')}
          {o.design.sum?'；求和：'+o.design.sum:''}</p>
        {o.design.filter&&<p className="body-text" style={{overflowWrap:'anywhere'}}>筛选：{o.design.filter.field} {draftOp[o.design.filter.op]}
          {o.design.filter.op==='isEmpty'||o.design.filter.op==='notEmpty'?'':'（值未迁移，请重新填写）'}</p>}
        <p className="body-text">原任务 <span title={o.taskId}>{shortenId(o.taskId,8)}</span> · 历史输入版本{' '}
          <span title={o.input.versionId}>{shortenId(o.input.versionId,8)}</span>{' → '}
          <span title={mapped.input.versionId}>{shortenId(mapped.input.versionId,8)}</span>{' '}
          <Link to={'/projects/'+encodeURIComponent(projectId)+'/assets/'+encodeURIComponent(mapped.input.assetId)}>打开资产</Link>
        </p>
      </details>)}
    </div>
  </section>;
}

type ArchivedRule={original:{projectId:string;ruleId:string;versionId:string;version:number;kind:QualityRuleKind;
  severity:'blocking'|'warning'|'info';args:QualityRuleArgs|null;bindings:{id:string;input:LineagePin;fieldKeys:string[]}[]};
  mapped:{inputs:LineagePin[]}};
const ruleSeverity={blocking:'阻断',warning:'警告',info:'提示'};
function HistoricalRuleArchive({projectId}:{projectId:string}):ReactNode {
  const [items,setItems]=useState<ArchivedRule[]>([]);
  const [error,setError]=useState<string|null>(null);
  const [retry,setRetry]=useState(0);
  useEffect(()=>{
    const ctl=new AbortController();
    setError(null);
    void apiGet<{items:ArchivedRule[]}>('/projects/'+encodeURIComponent(projectId)+'/backup-quality-rules',
      {signal:ctl.signal}).then(({data})=>{if(!ctl.signal.aborted)setItems(data.items);})
      .catch((e:unknown)=>{if(!ctl.signal.aborted)setError(toApiClientError(e).message);});
    return ()=>ctl.abort();
  },[projectId,retry]);
  if(error)return <Alert title="无法读取质检规则归档" tone="danger"><p>{error}</p>
    <Button variant="secondary" onClick={()=>setRetry(n=>n+1)}>重试</Button></Alert>;
  if(!items.length)return null;
  return <section className="card" aria-labelledby="backup-quality-rule-title" data-testid="backup-quality-rules">
    <div className="card-header"><div className="card-title-group">
      <h2 id="backup-quality-rule-title">恢复的质检规则模板</h2><Badge tone="neutral">只读</Badge>
    </div></div>
    <div className="card-body">
      <p className="body-text">用于核对和手动重建规则。这里不会启用、覆盖或执行任何质检规则。</p>
      {items.map(({original:o,mapped})=><details key={o.versionId}>
        <summary>{RULE_KIND_LABELS[o.kind]} · 版本 {o.version} · {ruleSeverity[o.severity]}</summary>
        <p className="body-text">原规则 <span title={o.ruleId}>{shortenId(o.ruleId,8)}</span> · 原版本 <span title={o.versionId}>{shortenId(o.versionId,8)}</span></p>
        {o.args===null?<p className="body-text">此版本未携带参数。请按新项目需求重新填写。</p>:
          <p className="body-text" style={{overflowWrap:'anywhere'}}>检测字段：{o.args.fieldKeys.join('、')||'无'}
            {o.args.keyFields?.length?'；主键：'+o.args.keyFields.join('、'):''}
            {o.args.targetType?'；目标类型：'+ASSET_TYPE_LABELS[o.args.targetType]:''}</p>}
        {!o.bindings.length?<p className="body-text">此版本没有资产绑定。</p>:<ul className="list">{o.bindings.map((b,i)=><li key={b.id} style={{overflowWrap:'anywhere'}}>
          字段绑定：{b.fieldKeys.join('、')||'整表'} · <span title={b.input.versionId}>{shortenId(b.input.versionId,8)}</span>
          {' → '}<span title={mapped.inputs[i]!.versionId}>{shortenId(mapped.inputs[i]!.versionId,8)}</span>{' '}
          <Link to={'/projects/'+encodeURIComponent(projectId)+'/assets/'+encodeURIComponent(mapped.inputs[i]!.assetId)}>打开资产</Link>
        </li>)}</ul>}
      </details>)}
    </div>
  </section>;
}

type ArchivedMetric={original:{projectId:string;definitionId:string;revision:number;definitionHash:string;
  receiptId:string;verifiedAt:string;fingerprint:string;status:'blocked'|'mismatch'|'matched'|'teaching-only';
  mode:'contract-grain'|'detail-join';issueCount:number;differenceCount:number;inputs:LineagePin[]};
  mapped:{inputs:LineagePin[]}};
const metricStatus={blocked:'已阻断',mismatch:'结果不一致',matched:'复算一致','teaching-only':'教学错例'};
function HistoricalMetricArchive({projectId}:{projectId:string}):ReactNode {
  const [items,setItems]=useState<ArchivedMetric[]>([]);
  const [error,setError]=useState<string|null>(null);
  const [retry,setRetry]=useState(0);
  useEffect(()=>{
    const ctl=new AbortController();
    setError(null);
    void apiGet<{items:ArchivedMetric[]}>('/projects/'+encodeURIComponent(projectId)+'/backup-metric-history',
      {signal:ctl.signal}).then(({data})=>{if(!ctl.signal.aborted)setItems(data.items);})
      .catch((e:unknown)=>{if(!ctl.signal.aborted)setError(toApiClientError(e).message);});
    return ()=>ctl.abort();
  },[projectId,retry]);
  if(error)return <Alert title="无法读取指标核验历史" tone="danger"><p>{error}</p>
    <Button variant="secondary" onClick={()=>setRetry(n=>n+1)}>重试</Button></Alert>;
  if(!items.length)return null;
  return <section className="card" aria-labelledby="backup-metric-title" data-testid="backup-metric-history">
    <div className="card-header"><div className="card-title-group">
      <h2 id="backup-metric-title">恢复的指标核验历史</h2><Badge tone="neutral">只读</Badge>
    </div></div>
    <div className="card-body">
      <p className="body-text">保留已核验版本、原指纹和三表输入映射。历史结论不代表当前数据，不恢复指标运行、签认或发布。</p>
      {[...items].sort((a,b)=>b.original.verifiedAt.localeCompare(a.original.verifiedAt)).map(({original:o,mapped})=><details key={o.receiptId}>
        <summary>版本 {o.revision} · {metricStatus[o.status]} · {formatDateTime(o.verifiedAt)}</summary>
        <p className="body-text">原项目 <span title={o.projectId}>{shortenId(o.projectId,8)}</span> · 原定义 <span title={o.definitionId}>{shortenId(o.definitionId,8)}</span> · 原回执 <span title={o.receiptId}>{shortenId(o.receiptId,8)}</span></p>
        <p className="body-text">{o.mode==='contract-grain'?'合同粒度':'明细错例'} · {o.issueCount} 项问题 · {o.differenceCount} 项差异</p>
        <ul className="list">{o.inputs.map((source,i)=><li key={source.versionId}>
          {['主体','合同','回款'][i]}：<span className="mono" title={source.versionId}>{shortenId(source.versionId,8)}</span>
          {' → '}<span className="mono" title={mapped.inputs[i]!.versionId}>{shortenId(mapped.inputs[i]!.versionId,8)}</span>{' '}
          <Link to={'/projects/'+encodeURIComponent(projectId)+'/assets/'+encodeURIComponent(mapped.inputs[i]!.assetId)}>打开资产</Link>
        </li>)}</ul>
        <p className="body-text">原核验指纹<br/><code style={{overflowWrap:'anywhere'}}>{o.fingerprint}</code></p>
        <p className="body-text">原定义校验值<br/><code style={{overflowWrap:'anywhere'}}>{o.definitionHash}</code></p>
      </details>)}
    </div>
  </section>;
}

export function ProjectBackupsPage(): ReactNode {
  const {currentProjectId,currentProject}=useWorkspace();
  if(currentProject&&currentProjectId!==currentProject.id)return <Skeleton lines={4}/>;
  return <BackupWorkspace key={currentProjectId}/>;
}

function BackupWorkspace(): ReactNode {
  const { currentProject, currentLoading, currentError, adoptRestoredProject } = useWorkspace();
  const [backups, setBackups] = useState<ProjectBackup[]>([]);
  const [backupsLoading, setBackupsLoading] = useState(true);
  const [backupsError, setBackupsError] = useState<ApiClientError | null>(null);
  const [token, setToken] = useState(0);
  const [creating, setCreating] = useState(false);
  const [checking,setChecking]=useState(false);
  const [capacity,forecast]=useState<MetricArtifactPreflight|null>(null);
  const [estimateId,nextEstimate]=useState(0);
  const flight=useRef<AbortController|null>(null);
  useEffect(()=>()=>flight.current?.abort(),[]);
  const [createError, setCreateError] = useState<ApiClientError | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const [selectedBackup, setSelectedBackup] = useState<ProjectBackup | null>(null);
  const [restoreError, setRestoreError] = useState<ApiClientError | null>(null);
  const [restoring, setRestoring] = useState(false);
  const restoreKey = useRef(crypto.randomUUID());
  const [stored,setStored]=useState<ProjectRestorePreview|null>(null);
  const [attempt,retryStored]=useState(0);

  const [uploadName, setUploadName] = useState<string | null>(null);
  const [uploadBuffer, setUploadBuffer] = useState<ArrayBuffer | null>(null);
  const [preview, setPreview] = useState<ProjectRestorePreview | null>(null);
  const [uploadError, setUploadError] = useState<ApiClientError | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [uploadRestoring, setUploadRestoring] = useState(false);
  const uploadKey = useRef(crypto.randomUUID());
  const fileInputRef = useRef<HTMLInputElement>(null);

  const projectId = currentProject?.id ?? null;

  useEffect(()=>{
    if(!projectId||!selectedBackup)return;
    const ctl=new AbortController();
    const path='/projects/'+encodeURIComponent(projectId)+'/backups/'+encodeURIComponent(selectedBackup.id)+'/preview';
    void apiGet<ProjectRestorePreview>(path,{signal:ctl.signal,timeoutMs:90000})
      .then(({data})=>{if(!ctl.signal.aborted)setStored(data);})
      .catch((error:unknown)=>{if(!ctl.signal.aborted)setRestoreError(toApiClientError(error));});
    return ()=>ctl.abort();
  },[projectId,selectedBackup,attempt]);

  useEffect(() => {
    if (!projectId) {
      setBackups([]);
      setBackupsLoading(false);
      return;
    }
    const controller = new AbortController();
    setBackupsLoading(true);
    setBackupsError(null);
    void apiGet<{ items: ProjectBackup[] }>(
      `/projects/${encodeURIComponent(projectId)}/backups`,
      { signal: controller.signal }
    )
      .then((result) => {
        if (!controller.signal.aborted) {
          setBackups(result.data.items);
        }
      })
      .catch((error: unknown) => {
        if (!isAborted(error)) {
          setBackupsError(toApiClientError(error));
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setBackupsLoading(false);
        }
      });
    return () => controller.abort();
  }, [projectId, token]);

  if (currentLoading && !currentProject) {
    return (
      <div className="page">
        <Skeleton lines={4} />
      </div>
    );
  }

  if (!currentProject) {
    return (
      <div className="page">
        <Alert tone="danger" title="项目无法打开">
          <p>{currentError?.message ?? '项目不存在。'}</p>
        </Alert>
        <EmptyState
          icon="projects"
          title="没有可备份的项目"
          action={
            <Link to="/" className="btn btn-secondary btn-md">
              返回项目列表
            </Link>
          }
        />
      </div>
    );
  }

  const project = currentProject;

  const createBackup = async (scope: 'project' | 'configuration' | 'project-light' | 'preflight'): Promise<void> => {
    if(flight.current)return;
    const ctl=new AbortController();
    flight.current=ctl;
    if(scope==='preflight')setChecking(true);else setCreating(true);
    setCreateError(null);
    setMessage(null);
    const base='/projects/'+encodeURIComponent(project.id)+'/backups';
    const options={signal:ctl.signal,timeoutMs:90000};
    try {
      if(scope!=='configuration'){
        const {data}=await apiGet<MetricArtifactPreflight>(base+'/preflight',options);
        if(ctl.signal.aborted)return;
        forecast(data);nextEstimate(n=>n+1);
        if(scope==='preflight'||(scope==='project'&&!data.completeAllowed))return;
        if(scope==='project-light'&&(!capacity||!data.omitted.length||
          JSON.stringify(capacity.omitted)!==JSON.stringify(data.omitted)))
          throw Error('省略清单发生变化。请核对新清单，再确认创建精简包。');
      }
      const result=await apiPost<ProjectBackup>(base+'?scope='+scope,{},options);
      if(ctl.signal.aborted)return;
      const title=scope==='configuration'?'配置':scope==='project-light'?'精简项目':'项目';
      setMessage(title+'备份已创建：'+result.data.fileName);
      setToken(value=>value+1);
    } catch (error) {
      if(!ctl.signal.aborted)setCreateError(toApiClientError(error));
    } finally {
      if(!ctl.signal.aborted){setCreating(false);setChecking(false);flight.current=null;}
    }
  };

  const openRestore = (backup: ProjectBackup): void => {
    restoreKey.current = crypto.randomUUID();
    setRestoreError(null);
    setStored(null);
    setSelectedBackup(backup);
  };

  const restoreStored = async (): Promise<void> => {
    if (!selectedBackup||!stored||restoring) {
      return;
    }
    setRestoring(true);
    setRestoreError(null);
    try {
      const result = await apiPost<ProjectRestoreResult>(
        `/projects/${encodeURIComponent(project.id)}/backups/${encodeURIComponent(
          selectedBackup.id
        )}/restore`,
        {},
        { timeoutMs:90000,headers: { 'idempotency-key': restoreKey.current } }
      );
      setSelectedBackup(null);
      adoptRestoredProject(result.data.project);
    } catch (error) {
      setRestoreError(toApiClientError(error));
    } finally {
      setRestoring(false);
    }
  };

  const handleFile = async (event: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) {
      return;
    }
    setUploadError(null);
    setPreview(null);
    setUploadBuffer(null);
    setUploadName(file.name);
    if (file.size > MAX_BACKUP_BYTES) {
      setUploadError(
        new ApiClientError('BACKUP_TOO_LARGE', '备份文件超过 64 MiB 上传限制', {
          traceId: '—',
          retryable: false
        })
      );
      return;
    }
    setPreviewing(true);
    try {
      const buffer = await file.arrayBuffer();
      const result = await apiUpload<ProjectRestorePreview>('/projects/restores/preview',buffer,{timeoutMs:90000});
      uploadKey.current = crypto.randomUUID();
      setUploadBuffer(buffer);
      setPreview(result.data);
    } catch (error) {
      setUploadError(toApiClientError(error));
    } finally {
      setPreviewing(false);
    }
  };

  const restoreUpload = async (): Promise<void> => {
    if (!uploadBuffer) {
      return;
    }
    setUploadRestoring(true);
    setUploadError(null);
    try {
      const result = await apiUpload<ProjectRestoreResult>('/projects/restores', uploadBuffer, {
        timeoutMs:90000,headers: { 'idempotency-key': uploadKey.current }
      });
      setPreview(null);
      setUploadBuffer(null);
      setUploadName(null);
      adoptRestoredProject(result.data.project);
    } catch (error) {
      setUploadError(toApiClientError(error));
    } finally {
      setUploadRestoring(false);
    }
  };

  return (
    <div className="page backups-page">
      <header className="page-header">
        <div>
          <p className="eyebrow">
            <Link to={`/projects/${project.id}`} className="eyebrow-link">
              项目 / {project.name}
            </Link>{' '}
            / 备份与恢复
          </p>
          <h1>备份与恢复</h1>
          <p className="page-description">
            项目备份可以带原始文件，不是匿名摘要。选「仅备份配置」只保存项目设置，不保存表格。恢复预览不改原项目；确认后另建项目，旧定义与回执只作历史记录。
          </p>
        </div>
        <div className="page-actions">
          <Link to={`/projects/${project.id}`} className="btn btn-secondary btn-md">
            <Icon name="chevronLeft" size={14} />
            返回概览
          </Link>
          <Button variant="secondary" onClick={() => void createBackup('configuration')}
            disabled={creating||checking} data-testid="create-config-backup">
            仅备份配置
          </Button>
          <WikiPortableButton base={'/projects/'+project.id} id={project.id} disabled={project.status==='archived'||checking||creating}
            done={()=>setToken(t=>t+1)}/>
          <Button variant="secondary" disabled={checking||creating} onClick={()=>void createBackup('preflight')}
            data-testid="check-backup-capacity">{checking?'估算中…':'估算容量与精简'}</Button>
          <Button
            variant="primary"
            icon={<Icon name="archive" size={14} />}
            onClick={() => void createBackup('project')}
            disabled={creating||checking||capacity?.completeAllowed===false}
            data-testid="create-backup"
          >
            {creating ? '备份中…' : '创建备份'}
          </Button>
        </div>
      </header>

      {capacity&&<BackupCapacity key={estimateId} data={capacity} busy={creating||checking}
        refresh={()=>void createBackup('preflight')} light={()=>void createBackup('project-light')}/>}
      {message ? (
        <Alert tone="success" title="备份完成">
          <p className="am-alert">{message}</p>
        </Alert>
      ) : null}
      {createError ? (
        <Alert tone="danger" title="备份失败">
          <p>{createError.message}</p>
          <p className="mono text-xs">
            code={createError.code} · traceId={createError.traceId}
          </p>
        </Alert>
      ) : null}

      <section className="card" aria-labelledby="backup-list-title">
        <div className="card-header">
          <div className="card-title-group">
            <h2 id="backup-list-title">历史备份</h2>
            <span className="card-subtitle">{backups.length} 个备份</span>
          </div>
          <Button
            variant="ghost"
            size="sm"
            aria-label="刷新备份列表"
            icon={<Icon name="refresh" size={13} />}
            onClick={() => setToken((value) => value + 1)}
          />
        </div>
        <div className="card-body card-body-flush">
          {backupsLoading ? (
            <div className="card-pad">
              <Skeleton lines={3} />
            </div>
          ) : backupsError ? (
            <div className="card-pad">
              <Alert tone="warning" title="备份列表读取失败">
                <p>{backupsError.message}</p>
              </Alert>
            </div>
          ) : backups.length === 0 ? (
            <EmptyState
              icon="archive"
              title="还没有项目备份"
              description="创建备份后可下载 ZIP，或恢复为一个新的独立项目。"
            />
          ) : (
            <div className="backup-list">
              {backups.map((backup) => (
                <div className="backup-row" key={backup.id} data-testid={`backup-row-${backup.id}`}>
                  <span className="backup-icon" aria-hidden="true">
                    <Icon name="archive" size={16} />
                  </span>
                  <span className="backup-main">
                    <span className="backup-name mono">{backup.fileName}</span>
                    <span className="backup-meta">
                      {formatDateTime(backup.createdAt)}
                      <span className="project-meta-sep" aria-hidden="true" />
                      rev {backup.projectRevision}
                      <span className="project-meta-sep" aria-hidden="true" />
                      {formatBytes(backup.sizeBytes)}
                      <span className="project-meta-sep" aria-hidden="true" />
                      <span className="mono" title={backup.sha256}>
                        sha256 {shortenId(backup.sha256, 10)}
                      </span>
                    </span>
                  </span>
                  <span className="backup-actions">
                    <a
                      className="btn btn-ghost btn-sm"
                      href={apiUrl(
                        `/projects/${project.id}/backups/${backup.id}/download`
                      )}
                      download={backup.fileName}
                      data-testid={`download-backup-${backup.id}`}
                    >
                      <Icon name="download" size={13} />
                      下载
                    </a>
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => openRestore(backup)}
                      data-testid={`restore-backup-${backup.id}`}
                    >
                      恢复
                    </Button>
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
        <p className="card-footnote">
          不包含模型密钥、数据库密码、SSH 私钥、全局配置或缓存。{localMaterialsBackup}历史指标发布和 ETL 血缘仅供查阅，旧授权和可执行指标不会迁入。精简包会列明省略的分组、双表主从及回款率定义与回执；旧包不补录缺失历史。请核对恢复预览。
        </p>
      </section>

      <ArchivedMetricPanel base={'/projects/'+encodeURIComponent(project.id)} archived={project.status==='archived'}/>
      <HistoricalPublications key={project.id} projectId={project.id} />
      <HistoricalEtlLineage key={'etl-'+project.id} projectId={project.id} />
      <HistoricalQualityArchive key={'quality-'+project.id} projectId={project.id} />
      <HistoricalRuleArchive key={'quality-rules-'+project.id} projectId={project.id} />
      <HistoricalDraftArchive key={'etl-drafts-'+project.id} projectId={project.id} />
      <HistoricalTrainingArchive key={'training-'+project.id} projectId={project.id} />
      <HistoricalWorkflowArchive key={'workflow-'+project.id} projectId={project.id} />
      <HistoricalMetricArchive key={'metric-'+project.id} projectId={project.id} />

      <section className="card" aria-labelledby="upload-title">
        <div className="card-header">
          <div className="card-title-group">
            <h2 id="upload-title">从备份文件恢复</h2>
            <Badge tone="neutral">恢复预览</Badge>
          </div>
        </div>
        <div className="card-body">
          <p className="body-text">
            选择由 DataPilot 创建的 ZIP 备份。系统会先校验格式、路径、文件哈希与大小，预览确认后才创建新项目。
          </p>
          <div className="upload-zone">
            <input
              ref={fileInputRef}
              type="file"
              accept=".zip,application/zip"
              className="sr-only"
              aria-label="选择项目备份文件"
              onChange={(event) => void handleFile(event)}
              data-testid="backup-file-input"
            />
            <Button
              variant="secondary"
              icon={<Icon name="upload" size={14} />}
              onClick={() => fileInputRef.current?.click()}
              disabled={previewing || uploadRestoring}
            >
              {previewing ? '校验中…' : '选择 ZIP 备份'}
            </Button>
            <span className="upload-hint">
              {uploadName ?? '含资产包最大 64 MiB，普通包最大 20 MiB；仅接受 DataPilot 格式 v1'}
            </span>
          </div>

          {uploadError ? (
            <Alert tone="danger" title="备份无法恢复">
              <p>{uploadError.message}</p>
              <p className="mono text-xs">
                code={uploadError.code} · traceId={uploadError.traceId}
              </p>
            </Alert>
          ) : null}

          {preview ? (
            <div className="restore-preview" data-testid="restore-preview">
              <div className="restore-preview-head">
                <span>
                  <strong>{preview.projectName}</strong>
                  <span className="restore-preview-meta">
                    格式 v{preview.formatVersion} · schema v{preview.schemaVersion} ·{' '}
                    {preview.fileCount} 个文件 · {formatBytes(preview.totalBytes)}
                  </span>
                </span>
                <Button
                  variant="primary"
                  onClick={() => void restoreUpload()}
                  disabled={uploadRestoring}
                  data-testid="confirm-restore-upload"
                >
                  {uploadRestoring ? '恢复中…' : '恢复为新项目'}
                </Button>
              </div>
              <p className="body-text">
                恢复后项目名称：<strong>{preview.suggestedName}</strong>
                {preview.nameConflict ? '（原名称已存在，已自动避让）' : ''}
              </p>
              <RestoreMetricSummary preview={preview}/>
              <WikiRestoreSummary base={'/projects/'+project.id} preview={preview}/>
              {preview.warnings.length > 0 ? (
                <ul className="list list-muted">
                  {preview.warnings.map((warning) => (
                    <li key={warning}>{warning}</li>
                  ))}
                </ul>
              ) : null}
            </div>
          ) : null}
        </div>
      </section>

      <Modal
        open={selectedBackup !== null}
        busy={restoring}
        title="恢复到新项目"
        description="恢复不会覆盖原项目；将创建一个独立项目和目录。"
        onClose={() => setSelectedBackup(null)}
        footer={
          <>
            <Button variant="ghost" onClick={() => setSelectedBackup(null)} disabled={restoring}>
              取消
            </Button>
            <Button variant="primary" onClick={() => void restoreStored()} disabled={!stored||restoring}>
              {restoring ? '恢复中…' : '确认恢复'}
            </Button>
          </>
        }
      >
        {restoreError ? (
          <Alert tone="danger" title={stored?'恢复失败':'无法预检此备份'} action={!stored&&
            <Button size="sm" onClick={()=>{setRestoreError(null);retryStored(n=>n+1);}}>重新预检</Button>}>
            <p>{restoreError.message}</p>
            <p className="mono text-xs">
              code={restoreError.code} · traceId={restoreError.traceId}
            </p>
          </Alert>
        ) : null}
        {selectedBackup ? (
          <dl className="kv-list">
            <div>
              <dt>备份文件</dt>
              <dd className="mono">{selectedBackup.fileName}</dd>
            </div>
            <div>
              <dt>创建时间</dt>
              <dd>{formatDateTime(selectedBackup.createdAt)}</dd>
            </div>
            <div>
              <dt>项目版本</dt>
              <dd>rev {selectedBackup.projectRevision}</dd>
            </div>
            <div>
              <dt>大小</dt>
              <dd>{formatBytes(selectedBackup.sizeBytes)}</dd>
            </div>
          </dl>
        ) : null}
        {stored?<div className="am-stack am-stored" data-testid="stored-restore-preview">
          <p>新项目：<strong>{stored.suggestedName}</strong> · {stored.fileCount} 个文件 · 解压后 {formatBytes(stored.totalBytes)}</p>
          <RestoreMetricSummary preview={stored}/>
          <WikiRestoreSummary base={'/projects/'+project.id} preview={stored}/>
          {stored.warnings.length>0&&<details className="am-metadata">
            <summary>查看恢复范围与限制</summary>
            <ul className="list list-muted">{stored.warnings.map(w=><li key={w}>{w}</li>)}</ul>
          </details>}
        </div>:!restoreError&&<p role="status">正在校验文件及恢复范围…</p>}
      </Modal>
    </div>
  );
}
