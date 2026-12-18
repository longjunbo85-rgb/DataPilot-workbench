import { useEffect, useId, useState, type ReactNode } from 'react';
import { useWorkspace } from '../context/workspace';
import type { ProjectGoal } from '../lib/projectGoal';
import './TaskGuide.css';

// This is presentation state only. Never restore a past result from the browser.
const choices = new Map<string, boolean>();
function readChoice(key: string) {
  const memory = choices.get(key);
  if (memory !== undefined) return memory;
  try {
    const value = sessionStorage.getItem(key);
    return value === '1' ? true : value === '0' ? false : undefined;
  } catch { return undefined; }
}

// Re-read evidence on a return from another tab or the back-forward cache.
// Opening an OS file chooser (blur/focus) must not trigger a refresh mid-upload.
export function useRecheckVisible(refresh: () => void) {
  useEffect(() => {
    const visible = () => { if (document.visibilityState === 'visible') refresh(); };
    const back = (event: PageTransitionEvent) => { if (event.persisted) visible(); };
    document.addEventListener('visibilitychange', visible);
    window.addEventListener('pageshow', back);
    window.addEventListener('online', visible);
    return () => {
      document.removeEventListener('visibilitychange', visible);
      window.removeEventListener('pageshow', back);
      window.removeEventListener('online', visible);
    };
  }, [refresh]);
}

export type GuideStep = {
  step: number;
  title: string;
  note: string;
  /** The guide reached a scoped evidence milestone; never a blanket business approval. */
  complete?: boolean;
  scanLabel?: string;
  followUp?: { handled: string; recheck: string };
  warning?: string;
};
type Props = GuideStep & { projectId: string; goal: ProjectGoal; children?: ReactNode };
export function TaskGuide(props: Props) {
  const { currentProject, mode } = useWorkspace();
  if (!currentProject || currentProject.id !== props.projectId || currentProject.status !== 'active') return null;
  const scope = 'dp-guide.v1:' + props.goal + ':' + props.projectId;
  return <Panel key={scope} scope={scope} compact={mode === 'professional'} {...props}/>;
}
function Panel({scope, compact, step, title, note, goal, complete, scanLabel, followUp, warning, children}: Props & {
  scope: string; compact: boolean;
}) {
  const id = useId();
  const [choice, setChoice] = useState(() => readChoice(scope));
  const closed = choice ?? compact;
  const docs = goal === 'knowledge';
  const name = docs ? '建立项目知识库' : '检查一张表';
  const change = (value: boolean) => {
    choices.set(scope, value);
    setChoice(value);
    try { sessionStorage.setItem(scope, value ? '1' : '0'); } catch { /* memory only */ }
  };
  return <section aria-label={name + '引导'} className="task-guide" data-testid={'guide-' + goal}
    data-step={step} data-complete={Boolean(complete)}>
    <div className="guide-heading">
      <span>{name} · 引导 {step}/{docs ? 4 : 6}{scanLabel ? ' · ' + scanLabel : docs && complete ? ' · 原文行已查看' : ''}</span>
      <button type="button" aria-expanded={!closed} aria-controls={id} id={id + '-toggle'}
        onClick={() => change(!closed)}>{closed ? '展开引导' : '收起引导'}</button>
    </div>
    <div id={id} hidden={closed}>
      <p className="guide-action" role="status"><strong>{title}</strong> {note}</p>
      {followUp && <dl className="guide-facts" aria-label="处理与复检">
        <div><dt>处理</dt><dd>{followUp.handled}</dd></div>
        <div><dt>复检</dt><dd>{followUp.recheck}</dd></div>
      </dl>}
      <div className="guide-extras">
        {children}
        <a href={'/help.html#' + (docs ? 'knowledge' : 'import')} target="_blank" rel="noopener">查看全部步骤 ↗</a>
        <button type="button" onClick={() => { change(true); document.getElementById(id + '-toggle')?.focus(); }}>
          跳过说明
        </button>
      </div>
    </div>
    {warning && <p className="guide-warning">{warning}</p>}
  </section>;
}
