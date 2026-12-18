import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useSearchField } from '../hooks/useSearchField';
import { Link, useNavigate } from 'react-router-dom';
import {
  DATA_SOURCE_KIND_LABELS,
  type AssetSummary,
  type DataSourceKind,
  type DataSourceSummary
} from '@datapilot/contracts';
import { useWorkspace } from '../context/workspace';
import { apiGet, apiPost, toApiClientError, type ApiClientError } from '../lib/api';
import { formatDateTime } from '../lib/format';
import { Alert } from '../components/ui/Alert';
import { Badge } from '../components/ui/Badge';
import { Button } from '../components/ui/Button';
import { EmptyState } from '../components/ui/EmptyState';
import { Modal } from '../components/ui/Modal';
import { Skeleton } from '../components/ui/Skeleton';
import { TextField } from '../components/ui/TextField';
import { TaskGuide, useRecheckVisible } from '../components/TaskGuide';
import { Icon } from '../components/Icon';

const PAGE_SIZE = 100;
const KIND_OPTIONS: DataSourceKind[] = ['local_file', 'local_directory', 'other'];

export function AssetsPage(): ReactNode {
  const { currentProject, currentProjectId, mode } = useWorkspace();
  const writable = currentProject?.id === currentProjectId && currentProject?.status === 'active';
  const navigate = useNavigate();
  const [sourcesLoading, setSourcesLoading] = useState(true);
  const sourceBusy = useRef(false);
  const [sources, setSources] = useState<DataSourceSummary[]>([]);
  const [assets, setAssets] = useState<AssetSummary[]>([]);
  const [total, setTotal] = useState(0);
  const [sourceFilter, setSourceFilter] = useState<string | null>(null);
  const search = useSearchField();
  const [offset, setOffset] = useState(0);
  const [reload, setReload] = useState(0);
  const [sourceError, setSourceError] = useState<ApiClientError | null>(null);
  const tableRef = useRef<HTMLElement>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<ApiClientError | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [sourceName, setSourceName] = useState('');
  const [sourceKind, setSourceKind] = useState<DataSourceKind>('local_file');
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  useRecheckVisible(() => { if (!sourceBusy.current) setReload(v => v + 1); });

  // The source rail does not change when the user types in the asset search box.
  useEffect(() => {
    if (!currentProjectId) return;
    const controller = new AbortController();
    setSourcesLoading(true);
    setSourceError(null);
    void apiGet<{ items: DataSourceSummary[] }>('/projects/' + currentProjectId + '/data-sources', {
      signal: controller.signal
    }).then(({ data }) => {
      if (controller.signal.aborted) return;
      if (!Array.isArray(data.items) || data.items.some(s => s.projectId !== currentProjectId)) {
        throw new Error('来源列表与当前项目不一致，请重试。');
      }
      setSources(data.items);
    }).catch((failure: unknown) => {
      if (!controller.signal.aborted) setSourceError(toApiClientError(failure));
    }).finally(() => {
      if (!controller.signal.aborted) setSourcesLoading(false);
    });
    return () => controller.abort();
  }, [currentProjectId, reload]);

  useEffect(() => {
    if (!currentProjectId || search.pending) return;
    const controller = new AbortController();
    const params = new URLSearchParams({ limit: String(PAGE_SIZE), offset: String(offset) });
    if (sourceFilter) params.set('sourceId', sourceFilter);
    if (search.query) params.set('q', search.query);
    setLoading(true);
    setError(null);
    void apiGet<{ items: AssetSummary[]; total: number }>(
      '/projects/' + currentProjectId + '/assets?' + params.toString(), { signal: controller.signal }
    ).then(({ data }) => {
      if (controller.signal.aborted) return;
      setAssets(data.items);
      setTotal(data.total);
    }).catch((failure: unknown) => {
      if (!controller.signal.aborted) setError(toApiClientError(failure));
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [currentProjectId, sourceFilter, search.query, search.pending, offset, reload]);

  const chooseSource = (id: string | null): void => {
    setSourceFilter(id);
    setOffset(0);
  };
  const changePage = (position: number): void => {
    setOffset(position);
    tableRef.current?.scrollIntoView({ block: 'start' });
    tableRef.current?.focus({ preventScroll: true });
  };

  const activeSource = useMemo(
    () => sources.find((source) => source.id === sourceFilter) ?? null,
    [sources, sourceFilter]
  );

  async function handleCreateSource(): Promise<void> {
    if (!writable || sourceBusy.current || creating || !currentProjectId || sourceName.trim().length === 0) {
      return;
    }
    sourceBusy.current = true;
    setCreating(true);
    setCreateError(null);
    try {
      const created = await apiPost<DataSourceSummary>(
        `/projects/${currentProjectId}/data-sources`,
        { name: sourceName.trim(), kind: sourceKind }
      );
      setCreateOpen(false);
      setSourceName('');
      chooseSource(created.data.id);
      search.clear();
      setReload((value) => value + 1);
    } catch (createFailure) {
      setCreateError(toApiClientError(createFailure).message);
    } finally {
      sourceBusy.current = false;
      setCreating(false);
    }
  }

  if (!currentProjectId) {
    return (
      <div className="page">
        <EmptyState title="请先选择项目" description="数据资产隶属于具体项目。" />
      </div>
    );
  }

  const known = !sourceError && !error && !loading && !sourcesLoading && !search.pending;
  const ready = known && (activeSource ? activeSource.status === 'enabled' : sources.filter(s => s.status === 'enabled').length === 1);
  const existing = known && assets.length > 0;
  return (
    <div className="page asset-page">
      <header className="page-header">
        <div>
          <p className="page-eyebrow">
            <Icon name="database" size={14} /> 数据资产
          </p>
          <h1 className="page-title">数据资产中心</h1>
          <p className="page-description">
            数据源、逻辑数据表、资产版本与物理分片。原始文件按 SHA-256 内容寻址保存，治理不会覆盖原始文件。
          </p>
        </div>
        <div className="page-actions">
          {currentProjectId && <Link data-testid="p05-entry" className="btn btn-secondary btn-md" to={`/projects/${currentProjectId}/assets/statistics`}>统计与报告</Link>}
          {writable && <Link data-testid="p04-entry" className="btn btn-secondary btn-md" to={`/projects/${currentProjectId}/assets/merge`}>合并多份同类表</Link>}
          {writable && <Link data-testid="p03-entry" className="btn btn-secondary btn-md" to={`/projects/${currentProjectId}/assets/compare`}>对比两张表</Link>}
          <Link className="btn btn-secondary btn-md" to="/connector-lab"><Icon name="shield" size={15}/>连接预演</Link>
          <Button
            disabled={!writable}
            variant="secondary"
            icon={<Icon name="plus" size={15} />}
            onClick={() => {
              setCreateError(null);
              setCreateOpen(true);
            }}
          >
            新建数据源
          </Button>
          {writable && <Link className="btn btn-primary btn-md" to={`/projects/${currentProjectId}/assets/import`}>
            <span className="btn-icon">
              <Icon name="upload" size={15} />
            </span>
            <span>导入数据文件</span>
          </Link>}
        </div>
      </header>

      <TaskGuide projectId={currentProjectId} goal="check" step={existing ? 5 : ready ? 3 : 2}
        title={!known ? error || sourceError ? '表格和来源尚未核实。' : '正在核对表格和来源…'
          : existing ? '可以检查已有的表格。' : ready ? '准备好要检查的文件。' : '选定这批文件的来源。'}
        note={!known ? error || sourceError ? '请先重试，暂不判断是否已导入。' : ''
          : existing ? '到数据检查页选中同名表格，再配置规则。也可以从这里导入另一份文件。'
          : ready ? '点「导入数据文件」，核对来源名称后选择 CSV 或 XLSX。选文件会先在本机暂存。'
          : '来源是给同一批文件起的名字。选择已有项，或点「新建数据源」确认保存。不会扫描本机目录。'}>
        {existing && <Link to={'/projects/' + currentProjectId + '/quality'}>去检查表格</Link>}
      </TaskGuide>

      {currentProject?.status === 'archived' ? (
        <Alert tone="warning" title="项目已归档">
          归档项目只读；如需继续导入，请先在项目设置中恢复。
        </Alert>
      ) : null}

      {error || sourceError ? (
        <Alert
          tone="danger"
          title="数据资产加载失败"
          action={
            <Button size="sm" onClick={() => setReload((value) => value + 1)}>
              重试
            </Button>
          }
        >
          {(error ?? sourceError)?.message}
        </Alert>
      ) : null}

      <div className="asset-layout">
        <aside className="source-rail" aria-label="数据源">
          <button
            type="button"
            className={`source-item${sourceFilter === null ? ' is-active' : ''}`}
            aria-pressed={sourceFilter === null}
            onClick={() => chooseSource(null)}
          >
            <span className="source-name">全部资产</span>
            <span className="source-count">{sourcesLoading || sourceError ? '—' : sources.reduce((sum, source) => sum + source.assetCount, 0)}</span>
          </button>
          {sources.map((source) => (
            <button
              key={source.id}
              type="button"
              className={`source-item${sourceFilter === source.id ? ' is-active' : ''}`}
              aria-pressed={sourceFilter === source.id}
              onClick={() => chooseSource(source.id)}
              title={source.scope || source.name}
            >
              <span className="source-name">{source.name}</span>
              <span className="source-count">{source.assetCount}</span>
            </button>
          ))}
          {sources.length === 0 && !sourcesLoading && !sourceError ? (
            <p className="source-hint">{writable ? '还没有数据源。新建数据源后才能导入文件。' : '暂无可查看的数据源。'}</p>
          ) : null}
          {mode === 'professional' && activeSource ? (
            <div className="source-meta">
              <span>{DATA_SOURCE_KIND_LABELS[activeSource.kind]}</span>
              <span className="mono">{activeSource.id.slice(0, 8)}</span>
            </div>
          ) : null}
        </aside>

        <section className="asset-main" ref={tableRef} tabIndex={-1} aria-label="逻辑表列表" aria-busy={loading || search.pending}>
          <div className="list-toolbar">
            <div className="search-field">
              <Icon name="search" size={15} />
              <input
                className="search-input"
                type="search"
                aria-label="搜索逻辑表"
                placeholder="搜索逻辑表名称或描述"
                ref={search.inputRef}
                {...search.inputProps}
                onChange={(event) => { setOffset(0); search.inputProps.onChange?.(event); }}
                data-testid="asset-search"
              />
              {search.value ? (
                <button type="button" className="search-clear" aria-label="清空逻辑表搜索"
                  onClick={() => { setOffset(0); search.clear(); }}>
                  <Icon name="close" size={13} />
                </button>
              ) : null}
            </div>
            <span className="list-count" role="status">
              {error ? '加载失败' : loading || search.pending ? '正在查询…' : total > PAGE_SIZE
                ? (offset + 1) + '–' + (offset + assets.length) + ' / ' + total + ' 张逻辑表' : total + ' 张逻辑表'}
            </span>
          </div>

          {error ? null : loading ? (
            <div className="asset-table-wrap">
              <Skeleton lines={6} />
            </div>
          ) : assets.length === 0 ? (
            <EmptyState
              icon="database"
              title={search.query.length > 0 ? '没有匹配的逻辑表' : '还没有数据资产'}
              description={
                search.query.length > 0
                  ? '尝试其他关键词，或切换数据源筛选。'
                  : !writable ? '暂无可查看的表格。' : '导入 CSV 或 XLSX 文件；系统会先给出分片分组与字段类型候选，确认后才正式发布资产。'
              }
              action={search.query ? (
                <Button onClick={() => { search.clear(); chooseSource(null); }}>清除筛选</Button>
              ) : writable &&
                <Link className="btn btn-primary btn-md" to={`/projects/${currentProjectId}/assets/import`}>
                  <span>开始导入</span>
                </Link>
              }
            />
          ) : (
            <div className="data-table-wrap asset-table-wrap">
              <table className="data-table" data-testid="asset-table">
                <thead>
                  <tr>
                    <th scope="col">逻辑表</th>
                    <th scope="col" className="num">
                      记录数
                    </th>
                    <th scope="col" className="num">
                      字段
                    </th>
                    <th scope="col">完整性</th>
                    <th scope="col">数据源</th>
                    <th scope="col">更新时间</th>
                  </tr>
                </thead>
                <tbody>
                  {assets.map((asset) => (
                    <tr
                      key={asset.id}
                      className="asset-row"
                      data-testid={`asset-row-${asset.id}`}
                      onClick={() => navigate(`/projects/${currentProjectId}/assets/${asset.id}`)}
                    >
                      <td>
                        <Link
                          className="asset-name"
                          to={`/projects/${currentProjectId}/assets/${asset.id}`}
                          onClick={(event) => event.stopPropagation()}
                        >
                          {asset.name}
                        </Link>
                        {mode === 'professional' ? (
                          <span className="asset-sub mono">{asset.id.slice(0, 8)}</span>
                        ) : null}
                      </td>
                      <td className="num mono">{asset.recordCount.toLocaleString('zh-CN')}</td>
                      <td className="num mono">{asset.fieldCount}</td>
                      <td>
                        {asset.completeness === 'complete' ? (
                          <Badge tone="success" dot>
                            完整
                          </Badge>
                        ) : asset.completeness === 'incomplete' ? (
                          <Badge tone="danger" dot>
                            缺片
                          </Badge>
                        ) : (
                          <Badge tone="neutral">完整性未知</Badge>
                        )}
                      </td>
                      <td className="muted">{asset.sourceName}</td>
                      <td className="muted">{formatDateTime(asset.updatedAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {!error && total > PAGE_SIZE ? (
            <div className="table-footer">
              <span>第 {Math.floor(offset / PAGE_SIZE) + 1} / {Math.ceil(total / PAGE_SIZE)} 页</span>
              <div className="inline-actions">
                <Button size="sm" disabled={offset === 0 || loading || search.pending}
                  onClick={() => changePage(Math.max(0, offset - PAGE_SIZE))}>上一页</Button>
                <Button size="sm" disabled={offset + PAGE_SIZE >= total || loading || search.pending}
                  onClick={() => changePage(offset + PAGE_SIZE)}>下一页</Button>
              </div>
            </div>
          ) : null}
        </section>
      </div>

      <Modal
        open={createOpen}
        busy={creating}
        title="新建数据源"
        description="给这批文件的来源起个名字。确认后只会保存来源信息，不会读取目录或连接外部数据库。"
        onClose={() => setCreateOpen(false)}
        footer={
          <>
            <Button variant="ghost" onClick={() => setCreateOpen(false)} disabled={creating}>
              取消
            </Button>
            <Button
              variant="primary"
              disabled={!writable || creating || sourceName.trim().length === 0}
              type="submit"
              form="create-source-form"
            >
              {creating ? '创建中…' : '创建数据源'}
            </Button>
          </>
        }
      >
        <form id="create-source-form" className="form-stack"
          onSubmit={(event) => { event.preventDefault(); void handleCreateSource(); }}>
          <TextField
            label="数据源名称"
            data-initial-focus
            disabled={creating}
            value={sourceName}
            maxLength={120}
            placeholder="例如：销售原始文件"
            onChange={(event) => setSourceName(event.target.value)}
            data-testid="source-name"
          />
          <label className="field">
            <span className="field-label">来源类型</span>
            <select
              className="input"
              value={sourceKind}
              disabled={creating}
              onChange={(event) => setSourceKind(event.target.value as DataSourceKind)}
            >
              {KIND_OPTIONS.map((kind) => (
                <option key={kind} value={kind}>
                  {DATA_SOURCE_KIND_LABELS[kind]}
                </option>
              ))}
            </select>
          </label>
          {createError ? <p className="field-message is-error">{createError}</p> : null}
        </form>
      </Modal>
    </div>
  );
}
