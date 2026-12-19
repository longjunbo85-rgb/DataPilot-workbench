import {ProjectRail,ToolRail} from './ProjectRail'
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useLocation } from 'react-router-dom';
import { AiPanel } from './AiPanel';
import { BottomPanel } from './BottomPanel';
import { CreateProjectDialog } from './CreateProjectDialog';
import { SideNav } from './SideNav';
import { StatusBar } from './StatusBar';
import { TopBar } from './TopBar';
import { useMediaQuery } from '../hooks/useMediaQuery';
import { useTheme } from '../hooks/useTheme';
import { useWorkspace } from '../context/workspace';
import { KnowledgeSearchMemory } from '../context/knowledgeSearchMemory';

const NAV_STORAGE_KEY = 'datapilot.nav-collapsed';
const tabbable = 'a[href],button,input:not([type=hidden]),select,textarea,summary,[tabindex],[contenteditable=true]';

function visible(target:HTMLElement) {
  return target.tabIndex>=0 && !target.matches(':disabled,[aria-hidden=true]') &&
    !target.closest('[hidden],[inert],[aria-hidden=true]') && target.getClientRects().length>0;
}

function readNavCollapsed(): boolean {
  try {
    return window.localStorage.getItem(NAV_STORAGE_KEY) === 'collapsed';
  } catch {
    return false;
  }
}

export function AppShell({ children }: { children: ReactNode }): ReactNode {
  const [navCollapsed, setNavCollapsed] = useState<boolean>(readNavCollapsed);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [aiOpen, setAiOpen] = useState(false);
  const [bottomOpen, setBottomOpen] = useState(false);
  const { theme, toggle } = useTheme();
  const { mode, currentProjectId } = useWorkspace();
  const mainRef = useRef<HTMLElement>(null);
  const compact = useMediaQuery('(max-width: 1199px)');
  const isMobile = useMediaQuery('(max-width: 900px)');
  const location = useLocation();

  // Only route-level result views affect shell navigation. Changing a filter or
  // one receipt within a view must not move focus or reset the work surface.
  const params=new URLSearchParams(location.search);
  const resultPage=location.pathname.endsWith('/metrics')&&params.get('view')==='analysis'?
    (params.get('scope')==='triple'?':triple-results':':results'):'';
  const routeKey=location.pathname+resultPage;
  const path = useRef(routeKey);
  useEffect(() => {
    if (path.current === routeKey) return;
    path.current = routeKey;
    setMobileNavOpen(false);
    if (compact) setAiOpen(false);
    mainRef.current?.scrollTo(0, 0);
    mainRef.current?.focus({ preventScroll: true });
  }, [routeKey, compact]);

  const overlay = isMobile && mobileNavOpen ? 'app-navigation' : compact && aiOpen ? 'app-assistant' : null;
  useEffect(() => {
    if (!overlay) return;
    const panel = document.getElementById(overlay);
    const trigger = document.querySelector<HTMLElement>('[aria-controls="' + overlay + '"]');
    const focusable = () => Array.from(panel?.querySelectorAll<HTMLElement>(tabbable) ?? []).filter(visible);
    const initial=focusable();
    if (!panel?.contains(document.activeElement)||!initial.includes(document.activeElement as HTMLElement))
      initial[0]?.focus({ preventScroll: true });
    const handleKey = (event: KeyboardEvent): void => {
      if (event.isComposing || event.defaultPrevented || document.querySelector('dialog[open]')) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        if (overlay === 'app-navigation') setMobileNavOpen(false);
        else setAiOpen(false);
      }
      if (event.key === 'Tab') {
        const items = focusable();
        const first = items[0];
        const last = items.at(-1);
        if (first&&last&&(!panel?.contains(document.activeElement) ||
          (event.shiftKey ? document.activeElement===first : document.activeElement===last))) {
          event.preventDefault();
          (event.shiftKey ? last : first)?.focus();
        }
      }
    };
    document.addEventListener('keydown', handleKey);
    return () => {
      document.removeEventListener('keydown', handleKey);
      const focus=document.activeElement;
      const docked=panel?.isConnected && !panel.hasAttribute('aria-modal') && !panel.closest('[inert],[hidden]');
      // Resizing a live drawer into a desktop column should not steal its focus.
      if(docked){
        if(focus===document.body||(focus instanceof HTMLElement&&panel?.contains(focus)&&!visible(focus)))
          (panel?.querySelector<HTMLElement>('a[aria-current=page]')??focusable()[0])?.focus({preventScroll:true});
      }else if ((focus===document.body||panel?.contains(focus)) && trigger&&visible(trigger)) {
        trigger.focus({ preventScroll: true });
      }
    };
  }, [overlay]);

  useEffect(() => {
    if (!isMobile) {
      setMobileNavOpen(false);
    }
  }, [isMobile]);

  useEffect(() => {
    try {
      window.localStorage.setItem(NAV_STORAGE_KEY, navCollapsed ? 'collapsed' : 'expanded');
    } catch {
      // 忽略存储不可用。
    }
  }, [navCollapsed]);

  useEffect(() => {
    document.body.classList.toggle('is-scroll-locked', mobileNavOpen);
    return () => document.body.classList.remove('is-scroll-locked');
  }, [mobileNavOpen]);

  return (
    <>
      <a className="skip-link" href="#main-content">
        跳到主内容
      </a>
      <div
        className={`app-shell${navCollapsed ? ' nav-collapsed' : ''}${aiOpen ? ' ai-open' : ''}${
          mode === 'professional' ? ' mode-professional' : ' mode-light'
        }`}
      >
        <TopBar
          aiOpen={aiOpen}
          onToggleAi={() => { setMobileNavOpen(false); setAiOpen((value) => !value); }}
          theme={theme}
          onToggleTheme={toggle}
          navOpen={mobileNavOpen}
          onOpenNav={() => { setAiOpen(false); setMobileNavOpen((value) => !value); }}
        />

        <div className="app-body">
          <SideNav
            collapsed={navCollapsed}
            mobileOpen={mobileNavOpen}
            inactive={(isMobile && !mobileNavOpen) || overlay === 'app-assistant'}
            onToggleCollapsed={() => setNavCollapsed((value) => !value)}
            onCloseMobile={() => setMobileNavOpen(false)}
          />
          {mobileNavOpen ? (
            <button
              type="button"
              className="nav-scrim"
              aria-hidden="true"
              tabIndex={-1}
              onClick={() => setMobileNavOpen(false)}
            />
          ) : null}

          <div className="workspace-column" inert={!!overlay}>
            <main id="main-content" ref={mainRef} key={currentProjectId ?? 'workspace'} className="workspace-scroll" tabIndex={-1}>
              <KnowledgeSearchMemory>{!currentProjectId && mode==="professional" && <ToolRail/>}{currentProjectId && mode==='professional' && <ProjectRail key={routeKey} pid={currentProjectId}/>}{children}</KnowledgeSearchMemory>
            </main>
            <BottomPanel open={bottomOpen} onToggle={() => setBottomOpen((value) => !value)} />
          </div>

          {aiOpen ? (
            <button
              type="button"
              className="ai-scrim"
              aria-hidden="true"
              tabIndex={-1}
              onClick={() => setAiOpen(false)}
            />
          ) : null}
          <AiPanel open={aiOpen} overlay={compact} onClose={() => setAiOpen(false)} />
        </div>

        <StatusBar />
        <CreateProjectDialog />
      </div>
    </>
  );
}


