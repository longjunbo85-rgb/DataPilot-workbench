import {fromPro,rememberMode} from '../studio/r3-shell/routes';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { activeFeature, helpHref } from '../lib/navigation';
import { Link, useLocation } from 'react-router-dom';
import { useWorkspace } from '../context/workspace';
import type { ThemeMode } from '../hooks/useTheme';
import { Icon } from './Icon';
import { ProjectSwitcher } from './ProjectSwitcher';

interface TopBarProps {
  aiOpen: boolean;
  onToggleAi: () => void;
  theme: ThemeMode;
  onToggleTheme: () => void;
  onOpenNav: () => void;
  navOpen: boolean;
}

function BrandMark(): ReactNode {
  return (
    <span className="brand-mark" aria-hidden="true">
      <svg viewBox="0 0 24 24" fill="none">
        <path
          d="M7 7.6h5.6a3.9 3.9 0 1 1 0 7.8H9.4"
          stroke="currentColor"
          strokeWidth="1.9"
          strokeLinecap="round"
        />
        <circle cx="7" cy="7.6" r="1.9" fill="currentColor" />
        <circle cx="9.4" cy="15.4" r="1.9" fill="currentColor" />
      </svg>
    </span>
  );
}

export function TopBar({
  aiOpen,
  onToggleAi,
  theme,
  onToggleTheme,
  onOpenNav,
  navOpen
}: TopBarProps): ReactNode {
  const { mode, toggleMode } = useWorkspace();
  const { pathname, search } = useLocation();
  const help = helpHref(activeFeature(pathname, search));
  const firstSwitch = useRef(true);
  const [notify, setNotify] = useState(false);
  const name = mode === 'professional' ? '完整导航' : '精简导航';
  const next = mode === 'professional' ? '精简导航' : '完整导航';
  useEffect(() => {
    if (!notify) return;
    const timer = window.setTimeout(() => setNotify(false), 3000);
    return () => window.clearTimeout(timer);
  }, [notify]);

  function switchMode() {
    if (document.querySelector('dialog[open], [aria-modal="true"]')) return;
    setNotify(firstSwitch.current);
    firstSwitch.current = false;
    toggleMode();
  }

  return (
    <header className="topbar">
      <button
        type="button"
        className="icon-button nav-open-button"
        aria-label="打开主导航"
        aria-controls="app-navigation"
        aria-expanded={navOpen}
        onClick={onOpenNav}
      >
        <Icon name="menu" size={18} />
      </button>

      <a className="studio-return" href={fromPro(pathname,search)} onClick={()=>rememberMode("study")} title="在本标签页切换并保留当前对象"><Icon name="layers" size={17}/><span>学习</span></a>
      <Link to="/professional" className="brand" aria-label="数智清源 DataPilot 工作台首页">
        <BrandMark />
        <span className="brand-text">
          <span className="brand-name">DataPilot</span>
          <span className="brand-sub">数智清源</span>
        </span>
      </Link>

      <span className="topbar-divider" aria-hidden="true" />

      <ProjectSwitcher />

      <div className="topbar-actions">
        <button
          type="button"
          className="topbar-action mode-action"
          onMouseDown={event => {
            // Preserve the text cursor on a pointer switch. Keyboard activation
            // intentionally leaves focus on this control for a second switch.
            if (event.button === 0 && document.activeElement?.matches(
              '#main-content :is(input,textarea,select,[contenteditable=true])'
            )) event.preventDefault();
          }}
          onClick={switchMode}
          title={'切换到' + next}
          aria-label={'切换到' + next}
          data-testid="mode-toggle"
        >
          <Icon name={mode === 'professional' ? 'code' : 'layers'} size={15} />
          <span>{name}</span>
        </button>
        <a className="topbar-action topbar-help" href={help} target="_blank" rel="noopener"
          aria-label="使用说明（新标签页）" title="使用说明（新标签页）">
          <Icon name="book" size={16} /><span className="topbar-action-label">使用说明</span>
        </a>
        <button
          type="button"
          className={`topbar-action${aiOpen ? ' is-active' : ''}`}
          onClick={onToggleAi}
          aria-pressed={aiOpen}
          aria-controls="app-assistant"
          aria-expanded={aiOpen}
          aria-label="切换 AI 面板"
          title="查看核对助手"
        >
          <Icon name="sparkles" size={15} />
          <span className="topbar-action-label">AI 面板</span>
          <span className="stage-chip">核对</span>
        </button>
        <button
          type="button"
          className="icon-button"
          onClick={onToggleTheme}
          aria-label={theme === 'light' ? '切换到深色主题' : '切换到浅色主题'}
          title={theme === 'light' ? '切换到深色主题' : '切换到浅色主题'}
          data-testid="theme-toggle"
        >
          <Icon name={theme === 'light' ? 'moon' : 'sun'} size={16} />
        </button>
      </div>
      <div role="status" aria-atomic="true" className="mode-notice">
        {notify && '已进入' + name + '，当前项目和输入已保留'}
      </div>
    </header>
  );
}

