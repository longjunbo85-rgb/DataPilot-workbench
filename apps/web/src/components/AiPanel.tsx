import { lazy, Suspense, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { useWorkspace } from '../context/workspace';
import { Icon } from './Icon';
import { Badge } from './ui/Badge';

const ProjectAgent = lazy(() => import('../pages/ProjectAgent').then(m => ({ default: m.ProjectAgent })));

interface AiPanelProps {
  open: boolean;
  overlay: boolean;
  onClose: () => void;
}

export function AiPanel({ open, overlay, onClose }: AiPanelProps): ReactNode {
  const { currentProject } = useWorkspace();
  if (!open) {
    return null;
  }
  return (
    <aside id="app-assistant" role={overlay ? 'dialog' : undefined} aria-modal={overlay || undefined} className="ai-panel" aria-label="AI 助手面板" data-testid="ai-panel">
      <div className="ai-panel-header">
        <div>
          <p className="panel-eyebrow">AI 助手</p>
          <h2 className="panel-title">计划与预算</h2>
        </div>
        <button type="button" className="icon-button" aria-label="关闭 AI 面板" onClick={onClose}>
          <Icon name="close" size={16} />
        </button>
      </div>

      <div className="ai-panel-body" key={currentProject?.id ?? 'workspace'}>
        {currentProject&&<Link className="btn btn-secondary btn-sm" to={'/projects/'+encodeURIComponent(currentProject.id)+'/knowledge?view=trusted'}
          onClick={onClose}>可信助手</Link>}
        {currentProject?.status === 'active' && (
          <Suspense fallback={<p role="status">正在读取核对计划…</p>}>
            <ProjectAgent projectId={currentProject.id} />
          </Suspense>
        )}
        <div className="panel-placeholder">
          <Badge tone="accent">核对助手</Badge>
          <h3>本地规则可直接使用</h3>
          <p>在核对页面选择月份、定位差额、试算修复。模型未配置时使用本地规则。金额来自实际计算。</p>
          <a href="/ledger.html">前往核对助手</a>
        </div>
      </div>
    </aside>
  );
}
