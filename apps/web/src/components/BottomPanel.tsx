import type { ReactNode } from 'react';
import { Icon } from './Icon';
import { Badge } from './ui/Badge';
import { useWorkspace } from '../context/workspace';
import { RecentActivity } from './RecentActivity';

interface BottomPanelProps {
  open: boolean;
  onToggle: () => void;
}

export function BottomPanel({ open, onToggle }: BottomPanelProps): ReactNode {
  const {currentProject,currentProjectId}=useWorkspace();
  const project=currentProject?.id===currentProjectId?currentProject:null;
  return (
    <section className={`bottom-panel${open ? ' is-open' : ''}`} aria-label="执行与日志面板">
      <button
        type="button"
        className="bottom-panel-toggle"
        onClick={onToggle}
        aria-expanded={open}
        aria-controls={open?'bottom-panel-content':undefined}
        data-testid="bottom-panel-toggle"
      >
        <span className="bottom-panel-title">
          <Icon name="terminal" size={15} />
          {currentProjectId?'项目活动':'执行与日志'}
        </span>
        <span className="bottom-panel-meta">
          <Badge tone="neutral">{currentProjectId?'只读':'本地计算'}</Badge>
          <span className="bottom-panel-hint">{currentProjectId?'查看最近记录':'查看试算依据'}</span>
        </span>
        <Icon name={open ? 'chevronDown' : 'chevronRight'} size={15} />
      </button>

      {open ? (
        <div className="bottom-panel-body" id="bottom-panel-content">
          {project?<RecentActivity key={project.id} projectId={project.id} archived={project.status==='archived'}/>:
            currentProjectId?<p className="bottom-empty" role="status">当前项目尚未就绪，暂不显示活动。</p>:
            <div className="bottom-empty">
              <p>选中项目后，在这里查看该项目最近的活动。</p>
              <p>多表核对是独立合成案例，不代表项目结果。可在计算逻辑中查看 SQL 和运行编号。</p>
              <p><a href="/ledger.html">进入多表核对</a></p>
            </div>}
        </div>
      ) : null}
    </section>
  );
}
