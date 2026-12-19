import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useWorkspace } from '../context/workspace';
import { useSearchField } from '../hooks/useSearchField';
import { useProjectList } from '../hooks/useProjectList';
import { Icon } from './Icon';
import { Badge } from './ui/Badge';
import { Button } from './ui/Button';
import { Modal } from './ui/Modal';
import { featurePath } from '../lib/navigation';
import { prepareSingleFile } from '../lib/singleFileHandoff';
import type { ProjectGoal } from '../lib/projectGoal';

function QuickSwitch({ id, close }: { id: string; close: () => void }): ReactNode {
  const {
    projects, currentProject, projectsLoading, projectsError, openCreateDialog, lastProjectId,
    refreshProjects
  } = useWorkspace();
  const navigate = useNavigate();
  const search = useSearchField();
  const results = useProjectList({ q: search.query, status: 'all', sort: 'recent' }, !!search.query);
  const [submitted, setSubmitted] = useState<string | null>(null);
  const searching = !!search.value.trim();
  const lastProject = projects.find((project) => project.id === lastProjectId);
  const recent = projects.slice(0, 8);
  const items = searching ? results.items : recent;
  const loading = search.pending || (searching ? results.loading : projectsLoading && !projects.length);
  const error = searching ? results.error : projectsError;
  const extraCurrent = !searching && currentProject && !recent.some((p) => p.id === currentProject.id);
  const firstResult = items[0]?.id;

  useEffect(() => {
    refreshProjects();
    search.inputRef.current?.focus({ preventScroll: true });
  }, [refreshProjects, search.inputRef]);

  // Enter while typing waits for that exact query. Never open a stale recent project.
  useEffect(() => {
    if (submitted === null) return;
    if (submitted !== search.value.trim()) {
      setSubmitted(null);
      return;
    }
    if (loading) return;
    setSubmitted(null);
    if (!error && firstResult && search.inputRef.current === document.activeElement) {
      close();
      navigate('/projects/' + firstResult);
    }
  }, [submitted, search.value, loading, firstResult, error, navigate, close, search.inputRef]);

  const onKey = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.nativeEvent.isComposing || event.keyCode === 229 || event.defaultPrevented) return;
    const target = event.target as HTMLElement;
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
    } else if (event.key === 'Enter' && target === search.inputRef.current) {
      event.preventDefault();
      setSubmitted(search.value.trim());
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      setSubmitted(null);
      const entries = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(
        '.search-input, .switcher-item, .switcher-action:not(:disabled)'
      ));
      const position = entries.indexOf(target);
      const delta = event.key === 'ArrowDown' ? 1 : -1;
      entries[(position + delta + entries.length) % entries.length]?.focus();
    }
  };

  return (
    <div className="project-switcher-menu" id={id} role="dialog" aria-label="切换项目"
      data-testid="project-switcher-menu" onKeyDown={onKey}>
      <div className="switcher-search">
        <div className="search-field">
          <Icon name="search" size={15} />
          <input ref={search.inputRef} {...search.inputProps} className="search-input" type="search"
            aria-label="搜索全部项目" placeholder="项目名称或描述，含归档" autoComplete="off"
            data-testid="switcher-search" />
          {search.value && (
            <button className="search-clear" type="button" aria-label="清空项目关键词" onClick={search.clear}>
              <Icon name="close" size={13} />
            </button>
          )}
        </div>
      </div>
      <div className="switcher-head">
        <span role="status">{loading ? '正在查找…' : searching ? '搜索结果' : '最近项目'}</span>
        {lastProject && !currentProject && !searching ? (
          <span className="switcher-hint" title={lastProject.name}>上次：{lastProject.name}</span>
        ) : (
          <span className="switcher-hint">↑ ↓ 选择 · Enter 打开</span>
        )}
      </div>
      <div className="switcher-results" aria-busy={loading}>
        {loading ? (
          <p className="switcher-empty">正在读取项目…</p>
        ) : error ? (
          <div className="switcher-empty" role="alert">
            读取失败。<button type="button" className="switcher-action"
              onClick={searching ? results.reload : refreshProjects}>重试</button>
          </div>
        ) : (
          <>
            {!items.length && !extraCurrent ? (
              <p className="switcher-empty" role="status">{searching ? '没有匹配的项目' : '暂无进行中的项目，搜索可查看已归档项目'}</p>
            ) : null}
            {(extraCurrent && currentProject ? [currentProject, ...items] : items).map((project) => (
              <button key={project.id} type="button" title={project.name}
                aria-current={project.id === currentProject?.id ? 'page' : undefined}
                className={'switcher-item' + (project.id === currentProject?.id ? ' is-current' : '')}
                onClick={() => { close(); navigate('/projects/' + project.id); }}
                data-testid={'switch-project-' + project.id}>
                <span className="switcher-item-main">
                  <span className="switcher-item-name">{project.name}</span>
                  <span className="switcher-item-meta">
                    {project.status === 'archived' ? '已归档 · ' : ''}
                    {project.layers.length ? project.layers.join(' → ') : '自定义分层'}
                  </span>
                </span>
                {project.id === currentProject?.id ? <Icon name="check" size={15} /> : null}
              </button>
            ))}
            {searching && results.nextCursor ? (
              <button type="button" className="switcher-action" onClick={results.loadMore}
                disabled={results.loadingMore}>
                {results.loadingMore ? '加载中…' : results.moreError ? '加载失败，重试' : '更多匹配项目'}
              </button>
            ) : null}
          </>
        )}
      </div>
      <div className="switcher-footer">
        <button type="button" className="switcher-action"
          onClick={() => { close(); navigate('/professional'); }}>全部项目</button>
        <button type="button" className="switcher-action is-primary"
          onClick={() => { close(); openCreateDialog(); }} data-testid="switcher-create-project">
          <Icon name="plus" size={14} /> 新建项目
        </button>
      </div>
    </div>
  );
}

export function ProjectSwitcher(): ReactNode {
  const { currentProject, currentProjectId, currentLoading } = useWorkspace();
  const { pathname } = useLocation();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const id = useId();

  useEffect(() => setOpen(false), [pathname]);

  useEffect(() => {
    const shortcut = (event: globalThis.KeyboardEvent): void => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey ||
          event.key.toLowerCase() !== 'k' || event.isComposing || event.defaultPrevented ||
          document.querySelector('dialog[open], [aria-modal="true"]')) return;
      event.preventDefault();
      setOpen(true);
      rootRef.current?.querySelector<HTMLInputElement>('input')?.select();
    };
    document.addEventListener('keydown', shortcut);
    return () => document.removeEventListener('keydown', shortcut);
  }, []);

  useEffect(() => {
    if (!open) return;
    const dismiss = (event: Event): void => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('focusin', dismiss);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('focusin', dismiss);
    };
  }, [open]);

  const close = (): void => {
    setOpen(false);
    triggerRef.current?.focus({ preventScroll: true });
  };
  const label = currentProject?.name ?? (currentProjectId ? (currentLoading ? '项目加载中…' : '项目不可用') : '工作区');

  return (
    <div className="project-switcher" ref={rootRef}>
      <button type="button" ref={triggerRef} className={'project-switcher-trigger' + (open ? ' is-open' : '')}
        title="快速切换项目 (Ctrl + K)" aria-keyshortcuts="Control+k Meta+k"
        aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? id : undefined}
        onClick={() => setOpen((value) => !value)} data-testid="project-switcher">
        <Icon name="projects" size={15} />
        <span className="project-switcher-label" title={label}>{label}</span>
        {currentProject?.status === 'archived' ? <Badge tone="neutral">已归档</Badge> : null}
        <kbd className="switcher-shortcut">Ctrl K</kbd>
        <Icon name="chevronDown" size={14} className="project-switcher-chevron" />
      </button>
      {open ? <QuickSwitch id={id} close={close} /> : null}
    </div>
  );
}

/** Unlike Ctrl+K, this is a choice of a writable destination. Never submit a default. */
export function GoalProjectPicker({ goal, close, file }: { goal: ProjectGoal | 'compare' | 'merge' | 'stats'; close: () => void; file?: File | null }): ReactNode {
  const { lastProjectId, openCreateForGoal } = useWorkspace();
  const navigate = useNavigate();
  const search = useSearchField();
  const list = useProjectList({ q: search.query, status: 'active', sort: 'recent', limit: 8 });
  const pending = list.loading || search.pending;
  return (
    <Modal open title="选择项目" onClose={close}
      description={goal === 'stats' ? '选一个项目，从已有表格开始。现在不计算，也不保存报告。' : goal === 'merge' ? '选择保存着各月表格的项目。现在只选项目，不会产生新表。' : goal === 'compare' ? '选择已有项目，再选择两张已获授权的表格；不会自动导入或改写文件。' : goal === 'check'
        ? '选一张表要保存到哪个项目。这里只选位置，不会自动导入文件。'
        : '资料只保存在所选项目。没有表格也能整理文档。'}
      footer={<>
        <Button variant="ghost" onClick={close}>取消</Button>
        {goal !== 'stats' && goal !== 'compare' && goal !== 'merge' && <Button variant="primary" onClick={() => { close(); openCreateForGoal(goal, file); }}
          data-testid="goal-create-project">新建项目</Button>}
      </>}>
      <div className="goal-picker">
        <div className="search-field">
          <Icon name="search" size={15} />
          <input {...search.inputProps} ref={search.inputRef} data-initial-focus type="search"
            className="search-input" aria-label="搜索进行中的项目" placeholder="搜索进行中的项目" autoComplete="off"/>
        </div>
        <div aria-busy={pending} className="goal-picker-results">
          {pending ? <p role="status">正在读取项目…</p> : list.error ?
            <p role="alert">项目读取失败。<Button size="sm" onClick={list.reload}>重试</Button></p> :
            list.items.length ? <>
              {list.items.map(item => <button type="button" className="switcher-item" key={item.id}
                onClick={() => { close(); if (goal==='stats') navigate(`/projects/${encodeURIComponent(item.id)}/assets/statistics`); else if (goal==='merge') navigate(`/projects/${encodeURIComponent(item.id)}/assets/merge`); else if (goal==='compare') navigate(`/projects/${encodeURIComponent(item.id)}/assets/compare`); else if (file && goal==='check') {
                  const next=prepareSingleFile(item.id,file); navigate(next.pathname,{state:next.state});
                } else navigate(featurePath('project', item.id)!, { state: { projectGoal: goal } }); }}
                data-testid={'goal-project-' + item.id}>
                <span className="switcher-item-main">
                  <span className="switcher-item-name">{item.name}</span>
                  {item.description && <span className="switcher-item-meta">{item.description}</span>}
                </span>
                {item.id === lastProjectId && <Badge tone="accent">最近</Badge>}
                <Icon name="chevronRight" size={15}/>
              </button>)}
              {list.nextCursor && <Button disabled={list.loadingMore} variant="ghost" onClick={list.loadMore}>
                {list.loadingMore ? '正在读取…' : list.moreError ? '加载失败，重试' : '加载更多'}
              </Button>}
            </> : <p role="status">{search.query ? '没有匹配的进行中项目。请换个词或清空搜索。' :
              (goal === 'merge' ? '请先在首页新建项目，并把至少两张同类表分别导入为项目资产。' : goal === 'compare' ? '暂无进行中的项目。请先在首页新建项目，并导入两张已获授权的表。' : '暂无进行中的项目。可新建项目，已归档项目只能查阅。')}</p>}
        </div>
      </div>
    </Modal>
  );
}
