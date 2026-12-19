import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { navigateTabs } from '../lib/tabNavigation';
import { studyUrl } from '../studio/r3-shell/routes';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import {
  ASSET_TYPE_LABELS,
  type AssetDetail, type AssetVersionDetail, type AssetField,
  type AssetPreviewPage,
  type ParseRejectPage
} from '@datapilot/contracts';
import { useWorkspace } from '../context/workspace';
import { apiGet, toApiClientError, type ApiClientError } from '../lib/api';
import { formatBytes, formatDateTime } from '../lib/format';
import { Alert } from '../components/ui/Alert';
import { Badge } from '../components/ui/Badge';
import { Button } from '../components/ui/Button';
import { EmptyState } from '../components/ui/EmptyState';
import { Skeleton } from '../components/ui/Skeleton';
import { Icon } from '../components/Icon';

type TabKey = 'preview' | 'fields' | 'profile' | 'parts' | 'rejects';

const TABS: Array<{ key: TabKey; label: string }> = [
  { key: 'preview', label: '数据预览' },
  { key: 'fields', label: '字段结构' },
  { key: 'profile', label: '数据剖析' },
  { key: 'parts', label: '分片与版本' },
  { key: 'rejects', label: '解析异常' }
];

const PAGE_SIZE = 20;

function completenessBadge(completeness: AssetDetail['completeness']): ReactNode {
  if (completeness === 'complete') {
    return (
      <Badge tone="success" dot>
        分片完整
      </Badge>
    );
  }
  if (completeness === 'incomplete') {
    return (
      <Badge tone="danger" dot>
        缺少分片
      </Badge>
    );
  }
  return <Badge tone="neutral">完整性未知</Badge>;
}

export function AssetDetailPage(): ReactNode {
  const { projectId, assetId } = useParams<{ projectId: string; assetId: string }>();
  const [query,setQuery]=useSearchParams();
  const v=query.get('versionId') ?? query.get('r3version');
  const rowText=query.get('r3row'), rowN=Number(rowText);
  const mismatch=(query.has('versionId')&&query.has('r3version')&&query.get('versionId')!==query.get('r3version')) ||
    v==='' || (rowText!==null && (!v||!/^([1-9]\d*)$/.test(rowText)||!Number.isSafeInteger(rowN)));
  if(mismatch)return <div className="page"><Alert tone="danger" title="回源地址不完整">指定版本或记录号不一致。没有打开当前版本替代。</Alert><Link to={'/projects/'+projectId+'/assets'}>返回资产目录</Link></div>;
  return <AssetContent key={[projectId,assetId,v,rowN].join(':')} versionId={v} rowN={rowN} onVersion={id=>{const q=new URLSearchParams(query);q.set('versionId',id);q.set('r3version',id);q.delete('r3row');setQuery(q);}}/>;
}
function AssetContent({versionId,rowN,onVersion}:{versionId:string|null;rowN:number;onVersion:(id:string)=>void}):ReactNode {
  const {projectId,assetId}=useParams<{projectId:string;assetId:string}>();
  const { mode, currentProject } = useWorkspace();
  const [asset, setAsset] = useState<AssetDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<ApiClientError | null>(null);
  const [tab, setTab] = useState<TabKey>('preview');
  const [preview, setPreview] = useState<AssetPreviewPage | null>(null);
  const [previewError, setPreviewError] = useState<ApiClientError | null>(null);
  const [offset, setOffset] = useState(rowN?Math.floor((rowN-1)/PAGE_SIZE)*PAGE_SIZE:0);
  const [rejects, setRejects] = useState<ParseRejectPage | null>(null);
  const [rejectOffset, setRejectOffset] = useState(0);
  const [pinned,setPinned]=useState<AssetVersionDetail|null>(null);

  const load = useCallback(async () => {
    if (!projectId || !assetId) {
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const result = await apiGet<AssetDetail>(`/projects/${projectId}/assets/${assetId}`);
      if(result.data.id!==assetId||result.data.projectId!==projectId)throw Error('资产不属于此项目');
      if(versionId){
        if(!result.data.versions.some(v=>v.id===versionId&&v.assetId===assetId))throw Error('指定版本不属于本资产，未打开当前版本。');
        const meta = (await apiGet<AssetVersionDetail>('/projects/'+projectId+'/assets/'+assetId+'/version-metadata?versionId='+encodeURIComponent(versionId))).data;
        if(!meta||meta.version.id!==versionId||meta.version.assetId!==assetId)throw Error('未能核对指定版本。');
        setPinned(meta);
      }
      setAsset(result.data);
    } catch (loadError) {
      setError(toApiClientError(loadError));
    } finally {
      setLoading(false);
    }
  }, [projectId, assetId, versionId]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (tab !== 'preview' || !asset || !projectId || !assetId) {
      return;
    }
    let cancelled = false;
    setPreviewError(null);
    setPreview(null);
    const params = new URLSearchParams({ offset: String(offset), limit: String(PAGE_SIZE) });
    if (versionId) {
      params.set('versionId', versionId);
    }
    apiGet<AssetPreviewPage>(`/projects/${projectId}/assets/${assetId}/preview?${params.toString()}`)
      .then((result) => {
        if (!cancelled) {
          setPreview(result.data);
        }
      })
      .catch((loadError) => {
        if (!cancelled) {
          setPreviewError(toApiClientError(loadError));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [tab, projectId, assetId, offset, versionId, asset]);

  useEffect(() => {
    if (tab !== 'rejects' || !asset || !projectId || !assetId) {
      return;
    }
    let cancelled = false;
    setPreviewError(null);
    setRejects(null);
    const params = new URLSearchParams({ offset: String(rejectOffset), limit: String(PAGE_SIZE) });
    if (versionId) {
      params.set('versionId', versionId);
    }
    apiGet<ParseRejectPage>(`/projects/${projectId}/assets/${assetId}/rejects?${params.toString()}`)
      .then((result) => {
        if (!cancelled) {
          setRejects(result.data);
        }
      })
      .catch((loadError) => {
        if (!cancelled) {
          setPreviewError(toApiClientError(loadError));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [tab, projectId, assetId, rejectOffset, versionId, asset]);

  const activeVersion = versionId ? pinned : asset?.activeVersion ?? null;
  const historical=Boolean(versionId && versionId!==asset?.activeVersionId);
  const fields:AssetField[] = historical && activeVersion ? activeVersion.mappings.map(m=>({
    id:m.fieldId,assetId:assetId!,stableKey:m.stableKey,ordinal:m.sourceOrdinal,name:m.sourceColumn,logicalType:'unknown',confirmedType:null,nullable:true,evidence:null
  })) : asset?.fields ?? [];
  const coverage=activeVersion?.version.coverage;
  const safeRow=preview?.items.find(r=>r.recordNumber===rowN);
  const part=activeVersion?.parts.find(p=>p.ordinal===safeRow?.partOrdinal);
  const study=(tab:'data'|'analysis',r?:number)=>studyUrl({project:projectId,asset:assetId,version:activeVersion?.version.id,tab})+(r?'&row='+r:'');
  const profileEntries = useMemo(
    () => Object.entries(activeVersion?.profile ?? {}),
    [activeVersion]
  );

  if (loading) {
    return (
      <div className="page">
        <div className="asset-detail-skeleton">
          <Skeleton lines={3} />
          <Skeleton lines={8} />
        </div>
      </div>
    );
  }

  if (error || !asset) {
    return (
      <div className="page">
        <Alert
          tone="danger"
          title="数据资产加载失败"
          action={
            <Button size="sm" onClick={() => void load()}>
              重试
            </Button>
          }
        >
          {error?.message ?? '资产不存在'}
        </Alert>
        <Link className="back-link" to={`/projects/${projectId}/assets`}>
          <Icon name="chevronLeft" size={14} /> 返回资产中心
        </Link>
      </div>
    );
  }

  return (
    <div className="page asset-detail-page">
      <header className="page-header asset-detail-header">
        <div>
          <p className="page-eyebrow">
            <Link to={`/projects/${projectId}/assets`} className="back-link">
              <Icon name="chevronLeft" size={14} /> 数据资产
            </Link>
          </p>
          <h1 className="page-title" data-testid="asset-title">
            {asset.name}
          </h1>
          <div className="asset-meta-row">
            {completenessBadge(!coverage||coverage.declaredParts===null?'unknown':coverage.missingParts>0?'incomplete':'complete')}
            <span className="meta-item">数据源：{asset.sourceName}</span>
            <span className="meta-item">{(coverage?.scannedRows??0).toLocaleString('zh-CN')} 行</span>
            <span className="meta-item">{fields.length} 个字段</span>
            <span className="meta-item">版本 {activeVersion?.version.versionNumber ?? '—'}</span>
            {(coverage?.rejectedRows??0) > 0 ? (
              <Badge tone="warning">{(coverage?.rejectedRows??0)} 行解析拒绝</Badge>
            ) : null}
          </div>
          {asset.description ? <p className="page-description">{asset.description}</p> : null}
        </div>
        {currentProject?.id === projectId && currentProject?.status === 'active' && <div className="page-actions">
          {activeVersion&&<a data-testid="r3-pro-study" className="btn btn-secondary btn-md" href={study('data',safeRow?.recordNumber)}>在学习版查看{safeRow?'这条记录':'这版表格'}</a>}
          {activeVersion&&<a className="btn btn-secondary btn-md" href={study('analysis')}>在学习版分析此版本</a>}
          {!historical&&<><Link data-testid="p05-asset-entry" className="btn btn-secondary btn-md" to={`/projects/${projectId}/assets/statistics?asset=${encodeURIComponent(asset.id)}`}>统计这张表</Link>
          <Link data-testid="p02-asset-entry" className="btn btn-secondary btn-md" to={`/projects/${projectId}/assets/${assetId}/check`}>检查这张表</Link>
          <Link className="btn btn-secondary btn-md" to={`/projects/${projectId}/assets/import`}>
            <span className="btn-icon">
              <Icon name="upload" size={15} />
            </span>
            <span>继续导入</span>
          </Link></>}
        </div>}
      </header>

      {historical&&<Alert tone="warning" title={'历史快照 · v'+activeVersion?.version.versionNumber}>此处只显示固定版本的行、分片和字段映射，不会改写当前版本。 <Link to={'/projects/'+projectId+'/assets/'+assetId}>查看当前版本</Link></Alert>}
      {rowN>0&&preview&&<section className="panel" data-testid="r3-source-row">{safeRow&&part?<><strong>已定位记录 #{safeRow.recordNumber}</strong><p>{part.sourceName}{part.sheetName?' · '+part.sheetName:''} · 分片 {part.ordinal+1} · 原始第 {safeRow.sourceRow} 行</p></>:<p>此页没有指定记录；没有用其他记录替代。</p>}</section>}
      {currentProject?.status === 'archived' ? (
        <Alert tone="warning" title="项目已归档">
          当前资产只读查看。
        </Alert>
      ) : null}

      <div className="tabs" role="tablist" aria-label="资产视图" onKeyDown={navigateTabs}>
        {TABS.map((item) => (
          <button
            key={item.key}
            type="button"
            role="tab"
            tabIndex={tab === item.key ? 0 : -1}
            aria-selected={tab === item.key}
            className={`tab${tab === item.key ? ' is-active' : ''}`}
            onClick={() => setTab(item.key)}
            data-testid={`asset-tab-${item.key}`}
          >
            {item.label}
            {item.key === 'rejects' && (coverage?.rejectedRows??0) > 0 ? (
              <span className="tab-count">{(coverage?.rejectedRows??0)}</span>
            ) : null}
          </button>
        ))}
      </div>

      {tab === 'preview' ? (
        <section className="panel">
          {previewError ? (
            <Alert tone="danger" title="预览加载失败">
              {previewError.message}
            </Alert>
          ) : !preview ? (
            <Skeleton lines={8} />
          ) : preview.total === 0 ? (
            <EmptyState title="没有可预览的记录" description="该版本可能全部记录被拒绝解析。" />
          ) : (
            <>
              <p className="muted preview-help" id="asset-scroll-hint">向右滚动查看更多列；记录号保持在左侧。长值可展开查看原文。</p>
              <div className="data-table-wrap preview-wrap" tabIndex={0} role="region" aria-label="原始行数据预览" aria-describedby="asset-scroll-hint">
                <table className="data-table preview-table" data-testid="preview-table">
                  <thead>
                    <tr>
                      <th scope="col" className="sticky-col">
                        #
                      </th>
                      <th scope="col">分片</th>
                      <th scope="col">源行</th>
                      {fields.map((field) => (
                        <th scope="col" key={field.stableKey} title={field.name}>
                          <span className="th-field">{field.name}</span>
                          <span className="th-type">{ASSET_TYPE_LABELS[field.logicalType]}</span>
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {preview.items.map((row) => (
                      <tr key={row.recordNumber} aria-current={row.recordNumber===rowN?'true':undefined}>
                        <th scope="row" className="sticky-col mono">{row.recordNumber}</th>
                        <td className="muted mono">{row.partOrdinal + 1}</td>
                        <td className="muted mono">{row.sourceRow}</td>
                        {fields.map((field) => {
                          const value = row.values[field.stableKey] ?? '';
                          const parseError = row.parseErrors[field.stableKey];
                          return (
                            <td
                              key={field.stableKey}
                              className={parseError ? 'cell-invalid' : undefined}
                              title={parseError ? `解析失败：${parseError}｜原值：${value}` : value}
                            >
                              {value.length > 48 ? <details className="asset-long-value">
                                <summary><span>{value.slice(0,48)}…</span><span className="asset-expand-label">查看完整值</span></summary>
                                <div>{value}</div>
                              </details> : value || <span className="cell-empty">空</span>}
                              {parseError ? <span className="cell-flag">{parseError}</span> : null}
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="table-footer">
                <span className="muted">
                  第 {offset + 1}–{Math.min(offset + preview.items.length, preview.total)} 行，共{' '}
                  {preview.total.toLocaleString('zh-CN')} 行；分页读取，不把全量数据加载进浏览器。
                </span>
                <div className="inline-actions">
                  <Button
                    size="sm"
                    disabled={offset === 0}
                    onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}
                  >
                    上一页
                  </Button>
                  <Button
                    size="sm"
                    disabled={!preview.hasMore}
                    onClick={() => setOffset(offset + PAGE_SIZE)}
                  >
                    下一页
                  </Button>
                </div>
              </div>
            </>
          )}
        </section>
      ) : null}

      {tab === 'fields' ? (
        <section className="panel">
          <div className="panel-header">
            <h2 className="panel-title">字段结构</h2>
            <span className="panel-hint">
              类型来自实际样本推断；冲突值保留原值，可在后续阶段人工确认。
            </span>
          </div>
          <div className="data-table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th scope="col">#</th>
                  <th scope="col">字段名</th>
                  <th scope="col">稳定键</th>
                  <th scope="col">类型</th>
                  <th scope="col">可空</th>
                  <th scope="col">空值</th>
                  <th scope="col">占位符</th>
                  <th scope="col">解析失败</th>
                  <th scope="col">不同值</th>
                  {mode === 'professional' ? <th scope="col">推断证据</th> : null}
                </tr>
              </thead>
              <tbody>
                {fields.map((field, index) => {
                  const profile = activeVersion?.profile[field.stableKey];
                  return (
                    <tr key={field.stableKey}>
                      <td className="mono">{index + 1}</td>
                      <td>{field.name}</td>
                      <td className="mono muted">{field.stableKey}</td>
                      <td>
                        <Badge tone="info">{ASSET_TYPE_LABELS[field.logicalType]}</Badge>
                        {field.confirmedType ? <Badge tone="success">已确认</Badge> : null}
                      </td>
                      <td>{historical?'未封存':field.nullable ? '是' : '否'}</td>
                      <td className="num mono">{profile?.nullCount ?? '—'}</td>
                      <td className="num mono">{profile?.placeholderCount ?? '—'}</td>
                      <td className="num mono">{profile?.rejectedCount ?? '—'}</td>
                      <td className="num mono">
                        {profile ? `${profile.distinctCount}${profile.distinctCapped ? '+' : ''}` : '—'}
                      </td>
                      {mode === 'professional' ? (
                        <td className="muted small">
                          {field.evidence?.reason ?? '—'}
                          {field.evidence ? (
                            <span className="mono"> 样本：{field.evidence.samples.slice(0, 3).join(' · ')}</span>
                          ) : null}
                        </td>
                      ) : null}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}

      {tab === 'profile' ? (
        <section className="panel">
          <div className="panel-header">
            <h2 className="panel-title">数据剖析</h2>
            <span className="panel-hint">
              {activeVersion?.profileCoverage.fullScan ? '全量扫描' : '抽样统计'} ·{' '}
              {activeVersion?.profileCoverage.scannedRows ?? 0} 行 · 解析拒绝{' '}
              {activeVersion?.profileCoverage.rejectedRows ?? 0} 行
            </span>
          </div>
          {profileEntries.length === 0 ? (
            <EmptyState title="暂无剖析结果" />
          ) : (
            <div className="profile-grid">
              {profileEntries.map(([fieldKey, profile]) => {
                const field = fields.find((candidate) => candidate.stableKey === fieldKey);
                return (
                  <article className="profile-card" key={fieldKey}>
                    <header>
                      <h3>{field?.name ?? fieldKey}</h3>
                      <Badge tone="info">{ASSET_TYPE_LABELS[field?.logicalType ?? 'unknown']}</Badge>
                    </header>
                    <dl className="profile-stats">
                      <div>
                        <dt>总行数</dt>
                        <dd className="mono">{profile.total}</dd>
                      </div>
                      <div>
                        <dt>空值 / 空串</dt>
                        <dd className="mono">
                          {profile.nullCount} / {profile.emptyCount}
                        </dd>
                      </div>
                      <div>
                        <dt>占位符</dt>
                        <dd className="mono">{profile.placeholderCount}</dd>
                      </div>
                      <div>
                        <dt>解析成功 / 失败</dt>
                        <dd className="mono">
                          {profile.parsedCount} / {profile.rejectedCount}
                        </dd>
                      </div>
                      <div>
                        <dt>不同值</dt>
                        <dd className="mono">
                          {profile.distinctCount}
                          {profile.distinctCapped ? '（已截断）' : ''}
                        </dd>
                      </div>
                      <div>
                        <dt>数值范围</dt>
                        <dd className="mono">
                          {profile.numeric ? `${profile.numeric.min} ~ ${profile.numeric.max}` : '—'}
                        </dd>
                      </div>
                      <div>
                        <dt>日期范围</dt>
                        <dd className="mono">
                          {profile.dateRange ? `${profile.dateRange.min} ~ ${profile.dateRange.max}` : '—'}
                        </dd>
                      </div>
                      <div>
                        <dt>文本长度</dt>
                        <dd className="mono">
                          {profile.textLength ? `${profile.textLength.min} ~ ${profile.textLength.max}` : '—'}
                        </dd>
                      </div>
                    </dl>
                    <div className="top-values">
                      <span className="top-values-label">常见值</span>
                      {profile.topValues.length === 0 ? (
                        <span className="muted">—</span>
                      ) : (
                        <ul>
                          {profile.topValues.map((item) => (
                            <li key={item.value}>
                              <span className="mono">{item.value || '（空）'}</span>
                              <span className="muted">× {item.count}</span>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  </article>
                );
              })}
            </div>
          )}
          <p className="panel-footnote">
            所有统计来自实际数据全量扫描；不同值超过上限时标记为已截断，不会把抽样结果描述为全量。
          </p>
        </section>
      ) : null}

      {tab === 'parts' ? (
        <div className="stack">
          <section className="panel">
            <div className="panel-header">
              <h2 className="panel-title">物理分片</h2>
              <span className="panel-hint">
                原始文件按 SHA-256 内容寻址保存；分片顺序按文件编号排序，与上传顺序无关。
              </span>
            </div>
            {!activeVersion || activeVersion.parts.length === 0 ? (
              <EmptyState title="没有分片信息" />
            ) : (
              <div className="data-table-wrap">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th scope="col">#</th>
                      <th scope="col">来源文件</th>
                      <th scope="col">工作表</th>
                      <th scope="col" className="num">
                        行数
                      </th>
                      <th scope="col" className="num">
                        接受
                      </th>
                      <th scope="col" className="num">
                        拒绝
                      </th>
                      <th scope="col">格式</th>
                      {mode === 'professional' ? <th scope="col">编码 / 分隔符</th> : null}
                      {mode === 'professional' ? <th scope="col">SHA-256</th> : null}
                    </tr>
                  </thead>
                  <tbody>
                    {activeVersion.parts.map((part) => (
                      <tr key={part.id}>
                        <td className="mono">{part.ordinal + 1}</td>
                        <td>{part.sourceName}</td>
                        <td className="muted">{part.sheetName ?? '—'}</td>
                        <td className="num mono">{part.rowCount}</td>
                        <td className="num mono">{part.acceptedRows}</td>
                        <td className="num mono">{part.rejectedRows}</td>
                        <td className="muted">
                          {part.format.toUpperCase()} · {formatBytes(part.sizeBytes)}
                        </td>
                        {mode === 'professional' ? (
                          <td className="muted mono">
                            {part.encoding}
                            {part.delimiter ? ` / ${part.delimiter === '\t' ? '\\t' : part.delimiter}` : ''}
                          </td>
                        ) : null}
                        {mode === 'professional' ? (
                          <td className="mono muted" title={part.sha256}>
                            {part.sha256.slice(0, 12)}…
                          </td>
                        ) : null}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <section className="panel">
            <div className="panel-header">
              <h2 className="panel-title">资产版本</h2>
              <span className="panel-hint">版本封存后只读；派生版本会记录父版本。</span>
            </div>
            <div className="data-table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th scope="col">版本</th>
                    <th scope="col">状态</th>
                    <th scope="col" className="num">
                      行数
                    </th>
                    <th scope="col" className="num">
                      拒绝
                    </th>
                    <th scope="col">创建时间</th>
                    <th scope="col">说明</th>
                    {mode === 'professional' ? <th scope="col">内容哈希</th> : null}
                    <th scope="col">操作</th>
                  </tr>
                </thead>
                <tbody>
                  {asset.versions.map((version) => (
                    <tr key={version.id}>
                      <td className="mono">v{version.versionNumber}</td>
                      <td>
                        <Badge tone={version.id === asset.activeVersionId ? 'success' : 'neutral'}>
                          {version.id === asset.activeVersionId ? '活动' : version.status}
                        </Badge>
                      </td>
                      <td className="num mono">{version.coverage.scannedRows}</td>
                      <td className="num mono">{version.coverage.rejectedRows}</td>
                      <td className="muted">{formatDateTime(version.createdAt)}</td>
                      <td className="muted">{version.note ?? '—'}</td>
                      {mode === 'professional' ? (
                        <td className="mono muted" title={version.contentHash}>
                          {version.contentHash.slice(0, 12)}…
                        </td>
                      ) : null}
                      <td>
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => {
                            onVersion(version.id);
                            setRejectOffset(0);
                            setOffset(0);
                            setTab('preview');
                          }}
                        >
                          查看
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      ) : null}

      {tab === 'rejects' ? (
        <section className="panel">
          <div className="panel-header">
            <h2 className="panel-title">解析异常</h2>
            <span className="panel-hint">
              错列或结构异常的行不会进入有效数据，明细可定位到物理源行；计数与有效行分开统计。
            </span>
          </div>
          {previewError ? (
            <Alert tone="danger" title="解析异常加载失败">{previewError.message}</Alert>
          ) : !rejects ? (
            <Skeleton lines={6} />
          ) : rejects.total === 0 ? (
            <EmptyState title="没有解析拒绝记录" description="所有物理行都符合当前字段结构。" />
          ) : (
            <>
              <div className="data-table-wrap">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th scope="col">分片</th>
                      <th scope="col">源行</th>
                      <th scope="col">原因</th>
                      <th scope="col">明细</th>
                      <th scope="col">原始内容</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rejects.items.map((reject) => (
                      <tr key={reject.id}>
                        <td className="mono">{reject.partOrdinal + 1}</td>
                        <td className="mono">{reject.sourceRow}</td>
                        <td>
                          <Badge tone="danger">{reject.reason}</Badge>
                        </td>
                        <td className="muted">{reject.detail}</td>
                        <td className="mono small" title={reject.rawLine}>
                          {reject.rawLine.slice(0, 80)}
                          {reject.rawLine.length > 80 ? '…' : ''}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="table-footer">
                <span className="muted">
                  共 {rejects.total} 条拒绝记录，当前第 {rejectOffset + 1}–
                  {Math.min(rejectOffset + rejects.items.length, rejects.total)} 条
                </span>
                <div className="inline-actions">
                  <Button
                    size="sm"
                    disabled={rejectOffset === 0}
                    onClick={() => setRejectOffset(Math.max(0, rejectOffset - PAGE_SIZE))}
                  >
                    上一页
                  </Button>
                  <Button
                    size="sm"
                    disabled={!rejects.hasMore}
                    onClick={() => setRejectOffset(rejectOffset + PAGE_SIZE)}
                  >
                    下一页
                  </Button>
                </div>
              </div>
            </>
          )}
        </section>
      ) : null}
    </div>
  );
}
