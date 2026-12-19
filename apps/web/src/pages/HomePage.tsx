import { useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { Link, useLocation, useNavigate, useNavigationType } from 'react-router-dom';
import { singleFileError } from '../lib/singleFileHandoff';
import { useSearchField } from '../hooks/useSearchField';
import type { Project, ProjectListStatus, ProjectSort } from '@datapilot/contracts';
import { useWorkspace } from '../context/workspace';
import { useHealth } from '../context/health';
import { useProjectList } from '../hooks/useProjectList';
import { formatDateTime } from '../lib/format';
import { Icon } from '../components/Icon';
import { Alert } from '../components/ui/Alert';
import { Badge } from '../components/ui/Badge';
import { Button } from '../components/ui/Button';
import { EmptyState } from '../components/ui/EmptyState';
import { Skeleton } from '../components/ui/Skeleton';

import { GoalProjectPicker } from '../components/ProjectSwitcher';
import { featurePath, groups, navigation } from '../lib/navigation';
import { featureName } from '../lib/terminology';
import type { ProjectGoal } from '../lib/projectGoal';
import './WorkspaceTasks.css';

// At most one ephemeral return target. No business content or search text in the URL.
let returnTo: { entry: string; target: string } | null = null;

function ProjectRow({
  project,
  templateName,
  onOpen,
  isLast
}: {
  project: Project;
  templateName: string;
  onOpen: () => void;
  isLast: boolean;
}): ReactNode {
  return (
    <Link
      to={`/projects/${project.id}`}
      className="project-row"
      onClick={onOpen}
      data-testid={`project-row-${project.id}`}
    >
      <span className="project-row-icon" aria-hidden="true">
        <Icon name="projects" size={16} />
      </span>
      <span className="project-row-main">
        <span className="project-row-title">
          <span className="project-name">{project.name}</span>
          {isLast ? <Badge tone="accent">最近</Badge> : null}
          {project.status === 'archived' ? <Badge tone="neutral">已归档</Badge> :
            <span className="row-active-state">进行中</span>}
        </span>
        <span className="project-description">{project.description ?? '暂无项目描述'}</span>
        <span className="project-meta">
          <span>{templateName}</span>
          <span className="project-meta-sep" aria-hidden="true" />
          <span>{project.layers.length > 0 ? project.layers.join(' → ') : '自定义分层'}</span>
          <span className="project-meta-sep" aria-hidden="true" />
          <span>rev {project.revision}</span>
          <span className="project-meta-sep" aria-hidden="true" />
          <span>
            {project.status === 'archived' ? '归档于' : '最近活动'}{' '}
            {formatDateTime(project.archivedAt ?? project.lastOpenedAt ?? project.updatedAt)}
          </span>
        </span>
      </span>
      <span className="project-row-side">
        <Icon name="chevronRight" size={16} />
      </span>
    </Link>
  );
}

// Product release checkpoints keep the RC disclosure; a final release does not.
export function isRc1DevelopmentCandidate(version?: string): boolean {
  return /^1\.0\.0-rc\.1(?:\.s\d+)?$/.test(version ?? '');
}

export function HomePage(): ReactNode {
  const { openCreateDialog, templates, lastProjectId, mode } = useWorkspace();
  const { health, system } = useHealth();
  const root = health?.checks.storage.dataRoot?.replaceAll('\\', '/').replace(/\/+$/, '') ?? '';
  const workspaceKind = /\/demo-runs\/synthetic-[^/]+$/i.test(root) ? 'temporary' :
    /\/local-workspace$/i.test(root) ? 'persistent' : null;
  const location = useLocation();
  const navigate = useNavigate();
  const saved = location.state?.projectFilters;
  const search = useSearchField(saved?.q ?? '');
  const debouncedSearch = search.query;
  const [status, setStatus] = useState<ProjectListStatus>(saved?.status ?? 'active');
  const [sort, setSort] = useState<ProjectSort>(saved?.sort ?? 'recent');

  // Keep Back useful without putting the project name in the URL or creating history on each keystroke.
  useEffect(() => {
    if ((saved?.q ?? '') === debouncedSearch && (saved?.status ?? 'active') === status &&
        (saved?.sort ?? 'recent') === sort) return;
    navigate({ pathname: location.pathname, search: location.search, hash: location.hash }, {
      replace: true,
      state: { ...location.state, projectFilters: { q: debouncedSearch, status, sort } }
    });
  }, [debouncedSearch, location, navigate, saved, sort, status]);

  const list = useProjectList({ q: debouncedSearch, status, sort });
  const templateNames = useMemo(
    () => new Map(templates.map((template) => [template.id, template.name])),
    [templates]
  );
  const hasFilters = debouncedSearch.length > 0 || status !== 'active';
  const needArchive = !hasFilters && !search.pending && !list.loading && !list.error && !list.items.length;
  const archive = useProjectList({ q: '', status: 'archived', sort: 'recent', limit: 1 }, needArchive);
  const archiveOnly = needArchive && archive.items.length > 0;
  const loading = search.pending || list.loading || (needArchive && archive.loading);
  const failed = list.error ?? (needArchive ? archive.error : null);
  const recent = !loading && !failed && !hasFilters
    ? list.items.find(p => p.status === 'active' && p.id === lastProjectId && p.lastOpenedAt) : null;
  const [goal, setGoal] = useState<ProjectGoal | 'compare' | 'merge' | 'stats' | null>(null);
  const [singleFile,setSingleFile]=useState<File|null>(null);
  const [fileProblem,setFileProblem]=useState('');
  const homeFileInput=useRef<HTMLInputElement>(null);
  const pickerTrigger = useRef<HTMLButtonElement>(null);
  const choose = (intent: ProjectGoal | 'compare' | 'merge' | 'stats') => (event: MouseEvent<HTMLButtonElement>) => {
    pickerTrigger.current = event.currentTarget;
    setGoal(intent);
  };
  const candidate = isRc1DevelopmentCandidate(system?.version) && <Badge tone="warning">1.0 开发候选</Badge>;
  const navigationType = useNavigationType();
  const remember = (target: string) => { returnTo = { entry: location.key, target }; };
  useEffect(() => {
    if (loading || navigationType !== 'POP' || returnTo?.entry !== location.key) return;
    const target = returnTo.target;
    const frame = requestAnimationFrame(() => {
      returnTo = null;
      if (document.activeElement !== document.body && document.activeElement?.id !== 'main-content') return;
      const row = document.querySelector<HTMLElement>('[data-testid="' + CSS.escape(target) + '"]');
      (row ?? search.inputRef.current)?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [loading, location.key, navigationType, search.inputRef]);

  return (
    <div className="page project-hub">
      {mode === 'professional' ? (
        <><header className="page-header pro-head">
          <div>
            <p className="eyebrow">工作区 / 项目</p>
            {candidate}
            <h1>项目工作台</h1>
            <p className="page-description">
              打开项目，继续处理数据、查询和工作流。
            </p>
          </div>
          <div className="page-actions">
            
            <Button
              variant="primary"
              icon={<Icon name="plus" size={15} />}
              onClick={openCreateDialog}
              data-testid="create-project-button"
            >
              新建项目
            </Button>
            </div></header><nav className="launch-grid"><a href="/ledger.html"><Icon name="chart" />多表核对实验室<small>追踪回款明细与合同差异</small></a><Link to="/connector-lab"><Icon name="database" size={15}/>连接预演<small>检查只读数据源配置</small></Link>
            <Link className="btn btn-secondary btn-md" to="/training/a07"><Icon name="layers" size={15}/>科研实训<small>A07 · 清洗与独立复算</small></Link>
            <Link className="btn btn-secondary btn-md" to="/engineering/a08"><Icon name="layers" size={15}/>工程验收<small>A08 · 分片任务与回执</small></Link></nav></>
      ) : (
        <header className="home-welcome">
          <div className="home-welcome-main">
            <div className="home-kicker"><span className="eyebrow">数智清源 · 工作台</span>{candidate}</div>
            <h1>这次想核对什么？</h1>
            <p>手头有表？用一张 CSV 或 Excel 检查错漏。没有文件？打开内置回款示例，不用建项目。</p>
            <div className="p02-file-start">
              <label htmlFor="p02-home-file">先选一张表 <span>CSV 或一个工作表的 XLSX</span></label>
              <input ref={homeFileInput} id="p02-home-file" data-testid="home-single-file" type="file" accept=".csv,.xlsx" aria-describedby="p02-file-state" onChange={e=>{
                const f=e.currentTarget.files?.[0]??null; const problem=f?singleFileError(f):null;
                setFileProblem(problem??''); setSingleFile(problem?null:f); if(problem)e.currentTarget.value='';
              }}/>
              <p role="status" id="p02-file-state" data-testid="home-file-status">{fileProblem || (singleFile ? '仅在浏览器中选择了「'+singleFile.name+'」。还没有上传、暂存或保存。' : '先选文件，再选保存到哪个项目。也可以直接打开项目里已有的表。')}</p>
              {singleFile && <button type="button" className="btn btn-ghost btn-sm" onClick={()=>{setSingleFile(null);setFileProblem('');if(homeFileInput.current)homeFileInput.current.value='';}}>取消选择</button>}
            </div>
            <div className="home-actions">
              <Button variant="primary" icon={<Icon name="shield" size={17}/>} onClick={choose('check')}
                data-testid="home-check">{singleFile?'选择目标项目':'检查一张表'}</Button>
              <Button variant="secondary" onClick={choose('compare')} data-testid="p03-home">对比两张表</Button>
              <a href={navigation.ledger.path} className="btn btn-secondary btn-md" data-testid="home-example">
                <Icon name="chart" size={16}/>看一个核对例子
              </a>
            </div>
            <div className="home-secondary">
              <Button variant="ghost" size="sm" onClick={choose('merge')} data-testid="p04-home">合并多份同类表</Button>
              <Button variant="ghost" size="sm" onClick={choose('stats')} data-testid="p05-home">统计一张表</Button>
              <Button variant="ghost" size="sm" icon={<Icon name="book" size={15}/>}
                onClick={choose('knowledge')} data-testid="home-knowledge">建立项目知识库</Button>
              <Button variant="ghost" size="sm" icon={<Icon name="plus" size={15}/>}
                onClick={openCreateDialog} data-testid="create-project-button">新建项目</Button>
            </div>
          </div>
          {recent && <Link className="resume-project" to={featurePath('project', recent.id)!}
            data-testid="continue-project" onClick={() => remember('continue-project')}>
            <span className="resume-label">继续上次项目 <Icon name="arrowRight" size={16}/></span>
            <strong title={recent.name}>{recent.name}</strong>
            {recent.description && <span className="project-description">{recent.description}</span>}
            <span className="project-meta">进行中 · 最近打开 {formatDateTime(recent.lastOpenedAt)}</span>
          </Link>}
        </header>
      )}
      {goal && <GoalProjectPicker goal={goal} file={goal==='check'?singleFile:null} close={() => {
        setGoal(null);
        pickerTrigger.current?.focus({ preventScroll: true });
      }}/>}

      {workspaceKind ? (
        <div data-testid="workspace-kind">
          <Alert tone="info" title={workspaceKind === 'persistent' ? '长期工作区' : '临时演示工作区'}>
            <p>{workspaceKind === 'persistent'
              ? '关闭程序后项目仍保留；下次使用「启动长期工作台」载入同一工作区。'
              : '再次启动演示会另建工作区。需要保留成果时，请先下载备份。'}</p>
          </Alert>
        </div>
      ) : null}

      {mode === 'light' && (
        <div className="home-projects-head">
          <h2>我的项目</h2>
          <details className="home-examples">
            <summary>案例与练习 <Icon name="chevronDown" size={13}/></summary>
            <div>
              {groups.examples.items.map(id => id === 'ledger'
                ? <a key={id} href={navigation[id].path}>多表核对实验室 · 独立合成案例</a>
                : <Link key={id} to={navigation[id].path}>{featureName(id, mode)}</Link>)}
              <span>助手接管练习在项目的 AI 面板中。</span>
            </div>
          </details>
        </div>
      )}
      <div className="project-toolbar">
        <div className="search-field">
          <Icon name="search" size={15} />
          <input
            className="search-input"
            type="search"
            placeholder="搜索项目名称或描述"
            aria-label="搜索项目"
            {...search.inputProps}
            ref={search.inputRef}
            data-testid="project-search"
          />
          {search.value.length > 0 ? (
            <button
              type="button"
              className="search-clear"
              aria-label="清空搜索"
              onClick={search.clear}
            >
              <Icon name="close" size={13} />
            </button>
          ) : null}
        </div>

        <div className="toolbar-right">
          <div className="segmented" role="group" aria-label="项目状态">
            {(
              [
                ['active', '进行中'],
                ['archived', '已归档'],
                ['all', '全部']
              ] as Array<[ProjectListStatus, string]>
            ).map(([value, label]) => (
              <button
                key={value}
                type="button"
                className={`segmented-item${status === value ? ' is-active' : ''}`}
                aria-pressed={status === value}
                onClick={() => setStatus(value)}
                data-testid={`status-filter-${value}`}
              >
                {label}
              </button>
            ))}
          </div>

          <label className="select-field">
            <span className="sr-only">项目排序</span>
            <select
              className="select"
              value={sort}
              onChange={(event) => setSort(event.target.value as ProjectSort)}
              data-testid="project-sort"
            >
              <option value="recent">最近使用</option>
              <option value="created">创建时间</option>
              <option value="name">名称</option>
            </select>
            <Icon name="chevronDown" size={13} />
          </label>
        </div>
      </div>

      {failed ? (
        <Alert
          tone="danger"
          title="项目列表同步失败"
          action={
            <Button variant="secondary" size="sm" onClick={list.error ? list.reload : archive.reload}>
              重试
            </Button>
          }
        >
          <p>{failed.message}</p>
          <p className="mono text-xs">
            code={failed.code} · traceId={failed.traceId}
          </p>
        </Alert>
      ) : (
        <>
          <div className="list-summary" role="status" aria-live="polite">
            <span>
              {loading ? '正在读取项目…' : `${list.nextCursor ? '已加载 ' : ''}${list.items.length} 个项目`}
              {!search.pending && debouncedSearch ? ` · 搜索“${debouncedSearch}”` : ''}
            </span>
          </div>

          <section className="project-list-panel" aria-label="项目列表" aria-busy={loading || list.loadingMore}>
            {loading ? (
              <div className="project-list-loading">
                {Array.from({ length: 4 }, (_, index) => (
                  <div className="project-skeleton-row" key={index}>
                    <Skeleton lines={2} />
                  </div>
                ))}
              </div>
            ) : list.items.length === 0 ? (
              <div data-testid="project-empty">
                <EmptyState icon={archiveOnly ? 'archive' : 'projects'}
                  title={archiveOnly ? '只有已归档项目' : hasFilters ? '没有匹配的项目' : '当前工作区还没有项目'}
                  description={archiveOnly ? '可以查阅历史资料，恢复后再继续编辑。' :
                    hasFilters ? '调整搜索词或筛选条件后重试。' : '先看独立例子，或选择上方任务。项目只保存在本机。'}
                  action={archiveOnly ?
                    <Button onClick={() => setStatus('archived')}>查看已归档</Button> :
                    hasFilters ? <Button onClick={() => { search.clear(); setStatus('active'); }}>清除筛选</Button> :
                    <a href="/help.html#start" target="_blank" rel="noopener">第一次使用？看图解和操作步骤 ↗</a>}
                />
              </div>
            ) : (
              <>
                <div className="project-rows">
                  {list.items.map((project) => (
                    <ProjectRow
                      key={project.id}
                      project={project}
                      templateName={templateNames.get(project.templateId) ?? project.templateId}
                      isLast={project.id === lastProjectId && project.status === 'active'}
                      onOpen={() => remember('project-row-' + project.id)}
                    />
                  ))}
                </div>
                {list.nextCursor ? (
                  <div className="list-more">
                    {list.moreError ? <span role="alert">加载失败，已保留现有项目。</span> : null}
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={list.loadMore}
                      disabled={list.loadingMore || search.pending}
                    >
                      {list.loadingMore ? '加载中…' : list.moreError ? '重新加载' : '加载更多'}
                    </Button>
                  </div>
                ) : null}
              </>
            )}
          </section>
        </>
      )}

      <p className="page-footnote">
        <Icon name="lock" size={14} />
        项目保存在本地 SQLite；当前为单用户本地工作区，尚未启用登录与多用户权限。
      </p>
    </div>
  );
}

