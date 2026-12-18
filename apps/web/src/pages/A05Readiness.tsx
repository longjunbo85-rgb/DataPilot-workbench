import { useState, type ReactNode } from 'react';
import type { A05ReadinessView } from '@datapilot/contracts';
import { Badge } from '../components/ui/Badge';
import { Button } from '../components/ui/Button';
import { useRead } from './SqlPilotShared';

function verifiedView(s: A05ReadinessView | undefined,p: string): s is A05ReadinessView {
  if (!s || s.projectId !== p || s.status !== 'blocked' || s.scope !== 'built-in-fixture' ||
      s.evidence !== 'offline-preflight' || s.provider !== 'disabled' || s.approval !== 'not-requested' ||
      s.quote !== 'not-configured' || s.canDispatch !== false || s.realCalls !== 0 || s.fixture?.caseId !== 'A03') return false;
  const f = s.fixture;
  if (f.state === 'unavailable' || f.state === 'mismatch') return f.anonymous === null;
  const a = f.anonymous;
  return f.state === 'verified' && Array.isArray(a?.allowedTools) && a.allowedTools.length === 1 &&
    a.allowedTools[0] === 'project.counts' && a.summary?.assetCount === 3 &&
    a.summary.metricCount === 1 && a.summary.completedSteps === 0;
}

export function A05Readiness({projectId}:{projectId:string}): ReactNode {
  const [open,setOpen] = useState(false);
  const [refresh,setRefresh] = useState(0);
  const view = useRead<A05ReadinessView>(open?'/projects/'+encodeURIComponent(projectId)+'/agent/a05-preflight':null,refresh);
  const s = verifiedView(view?.data,projectId) ? view?.data : undefined;
  return <details className="pa-plan" data-testid="a05-readiness"
    onToggle={e=>{const shown=e.currentTarget.open;setOpen(shown);if(shown)setRefresh(n=>n+1);}}>
    <summary>A05 联调准备<span>仅离线</span></summary>
    {open && <div className="pa-plan-body">
      <div className="pa-plan-card" aria-live="polite">
        <div className="pa-row"><strong>真实模型联调</strong><Badge tone="warning">未开放</Badge></div>
        {!view ? <p>正在核对内置 A03 合成样例…</p> : !s ? <p>暂时无法核对内置样例，真实联调仍关闭。</p> : <>
          <p data-testid="a05-readiness-fixture">{s.fixture.state === 'verified' ?
            '内置 A03 原件摘要一致：3 张合成表，1 项核验指标。' :
            s.fixture.state === 'mismatch' ? '内置 A03 原件摘要不匹配，不使用这份样例。' :
              '内置 A03 原件缺失或不可读取，不使用这份样例。'}</p>
          {s.fixture.state === 'verified' && <p>首步只预览「盘点项目」，不读取当前项目数据，也不执行工具。</p>}
          <p>未配置真实服务和报价，未取得独立调用授权。真实调用 0 次，本次未外发数据或产生费用。</p>
        </>}
      </div>
      {view && <div className="pa-buttons">
        <Button size="sm" variant="ghost" onClick={()=>setRefresh(n=>n+1)}>重新核对内置样例</Button>
      </div>}
    </div>}
  </details>;
}
