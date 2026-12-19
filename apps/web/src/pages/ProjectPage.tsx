import { useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { describeProjectActivity, type Project } from '@datapilot/contracts';
import { useWorkspace } from '../context/workspace';
import { useProjectEvents } from '../hooks/useProjectEvents';
import { formatDateTime, shortenId } from '../lib/format';
import { toApiClientError, type ApiClientError } from '../lib/api';
import { Icon } from '../components/Icon';
import { ProjectNextStep } from '../components/ProjectNextStep';
import { Alert } from '../components/ui/Alert';
import { Badge } from '../components/ui/Badge';
import { Button } from '../components/ui/Button';
import { EmptyState } from '../components/ui/EmptyState';
import { Modal } from '../components/ui/Modal';
import { Skeleton } from '../components/ui/Skeleton';



function LayerPipeline({ layers }: { layers: string[] }): ReactNode {
  if (layers.length === 0) {
    return <span className="text-muted">未预设分层</span>;
  }
  return (
    <span className="layer-pipeline">
      {layers.map((layer, index) => (
        <span key={layer} className="layer-pipeline-item">
          <span className="layer-chip">{layer}</span>
          {index < layers.length - 1 ? (
            <Icon name="arrowRight" size={12} className="layer-arrow" />
          ) : null}
        </span>
      ))}
    </span>
  );
}

function featureRows(project: Project): Array<{ key: string; label: string; route?: string }> {
  const features =
    typeof project.config.features === 'object' && project.config.features !== null
      ? (project.config.features as Record<string, unknown>)
      : {};
  return [
    { key: 'assets', label: '数据资产接入', route: 'assets' },
    { key: 'quality', label: '质量治理', route: 'quality' },
    { key: 'knowledge', label: '知识与关联', route: 'knowledge' },
    { key: 'sql-trial', label: 'SQL 只读试算', route: 'sql' },
    { key: 'etl', label: 'ETL 数据加工', route: 'etl' },
    { key: 'sql', label: '多步 ETL 编排' },
    { key: 'metric-verification', label: '回款指标核验', route: 'metrics' },
    { key: 'repayment-analysis', label: '分析与报告', route: 'metrics?view=analysis' },
    { key: 'local-workflow', label: '本地核验工作流', route: 'workflows' },
    { key: 'training-a03', label: '合同与回款实训', route: 'training' },
    { key: 'metrics', label: '外部指标发布' },
    { key: 'agent', label: 'Agent 自动编排' }
  ].filter((item) => item.route || features[item.key] !== undefined);
}

export function ProjectPage(): ReactNode {
  const {
    currentProject,
    currentLoading,
    currentError,
    templates,
    setProjectStatus,
    refreshCurrent,
    mode
  } = useWorkspace();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [actionError, setActionError] = useState<ApiClientError | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const navigate = useNavigate();
  const events = useProjectEvents(
    currentProject?.id ?? null,
    12,
    currentProject?.lastOpenedAt ?? null
  );

  if (currentLoading && !currentProject) {
    return (
      <div className="page">
        <Skeleton lines={4} />
        <div className="card">
          <div className="card-body">
            <Skeleton lines={6} />
          </div>
        </div>
      </div>
    );
  }

  if (!currentProject) {
    return (
      <div className="page">
        <Alert
          tone="danger"
          title="项目无法打开"
          action={
            <Button variant="secondary" size="sm" onClick={refreshCurrent}>
              重新加载
            </Button>
          }
        >
          <p>{currentError?.message ?? '项目不存在或已被移出工作区。'}</p>
          {currentError ? (
            <p className="mono text-xs">
              code={currentError.code} · traceId={currentError.traceId}
            </p>
          ) : null}
        </Alert>
        <EmptyState
          icon="projects"
          title="没有可显示的项目"
          description="返回项目列表重新选择，或创建一个新项目。"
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
  const template = templates.find((item) => item.id === project.templateId);
  const isArchived = project.status === 'archived';
  const features = featureRows(project);

  const toggleStatus = async (): Promise<void> => {
    setSubmitting(true);
    setActionError(null);
    try {
      await setProjectStatus(project.id, isArchived ? 'active' : 'archived', project.revision);
      setConfirmOpen(false);
      if (!isArchived) {
        navigate('/');
      }
    } catch (error) {
      setActionError(toApiClientError(error));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="page project-page">
      <header className="page-header project-header">
        <div className="project-heading">
          <p className="eyebrow">{mode === 'light' ? '项目首页' : '项目 / 概览'}</p>
          <div className="project-title-line">
            <h1 data-testid="project-title">{project.name}</h1>
            <Badge tone={isArchived ? 'neutral' : 'success'} dot>
              {isArchived ? '已归档' : '进行中'}
            </Badge>
          </div>
          <p className="page-description">
            {project.description ?? (isArchived ? '历史项目，仅供查阅。' : '可在项目设置中补充项目目标与业务口径。')}
          </p>
          <div className="project-header-meta">
            <span>{template?.name ?? project.templateId}</span>
            <span className="project-meta-sep" aria-hidden="true" />
            <span>rev {project.revision}</span>
            <span className="project-meta-sep" aria-hidden="true" />
            <span className="mono">{shortenId(project.id, 10)}</span>
          </div>
        </div>
        <div className="page-actions">
          <Link to={`/projects/${project.id}/backups`} className="btn btn-secondary btn-md">
            <Icon name="archive" size={14} />
            备份与恢复
          </Link>
          <Link to={`/projects/${project.id}/settings`} className="btn btn-secondary btn-md">
            <Icon name="settings" size={14} />
            项目设置
          </Link>
          <Button
            variant={isArchived ? 'secondary' : 'ghost'}
            icon={<Icon name={isArchived ? 'upload' : 'archive'} size={14} />}
            onClick={() => {
              setActionError(null);
              setConfirmOpen(true);
            }}
            data-testid={isArchived ? 'restore-project' : 'archive-project'}
          >
            {isArchived ? '恢复项目' : '归档'}
          </Button>
        </div>
      </header>

      {isArchived ? (
        <Alert tone="warning" title="此项目已归档">
          <p>归档项目只读保留目录、配置、事件与备份；恢复后可继续编辑。</p>
        </Alert>
      ) : null}

      {!isArchived && <nav className="launch-grid">{([["assets","database","数据资产","导入表格与查看版本"],["sql","code","SQL 试算","编辑只读查询"],["etl","layers","ETL 加工","创建和复用加工任务"],["workflows","workflow","工作流","查看执行步骤和回执"]] as const).map(([url,icon,title,desc])=><Link key={url} to={"/projects/"+project.id+"/"+url}><Icon name={icon}/>{title}<small>{desc}</small></Link>)}</nav>}<ProjectNextStep project={project} events={events}/>
      <div className="project-detail-grid">
        <div className="project-detail-main">
          <details className="card"><summary className="card-header">项目详情 · 版本与存储位置</summary><section aria-labelledby="project-info-title">
            <div className="card-header">
              <div className="card-title-group">
                <h2 id="project-info-title">项目信息</h2>
                
              </div>
            </div>
            <div className="card-body">
              <dl className="info-grid project-info-grid">
                <div>
                  <dt>项目模板</dt>
                  <dd>{template?.name ?? project.templateId}</dd>
                </div>
                {mode === 'professional' ? (
                  <div>
                    <dt>模板版本</dt>
                    <dd>v{project.templateVersion}</dd>
                  </div>
                ) : null}
                <div>
                  <dt>数据分层</dt>
                  <dd>
                    <LayerPipeline layers={project.layers} />
                  </dd>
                </div>
                <div>
                  <dt>项目版本</dt>
                  <dd>rev {project.revision}</dd>
                </div>
                <div>
                  <dt>创建时间</dt>
                  <dd>{formatDateTime(project.createdAt)}</dd>
                </div>
                <div>
                  <dt>更新时间</dt>
                  <dd>{formatDateTime(project.updatedAt)}</dd>
                </div>
                <div>
                  <dt>最近打开</dt>
                  <dd>{formatDateTime(project.lastOpenedAt)}</dd>
                </div>
                {mode === 'professional' ? (
                  <>
                    <div>
                      <dt>项目目录</dt>
                      <dd className="mono">{project.directoryName}</dd>
                    </div>
                    <div className="info-span">
                      <dt>项目标识</dt>
                      <dd className="mono">{project.id}</dd>
                    </div>
                  </>
                ) : null}
              </dl>
            </div>
          </section></details><section className="card" id="project-tools" tabIndex={-1} aria-labelledby="project-config-title">
            <div className="card-header">
              <div className="card-title-group">
                <h2 id="project-config-title">全部工具</h2>
                
              </div>
            </div>
            <div className="card-body">
              <p className="body-text">
                {isArchived ? '此处保留原工具入口，归档期间只可查看允许的历史记录。' :
                  '先在数据资产中导入表格，再选择需要的分析或加工工具。'}
              </p>
              <div className="config-layer-block">
                <span className="config-label">数仓分层</span>
                <LayerPipeline layers={project.layers} />
              </div>
              {features.length > 0 ? (
                <div className="feature-list">
                  {features.filter(f=>f.route).map((feature) => feature.route ? (
                    <Link className="feature-row feature-link" key={feature.key}
                      to={`/projects/${project.id}/${feature.route}`}>
                      <span>{feature.label}</span>
                      <Icon name="arrowRight" size={14} />
                    </Link>
                  ) : (
                    <div className="feature-row" key={feature.key}>
                      <span>{feature.label}</span>
                      <Badge tone="neutral">后续阶段</Badge>
                    </div>
                  ))}
                </div>
              ) : null}
              <p className="config-note">
                <Icon name="info" size={14} />
                {isArchived ? '项目归档期间不能上传、签认或执行任务。' : '指标签认后可在项目内发布。顶栏 AI 面板可逐步执行只读核对。'}
              </p>
            </div>
          </section>
        </div>

        <div className="project-detail-side">
          <section className="card" aria-labelledby="project-events-title">
            <div className="card-header">
              <div className="card-title-group">
                <h2 id="project-events-title">最近事件</h2>
                <Link className="btn btn-ghost btn-sm" to={'/projects/'+currentProject.id+'/activity'}>查看全部活动</Link>
                <Button
                  variant="ghost"
                  size="sm"
                  aria-label="刷新项目事件"
                  onClick={events.reload}
                  icon={<Icon name="refresh" size={13} />}
                />
              </div>
            </div>
            <div className="card-body card-body-flush">
              {events.loading ? (
                <div className="card-pad">
                  <Skeleton lines={4} />
                </div>
              ) : events.error ? (
                <div className="card-pad">
                  <Alert tone="warning" title="事件读取失败">
                    <p>{events.error.message}</p>
                  </Alert>
                </div>
              ) : events.items.length === 0 ? (
                <EmptyState icon="activity" title="还没有事件" description="项目操作会记录在这里。" />
              ) : (
                <ul className="event-list">
                  {events.items
                    .slice()
                    .reverse()
                    .map((event) => (
                      <li className="event-row" key={event.cursor}>
                        <span className="event-dot" aria-hidden="true" />
                        <span className="event-main">
                          <span className="event-label">{describeProjectActivity(event.type).label}</span>
                          <span className="event-time">{formatDateTime(event.occurredAt)}</span>
                        </span>
                        <span className="event-cursor mono">#{event.cursor}</span>
                      </li>
                    ))}
                </ul>
              )}
            </div>
          </section>

          {mode === 'professional' ? (
            <section className="card" aria-labelledby="project-next-title">
              <div className="card-header">
                <h2 id="project-next-title">常用分析</h2>
              </div>
              <div className="card-body">
                <div className="tools-list"><Link to={`/projects/${project.id}/assets/statistics`}>分组汇总与报告</Link><Link to={`/projects/${project.id}/assets/merge`}>合并多张表格</Link><Link to={`/projects/${project.id}/assets/compare`}>两表差异比较</Link></div>
                <p className="config-note"><a href="/ledger.html" target="_blank" rel="noopener">
                  开始核对合同与回款</a>（独立合成案例，新标签页）</p>
              </div>
            </section>
          ) : null}
        </div>
      </div>

      <Modal
        open={confirmOpen}
        busy={submitting}
        title={isArchived ? '恢复项目' : '归档项目'}
        description={
          isArchived
            ? '恢复后项目重新出现在进行中列表，可继续编辑。'
            : '归档不会删除目录、配置、事件或备份；项目将变为只读。'
        }
        onClose={() => setConfirmOpen(false)}
        footer={
          <>
            <Button variant="ghost" onClick={() => setConfirmOpen(false)} disabled={submitting}>
              取消
            </Button>
            <Button
              variant={isArchived ? 'primary' : 'danger'}
              onClick={() => void toggleStatus()}
              disabled={submitting}
              data-testid="confirm-project-status"
            >
              {submitting ? '处理中…' : isArchived ? '确认恢复' : '确认归档'}
            </Button>
          </>
        }
      >
        <p className="body-text">
          项目：<strong className="project-status-name">{project.name}</strong>（当前 rev {project.revision}）
        </p>
        {actionError ? (
          <Alert tone="danger" title="操作失败">
            <p>{actionError.message}</p>
            <p className="mono text-xs">
              code={actionError.code} · traceId={actionError.traceId}
            </p>
          </Alert>
        ) : null}
      </Modal>
    </div>
  );
}



