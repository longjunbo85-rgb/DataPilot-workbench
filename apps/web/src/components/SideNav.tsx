import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { useWorkspace } from '../context/workspace';
import {
  activeFeature, groups, helpHref, lightProject, navigation, navigationHref, professionalProject
} from '../lib/navigation';
import { featureName, type FeatureId } from '../lib/terminology';
import { Icon } from './Icon';

interface SideNavProps {
  collapsed: boolean;
  mobileOpen: boolean;
  inactive: boolean;
  onToggleCollapsed: () => void;
  onCloseMobile: () => void;
}

interface GroupProps {
  id: keyof typeof groups;
  current: boolean;
  children: ReactNode;
}

function Group({ id, current, children }: GroupProps): ReactNode {
  const { title, icon } = groups[id];
  const [expanded, setExpanded] = useState(current);
  // React to *entering* a group, not to every local filter or receipt change.
  useLayoutEffect(() => { if (current) setExpanded(true); }, [current]);
  return (
    <div className="nav-group">
      <button type="button" className={'nav-item nav-group-trigger' + (current ? ' has-current' : '')}
        aria-label={title} aria-controls={'nav-' + id} aria-expanded={expanded} title={title}
        onClick={() => setExpanded(value => !value)}>
        <Icon name={icon} />
        <span className="nav-label">{title}</span>
        <Icon className="nav-caret" name={expanded ? 'chevronDown' : 'chevronRight'} />
      </button>
      <div className="nav-children" id={'nav-' + id} hidden={!expanded}>{children}</div>
    </div>
  );
}

export function SideNav({
  collapsed, mobileOpen, inactive, onToggleCollapsed, onCloseMobile
}: SideNavProps): ReactNode {
  const { mode, currentProject, currentProjectId, currentLoading } = useWorkspace();
  const { pathname, search } = useLocation();
  const active = activeFeature(pathname, search);
  const selected = active === 'import' || active === 'asset' || active === 'quickCheck' || active === 'monthlyAppend' ? 'assets' : active;
  const scroll = useRef<HTMLElement>(null);
  const pro = mode === 'professional';

  useLayoutEffect(() => {
    if (inactive) return;
    const frame = requestAnimationFrame(() => {
      // Scroll just this rail. Do not focus, scroll or remount the user's work.
      const nav = scroll.current;
      const row = nav?.querySelector<HTMLElement>('[aria-current="page"]');
      if (!nav || !row?.offsetHeight) return;
      const top = row.getBoundingClientRect().top - nav.getBoundingClientRect().top;
      if (top < 0) nav.scrollTop += top - 6;
      else if (top + row.offsetHeight > nav.clientHeight) nav.scrollTop += top + row.offsetHeight - nav.clientHeight + 6;
    });
    return () => cancelAnimationFrame(frame);
  }, [selected, mode, inactive, collapsed, currentProjectId]);

  function item(id: FeatureId) {
    const to = navigationHref(id, mode, currentProjectId);
    if (to === null) return null;
    const { icon, hint } = navigation[id];
    const label = featureName(id, mode);
    const props = {
      className: 'nav-item' + (id === selected ? ' is-active' : ''),
      'aria-label': label,
      'aria-current': id === selected ? 'page' as const : undefined,
      'data-feature': id,
      onClick: onCloseMobile,
      title: hint === label ? label : label + ' · ' + hint
    };
    const content = <><Icon name={icon} /><span className="nav-label">{label}</span></>;
    if (id === 'help') return <a key={id} {...props} href={helpHref(active)} target="_blank" rel="noopener">{content}</a>;
    if (id === 'ledger') return <div key={id}>
      <a {...props} href={to} aria-describedby="nav-ledger-scope" target={currentProjectId ? '_blank' : undefined}
        rel="noopener">{content}</a>
      <span className="nav-caption" id="nav-ledger-scope">独立合成案例{currentProjectId ? ' · 新标签页' : '，非项目结果'}</span>
    </div>;
    return <Link key={id} {...props} to={to}>{content}</Link>;
  }

  function group(id: keyof typeof groups) {
    const { items } = groups[id];
    return <Group id={id} current={items.some(entry => entry === selected)}>{items.map(item)}</Group>;
  }

  return (
    <aside id="app-navigation" inert={inactive} role={mobileOpen ? 'dialog' : undefined}
      aria-modal={mobileOpen || undefined}
      className={`sidenav${collapsed ? ' is-collapsed' : ''}${mobileOpen ? ' is-mobile-open' : ''}`}
      aria-label="主导航">
      <div className="sidenav-mobile-head">
        <span>导航</span>
        <button type="button" className="icon-button" aria-label="关闭主导航" onClick={onCloseMobile}>
          <Icon name="close" size={16} />
        </button>
      </div>
      <nav className="sidenav-scroll" ref={scroll}>
        <p className="nav-section">工作区</p>
        {item('home')}
        {pro && item('help')}
        {currentProjectId && <>
          <p className="nav-section nav-section-project">
            当前项目
            {currentProject?.status === 'archived' && <span className="nav-section-tag">已归档</span>}
          </p>
          <p className="nav-project-name" title={currentProject?.name ?? '项目加载中'}>
            {currentProject?.name ?? (currentLoading ? '项目加载中…' : '项目不可用')}
          </p>
          {(pro ? professionalProject : lightProject).map(item)}
          {!pro && group('tools')}
          {!pro && group('manage')}
        </>}
        {pro ? <>
          <p className="nav-section">数据工程</p>
          {groups.examples.items.map(item)}
          <p className="nav-section">系统</p>
          {item('system')}
          {item('design')}
        </> : <>
          <p className="nav-section">探索</p>
          {group('examples')}
          {group('support')}
        </>}
      </nav>
      <button type="button" className="nav-collapse" onClick={onToggleCollapsed}
        aria-label={collapsed ? '展开左侧导航' : '折叠左侧导航'} title={collapsed ? '展开导航' : '折叠导航'}>
        <Icon name={collapsed ? 'chevronRight' : 'chevronLeft'} size={15} />
        <span className="nav-collapse-label">折叠导航</span>
      </button>
    </aside>
  );
}
