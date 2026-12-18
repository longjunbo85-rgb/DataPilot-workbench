import { useState, type ReactNode } from 'react';
import { Alert } from '../components/ui/Alert';
import { Badge } from '../components/ui/Badge';
import { Button } from '../components/ui/Button';
import { EmptyState } from '../components/ui/EmptyState';
import { Icon } from '../components/Icon';
import { apiPost, toApiClientError } from '../lib/api';
import { formatDateTime, shortenId } from '../lib/format';
import type { Relation, RelationInput, RelationReport, Relations, Table } from './knowledgeTypes';

const issueLabels: Record<string,string> = {
  missing_key: '关联键缺失', invalid_date: '日期不合法', duplicate_key: '重复键',
  unmatched: '未匹配', outside_window: '超出时间窗'
};
const edgeLabels = { relationship: '业务关系', evidence: '数据证据', knowledge: '字段口径' };
const relationLabels = { candidate: '待签认', confirmed: '已签认', stale: '需重算' };
const percentage = (ratio: number) => Number.isFinite(ratio) ? (ratio * 100).toFixed(1) + '%' : '—';

function State({ item }: { item: Relation }) {
  return <Badge tone={item.status === 'stale' || item.report.blocked ? 'danger' : item.status === 'confirmed' ? 'accent' : 'warning'}>
    {item.status !== 'stale' && item.report.blocked ? '有阻断' : relationLabels[item.status]}
  </Badge>;
}

export function RelationDiagram({ input, tables }: { input: RelationInput; tables: Table[] }) {
  const node = (asset: string, version: string, keys: string[], label: string) => {
    const table = tables.find(t => t.id === asset);
    const current = table?.version === version;
    return <div className="kd-node">
      <span className="kd-note">{label} · {current ? '当前版本' : '历史版本'}</span>
      <strong>{table?.name || asset}</strong>
      <span>{keys.map(key => current ? table.fields.find(f => f.fieldKey === key)?.fieldName ?? key : key).join(' + ')}</span>
      <span className="kd-note mono" title={version}>{shortenId(version, 10)}</span>
    </div>;
  };
  return <figure className="kd-diagram" aria-label="关联键与资产版本">
    {node(input.leftAssetId, input.leftVersionId, input.leftKeys, '左表')}
    <div className="kd-connector"><span>{input.cardinality}</span>
      <svg aria-hidden="true" width="100%" height="14" viewBox="0 0 80 14" fill="none" stroke="currentColor" strokeWidth="1.5">
        <path d="M5 7 H75"/><circle cx="5" cy="7" r="3" fill="currentColor"/><circle cx="75" cy="7" r="3" fill="currentColor"/>
      </svg>
    </div>
    {node(input.rightAssetId, input.rightVersionId, input.rightKeys, '右表')}
    {input.window && <figcaption className="kd-note">右表 {input.window.rightKey} − 左表 {input.window.leftKey}：
      {input.window.minDays} 至 {input.window.maxDays} 天（含两端）</figcaption>}
  </figure>;
}

export function Diagnostic({ report }: { report: RelationReport }) {
  const [expanded, setExpanded] = useState(false);
  const metrics = [
    ['记录数', report.leftRows, report.rightRows],
    ['匹配覆盖率', percentage(report.leftCoverage), percentage(report.rightCoverage)],
    ['匹配放大倍数', report.leftExpansion.toFixed(2) + '×', report.rightExpansion.toFixed(2) + '×'],
    ['键缺失', report.leftMissing, report.rightMissing],
    ['重复行（不含首行）', report.leftDuplicates, report.rightDuplicates],
    ['未匹配', report.leftUnmatched, report.rightUnmatched],
    ['日期异常', report.leftInvalidDate, report.rightInvalidDate]
  ];
  return <div className="kd-stack" data-testid="relation-diagnostic">
    <div className="kd-row kd-between">
      <div className="kd-row"><h3>匹配 {report.matchedPairs} 对</h3><Badge tone={report.blocked ? 'danger' : 'accent'}>
        {report.blocked ? '有阻断' : '无阻断'}
      </Badge></div>
      <span className="kd-note">问题 {report.issueCount ?? report.issues.length} 项</span>
    </div>
    <table className="kd-table">
      <thead><tr><th>核验项</th><th scope="col">左表</th><th scope="col">右表</th></tr></thead>
      <tbody>{metrics.map(([key, left, right]) => <tr key={key}>
        <th scope="row">{key}</th><td>{left ?? '—'}</td><td>{right ?? '—'}</td>
      </tr>)}</tbody>
    </table>
    {report.warnings.map((warning, i) => <p key={i} className="kd-warning">{warning}</p>)}
    {!!report.issues.length && <div className="kd-stack">
      <h3>问题定位</h3>
      {!!report.issuesTruncated && <p className="kd-warning">明细已截断，以上汇总以全量统计为准。</p>}
      {report.issues.slice(0, expanded ? undefined : 4).map((issue, i) => <div className="kd-issue" key={i}>
        <Badge tone={issue.blocking ? 'danger' : 'neutral'}>{issue.blocking ? '阻断' : '提示'}</Badge>
        <strong>{issueLabels[issue.kind] ?? issue.kind}</strong>
        <span>{issue.side === 'left' ? '左' : '右'}表 · 分片 {issue.part} · 第 {issue.row} 行</span>
        <code>{issue.key || '空键'}</code>
      </div>)}
      {report.issues.length > 4 && <Button size="sm" onClick={() => setExpanded(!expanded)} aria-expanded={expanded}>
        {expanded ? '收起明细' : '展开已返回的 ' + report.issues.length + ' 项'}
      </Button>}
    </div>}
  </div>;
}

function RelationReview({ item, base, tables, locked, refresh, rerun, edges }: {
  item: Relation; base: string; tables: Table[]; locked: boolean; refresh: (message?: string) => void;
  rerun: (item: Relation) => void; edges: Relations['edges'];
}) {
  const [reason, setReason] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const signed = tables.flatMap(t => t.fields).filter(f => f.status === 'confirmed' && f.confirmed);
  async function sign() {
    if (locked || saving || !reason.trim() || item.status !== 'candidate' || item.report.blocked) return;
    setSaving(true);
    setError('');
    try {
      await apiPost(base + '/relationships/' + encodeURIComponent(item.id) + '/confirm', { reason: reason.trim() }, { timeoutMs: 30000 });
      refresh('已签认关联。新版本或口径变更后，请重新核验。');
    } catch (e) {
      setError(toApiClientError(e).message);
    } finally { setSaving(false); }
  }

  return <article className="card" aria-label="关联详情">
    <div className="card-header"><div className="kd-row"><h2>{item.label}</h2><State item={item} /></div>
      <Button size="sm" disabled={locked || saving} onClick={() => rerun(item)}>用当前版本重算</Button></div>
    <div className="card-body kd-stack">
      <span className="kd-note">{formatDateTime(item.createdAt)} · 关系 ID {item.id}</span>
      {item.status === 'stale' && <Alert tone="warning" title="依赖已变更，以下为历史结果">
        {item.staleReasons.join('；') || '请核实键和口径，重新创建并签认。'}
      </Alert>}
      <RelationDiagram tables={tables} input={item} />
      {!!item.knowledgeIds?.length && <div className="kd-stack kd-tight">
        <h3>绑定口径</h3>
        {item.knowledgeIds.map(id => {
          const f = signed.find(field => field.confirmed?.id === id);
          return <p key={id} className="kd-note">{f && f.confirmed
            ? f.assetName + ' · ' + f.fieldName + '：' + f.confirmed.definition + (f.confirmed.unit ? '（' + f.confirmed.unit + '）' : '')
            : '历史候选 ' + id}</p>;
        })}
      </div>}
      {item.reason && <p className="kd-quote">签认理由：{item.reason}</p>}
      <details className="kd-divider"><summary>依赖证据 · {edges.length} 条</summary>
        <div className="kd-stack kd-history">{edges.map((edge, i) => <div key={i} className="kd-edge">
          <Badge tone={edge.type === 'relationship' ? 'accent' : 'neutral'}>{edgeLabels[edge.type]}</Badge>
          <span>{edge.from}</span><Icon name="arrowRight" /><span>{edge.to}</span>
        </div>)}</div>
      </details>
      <Diagnostic report={item.report} />
      {item.status === 'candidate' && !item.report.blocked &&
        <div className="kd-divider kd-stack">
          <label className="field"><span className="field-label">关联签认理由</span>
            <textarea className="input kd-input-area" maxLength={500} disabled={locked || saving}
              value={reason} onChange={e => setReason(e.target.value)} placeholder="说明为何采用此基数、关联键与统计窗口" />
          </label>
          {error && <Alert title={error} tone="danger" />}
          <div><Button variant="primary" disabled={locked || saving || !reason.trim()} onClick={() => void sign()}>
            {saving ? '正在签认…' : '确认签认关系'}
          </Button></div>
        </div>}
    </div>
  </article>;
}

export function KnowledgeLineage({ data, tables, base, locked, refresh, rerun, selected, select }: {
  data: Relations; tables: Table[]; base: string; locked: boolean; refresh: (message?: string) => void;
  rerun: (item?: Relation) => void; selected: string; select: (id: string) => void;
}): ReactNode {
  const item = data.items.find(v => v.id === selected) ?? data.items[0];
  if (!item) return <div className="card"><EmptyState icon="workflow" title="还没有关联记录"
    description="完成关系核验并保存候选后，可在这里查看版本、签认结果与证据。"
    action={<Button onClick={() => rerun()}>前往关系核验</Button>} /></div>;
  return <div className="kd-columns">
    <section className="card" aria-label="关联记录">
      <div className="card-header"><h2>关联记录</h2><span className="kd-note">{data.hasMore ? '最近 ' : ''}{data.items.length} 条</span></div>
      <div className="kd-field-list">{data.items.map(v =>
        <button type="button" className="kd-field-item" key={v.id} aria-pressed={v.id === item.id} onClick={() => select(v.id)}>
          <span><b>{v.label}</b><span className="kd-note">{v.cardinality} · {formatDateTime(v.createdAt)}</span></span>
          <State item={v} />
        </button>)}</div>
    </section>
    <RelationReview key={item.id} item={item} tables={tables} base={base} locked={locked} refresh={refresh}
      rerun={rerun} edges={data.edges.filter(edge => edge.relationId === item.id)} />
  </div>;
}
