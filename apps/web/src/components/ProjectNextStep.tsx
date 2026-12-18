import { useEffect, useState, type ReactNode } from 'react';
import { Link, useLocation } from 'react-router-dom';
import type { AssetSummary, Project, QualityBatch } from '@datapilot/contracts';
import type { useProjectEvents } from '../hooks/useProjectEvents';
import { apiGet } from '../lib/api';
import { featurePath, knowledgeQuery, knowledgeTab } from '../lib/navigation';
import { nextProjectHint, readProjectGoal, type ProjectHint } from '../lib/projectGoal';
import { Button } from './ui/Button';
import { Icon } from './Icon';

type Summary = { key: string; asset?: AssetSummary; batches: QualityBatch[]; failed?: boolean };

export function ProjectNextStep({ project, events }: {
  project: Project; events: ReturnType<typeof useProjectEvents>
}): ReactNode {
  const goal = readProjectGoal(useLocation().state);
  const [summary, setSummary] = useState<Summary | null>(null);
  const [retry, setRetry] = useState(0);
  const archived = project.status === 'archived';
  const base = featurePath('project', project.id)!;
  const key = [base, project.revision, retry].join(':');
  const id = project.id;
  // Small reads only. This screen must not open source paths, rows or complete lists.
  useEffect(() => {
    if (archived) return;
    const ctrl = new AbortController();
    const opts = { signal: ctrl.signal };
    void Promise.all([
      apiGet<{ items: AssetSummary[]; total: number }>(base + '/assets?limit=1', opts),
      apiGet<{ items: QualityBatch[] }>(base + '/quality/batches?limit=5', opts)
    ]).then(([{ data: tables }, { data: checks }]) => {
      if (ctrl.signal.aborted) return;
      if (!Number.isSafeInteger(tables.total) || tables.total < 0 || !Array.isArray(tables.items) ||
          tables.items.length !== Math.min(1, tables.total) || tables.items.some(a => !a.id || a.projectId !== id) ||
          !Array.isArray(checks.items) || checks.items.length > 5 || checks.items.some(b => b.projectId !== id)) {
        throw new Error('不完整的项目摘要');
      }
      setSummary({ key, asset: tables.items[0], batches: checks.items });
    }).catch(() => {
      if (!ctrl.signal.aborted) setSummary({ key, batches: [], failed: true });
    });
    return () => ctrl.abort();
  }, [key, archived, base, id]);

  const failed = !archived && (Boolean(events.error) || (summary?.key === key && summary.failed));
  const recent = events.items.findLast(item => item.type !== 'project.opened')?.type ?? '';
  const hint: ProjectHint | null = archived
    ? { title: '查看历史记录', note: '当前项目只读，可以回看此前的项目活动。', action: '查看项目活动', where: 'activity' }
    : failed || events.loading || summary?.key !== key ? null
    : nextProjectHint(goal, summary.asset, summary.batches, recent);
  const path = hint && featurePath(hint.where, id)! + (hint.where === 'knowledge' ?
    '?' + new URLSearchParams(knowledgeQuery(knowledgeTab('documents'))).toString() : '');
  return <section className="project-next-step" aria-label="下一步" data-testid="project-next-step">
    <div role="status">
      <h2>{hint?.title ?? (failed ? '暂时无法确认项目进度' : '正在读取项目进度…')}</h2>
      {hint && <p>{hint.note}</p>}
      {failed && <p>部分记录未能读取。可以重试，或从全部工具查看已有内容。</p>}
    </div>
    <div className="next-step-actions">
      {failed && <Button onClick={() => { setRetry(value => value + 1); events.reload(); }}>重试</Button>}
      {hint && path && <Link to={path} state={goal && !archived ? { projectGoal: goal } : null}
        className="btn btn-md btn-primary" data-testid="project-next-action">
        {hint.action}<Icon name="arrowRight" size={14}/>
      </Link>}
      <Button onClick={() => document.getElementById('project-tools')?.focus()}>全部工具</Button>
    </div>
  </section>;
}
